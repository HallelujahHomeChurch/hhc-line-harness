import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { database, databaseEnabled } from "./database.ts";
import { Store } from "../src/persistence/store.ts";
import { Maintenance } from "../src/domain/maintenance.ts";
import { LegacyHandoff } from "../src/domain/legacy.ts";
import { Recovery } from "../src/domain/recovery.ts";
import { RetainedAccess } from "../src/domain/retained-access.ts";
const proof = "a".repeat(64);
const otherProof = "b".repeat(64);
const evidence = {
  consumerAcceptance: proof,
  intentsCancelled: proof,
  externalEffectsReconciled: proof,
  compatibleRollback: proof,
};
async function fixture(t: Parameters<typeof database>[0]) {
  const pool = await database(t),
    now = new Date();
  const store = new Store(pool, undefined, "channel", () => now);
  const other = new Store(pool, undefined, "other-channel", () => now);
  const maintenance = new Maintenance(store);
  const session = randomUUID();
  const entry = {
    id: randomUUID(),
    channelId: store.channelId,
    profile: "helper",
    groupId: "C" + "1".repeat(32),
    messageId: "legacy-message",
    sourceKey: "line:helper:legacy-message",
    assetId: randomUUID(),
    collectionId: randomUUID(),
    itemId: randomUUID(),
    publishedAt: new Date(now.getTime() - 86400000).toISOString(),
    expiresAt: new Date(now.getTime() + 86400000).toISOString(),
    policyVersion: "legacy-v1",
    revoked: false,
    cleanupOwner: "asset-lifecycle-owner",
    ownerAcceptance: proof,
    publications: [{ kind: "graph", handle: null, outcome: "unknown" }],
  };
  const handoff = new LegacyHandoff(store);
  const open = () => pool.query("UPDATE runtime_state SET mode='open'");
  return {
    pool,
    now,
    store,
    other,
    maintenance,
    session,
    entry,
    handoff,
    open,
  };
}

test(
  "maintenance is a same-generation CAS and can abort before import, never open a fresh or recovery-closed runtime",
  { skip: !databaseEnabled },
  async (t) => {
    const f = await fixture(t);
    const { maintenance: m, session } = f;
    await assert.rejects(m.begin("1", "0", session, proof));
    await assert.rejects(m.resume("1", "0", session, null, proof));
    await f.open();
    const competing = randomUUID();
    const requests = [session, competing];
    const attempts = await Promise.allSettled(
      requests.map((id) => m.begin("1", "0", id, proof)),
    );
    assert.equal(attempts.filter((r) => r.status === "fulfilled").length, 1);
    const winner =
      requests[attempts.findIndex((r) => r.status === "fulfilled")]!;
    assert.deepEqual(await m.status(), {
      mode: "closed",
      generation: "1",
      revision: "1",
      maintenanceActive: true,
      sessionId: winner,
      handoff: null,
      lastReceipt: null,
    });
    await m.begin("1", "0", winner, proof); // lost begin response
    await assert.rejects(m.begin("1", "0", winner, otherProof));
    await assert.rejects(m.resume("1", "0", winner, null, proof));
    await assert.rejects(m.resume("2", "1", winner, null, proof));
    await assert.rejects(
      new Maintenance(f.other).resume("1", "1", winner, null, proof),
    );
    await assert.rejects(f.pool.query("UPDATE runtime_state SET generation=2"));
    await m.resume("1", "1", winner, null, proof);
    assert.deepEqual(await m.status(), {
      mode: "open",
      generation: "1",
      revision: "2",
      maintenanceActive: false,
      sessionId: null,
      handoff: null,
      lastReceipt: {
        sessionId: winner,
        generation: "1",
        revision: "2",
        manifestDigest: null,
        beginEvidence: proof,
        resumeEvidence: proof,
      },
    });
    await assert.rejects(m.begin("1", "0", winner, proof));
    await m.resume("1", "1", winner, null, proof); // lost resume response
    await assert.rejects(m.resume("1", "1", winner, null, otherProof));
    await new Recovery(f.store, proof).quiesce();
    await assert.rejects(m.begin("1", "2", randomUUID(), proof));
    await assert.rejects(m.resume("1", "2", winner, null, proof));
  },
);

