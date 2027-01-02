import type { ProjectorAccess } from "./projectors.ts";
import { ManagedFiles } from "./managed-files.ts";
import { z } from "zod";
import type { Pool, PoolClient } from "pg";
import { isAssetId } from "./asset-id.ts";
import { createHash, randomBytes } from "node:crypto";
import type { Store, InteractionFence } from "../persistence/store.ts";
import {
  CollectionUnavailableError,
  maxUserReaders,
  type SetupRequest,
  type AdminAuthority,
  type Registration,
} from "./registration.ts";
const uuid = (s: string) =>
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
    s,
  );
const digest = (s: string) => createHash("sha256").update(s).digest("hex");
const retainedGroupId = z.string().regex(/^C[0-9a-f]{32}$/);
const retainedRevision = z
  .string()
  .refine(
    (v) => /^[1-9][0-9]{0,18}$/.test(v) && BigInt(v) <= 9223372036854775807n,
  );
const retainedRequest = z
  .object({
    lineGroupId: retainedGroupId,
    manifestDigest: z.string().regex(/^[0-9a-f]{64}$/),
    generation: retainedRevision,
    expectedRevision: retainedRevision,
  })
  .strict();
export type SetupStage =
  | "account_authority"
  | "group_lookup"
  | "binding_authority"
  | "line_membership"
  | "begin_intent"
  | "read_draft"
  | "seed_draft";
const groupSearch = z
  .object({
    cursor: z.union([z.literal(""), z.uuid()]).optional(),
    groupId: z.uuid().optional(),
    collectionId: z.string().refine(isAssetId).optional(),
    pendingOnly: z.boolean().optional(),
  })
  .strict();
