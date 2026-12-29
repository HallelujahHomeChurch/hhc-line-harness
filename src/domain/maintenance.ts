import { z } from "zod";
import type { PoolClient } from "pg";
import type { Store } from "../persistence/store.ts";

const generationNumber = z.string().regex(/^[1-9][0-9]{0,18}$/);
const revisionNumber = z.string().regex(/^(0|[1-9][0-9]{0,18})$/);
const sessionUuid = z.uuid();
const proof = z.string().regex(/^[0-9a-f]{64}$/);
const channel = z
  .string()
  .min(1)
  .max(512)
  .regex(/^[^\x00-\x1f\x7f]+$/);

interface MaintenanceFields {
  generation: string;
  maintenance_id?: string | null;
  maintenance_channel?: string | null;
  maintenance_generation?: string | null;
  maintenance_revision?: string;
}

// Existing initial-closed and recovery handoffs still work without a maintenance session.
export function requireMaintenanceSession(
  runtime: MaintenanceFields,
  channelId: string,
  sessionId?: string,
  revision?: string,
) {
  if (
    !runtime.maintenance_id &&
    sessionId === undefined &&
    revision === undefined
  )
    return;
  if (
    !runtime.maintenance_id ||
    runtime.maintenance_id !== sessionId?.toLowerCase() ||
    runtime.maintenance_revision !== revision ||
    runtime.maintenance_channel !== channelId ||
    runtime.maintenance_generation !== runtime.generation
  )
    throw Error("maintenance_changed");
}

interface MaintenanceReceipt {
  sessionId: string;
  channelId: string;
  generation: string;
  revision: string;
  manifestDigest: string | null;
  beginEvidence: string;
  resumeEvidence: string;
}

function publicReceipt(receipt: MaintenanceReceipt) {
  const {
    sessionId,
    generation,
    revision,
    manifestDigest,
    beginEvidence,
    resumeEvidence,
  } = receipt;
  return {
    mode: "open" as const,
    sessionId,
    generation,
    revision,
    manifestDigest,
    beginEvidence,
    resumeEvidence,
  };
}

interface RuntimeRow extends MaintenanceFields {
  mode: string;
  maintenance_revision: string;
  maintenance_evidence: string | null;
  maintenance_receipt: MaintenanceReceipt | null;
}

async function noUnadmittedRecovery(c: PoolClient, generation: string) {
  const result = await c.query(
    "SELECT 1 FROM recovery_records WHERE generation=$1 AND (reconciled_at IS NULL OR admitted_at IS NULL)",
    [generation],
  );
  if (result.rowCount) throw Error("maintenance_recovery_pending");
}

export class Maintenance {
  readonly store: Store;
  constructor(store: Store) {
    this.store = store;
  }

  async status() {
    channel.parse(this.store.channelId);
    const row = (
      await this.store.pool.query(
        `SELECT r.mode,r.generation::text AS generation,r.maintenance_revision::text AS revision,
          r.maintenance_id IS NOT NULL AS "maintenanceActive",
          CASE WHEN r.maintenance_channel=$1 THEN r.maintenance_id::text END AS "sessionId",
          CASE WHEN r.maintenance_receipt->>'channelId'=$1 AND r.maintenance_receipt->>'generation'=r.generation::text THEN jsonb_build_object('sessionId',r.maintenance_receipt->>'sessionId','generation',r.maintenance_receipt->>'generation','revision',r.maintenance_receipt->>'revision','manifestDigest',r.maintenance_receipt->>'manifestDigest','beginEvidence',r.maintenance_receipt->>'beginEvidence','resumeEvidence',r.maintenance_receipt->>'resumeEvidence') END AS "lastReceipt",
          CASE WHEN h.channel_id IS NOT NULL THEN jsonb_build_object('state',h.state,'generation',h.generation::text,'manifestDigest',h.manifest_digest) END AS handoff
         FROM runtime_state r LEFT JOIN legacy_handoffs h ON h.channel_id=$1`,
        [this.store.channelId],
      )
    ).rows[0];
    if (!row) throw Error("maintenance_changed");
    return row;
  }

