import { createHash } from "node:crypto";
import { z } from "zod";
import type { Store } from "../persistence/store.ts";
import type { Management } from "./management.ts";
import { isAssetId } from "./asset-id.ts";

const status = z.enum([
  "processing",
  "available",
  "failed",
  "removed",
  "expired",
  "paused",
]);
const search = z
  .object({
    collectionId: z.string().refine(isAssetId).optional(),
    groupId: z.uuid().optional(),
    query: z
      .string()
      .max(200)
      .regex(/^[^\u0000]*$/u)
      .optional(),
    status: status.optional(),
    attentionOnly: z.boolean().optional(),
    cursor: z.string().max(512).optional(),
  })
  .strict();
const position = z.tuple([z.iso.datetime(), z.uuid()]);
const write = z
  .object({
    operationId: z.uuidv4().toLowerCase(),
    expectedRevision: z.string().regex(/^[1-9][0-9]{0,18}$/),
  })
  .strict();
const invalid = () => Error("invalid_management_request");
const conflict = () => Error("management_changed");

// The intake destination is immutable across a group's later destination changes.
// The download job is created in the receipt transaction, including for unsuccessful originals.
const sourceRows = `
  SELECT s.id, g.id AS "groupId", g.display_name AS "groupName", s.publication_collection_id AS "collectionId",
    CASE WHEN g.state IN ('deleting','deleted') OR s.expires_at <= $2 OR s.state IN ('expired','revoked') THEN '附件'
      ELSE coalesce(nullif(s.file_name,''),s.upload_file_name,CASE s.kind WHEN 'image' THEN '圖片' WHEN 'audio' THEN '音訊' WHEN 'video' THEN '影片' ELSE '附件' END) END AS name,
    coalesce(d.created_at,s.published_at) AS received, s.expires_at AS expires,
    (s.asset_id IS NOT NULL AND s.asset_etag IS NOT NULL) AS original_ready, s.revision AS source_revision,s.state AS source_state,g.revision AS group_revision,
    r.generation,r.mode, g.state AS group_state,
    g.sharing_enabled AND g.collection_id IS NOT DISTINCT FROM s.publication_collection_id
      AND g.acl_revision IS NOT DISTINCT FROM s.publication_acl_revision
      AND g.binding_generation IS NOT DISTINCT FROM s.publication_binding_generation AS current_binding,
    EXISTS(SELECT 1 FROM setup_intents i WHERE i.group_id=g.id AND i.group_revision=g.revision AND i.state IN ('announcing','unknown')) AS pending,
    p.id AS pub_id,p.state AS pub_state,p.item_id,
    (p.source_revision=s.revision AND p.acl_revision=g.acl_revision AND p.binding_generation=g.binding_generation) AS live_pub,
    coalesce(idx.state,CASE WHEN index_job.state='failed' THEN 'failed' END) AS index_state,
    c.id AS cleanup_id,
    (s.upload_state='none' AND s.asset_id IS NULL OR coalesce(c.attempts,0)=0)
      AND NOT EXISTS(SELECT 1 FROM orphan_assets o WHERE o.source_id=s.id) AS recoverable_original,
    d.id AS download_id,d.state AS download_state,d.fence AS download_fence,d.failure_code AS download_failure,d.deadline AS download_deadline,
    d.source_revision=s.revision AND d.runtime_generation=r.generation AS current_download,
    j.id AS publish_id,j.state AS publish_state,j.fence AS publish_fence,j.failure_code AS publish_failure,
    j.source_revision=s.revision AND j.runtime_generation=r.generation AS current_publish
  FROM sources s JOIN groups g ON g.id=s.group_id CROSS JOIN runtime_state r
  LEFT JOIN source_indexes idx ON idx.source_id=s.id AND idx.source_revision=s.revision AND idx.runtime_generation=r.generation
  LEFT JOIN jobs index_job ON index_job.source_id=s.id AND index_job.kind='index'
    AND index_job.source_revision=s.revision AND index_job.runtime_generation=r.generation
  LEFT JOIN jobs c ON c.source_id=s.id AND c.kind='cleanup'
  LEFT JOIN jobs d ON d.source_id=s.id AND d.kind='download'
  LEFT JOIN jobs j ON j.source_id=s.id AND j.kind='publish'
  LEFT JOIN publications p ON p.source_id=s.id AND p.collection_id=s.publication_collection_id AND p.binding_generation=s.publication_binding_generation
  WHERE g.channel_id=$1 AND NOT g.booking_only AND s.kind IN ('file','audio','video','image')
  AND s.publication_collection_id IS NOT NULL`;
const projection = `
  SELECT f.*,
    CASE WHEN group_state IN ('deleting','deleted') THEN 'removed'
         WHEN expires<=$2 OR source_state='expired' THEN 'expired'
         WHEN source_state='revoked' OR pub_state='revoked' THEN 'removed'
         WHEN mode<>'open' OR group_state<>'active' OR NOT current_binding OR pending THEN 'paused'
         WHEN source_state='failed' OR download_state='failed' OR publish_state='failed'
           OR (download_state IN ('queued','leased','retry_wait') AND download_deadline<=$2) THEN 'failed'
         WHEN source_state='ready' AND original_ready AND pub_state='active' AND item_id IS NOT NULL AND live_pub THEN 'available'
         ELSE 'processing' END AS status
  FROM candidates f`;