test(
  "maintenance requires the selected session and exact activated handoff; partial work resumes without reviving denials or booking intake",
  { skip: !databaseEnabled },
  async (t) => {
    const f = await fixture(t);
    const { maintenance: m, session, entry, handoff } = f;
    await f.open();
    const group = "C" + "2".repeat(32);
    await f.pool.query(
      "INSERT INTO groups(channel_id,line_group_id,state,active_from,booking_only) VALUES($1,$2,'active',$3,true)",
      [f.store.channelId, group, new Date(f.now.getTime() - 60_000)],
    );
    const before = (
      await f.pool.query("SELECT id,revision,state,booking_only FROM groups")
    ).rows;
    await m.begin("1", "0", session, proof);
    const booking = {
      id: "book",
      type: "message" as const,
      scope: "group" as const,
      scopeId: group,
      publishedAt: f.now,
      actorId: "U" + "2".repeat(32),
      message: {
        id: "booking",
        type: "text" as const,
        text: "@小哈 預約",
        mentionsBot: true,
      },
    };
    await assert.rejects(f.store.ingest(booking), /intake_closed/);
    const manifest = {
      version: 1,
      channelId: f.store.channelId,
      entries: [entry],
    };
    await assert.rejects(handoff.import(manifest));
    await assert.rejects(
      new LegacyHandoff(f.other).import(
        { version: 1, channelId: f.other.channelId, entries: [] },
        session,
        "1",
      ),
    );
    await assert.rejects(handoff.import(manifest, session, "0"));
    const digest = await handoff.import(manifest, session, "1");
    assert.equal(await handoff.import(manifest, session, "1"), digest);
    await assert.rejects(m.resume("1", "1", session, null, proof));
    await assert.rejects(m.resume("1", "1", session, digest, proof));
    await assert.rejects(handoff.freeze(digest, proof));
    await handoff.freeze(digest, proof, session, "1");
    await handoff.freeze(digest, proof, session, "1"); // lost freeze response
    await assert.rejects(handoff.freeze(digest, otherProof, session, "1"));
    await assert.rejects(m.resume("1", "1", session, digest, proof));
    await assert.rejects(handoff.activate(digest, evidence, session, "1"));
    await f.store.ingest({
      id: "unsend",
      type: "unsend",
      scope: "group",
      scopeId: entry.groupId,
      publishedAt: f.now,
      unsentMessageId: entry.messageId,
    });
    await handoff.reconcile(entry.id, 0, {
      outcome: "absent",
      handle: null,
      evidence: proof,
    });
    await handoff.activate(digest, evidence, session, "1");
    await handoff.activate(digest, evidence, session, "1"); // lost activate response
    await assert.rejects(
      handoff.activate(
        digest,
        { ...evidence, consumerAcceptance: otherProof },
        session,
        "1",
      ),
    );
    const request = {
      version: 1,
      generation: "1",
      manifestDigest: digest,
      requests: [
        {
          id: entry.id,
          mode: "content",
          sourceId: entry.id,
          assetId: entry.assetId,
          collectionId: entry.collectionId,
          itemId: entry.itemId,
          publishedAt: entry.publishedAt,
          expiresAt: entry.expiresAt,
        },
      ],
    };
    const access = new RetainedAccess(f.store);
    const denied = await access.checkBatch(request);
    assert.equal(denied.decisions[0]!.state, "revoked");
    await assert.rejects(m.resume("1", "1", session, otherProof, proof));
    assert.equal((await m.status()).mode, "closed");
    await m.resume("1", "1", session, digest, proof);
    assert.deepEqual(await access.checkBatch(request), denied);
    assert.deepEqual(
      (await f.pool.query("SELECT id,revision,state,booking_only FROM groups"))
        .rows,
      before,
    );
    await f.store.ingest(booking);
    assert.equal(
      (await f.pool.query("SELECT count(*) FROM sources")).rows[0].count,
      "0",
    );
    assert.equal((await handoff.pending())[0].state, "revoked");
    await assert.rejects(handoff.activate(digest, evidence, session, "1"));
  },
);

