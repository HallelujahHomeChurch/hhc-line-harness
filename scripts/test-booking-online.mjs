// Runs against the builds of the actual serving commit and the release candidate.
import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import pg from "pg";

const base = resolve(process.argv[2]);
assert.equal(
  execFileSync("git", ["-C", base, "rev-parse", "HEAD"], {
    encoding: "utf8",
  }).trim(),
  "458497fd90144908637cd84e14649db5c9d70460",
);
const serving = resolve(process.argv[3]);
assert.equal(
  execFileSync("git", ["-C", serving, "rev-parse", "HEAD"], {
    encoding: "utf8",
  }).trim(),
  "e0efc00d00b2d7c515750ad4326b954c8eec5069",
);
const deployed = resolve(process.argv[4]);
assert.equal(
  execFileSync("git", ["-C", deployed, "rev-parse", "HEAD"], {
    encoding: "utf8",
  }).trim(),
  "dd25e2eccf3239268267fd99dcb3dec18447bbbd",
);
const current = resolve(process.argv[5]);
assert.equal(
  execFileSync("git", ["-C", current, "rev-parse", "HEAD"], {
    encoding: "utf8",
  }).trim(),
  "42ce341fd5d422db1ef7ee2d0ce02bb5ba0e1e86",
);
const pre035 = resolve(process.argv[6]);
assert.equal(
  execFileSync("git", ["-C", pre035, "rev-parse", "HEAD"], {
    encoding: "utf8",
  }).trim(),
  "02182e5faa2385971011cc2ad3b3f19047fce2e0",
);
const live = resolve(process.argv[7]);
assert.equal(
  execFileSync("git", ["-C", live, "rev-parse", "HEAD"], {
    encoding: "utf8",
  }).trim(),
  "c148e676583676d8ea73082ed673ff047956a272",
);
const url = new URL(process.env.TEST_DATABASE_URL);
assert.ok(
  ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) &&
    url.pathname.endsWith("_test"),
);
const admin = new pg.Pool({ connectionString: url.toString(), max: 1 });
const schema = "test_" + randomUUID().replaceAll("-", "");
await admin.query("CREATE SCHEMA " + schema);
const pool = new pg.Pool({
  connectionString: url.toString(),
  max: 8,
  options: "-c search_path=" + schema + ",public",
});
const group = "C" + "a".repeat(32),
  bot = "U" + "b".repeat(32);
const now = Date.now(),
  secret = "synthetic-compatibility-secret";