const visibleIndexFailure =
  "index_state='failed' AND status IN ('available','processing','failed')";
const view = `SELECT v.*, (${visibleIndexFailure}) AS index_failed, to_char(received AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS stamp FROM classified v`;
type Row = {
  id: string;
  groupId: string;
  groupName: string | null;
  collectionId: string;
  name: string;
  received: Date;
  stamp: string;
  expires: Date;
  status: z.infer<typeof status>;
  item_id: string | null;
  index_failed: boolean | null;
  cleanup_id: string | null;
  recoverable_original: boolean;
  source_state: string;
  source_revision: string;
  group_revision: string;
  generation: string;
  current_binding: boolean;
  current_download: boolean | null;
  current_publish: boolean | null;
  download_id: string | null;
  download_state: string | null;
  download_fence: string | null;
  download_failure: string | null;
  download_deadline: Date | null;
  publish_id: string | null;
  publish_state: string | null;
  publish_fence: string | null;
  publish_failure: string | null;
  pub_id: string | null;
  pub_state: string | null;
  group_state: string;
};
function retryJob(row: Row, now: Date) {
  if (row.status !== "failed") return null;
  if (
    row.download_state === "failed" &&
    (row.download_failure === "dependency_unavailable" ||
      row.download_failure === "retry_exhausted") &&
    row.recoverable_original &&
    row.current_download &&
    (!row.download_deadline || row.download_deadline > now)
  )
    return row.download_id;
  if (
    row.source_state === "ready" &&
    row.publish_state === "failed" &&
    (row.publish_failure === "dependency_unavailable" ||
      row.publish_failure === "retry_exhausted") &&
    row.current_publish
  )
    return row.publish_id;
  return null;
}
function failureReason(row: Row, now: Date) {
  switch (row.status) {
    case "expired":
      return "source_expired";
    case "removed":
      return row.source_state === "revoked" ||
        ["deleting", "deleted"].includes(row.group_state)
        ? "source_revoked"
        : "sharing_removed";
    case "paused":
      return row.group_state === "active"
        ? "publication_paused"
        : "group_paused";
    case "failed":
      return row.source_state === "ready"
        ? "publication_failed"
        : row.download_deadline && row.download_deadline <= now
          ? "download_window_closed"
          : "download_failed";
    default:
      return null;
  }
}
function file(row: Row, now: Date) {
  // A positive int64 snapshot token fits the existing durable Audit receipt contract.
  const fingerprint = createHash("sha256")
    .update(
      JSON.stringify([
        row.id,
        row.generation,
        row.group_revision,
        row.source_revision,
        row.source_state,
        row.status,
        row.pub_id,
        row.pub_state,
        row.publish_fence,
        row.publish_state,
        row.download_fence,
        row.download_state,
      ]),
    )
    .digest()
    .readBigUInt64BE(0);
  const revision = String((fingerprint % 9223372036854775807n) + 1n);
  return {
    id: row.id,
    itemId: row.status === "available" ? row.item_id : null,
    groupId: row.groupId,
    groupName: row.groupName,
    collectionId: row.collectionId,
    name: row.name,
    receivedAt: row.received.toISOString(),
    expiresAt: row.expires.toISOString(),
    status: row.status,
    ...(row.index_failed ? { indexStatus: "failed" as const } : {}),
    reason: failureReason(row, now),
    revision,
    canRetry: Boolean(retryJob(row, now)),
    canRemove: row.status === "available",
  };
}