  async begin(
    generation: string,
    revision: string,
    sessionId: string,
    evidence: string,
  ) {
    generationNumber.parse(generation);
    revisionNumber.parse(revision);
    sessionId = sessionUuid.parse(sessionId).toLowerCase();
    proof.parse(evidence);
    channel.parse(this.store.channelId);
    const nextRevision = (BigInt(revision) + 1n).toString();
    const receipt = {
      mode: "closed" as const,
      generation,
      revision: nextRevision,
      sessionId,
      beginEvidence: evidence,
    };
    return this.store.transaction(async (c) => {
      const r = (
        await c.query<RuntimeRow>("SELECT * FROM runtime_state FOR UPDATE")
      ).rows[0];
      if (!r || r.generation !== generation) throw Error("maintenance_changed");
      await noUnadmittedRecovery(c, generation);
      if (r.mode === "closed" && r.maintenance_id) {
        requireMaintenanceSession(
          r,
          this.store.channelId,
          sessionId,
          nextRevision,
        );
        if (r.maintenance_evidence === evidence) return receipt;
      }
      if (
        r.mode !== "open" ||
        r.maintenance_id ||
        r.maintenance_revision !== revision
      )
        throw Error("maintenance_changed");
      await c.query(
        `UPDATE runtime_state SET mode='closed',maintenance_revision=maintenance_revision+1,
          maintenance_id=$1,maintenance_channel=$2,maintenance_generation=generation,maintenance_evidence=$3`,
        [sessionId, this.store.channelId, evidence],
      );
      return receipt;
    });
  }

  async resume(
    generation: string,
    revision: string,
    sessionId: string,
    expectedManifest: string | null,
    evidence: string,
  ) {
    generationNumber.parse(generation);
    revisionNumber.parse(revision);
    sessionId = sessionUuid.parse(sessionId).toLowerCase();
    proof.nullable().parse(expectedManifest);
    proof.parse(evidence);
    channel.parse(this.store.channelId);
    return this.store.transaction(async (c) => {
      const r = (
        await c.query<RuntimeRow>("SELECT * FROM runtime_state FOR UPDATE")
      ).rows[0];
      if (!r || r.generation !== generation) throw Error("maintenance_changed");
      const receipt = r.maintenance_receipt;
      const nextRevision = (BigInt(revision) + 1n).toString();
      // A committed reopen can be confirmed after loss of the response, without opening again.
      if (
        r.mode === "open" &&
        !r.maintenance_id &&
        r.maintenance_revision === nextRevision &&
        receipt?.sessionId === sessionId &&
        receipt.channelId === this.store.channelId &&
        receipt.generation === generation &&
        receipt.revision === nextRevision &&
        receipt.manifestDigest === expectedManifest &&
        receipt.resumeEvidence === evidence
      )
        return publicReceipt(receipt);
      if (
        r.mode !== "closed" ||
        r.maintenance_revision !== revision ||
        !r.maintenance_evidence
      )
        throw Error("maintenance_changed");
      requireMaintenanceSession(r, this.store.channelId, sessionId, revision);
      await noUnadmittedRecovery(c, generation);
      const handoff = (
        await c.query(
          "SELECT state,manifest_digest,generation FROM legacy_handoffs WHERE channel_id=$1 FOR UPDATE",
          [this.store.channelId],
        )
      ).rows[0];
      if (
        expectedManifest === null
          ? Boolean(handoff)
          : !handoff ||
            handoff.state !== "active" ||
            handoff.generation !== generation ||
            handoff.manifest_digest !== expectedManifest
      )
        throw Error("maintenance_handoff_changed");
      const completed: MaintenanceReceipt = {
        sessionId,
        channelId: this.store.channelId,
        generation,
        revision: nextRevision,
        manifestDigest: expectedManifest,
        beginEvidence: r.maintenance_evidence,
        resumeEvidence: evidence,
      };
      // Migration 026 also fences every other channel; this update cannot open an incomplete handoff.
      await c.query(
        `UPDATE runtime_state SET mode='open',maintenance_revision=maintenance_revision+1,
          maintenance_id=NULL,maintenance_channel=NULL,maintenance_generation=NULL,maintenance_evidence=NULL,maintenance_receipt=$1`,
        [completed],
      );
      return publicReceipt(completed);
    });
  }
}