const endpoints = [];
async function endpoint(directory) {
  const { createServer } = await import(
    resolve(directory, "dist/src/bootstrap/server.js")
  );
  const { Store } = await import(
    resolve(directory, "dist/src/persistence/store.js")
  );
  const store = new Store(pool, undefined, bot, () => new Date(now));
  const server = createServer({
    channelSecret: secret,
    checkDatabase: async () => {},
    intake: { botId: bot, ingest: (event) => store.ingest(event) },
  });
  const address = await server.listen({ host: "127.0.0.1", port: 0 });
  endpoints.push(server);
  return async (id) => {
    const body = JSON.stringify({
      destination: bot,
      events: [
        {
          type: "message",
          timestamp: now,
          webhookEventId: "event-" + id,
          source: {
            type: "group",
            groupId: group,
            userId: "U" + "c".repeat(32),
          },
          message: {
            id: "message-" + id,
            type: "file",
            fileName: "synthetic.txt",
          },
        },
      ],
    });
    const res = await fetch(address + "/api/line/webhook", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-line-signature": createHmac("sha256", secret)
          .update(body)
          .digest("base64"),
      },
      body,
    });
    assert.equal(res.status, 200, await res.text());
  };
}
const { migrate } = await import("../dist/src/persistence/migrate.js");
const expand = () => migrate(pool, undefined, true);
try {
  const oldMigration = await import(
    resolve(base, "dist/src/persistence/migrate.js")
  );
  await oldMigration.migrate(pool, resolve(base, "migrations"));
  await pool.query("UPDATE runtime_state SET mode='open', ingest_floor=$1", [
    new Date(now - 20_000),
  ]);
  await pool.query(
    "INSERT INTO groups(channel_id,line_group_id,state,active_from) VALUES($1,$2,'active',$3)",
    [bot, group, new Date(now - 10_000)],
  );
  const old = await endpoint(base),
    next = await endpoint(".");
  await old("before");

  const writer = await pool.connect();
  try {
    await writer.query("BEGIN; LOCK TABLE groups IN ROW EXCLUSIVE MODE");
    await assert.rejects(expand(), (e) => e.code === "55P03");
    await old("during-contention");
  } finally {
    await writer.query("ROLLBACK");
    writer.release();
  }
  assert.equal(
    (await pool.query("SELECT count(*) FROM schema_migrations")).rows[0].count,
    "31",
  );

  // Exercise a failed DDL at the actual writer boundary, proving complete rollback.
  // Hold a schema-specific DDL event trigger only in this single-test database session.
  const trigger = "expand_" + schema;
  await admin.query(`CREATE FUNCTION ${schema}.hold_expand() RETURNS event_trigger LANGUAGE plpgsql AS $$
    BEGIN IF current_schema()='${schema}' THEN PERFORM pg_sleep(1); END IF; END $$`);
  await admin.query(
    `CREATE EVENT TRIGGER ${trigger} ON ddl_command_end WHEN TAG IN ('ALTER TABLE') EXECUTE FUNCTION ${schema}.hold_expand()`,
  );
  try {
    const failed = assert.rejects(
      expand(),
      (e) => e.code === "57014" || e.code === "25P04",
    );
    // Wait until the DB has granted the expansion its table lock, then deliver a real webhook.
    const deadline = Date.now() + 3000;
    while (
      !(
        await pool.query(
          "SELECT EXISTS (SELECT 1 FROM pg_locks WHERE relation='groups'::regclass AND mode='AccessExclusiveLock' AND granted) AS held",
        )
      ).rows[0].held
    ) {
      assert.ok(
        Date.now() < deadline,
        "migration did not acquire expected lock",
      );
      await delay(5);
    }
    await Promise.all([old("during-ddl"), failed]);
  } finally {
    await admin.query("DROP EVENT TRIGGER " + trigger);
  }
  assert.equal(
    (await pool.query("SELECT count(*) FROM schema_migrations")).rows[0].count,
    "31",
  );
  await expand();
  await Promise.all([next("mixed-new"), old("mixed-old"), old("mixed-new")]);
  await old("rollback");
  await next("rollback");
  await expand();
  assert.equal(
    (await pool.query("SELECT count(*) FROM schema_migrations")).rows[0].count,
    "34",
  );
  assert.equal(
    (await pool.query("SELECT mode FROM runtime_state")).rows[0].mode,
    "open",
  );
  for (const table of ["event_receipts", "sources", "jobs", "job_wakes"]) {
    assert.equal(
      (await pool.query("SELECT count(*) FROM " + table)).rows[0].count,
      "6",
      table,
    );
  }
  // The historical serving helper uses 034. Its writer and the candidate can share
  // the database during replay, rollout and rollback, including duplicate events.
  const servingHelper = await endpoint(serving);
  const before = (
    await pool.query("SELECT * FROM schema_migrations ORDER BY name")
  ).rows;
  await Promise.all([expand(), servingHelper("serving"), next("candidate")]);
  await servingHelper("candidate");
  await expand();
  assert.deepEqual(
    (await pool.query("SELECT * FROM schema_migrations ORDER BY name")).rows,
    before,
  );
  assert.equal(
    (await pool.query("SELECT mode FROM runtime_state")).rows[0].mode,
    "open",
  );
  for (const table of ["event_receipts", "sources", "jobs", "job_wakes"])
    assert.equal(
      (await pool.query("SELECT count(*) FROM " + table)).rows[0].count,
      "8",
      table,
    );
  const previousWriter = await endpoint(pre035);
  const { migrate: verifyPre035 } = await import(
    resolve(pre035, "dist/src/persistence/migrate.js")
  );
  await verifyPre035(pool, resolve(pre035, "migrations"), "verify-applied");
  // Apply only the independently approved additive maintenance schema to the 034 baseline.
  await migrate(pool, undefined, "maintenance-expand-035");
  const afterMaintenance = (
    await pool.query("SELECT * FROM schema_migrations ORDER BY name")
  ).rows;
  assert.equal(afterMaintenance.length, 35);
  assert.deepEqual(afterMaintenance.slice(0, 34), before);
  await assert.rejects(
    verifyPre035(pool, resolve(pre035, "migrations"), "verify-applied"),
    /applied_schema_mismatch/,
  );
  const incumbent = await endpoint(live);
  const { migrate: verifyIncumbent } = await import(
    resolve(live, "dist/src/persistence/migrate.js")
  );
  await verifyIncumbent(pool, resolve(live, "migrations"), "verify-applied");
  // The production ledger already contains 035. The release step must be a no-op.
  await migrate(pool, undefined, "maintenance-expand-035");
  // The 036 expansion adds only projector policy tables; the 035 writer
  // continues serving while the new ledger is independently verified.
  await migrate(pool, undefined, "projector-expand-036");
  await migrate(pool, undefined, "projector-expand-036");
  assert.equal(
    (await pool.query("SELECT count(*) FROM schema_migrations")).rows[0].count,
    "36",
  );
  const afterProjector = (
    await pool.query("SELECT * FROM schema_migrations ORDER BY name")
  ).rows;
  assert.deepEqual(afterProjector.slice(0, 35), afterMaintenance);
  const deployedHelper = await endpoint(deployed);
  const servingFiles = await endpoint(current);
  await Promise.all([
    migrate(pool, undefined, "verify-applied"),
    deployedHelper("during-check"),
    servingFiles("serving-files"),
    next("after-check"),
    incumbent("live-035"),
  ]);
  await previousWriter("after-check");
  await incumbent("after-check");
  await next("live-035");
  await servingFiles("after-check");
  await deployedHelper("after-check"); // Candidate event replayed by the rollback image.
  assert.deepEqual(
    (await pool.query("SELECT * FROM schema_migrations ORDER BY name")).rows,
    afterProjector,
  );
  assert.equal(
    (await pool.query("SELECT mode FROM runtime_state")).rows[0].mode,
    "open",
  );
  for (const table of ["event_receipts", "sources", "jobs", "job_wakes"])
    assert.equal(
      (await pool.query("SELECT count(*) FROM " + table)).rows[0].count,
      "12",
      table,
    );
  const { Store } = await import("../dist/src/persistence/store.js");
  const { AuditDispatcher } = await import("../dist/src/audit/outbox.js");
  const { AuditDispatcher: OldDispatcher } = await import(
    resolve(deployed, "dist/src/audit/outbox.js")
  );
  const store = new Store(pool, undefined, bot, () => new Date(now));
  const actions = ["line.source.retry", "line.source.unshare"];
  const writeFacts = () =>
    pool.query(
      "INSERT INTO audit_outbox(action,actor_user_id,target_id,target_revision,occurred_at,next_attempt_at) SELECT action,$1,$2,1,$3,$3 FROM unnest($4::text[]) action",
      [randomUUID(), randomUUID(), new Date(now), actions],
    );
  const drain = () =>
    spawnSync(
      "psql",
      ["-X", "-v", "ON_ERROR_STOP=1", "-f", "scripts/file-audit-drain.sql"],
      {
        env: {
          ...process.env,
          PGHOST: url.hostname,
          PGPORT: url.port || "5432",
          PGDATABASE: url.pathname.slice(1),
          PGUSER: decodeURIComponent(url.username),
          PGPASSWORD: decodeURIComponent(url.password),
          PGOPTIONS: "-c search_path=" + schema + ",public",
        },
        encoding: "utf8",
      },
    );
  const states = async () =>
    (
      await pool.query(
        "SELECT state,error_code FROM audit_outbox WHERE action=ANY($1) ORDER BY action",
        [actions],
      )
    ).rows;
  const oldDispatcher = new OldDispatcher(store, async () => {
    throw new Error("old dispatcher must not send these actions");
  });
  const openTx = await pool.connect();
  try {
    await openTx.query(
      "BEGIN; SET LOCAL application_name = 'hhc-line-harness'",
    );
    assert.equal(drain().status, 3);
  } finally {
    await openTx.query("ROLLBACK");
    openTx.release();
  }
  assert.equal(drain().status, 0);
  // Reproduce the unsafe order inside a disposable test schema.
  await writeFacts();
  await oldDispatcher.processOne();
  await oldDispatcher.processOne();
  assert.deepEqual(
    await states(),
    actions.map(() => ({ state: "dead_letter", error_code: "invalid_event" })),
  );
  assert.equal(drain().status, 3);
  // After the old dispatcher retires, replay the exact immutable facts with the compatible dispatcher.
  const unavailable = new AuditDispatcher(store, async () => {
    throw new Error("fixture outage");
  });
  for (const { id } of (
    await pool.query("SELECT id FROM audit_outbox WHERE action=ANY($1)", [
      actions,
    ])
  ).rows)
    await unavailable.retry(id);
  await unavailable.processOne();
  await unavailable.processOne();
  assert.deepEqual(
    await states(),
    actions.map(() => ({
      state: "pending",
      error_code: "dependency_unavailable",
    })),
  );
  assert.equal(drain().status, 3);
  await pool.query(
    "UPDATE audit_outbox SET lease_until=now()+interval '10 seconds' WHERE action=ANY($1)",
    [actions],
  );
  const leased = drain();
  assert.equal(leased.status, 3);
  assert.match(leased.stdout, /pending 2 leased 2 dead_letter 0/);
  // Preserve the authenticated journal while delivery is pending. The
  // compatible recovery/dispatcher pair must handle these same facts on restore.
  const { Recovery } = await import("../dist/src/domain/recovery.js");
  const currentRecovery = new Recovery(store, "a".repeat(64));
  await currentRecovery.quiesce();
  const pendingJournal = await currentRecovery.exportJournal();
  const delivered = [];
  const afterRetry = new Store(
    pool,
    undefined,
    bot,
    () => new Date(Math.max(Date.now(), now) + 60000),
  );
  // Both active writers must be able to drain either action during an application update.
  const { AuditDispatcher: ServingDispatcher } = await import(
    resolve(live, "dist/src/audit/outbox.js")
  );
  const { Recovery: ServingRecovery } = await import(
    resolve(live, "dist/src/domain/recovery.js")
  );
  const servingRecovery = new ServingRecovery(store, "a".repeat(64));
  const servingJournal = await servingRecovery.exportJournal();
  assert.deepEqual(
    JSON.parse(servingJournal.payload).audit,
    JSON.parse(pendingJournal.payload).audit,
  );
  const healthy = new ServingDispatcher(afterRetry, async (event) => {
    delivered.push(event.action);
  });
  await healthy.processOne();
  await healthy.processOne();
  assert.deepEqual(delivered.sort(), actions);
  assert.deepEqual(
    await states(),
    actions.map(() => ({ state: "delivered", error_code: null })),
  );
  assert.equal(await oldDispatcher.processOne(), false);
  const history = drain();
  assert.equal(history.status, 3);
  assert.match(history.stdout, /delivered 2 retained 2/);
  const { Recovery: OldRecovery } = await import(
    resolve(deployed, "dist/src/domain/recovery.js")
  );
  await assert.rejects(new OldRecovery(store, "a".repeat(64)).exportJournal(), {
    name: "ZodError",
  });
  const archived = await currentRecovery.exportJournal();
  const snapshot = JSON.parse(archived.payload);
  assert.deepEqual(
    snapshot.audit.map((fact) => fact.event.action).sort(),
    actions,
  );
  const { Retention } = await import("../dist/src/domain/retention.js");
  const late = new Store(
    pool,
    undefined,
    bot,
    () => new Date(now + 122 * 86400000),
  );
  await new Retention(late).sweep();
  assert.deepEqual(await states(), []);
  assert.equal(drain().status, 0);
  // The backup owner retained the authenticated journal outside the database.
  // The pre-file recovery executable still cannot restore it after normal retention.
  const cutoff = new Date(snapshot.asOf);
  await assert.rejects(
    new OldRecovery(late, "a".repeat(64)).restore(archived, cutoff, "2"),
    { name: "ZodError" },
  );
  const compatibleRecovery = new Recovery(late, "a".repeat(64));
  await assert.rejects(
    new OldRecovery(late, "a".repeat(64)).restore(pendingJournal, cutoff, "2"),
    { name: "ZodError" },
  );
  const rollbackRecovery = new ServingRecovery(late, "a".repeat(64));
  await rollbackRecovery.restore(pendingJournal, cutoff, "2");
  assert.deepEqual(
    await states(),
    actions.map(() => ({ state: "pending", error_code: null })),
  );
  await assert.rejects(
    compatibleRecovery.checkRestoredOutbox("2", "0".repeat(64)),
    /restore_not_verified/,
  );
  assert.deepEqual(
    await compatibleRecovery.checkRestoredOutbox("2", pendingJournal.signature),
    { pending: 2 },
  );
  await assert.rejects(
    compatibleRecovery.admit("2", pendingJournal.signature),
    /restored_file_audit_pending/,
  );
  const restored = [];
  const compatibleDispatcher = new AuditDispatcher(late, async (event) => {
    restored.push(event.action);
  });
  await compatibleDispatcher.processOne();
  await compatibleDispatcher.processOne();
  assert.deepEqual(restored.sort(), actions);
  assert.deepEqual(
    await states(),
    actions.map(() => ({ state: "delivered", error_code: null })),
  );
  assert.deepEqual(
    await compatibleRecovery.checkRestoredOutbox("2", pendingJournal.signature),
    { pending: 0 },
  );
  assert.equal(
    (await pool.query("SELECT mode FROM runtime_state")).rows[0].mode,
    "closed",
  );
  // A later restore of the separately held delivered-history journal also
  // remains compatible and preserves delivered status without dispatch replay.
  await compatibleRecovery.restore(archived, cutoff, "3");
  assert.deepEqual(
    await compatibleRecovery.checkRestoredOutbox("3", archived.signature),
    { pending: 0 },
  );
  assert.deepEqual(
    await states(),
    actions.map(() => ({ state: "delivered", error_code: null })),
  );
  await pool.query("DELETE FROM schema_migrations WHERE name LIKE '034_%'");
  await assert.rejects(
    expand(),
    /migration_history_mismatch|unreviewed_online_baseline/,
  );
  await assert.rejects(
    migrate(pool, undefined, "maintenance-expand-035"),
    /migration_history_mismatch|unreviewed_online_baseline/,
  );
  console.log(
    "Old/new signed webhook, transaction rollback, contention, replay and restored old consumer verified.",
  );
} finally {
  await Promise.all(endpoints.map((s) => s.close()));
  await pool.end();
  await admin.query("DROP SCHEMA " + schema + " CASCADE");
  await admin.end();
}