test(
  "recovery quiesce or invalid restore invalidates a maintenance session and cannot use it to open",
  { skip: !databaseEnabled },
  async (t) => {
    for (const attempt of ["quiesce", "invalid-restore"] as const) {
      await t.test(attempt, async (t) => {
        const f = await fixture(t);
        await f.open();
        await f.maintenance.begin("1", "0", f.session, proof);
        const recovery = new Recovery(f.store, proof);
        if (attempt === "quiesce") await recovery.quiesce();
        else
          await assert.rejects(
            recovery.restore(
              { payload: "{}", signature: "0".repeat(64) },
              f.now,
              "2",
            ),
          );
        assert.equal((await f.maintenance.status()).mode, "closed");
        assert.equal((await f.maintenance.status()).maintenanceActive, false);
        await assert.rejects(
          f.maintenance.resume("1", "1", f.session, null, proof),
        );
      });
    }
  },
);

test(
  "operator CLI requires exact session scope and explicit acknowledgements",
  { skip: !databaseEnabled },
  async (t) => {
    const f = await fixture(t);
    await f.open();
    const { execFile } = await import("node:child_process");
    const { promisify } = await import("node:util");
    const databaseUrl = new URL(process.env.TEST_DATABASE_URL!);
    databaseUrl.searchParams.set("options", f.pool.options.options!);
    const cli = async (...args: string[]) => {
      const { stdout } = await promisify(execFile)(
        process.execPath,
        ["--experimental-strip-types", "src/tools/legacy.ts", ...args],
        {
          env: {
            ...process.env,
            DATABASE_URL: databaseUrl.toString(),
            LINE_CHANNEL_ID: f.store.channelId,
          },
        },
      );
      return JSON.parse(stdout);
    };
    assert.equal((await cli("maintenance-status")).mode, "open");
    await assert.rejects(
      cli("maintenance-begin", "1", "0", f.session, proof, "wrong"),
    );
    assert.equal((await cli("maintenance-status")).mode, "open");
    assert.equal(
      (
        await cli(
          "maintenance-begin",
          "1",
          "0",
          f.session,
          proof,
          "reviewed-maintenance-window",
        )
      ).mode,
      "closed",
    );
    assert.equal(
      (
        await cli(
          "maintenance-resume",
          "1",
          "1",
          f.session,
          "none",
          proof,
          "reviewed-writers-fenced-and-policy",
        )
      ).mode,
      "open",
    );
  },
);

test(
  "recovery closure wins over concurrent routine begin, and a restored generation cannot reuse an old session",
  { skip: !databaseEnabled },
  async (t) => {
    const f = await fixture(t);
    await f.open();
    const recovery = new Recovery(f.store, proof);
    const closures = await Promise.allSettled([
      f.maintenance.begin("1", "0", f.session, proof),
      recovery.quiesce(),
    ]);
    assert.equal(closures[1]?.status, "fulfilled");
    assert.equal((await f.maintenance.status()).mode, "closed");
    assert.equal((await f.maintenance.status()).maintenanceActive, false);
    await assert.rejects(
      f.maintenance.resume("1", "1", f.session, null, proof),
    );
    const journal = await recovery.exportJournal();
    await recovery.restore(journal, f.now, "2");
    const status = await f.maintenance.status();
    assert.equal(status.generation, "2");
    assert.equal(status.maintenanceActive, false);
    await assert.rejects(
      f.maintenance.resume("1", status.revision, f.session, null, proof),
    );
    await assert.rejects(
      f.maintenance.resume("2", status.revision, f.session, null, proof),
    );
    await assert.rejects(
      f.maintenance.begin("2", status.revision, randomUUID(), proof),
    );
  },
);