export class Management {
  readonly store: Store;
  readonly registration: Registration;
  readonly files: ManagedFiles;
  readonly ports: {
    projectors?: ProjectorAccess;
    authority: (userId: string) => Promise<AdminAuthority>;
    collections?: (cursor: string) => Promise<{
      collections: { id: string; name: string }[];
      cursor?: string;
      hasMore: boolean;
    }>;
    revokeReader?: (
      collection: string,
      acl: string,
      revision: number,
      operation: string,
      actor: string,
    ) => Promise<void>;
    subjects?: (
      actor: string,
      type: "user" | "role",
      query: string,
      page: number,
    ) => Promise<{
      subjects: { id: string; type: "user" | "role"; label: string }[];
      page: number;
      hasMore: boolean;
    }>;
    createCollection?: (
      id: string,
      name: string,
      actor: string,
    ) => Promise<{ id: string; name: string }>;
  };
  constructor(
    store: Store,
    registration: Registration,
    ports: Management["ports"],
  ) {
    this.store = store;
    this.registration = registration;
    this.ports = ports;
    this.files = new ManagedFiles(store, (actor) => this.admin(actor));
  }
  async admin(actor: string) {
    if (!uuid(actor)) throw Error("admin_required");
    const a = await this.ports.authority(actor);
    if (
      !a.allowed ||
      a.actorUserId !== actor ||
      !Number.isSafeInteger(a.adminAuthorizationRevision) ||
      Number(a.adminAuthorizationRevision) <= 0
    )
      throw Error("admin_required");
    return a;
  }
  async retainedGroups(actor: string, input: unknown) {
    await this.admin(actor);
    const parsed = z
      .object({ cursor: retainedGroupId.optional() })
      .strict()
      .safeParse(input);
    if (!parsed.success) throw Error("invalid_management_request");
    const row = (
      await this.store.pool.query<{
        generation: string;
        manifestDigest: string | null;
        revision: string | null;
        ready: boolean;
        groups: {
          lineGroupId: string;
          sourceCount: number;
          blocked: boolean;
          publishedFrom: string;
          publishedTo: string;
        }[];
      }>(
        `SELECT r.generation::text AS generation,h.manifest_digest AS "manifestDigest",h.revision::text AS revision,
      COALESCE(r.mode IN ('open','closed') AND h.state IN ('frozen','active') AND h.generation=r.generation
        AND NOT EXISTS(SELECT 1 FROM recovery_records x WHERE x.generation=r.generation AND x.reconciled_at IS NULL),false) AS ready,
      COALESCE((SELECT jsonb_agg(g ORDER BY g."lineGroupId") FROM (
        SELECT manifest->>'groupId' AS "lineGroupId",count(*)::int AS "sourceCount",bool_or(group_blocked) AS blocked,
          min((manifest->>'publishedAt')::timestamptz) AS "publishedFrom",max((manifest->>'publishedAt')::timestamptz) AS "publishedTo"
        FROM legacy_sources WHERE channel_id=$1 AND ($2::text IS NULL OR manifest->>'groupId'>$2)
        GROUP BY manifest->>'groupId' ORDER BY manifest->>'groupId' LIMIT 21
      ) g),'[]'::jsonb) AS groups
      FROM runtime_state r LEFT JOIN legacy_handoffs h ON h.channel_id=$1`,
        [this.store.channelId, parsed.data.cursor ?? null],
      )
    ).rows[0];
    if (!row) throw Error("management_unavailable");
    const hasMore = row.groups.length > 20;
    const groups = await Promise.all(
      row.groups.slice(0, 20).map(async (g) => ({
        ...g,
        displayName:
          (await this.registration.ports
            .groupName?.(g.lineGroupId)
            .catch(() => null)) ?? null,
      })),
    );
    return {
      ...row,
      groups,
      hasMore,
      ...(hasMore ? { cursor: groups.at(-1)!.lineGroupId } : {}),
    };
  }
  async revalidateRetainedGroup(actor: string, input: unknown) {
    const parsed = retainedRequest.safeParse(input);
    if (!parsed.success) throw Error("invalid_management_request");
    const request = parsed.data;
    const first = await this.admin(actor);
    if (
      !first.bound ||
      !/^U[0-9a-f]{32}$/.test(first.lineUserId ?? "") ||
      !Number.isSafeInteger(first.bindingGeneration) ||
      Number(first.bindingGeneration) <= 0
    )
      throw Error("admin_binding_required");
    const read = async (c: Pool | PoolClient) => {
      const row = (
        await c.query<{
          generation: string;
          revision: string;
          manifest_digest: string;
          mode: string;
          state: string;
          handoff_generation: string;
          reconciled: boolean;
          known: boolean;
        }>(
          `SELECT r.generation,h.revision,h.manifest_digest,r.mode,h.state,h.generation AS handoff_generation,
          NOT EXISTS(SELECT 1 FROM recovery_records x WHERE x.generation=r.generation AND x.reconciled_at IS NULL) AS reconciled,
          EXISTS(SELECT 1 FROM legacy_sources s WHERE s.channel_id=$1 AND s.manifest->>'groupId'=$2) AS known
        FROM runtime_state r JOIN legacy_handoffs h ON h.channel_id=$1`,
          [this.store.channelId, request.lineGroupId],
        )
      ).rows[0];
      if (
        !row ||
        !row.known ||
        !row.reconciled ||
        !["closed", "open"].includes(row.mode) ||
        !["frozen", "active"].includes(row.state) ||
        row.generation !== request.generation ||
        row.handoff_generation !== request.generation ||
        row.manifest_digest !== request.manifestDigest ||
        row.revision !== request.expectedRevision
      )
        throw Error("management_changed");
    };
    await read(this.store.pool);
    if (!this.registration.ports.groupName)
      throw Error("management_unavailable");
    if (
      !(await this.registration.ports.member(
        request.lineGroupId,
        first.lineUserId!,
      ))
    )
      throw Error("retained_membership_required");
    await this.registration.ports.groupName(request.lineGroupId);
    return this.store.transaction(async (c) => {
      await c.query("SELECT generation FROM runtime_state FOR SHARE");
      await c.query(
        "SELECT channel_id FROM legacy_handoffs WHERE channel_id=$1 FOR UPDATE",
        [this.store.channelId],
      );
      const sources = await c.query(
        "SELECT id FROM legacy_sources WHERE channel_id=$1 AND manifest->>'groupId'=$2 ORDER BY id LIMIT 10001 FOR UPDATE",
        [this.store.channelId, request.lineGroupId],
      );
      if (sources.rows.length > 10000) throw Error("management_unavailable");
      await read(c);
      const final = await this.admin(actor);
      if (
        !final.bound ||
        final.lineUserId !== first.lineUserId ||
        final.bindingGeneration !== first.bindingGeneration ||
        final.adminAuthorizationRevision !== first.adminAuthorizationRevision
      )
        throw Error("management_changed");
      const audit = await c.query(
        `WITH changed AS (
        UPDATE legacy_sources SET group_blocked=false,revision=revision+1
        WHERE channel_id=$1 AND manifest->>'groupId'=$2 AND group_blocked RETURNING id,revision
      ) INSERT INTO audit_outbox(action,actor_user_id,target_id,target_revision,occurred_at,next_attempt_at)
        SELECT 'line.source.retained_revalidate',$3,id,revision,$4,$4 FROM changed`,
        [this.store.channelId, request.lineGroupId, actor, this.store.now()],
      );
      const current = (
        await c.query<{ revision: string }>(
          "SELECT revision FROM legacy_handoffs WHERE channel_id=$1",
          [this.store.channelId],
        )
      ).rows[0]!;
      return {
        generation: request.generation,
        revision: current.revision,
        changedSourceCount: audit.rowCount ?? 0,
      };
    });
  }
  async collectionLabel(id: string) {
    try {
      const folder = await this.registration.approval(id);
      if (!folder.name) throw Error("dependency_unavailable");
      return { id: folder.id, name: folder.name };
    } catch (error) {
      if (error instanceof CollectionUnavailableError) return undefined;
      throw error;
    }
  }
  async collections(
    actor: string,
    cursor = "",
    setupId?: string,
    collectionId?: string,
  ) {
    const auth = await this.admin(actor);
    if (
      cursor.length > 1024 ||
      (setupId !== undefined && !uuid(setupId)) ||
      (collectionId !== undefined &&
        (!isAssetId(collectionId) || setupId !== undefined || cursor))
    )
      throw Error("invalid_management_request");
    if (collectionId) {
      const folder = await this.collectionLabel(collectionId);
      return { collections: folder ? [folder] : [], hasMore: false };
    }
    if (!this.ports.collections) throw Error("management_unavailable");
    if (!setupId) return this.ports.collections(cursor);
    if (
      !auth.bound ||
      !/^U[0-9a-f]{32}$/.test(auth.lineUserId ?? "") ||
      !Number.isSafeInteger(auth.bindingGeneration) ||
      Number(auth.bindingGeneration) <= 0
    )
      throw Error("admin_binding_required");
    const intent = (
      await this.store.pool.query<{
        group_id: string;
        collection_id: string | null;
      }>(
        `SELECT i.group_id,i.collection_id FROM setup_intents i JOIN groups g ON g.id=i.group_id CROSS JOIN runtime_state rt
       WHERE i.id=$1 AND g.channel_id=$2 AND i.line_actor_id=$3 AND i.expires_at>$4 AND i.group_revision=g.revision
       AND rt.mode='open' AND i.runtime_generation=rt.generation AND NOT g.booking_only AND g.state NOT IN ('deleted','deleting','left')
       AND (i.state='bootstrap' OR (i.state IN ('draft','preview') AND i.account_actor_id=$5 AND i.account_binding_generation=$6 AND i.admin_authorization_revision=$7))`,
        [
          setupId,
          this.store.channelId,
          auth.lineUserId,
          this.store.now(),
          actor,
          auth.bindingGeneration,
          auth.adminAuthorizationRevision,
        ],
      )
    ).rows[0];
    if (!intent) throw Error("setup_expired_or_changed");
    const page = await this.ports.collections(cursor);
    const ids = page.collections.map((folder) => folder.id);
    if (intent.collection_id) ids.push(intent.collection_id);
    const reserved = await this.registration.reservedByOtherGroups(
      intent.group_id,
      ids,
    );
    const collections = page.collections.filter(
      (folder) => !reserved.has(folder.id),
    );
    let selectedCollection = collections.find(
      (folder) => folder.id === intent.collection_id,
    );
    if (
      !selectedCollection &&
      intent.collection_id &&
      !reserved.has(intent.collection_id)
    ) {
      selectedCollection = await this.collectionLabel(intent.collection_id);
    }
    return {
      ...page,
      collections,
      ...(selectedCollection ? { selectedCollection } : {}),
    };
  }
  async subjects(
    actor: string,
    type: "user" | "role",
    query: string,
    page: number,
  ) {
    await this.admin(actor);
    if (!this.ports.subjects) throw Error("management_unavailable");
    return this.ports.subjects(actor, type, query, page);
  }
  async createCollection(actor: string, id: string, name: string) {
    await this.admin(actor);
    if (
      !uuid(id) ||
      typeof name !== "string" ||
      !name.trim() ||
      Buffer.byteLength(name) > 120 ||
      /[\x00-\x1f]/.test(name) ||
      !this.ports.createCollection
    )
      throw Error("invalid_management_request");
    const row = await this.store.transaction(async (c) => {
      const r = (await c.query("SELECT mode FROM runtime_state FOR SHARE"))
        .rows[0];
      if (r?.mode !== "open") throw Error("management_changed");
      await c.query(
        "INSERT INTO collection_creations(id,actor_user_id,name,created_at) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING",
        [id, actor, name.trim(), this.store.now()],
      );
      return (
        await c.query("SELECT * FROM collection_creations WHERE id=$1", [id])
      ).rows[0];
    });
    if (row.actor_user_id !== actor || row.name !== name.trim())
      throw Error("management_changed");
    const result = await this.ports.createCollection(id, row.name, actor);
    if (row.collection_id && row.collection_id !== result.id)
      throw Error("management_changed");
    await this.store.pool.query(
      "UPDATE collection_creations SET collection_id=$2 WHERE id=$1",
      [id, result.id],
    );
    return result;
  }
  async groups(actor: string, cursor = "", limit = 100) {
    return (await this.searchGroups(actor, { cursor }, limit)).groups;
  }
  async searchGroups(actor: string, input: unknown, limit = 100) {
    const auth = await this.admin(actor);
    const parsed = groupSearch.safeParse(input);
    if (
      !parsed.success ||
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > 100
    )
      throw Error("invalid_management_request");
    const { cursor, groupId, collectionId, pendingOnly } = parsed.data;
    const page = await this.store.pool.query(
      `WITH candidates AS (
        SELECT g.id,g.display_name,g.state,g.revision,g.booking_only AS "bookingOnly",g.sharing_enabled,g.collection_id,
          EXISTS (
            SELECT 1 FROM setup_intents i CROSS JOIN runtime_state r
            WHERE i.group_id=g.id AND g.state NOT IN ('deleted','deleting','left') AND r.mode='open'
              AND i.line_actor_id=$6 AND i.group_revision=g.revision AND i.runtime_generation=r.generation AND i.expires_at>$2
              AND (i.state='bootstrap' OR (i.state IN ('draft','preview') AND i.account_actor_id=$7 AND i.account_binding_generation=$8 AND i.admin_authorization_revision=$9))
          ) AS "pendingSetup"
        FROM groups g WHERE channel_id=$1 AND ($3::uuid IS NULL OR g.id>$3)
          AND ($4::uuid IS NULL OR g.id=$4) AND ($5::text IS NULL OR g.collection_id=$5)
      ), page AS (
        SELECT * FROM candidates WHERE NOT $10::boolean OR "pendingSetup" ORDER BY id LIMIT $11
      )
      SELECT page.*,counts.source_count,counts.failed_count FROM page
      CROSS JOIN LATERAL (
        SELECT count(*)::int AS source_count,count(*) FILTER(WHERE s.state='failed')::int AS failed_count
        FROM sources s WHERE s.group_id=page.id AND s.state NOT IN ('revoked','expired') AND s.expires_at>$2
      ) counts ORDER BY page.id`,
      [
        this.store.channelId,
        this.store.now(),
        cursor || null,
        groupId ?? null,
        collectionId ?? null,
        auth.bound && /^U[0-9a-f]{32}$/.test(auth.lineUserId ?? "")
          ? auth.lineUserId
          : null,
        actor,
        auth.bindingGeneration ?? null,
        auth.adminAuthorizationRevision,
        pendingOnly ?? false,
        limit + 1,
      ],
    );
    const groups = page.rows.slice(0, limit),
      hasMore = page.rows.length > limit;
    return {
      groups,
      hasMore,
      ...(hasMore ? { cursor: groups.at(-1)!.id as string } : {}),
    };
  }
  async group(actor: string, id: string) {
    await this.admin(actor);
    if (!uuid(id)) throw Error("invalid_management_request");
    const g = (
      await this.store.pool.query(
        `SELECT g.id,g.display_name,g.state,g.revision,g.booking_only AS "bookingOnly",
          (SELECT count(*)::int FROM sources s WHERE s.group_id=g.id AND s.state NOT IN ('revoked','expired') AND s.expires_at>$3) AS source_count,
          (SELECT count(*)::int FROM sources s WHERE s.group_id=g.id AND s.state='failed' AND s.expires_at>$3) AS failed_count
          FROM groups g WHERE g.channel_id=$1 AND g.id=$2`,
        [this.store.channelId, id, this.store.now()],
      )
    ).rows[0];
    if (!g) throw Error("management_changed");
    return g;
  }
  async startSetup(
    actor: string,
    id: string,
    onStage?: (stage: SetupStage) => void,
  ) {
    onStage?.("account_authority");
    const a = await this.admin(actor);
    if (!a.bound || !/^U[0-9a-f]{32}$/.test(a.lineUserId ?? ""))
      throw Error("admin_binding_required");
    if (!uuid(id)) throw Error("invalid_management_request");
    onStage?.("group_lookup");
    const g = (
      await this.store.pool.query(
        "SELECT line_group_id,state,revision,sharing_enabled,collection_id FROM groups WHERE id=$1 AND channel_id=$2",
        [id, this.store.channelId],
      )
    ).rows[0];
    if (!g || ["deleting", "deleted", "left"].includes(g.state))
      throw Error("management_changed");
    onStage?.("binding_authority");
    const lineAuthority = await this.registration.admin(a.lineUserId!);
    if (
      lineAuthority.actorUserId !== actor ||
      lineAuthority.bindingGeneration !== a.bindingGeneration ||
      lineAuthority.adminAuthorizationRevision !== a.adminAuthorizationRevision
    )
      throw Error("admin_binding_required");
    onStage?.("line_membership");
    if (
      !(await this.registration.ports.member(
        g.line_group_id,
        a.lineUserId!,
        true,
      ))
    )
      throw Error("group_membership_required");
    onStage?.("begin_intent");
    const intent = await this.registration.begin(
      g.line_group_id,
      a.lineUserId!,
      undefined,
      g.revision,
    );
    onStage?.("read_draft");
    const setup = await this.setup(actor, intent);
    // Seed only a new draft; reopening must preserve unsaved-in-group choices.
    if (setup.state === "bootstrap" && g.state !== "pending") {
      onStage?.("seed_draft");
      try {
        return await this.configure(actor, intent, {
          sharing: g.sharing_enabled,
          ...(g.sharing_enabled ? { collectionId: g.collection_id } : {}),
          expectedRevision: setup.revision!,
        });
      } catch (error) {
        if (g.sharing_enabled && error instanceof CollectionUnavailableError)
          return setup;
        throw error;
      }
    }
    return setup;
  }
  async setup(actor: string, id: string) {
    await this.admin(actor);
    if (!uuid(id)) throw Error("setup_expired_or_changed");
    const row = (
      await this.store.pool.query(
        `SELECT i.line_actor_id FROM setup_intents i JOIN groups g ON g.id=i.group_id WHERE i.id=$1 AND g.channel_id=$2`,
        [id, this.store.channelId],
      )
    ).rows[0];
    if (!row) throw Error("setup_expired_or_changed");
    const intent = await this.registration.read(id, row.line_actor_id);
    const a = await this.registration.ports.authority(row.line_actor_id);
    if (!a.bound)
      return {
        id,
        state: "binding_required",
        bookingOnly: intent.booking_only,
        expiresAt: intent.expires_at.toISOString(),
      };
    if (!a.allowed || a.actorUserId !== actor) throw Error("admin_required");
    if (
      intent.account_actor_id &&
      (intent.account_actor_id !== actor ||
        intent.account_binding_generation !== String(a.bindingGeneration) ||
        intent.admin_authorization_revision !==
          String(a.adminAuthorizationRevision))
    )
      throw Error("setup_expired_or_changed");
    return {
      id,
      state: intent.state,
      expiresAt: intent.expires_at.toISOString(),
      revision: Number(intent.revision),
      bookingOnly: intent.booking_only,
      sharing: intent.sharing_enabled,
      collectionId: intent.booking_only ? null : intent.collection_id,
      audience: intent.audience ?? [],
      audienceLabels: await this.registration.audienceLabels(
        actor,
        intent.audience ?? [],
      ),
      maxUserReaders: intent.booking_only ? undefined : maxUserReaders,
      addReaders: Array.isArray(intent.add_reader)
        ? intent.add_reader
        : undefined,
      addReader: Array.isArray(intent.add_reader)
        ? undefined
        : intent.add_reader,
      groupId: intent.group_id,
    };
  }
  async configure(actor: string, id: string, config: SetupRequest) {
    if (
      !Number.isSafeInteger(config.expectedRevision) ||
      config.expectedRevision <= 0
    )
      throw Error("invalid_management_request");
    const context = await this.setup(actor, id);
    if (context.state === "binding_required")
      throw Error("admin_binding_required");
    const row = (
      await this.store.pool.query(
        "SELECT line_actor_id FROM setup_intents WHERE id=$1",
        [id],
      )
    ).rows[0];
    const { expectedRevision, ...options } = config;
    await this.registration.configure(
      id,
      row.line_actor_id,
      options,
      actor,
      expectedRevision,
    );
    return this.setup(actor, id);
  }
  async readers(actor: string, groupId: string) {
    await this.admin(actor);
    if (!uuid(groupId)) throw Error("invalid_management_request");
    const g = (
      await this.store.pool.query(
        "SELECT * FROM groups WHERE id=$1 AND channel_id=$2",
        [groupId, this.store.channelId],
      )
    ).rows[0];
    if (!g?.collection_id || ["deleting", "deleted"].includes(g.state))
      throw Error("management_changed");
    const collection = await this.registration.approval(g.collection_id);
    if (String(collection.bindingGeneration) !== g.binding_generation)
      throw Error("management_changed");
    const readers = await Promise.all(
      (collection.readers ?? []).map(async (reader) => ({
        ...reader,
        label:
          (await this.registration.ports
            .subject?.(actor, reader.type, reader.subjectId)
            .then((subject) => subject.label)
            .catch(() => reader.subjectId)) ?? reader.subjectId,
      })),
    );
    return { group: g, collection: { ...collection, readers } };
  }
  async previewRevoke(
    actor: string,
    groupId: string,
    aclId: string,
    expectedRevision: number,
  ) {
    if (!isAssetId(aclId)) throw Error("invalid_management_request");
    const { collection } = await this.readers(actor, groupId);
    const reader = collection.readers?.find((r) => r.id === aclId);
    if (!reader) throw Error("management_changed");
    return this.preview(actor, groupId, "acl_revoke", expectedRevision, {
      collectionId: collection.id,
      aclId,
      subject: `${reader.type}:${reader.subjectId}`,
      aclRevision: collection.aclRevision,
      binding: collection.bindingGeneration,
      audience: collection.audience.filter(
        (a) => a !== `${reader.type}:${reader.subjectId}`,
      ),
    });
  }
  async preview(
    actor: string,
    groupId: string,
    action: "pause" | "delete" | "acl_revoke",
    expectedRevision: number,
    revoke?: {
      collectionId: string;
      aclId: string;
      subject: string;
      aclRevision: number;
      binding: number;
      audience: string[];
    },
    fence?: InteractionFence,
  ) {
    const a = await this.admin(actor);
    if (
      !uuid(groupId) ||
      !["pause", "delete", "acl_revoke"].includes(action) ||
      (action === "acl_revoke" && !revoke) ||
      !Number.isSafeInteger(expectedRevision) ||
      expectedRevision <= 0
    )
      throw Error("invalid_management_request");
    const token = randomBytes(32).toString("base64url");
    return this.store.transaction(async (c) => {
      const runtime = (await c.query("SELECT * FROM runtime_state FOR SHARE"))
        .rows[0];
      const g = (
        await c.query(
          "SELECT * FROM groups WHERE id=$1 AND channel_id=$2 FOR UPDATE",
          [groupId, this.store.channelId],
        )
      ).rows[0];
      if (
        runtime?.mode !== "open" ||
        !g ||
        g.revision !== String(expectedRevision) ||
        ["deleting", "deleted"].includes(g.state)
      )
        throw Error("management_changed");
      await this.store.requireInteraction(c, fence);
      if (
        revoke &&
        (g.collection_id !== revoke.collectionId ||
          g.binding_generation !== String(revoke.binding))
      )
        throw Error("management_changed");
      const op = (
        await c.query(
          `INSERT INTO management_operations(group_id,actor_user_id,admin_authorization_revision,account_binding_generation,runtime_generation,group_revision,action,confirmation_hash,expires_at)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id,expires_at`,
          [
            g.id,
            actor,
            a.adminAuthorizationRevision,
            a.bindingGeneration ?? null,
            runtime.generation,
            g.revision,
            action,
            digest(token),
            new Date(this.store.now().getTime() + 5 * 60_000),
          ],
        )
      ).rows[0];
      if (revoke)
        await c.query(
          "UPDATE management_operations SET collection_id=$2,acl_id=$3,acl_revision=$4,binding_generation=$5,previous_sharing=$6,audience=$7 WHERE id=$1",
          [
            op.id,
            revoke.collectionId,
            revoke.aclId,
            revoke.aclRevision,
            revoke.binding,
            g.sharing_enabled,
            JSON.stringify(revoke.audience),
          ],
        );
      return {
        id: op.id as string,
        token,
        expiresAt: (op.expires_at as Date).toISOString(),
        action,
        groupId,
        revision: expectedRevision,
        text:
          `${g.display_name}：` +
          (action === "acl_revoke"
            ? `撤銷讀者 ${revoke?.subject} 後立即失去資料集存取權；處理結果未確認前暫停全部分享。已匯出的副本無法收回。`
            : action === "pause"
              ? "暫停後立即停止收錄與讀取；90 天期限照算，恢復須回原群組確認，不回補。"
              : "刪除後立即停止收錄與讀取，清除群組資料與同步項目；無法復原。"),
      };
    });
  }
  async confirm(
    actor: string,
    id: string,
    token: string,
    fence?: InteractionFence,
  ) {
    const a = await this.admin(actor);
    if (!uuid(id) || !/^[A-Za-z0-9_-]{43}$/.test(token))
      throw Error("invalid_management_request");
    const original = (
      await this.store.pool.query(
        "SELECT group_id FROM management_operations WHERE id=$1 AND actor_user_id=$2",
        [id, actor],
      )
    ).rows[0];
    if (!original) throw Error("management_changed");
    const mutation = await this.store.transaction(async (c) => {
      const runtime = (await c.query("SELECT * FROM runtime_state FOR SHARE"))
        .rows[0];
      const g = (
        await c.query(
          "SELECT * FROM groups WHERE id=$1 AND channel_id=$2 FOR UPDATE",
          [original.group_id, this.store.channelId],
        )
      ).rows[0];
      const p = (
        await c.query(
          "SELECT * FROM management_operations WHERE id=$1 FOR UPDATE",
          [id],
        )
      ).rows[0];
      if (
        !g ||
        runtime?.mode !== "open" ||
        p.runtime_generation !== runtime.generation ||
        p.actor_user_id !== actor ||
        p.confirmation_hash !== digest(token) ||
        p.admin_authorization_revision !==
          String(a.adminAuthorizationRevision) ||
        (p.account_binding_generation ?? null) !==
          (a.bindingGeneration ? String(a.bindingGeneration) : null)
      )
        throw Error("management_changed");
      await this.store.requireInteraction(c, fence);
      if (p.state === "completed") return;
      if (p.action === "acl_revoke" && p.state === "applying") {
        if (
          g.revision !== String(BigInt(p.group_revision) + 1n) ||
          g.collection_id !== p.collection_id ||
          g.sharing_enabled ||
          g.binding_generation !== p.binding_generation
        )
          throw Error("management_changed");
        return p;
      }
      if (p.expires_at <= this.store.now() || p.group_revision !== g.revision)
        throw Error("management_changed");
      if (p.action === "acl_revoke") {
        if (
          !this.ports.revokeReader ||
          g.collection_id !== p.collection_id ||
          g.binding_generation !== p.binding_generation
        )
          throw Error("management_changed");
        await c.query(
          "UPDATE groups SET sharing_enabled=false,revision=revision+1 WHERE id=$1",
          [g.id],
        );
        // Stop the current publication lease before changing its ACL snapshot.
        await c.query(
          "UPDATE jobs SET state='held',fence=fence+1,lease_until=NULL,attempts=GREATEST(0,attempts-CASE WHEN jobs.state='leased' THEN 1 ELSE 0 END) FROM sources s WHERE jobs.source_id=s.id AND s.group_id=$1 AND jobs.kind='publish' AND jobs.state IN ('queued','retry_wait','leased')",
          [g.id],
        );
        await c.query(
          "UPDATE management_operations SET state='applying' WHERE id=$1",
          [id],
        );
        await c.query(
          "INSERT INTO audit_outbox(action,actor_user_id,target_id,target_revision,occurred_at) VALUES('line.group.acl_revoke_requested',$1,$2,$3,$4)",
          [actor, g.id, String(BigInt(g.revision) + 1n), this.store.now()],
        );
        return p;
      }
      await c.query(
        "UPDATE groups SET state=$2,revision=revision+1 WHERE id=$1",
        [g.id, p.action === "pause" ? "paused" : "deleting"],
      );
      await c.query(
        "UPDATE deliveries SET state='cancelled',token_ciphertext=NULL,body=NULL,actions=NULL WHERE group_id=$1 AND state='pending'",
        [g.id],
      );
      if (p.action === "pause")
        await c.query(
          "UPDATE jobs SET state='held',fence=fence+1 FROM sources s WHERE jobs.source_id=s.id AND s.group_id=$1 AND jobs.kind NOT IN ('cleanup','unpublish') AND jobs.state IN ('queued','retry_wait','leased')",
          [g.id],
        );
      await c.query(
        "UPDATE management_operations SET state='completed' WHERE id=$1",
        [id],
      );
      await c.query(
        "INSERT INTO audit_outbox(action,actor_user_id,target_id,target_revision,occurred_at) VALUES($1,$2,$3,$4,$5)",
        [
          `line.group.${p.action}`,
          actor,
          g.id,
          String(BigInt(g.revision) + 1n),
          this.store.now(),
        ],
      );
    });
    if (!mutation) return;
    await this.ports.revokeReader!(
      mutation.collection_id,
      mutation.acl_id,
      Number(mutation.acl_revision),
      digest(`${id}:revoke`),
      actor,
    );
    const collection = await this.registration.approval(mutation.collection_id);
    const fresh = await this.admin(actor);
    if (
      String(fresh.adminAuthorizationRevision) !==
        mutation.admin_authorization_revision ||
      (fresh.bindingGeneration ? String(fresh.bindingGeneration) : null) !==
        mutation.account_binding_generation ||
      collection.aclRevision !== Number(mutation.acl_revision) + 1 ||
      String(collection.bindingGeneration) !== mutation.binding_generation ||
      JSON.stringify(collection.audience) !==
        JSON.stringify([...mutation.audience].sort())
    )
      throw Error("management_changed");
    await this.store.transaction(async (c) => {
      const runtime = (await c.query("SELECT * FROM runtime_state FOR SHARE"))
        .rows[0];
      const g = (
        await c.query("SELECT * FROM groups WHERE id=$1 FOR UPDATE", [
          mutation.group_id,
        ])
      ).rows[0];
      const p = (
        await c.query(
          "SELECT * FROM management_operations WHERE id=$1 FOR UPDATE",
          [id],
        )
      ).rows[0];
      await this.store.requireInteraction(c, fence);
      if (p.state === "completed") return;
      if (
        runtime?.mode !== "open" ||
        runtime.generation !== mutation.runtime_generation ||
        p.state !== "applying" ||
        g.revision !== String(BigInt(mutation.group_revision) + 1n) ||
        g.collection_id !== mutation.collection_id ||
        g.binding_generation !== mutation.binding_generation ||
        g.sharing_enabled
      )
        throw Error("management_changed");
      await c.query(
        "UPDATE groups SET sharing_enabled=$2,acl_revision=$3,revision=revision+1 WHERE id=$1",
        [g.id, mutation.previous_sharing, collection.aclRevision],
      );
      await c.query(
        "UPDATE publications SET acl_revision=$3 WHERE source_id IN (SELECT id FROM sources WHERE group_id=$1 AND expires_at>$4 AND state NOT IN ('revoked','expired')) AND collection_id=$2 AND binding_generation=$5 AND state<>'revoked'",
        [
          g.id,
          collection.id,
          collection.aclRevision,
          this.store.now(),
          collection.bindingGeneration,
        ],
      );
      await c.query(
        "UPDATE sources SET publication_acl_revision=$3 WHERE group_id=$1 AND publication_collection_id=$2 AND publication_binding_generation=$4 AND expires_at>$5 AND state NOT IN ('revoked','expired')",
        [
          g.id,
          collection.id,
          collection.aclRevision,
          collection.bindingGeneration,
          this.store.now(),
        ],
      );
      if (mutation.previous_sharing) {
        await c.query(
          "UPDATE jobs SET state='queued',available_at=$2,lease_until=NULL FROM sources s WHERE jobs.source_id=s.id AND s.group_id=$1 AND jobs.kind='publish' AND jobs.state='held' AND jobs.runtime_generation=$3 AND s.expires_at>$2 AND s.state NOT IN ('revoked','expired','failed') AND s.publication_collection_id=$4 AND s.publication_binding_generation=$5",
          [
            g.id,
            this.store.now(),
            runtime.generation,
            collection.id,
            collection.bindingGeneration,
          ],
        );
        await c.query(
          "INSERT INTO job_wakes(job_id,created_at) SELECT j.id,$2 FROM jobs j JOIN sources s ON s.id=j.source_id WHERE s.group_id=$1 AND j.kind='publish' AND j.state='queued' ON CONFLICT(job_id) DO UPDATE SET delivered_at=NULL",
          [g.id, this.store.now()],
        );
      }
      await c.query(
        "UPDATE management_operations SET state='completed' WHERE id=$1",
        [id],
      );
      await c.query(
        "INSERT INTO audit_outbox(action,actor_user_id,target_id,target_revision,occurred_at) VALUES('line.group.acl_revoke',$1,$2,$3,$4)",
        [actor, g.id, String(BigInt(g.revision) + 1n), this.store.now()],
      );
    });
  }
}