export class ManagedFiles {
  readonly store: Store;
  readonly admin: Management["admin"];
  constructor(store: Store, admin: Management["admin"]) {
    this.store = store;
    this.admin = admin;
  }
  async search(actor: string, input: unknown) {
    await this.admin(actor);
    const parsed = search.safeParse(input);
    if (!parsed.success) throw invalid();
    const { cursor, query, groupId, collectionId, status, attentionOnly } =
      parsed.data;
    let after: [string, string] | undefined;
    if (cursor) {
      try {
        after = position.parse(
          JSON.parse(Buffer.from(cursor, "base64url").toString()),
        );
      } catch {
        throw invalid();
      }
    }
    const now = this.store.now();
    const rows = (
      await this.store.pool.query<Row>(
        `WITH candidates AS (${sourceRows}
      AND ($3::uuid IS NULL OR g.id=$3) AND ($4::text IS NULL OR s.publication_collection_id=$4)),
      classified AS (${projection}) ${view} WHERE ($5::text IS NULL OR status=$5)
      AND (NOT $6::boolean OR status='failed' OR (${visibleIndexFailure}) OR (status='expired' AND item_id IS NULL AND source_state<>'revoked' AND pub_state IS DISTINCT FROM 'revoked'))
      AND ($7::text IS NULL OR position(lower($7) in lower(name))>0)
      AND ($8::timestamptz IS NULL OR (received,id)<($8::timestamptz,$9::uuid))
      ORDER BY received DESC,id DESC LIMIT 41`,
        [
          this.store.channelId,
          now,
          groupId ?? null,
          collectionId ?? null,
          status ?? null,
          attentionOnly ?? false,
          query?.trim() || null,
          after?.[0] ?? null,
          after?.[1] ?? null,
        ],
      )
    ).rows;
    const page = rows.slice(0, 40),
      last = page.at(-1),
      hasMore = rows.length > 40;
    return {
      files: page.map((r) => file(r, now)),
      hasMore,
      ...(hasMore && last
        ? {
            cursor: Buffer.from(JSON.stringify([last.stamp, last.id])).toString(
              "base64url",
            ),
          }
        : {}),
    };
  }
  async mutate(
    actor: string,
    sourceId: string,
    action: "retry" | "remove",
    input: unknown,
  ) {
    await this.admin(actor);
    const parsed = write.safeParse(input);
    if (!z.uuid().safeParse(sourceId).success || !parsed.success)
      throw invalid();
    const id = sourceId.toLowerCase();
    const { operationId, expectedRevision } = parsed.data;
    const audit =
      action === "retry" ? "line.source.retry" : "line.source.unshare";
    await this.store.transaction(async (c) => {
      // Serialize duplicate receipts and use the same runtime -> group -> source order as workers.
      await c.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
        operationId,
      ]);
      const receipt = (
        await c.query(
          "SELECT actor_user_id,target_id,target_revision,action FROM audit_outbox WHERE id=$1",
          [operationId],
        )
      ).rows[0];
      if (receipt) {
        if (
          receipt.actor_user_id !== actor ||
          receipt.target_id !== id ||
          receipt.action !== audit ||
          receipt.target_revision !== expectedRevision
        )
          throw conflict();
        return;
      }
      await c.query("SELECT generation FROM runtime_state FOR SHARE");
      const locked = await c.query(
        "SELECT g.id FROM groups g JOIN sources s ON s.group_id=g.id WHERE g.channel_id=$1 AND s.id=$2 FOR UPDATE OF g",
        [this.store.channelId, id],
      );
      if (!locked.rowCount) throw conflict();
      await c.query("SELECT id FROM sources WHERE id=$1 FOR UPDATE", [id]);
      const now = this.store.now();
      const row = (
        await c.query<Row>(
          `WITH candidates AS (${sourceRows} AND s.id=$3),classified AS (${projection}) ${view}`,
          [this.store.channelId, now, id],
        )
      ).rows[0];
      if (!row || file(row, now).revision !== expectedRevision)
        throw conflict();
      let jobId: string;
      if (action === "retry") {
        const job = retryJob(row, now);
        if (!job) throw conflict();
        jobId = job;
        await c.query(
          "UPDATE jobs SET state='queued',attempts=0,lease_until=NULL,failure_code=NULL,available_at=$2,fence=fence+1 WHERE id=$1",
          [jobId, now],
        );
        if (job === row.download_id && row.cleanup_id) {
          // A failed download may have queued an orphan cleanup. The source lock
          // excludes the cleanup claim; an attempted external deletion is terminal.
          await c.query("DELETE FROM job_wakes WHERE job_id=$1", [
            row.cleanup_id,
          ]);
          await c.query("DELETE FROM jobs WHERE id=$1", [row.cleanup_id]);
        }
        if (job === row.download_id)
          await c.query(
            "UPDATE sources SET state='queued' WHERE id=$1 AND state='failed'",
            [id],
          );
      } else {
        if (row.status !== "available" || !row.pub_id) throw conflict();
        await c.query(
          "UPDATE groups SET revocation_revision=revocation_revision+1 WHERE id=$1",
          [row.groupId],
        );
        await c.query("UPDATE publications SET state='revoked' WHERE id=$1", [
          row.pub_id,
        ]);
        await c.query(
          "UPDATE jobs SET state='cancelled',fence=fence+1,lease_until=NULL WHERE source_id=$1 AND kind='publish'",
          [id],
        );
        jobId = (
          await c.query(
            `INSERT INTO jobs(source_id,kind,state,runtime_generation,source_revision,created_at,available_at)
          VALUES($1,'unpublish','queued',$2,$3,$4,$4)
          ON CONFLICT(source_id,kind) DO UPDATE SET state='queued',runtime_generation=EXCLUDED.runtime_generation,source_revision=EXCLUDED.source_revision,available_at=EXCLUDED.available_at,lease_until=NULL,fence=jobs.fence+1 RETURNING id`,
            [id, row.generation, row.source_revision, now],
          )
        ).rows[0].id;
      }
      await c.query(
        "INSERT INTO job_wakes(job_id,created_at) VALUES($1,$2) ON CONFLICT(job_id) DO UPDATE SET delivered_at=NULL,lease_until=NULL,fence=job_wakes.fence+1",
        [jobId, now],
      );
      await c.query(
        "INSERT INTO audit_outbox(id,action,actor_user_id,target_id,target_revision,occurred_at,next_attempt_at) VALUES($1,$2,$3,$4,$5,$6,$6)",
        [operationId, audit, actor, id, expectedRevision, now],
      );
    });
    return { state: "completed" as const };
  }
}