test(
  "the global handoff trigger rejects reopening for a different prepared channel and preserves the session",
  { skip: !databaseEnabled },
  async (t) => {
    const f = await fixture(t);
    await f.open();
    await f.maintenance.begin("1", "0", f.session, proof);
    // Simulate an older operator inserting a conflicting prepared handoff outside the new CLI.
    await f.pool.query(
      "INSERT INTO legacy_handoffs(channel_id,manifest_digest,generation) VALUES($1,$2,1)",
      [f.other.channelId, proof],
    );
    await assert.rejects(
      f.maintenance.resume("1", "1", f.session, null, proof),
      /legacy handoff incomplete/,
    );
    const status = await f.maintenance.status();
    assert.equal(status.mode, "closed");
    assert.equal(status.sessionId, f.session);
    assert.equal(status.revision, "1");
    assert.equal(status.lastReceipt, null);
  },
);

test(
  "operator session UUIDs round-trip canonically through PostgreSQL and all handoff phases",
  { skip: !databaseEnabled },
  async (t) => {
    const f = await fixture(t);
    await f.open();
    const id = f.session.toUpperCase();
    await f.maintenance.begin("1", "0", id, proof);
    await f.maintenance.begin("1", "0", id, proof);
    const digest = await f.handoff.import(
      { version: 1, channelId: f.store.channelId, entries: [] },
      id,
      "1",
    );
    await f.handoff.freeze(digest, proof, id, "1");
    await f.handoff.activate(digest, evidence, id, "1");
    const receipt = await f.maintenance.resume("1", "1", id, digest, proof);
    assert.equal(receipt.sessionId, f.session);
    assert.deepEqual(
      await f.maintenance.resume("1", "1", id, digest, proof),
      receipt,
    );
  },
);

test(
  "explicit restore CLI supersedes an active maintenance session even if journal file IO fails",
  { skip: !databaseEnabled },
  async (t) => {
    const f = await fixture(t);
    await f.open();
    await f.maintenance.begin("1", "0", f.session, proof);
    const { mkdtemp, rm, writeFile } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = await mkdtemp(join(tmpdir(), "harness-maintenance-cli-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const path = join(dir, "malformed.json");
    await writeFile(path, "{");
    const { execFile } = await import("node:child_process");
    const { promisify } = await import("node:util");
    const url = new URL(process.env.TEST_DATABASE_URL!);
    url.searchParams.set("options", f.pool.options.options!);
    await assert.rejects(
      promisify(execFile)(
        process.execPath,
        [
          "--experimental-strip-types",
          "src/tools/recovery.ts",
          "restore",
          path,
          "2",
          f.now.toISOString(),
          "reviewed-current-journal",
        ],
        {
          env: {
            ...process.env,
            DATABASE_URL: url.toString(),
            LINE_CHANNEL_ID: f.store.channelId,
            RESTORE_JOURNAL_KEY: proof,
          },
        },
      ),
    );
    assert.equal((await f.maintenance.status()).maintenanceActive, false);
    await assert.rejects(
      f.maintenance.resume("1", "1", f.session, null, proof),
    );
  },
);

test(
  "recovery quiesce racing an exact reopen wins or closes afterward; replay cannot reopen",
  { skip: !databaseEnabled },
  async (t) => {
    const f = await fixture(t);
    await f.open();
    await f.maintenance.begin("1", "0", f.session, proof);
    const recovery = new Recovery(f.store, proof);
    const ops = await Promise.allSettled([
      f.maintenance.resume("1", "1", f.session, null, proof),
      recovery.quiesce(),
    ]);
    assert.equal(ops[1]?.status, "fulfilled");
    assert.equal((await f.maintenance.status()).mode, "closed");
    assert.equal((await f.maintenance.status()).maintenanceActive, false);
    await assert.rejects(
      f.maintenance.resume("1", "1", f.session, null, proof),
    );
  },
);
