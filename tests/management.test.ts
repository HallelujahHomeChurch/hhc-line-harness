import assert from "node:assert/strict";
import { test } from "node:test";
import { database, databaseEnabled } from "./database.ts";
import { Store } from "../src/persistence/store.ts";
import { ReplyTokenCipher } from "../src/reply/token.ts";
import {
  Registration,
  CollectionUnavailableError,
} from "../src/domain/registration.ts";
import { Management } from "../src/domain/management.ts";
const now = new Date("2026-11-12T12:00:00Z"),
  line = `U${"a".repeat(32)}`,
  group = `C${"b".repeat(32)}`,
  actor = "11111111-1111-7111-8111-111111111111";
async function fixture(t: Parameters<typeof database>[0]) {
  const pool = await database(t);
  await pool.query("UPDATE runtime_state SET mode='open',ingest_floor=$1", [
    now,
  ]);
  const store = new Store(
    pool,
    new ReplyTokenCipher("a".repeat(64)),
    "channel",
    () => now,
  );
  let revision = 1,
    bound = true,
    allowed = true;
  const authority = async () => ({
    allowed,
    bound,
    actorUserId: actor,
    lineUserId: line,
    adminAuthorizationRevision: revision,
    ...(bound ? { bindingGeneration: 1 } : {}),
  });
  const registration = new Registration(store, {
    authority,
    member: async () => true,
    collection: async () => {
      throw Error("unused");
    },
    send: async () => {},
  });
  const management = new Management(store, registration, {
    authority: async () => authority(),
  });
  return {
    pool,
    store,
    registration,
    management,
    change: (a: boolean, b: boolean, r: number) => {
      allowed = a;
      bound = b;
      revision = r;
    },
  };
}
test(
  "group settings resume the same actor's draft without enabling intake",
  { skip: !databaseEnabled },
  async (t) => {
    const { pool, registration, management, change } = await fixture(t);
    const id = await registration.begin(group, line);
    const groupId = (await pool.query("SELECT id FROM groups")).rows[0].id;
    assert.equal((await management.startSetup(actor, groupId)).id, id);
    await management.configure(actor, id, {
      sharing: false,
      expectedRevision: 1,
    });
    assert.equal((await management.startSetup(actor, groupId)).id, id);
    assert.equal(await registration.begin(group, line), id);
    change(true, true, 2);
    assert.notEqual((await management.startSetup(actor, groupId)).id, id);
    assert.equal(
      (await pool.query("SELECT state FROM groups")).rows[0].state,
      "pending",
    );
    assert.equal(
      (await pool.query("SELECT count(*)::int n FROM deliveries")).rows[0].n,
      0,
    );
    const stages: string[] = [];
    const before = await pool.query("SELECT count(*) AS n FROM setup_intents");
    registration.ports.member = async (_group, _user, retryTransient) => {
      assert.equal(retryTransient, true);
      throw Error("fixture_dependency_failure");
    };
    await assert.rejects(
      management.startSetup(actor, groupId, (stage) => stages.push(stage)),
      /fixture_dependency_failure/,
    );
    assert.equal(stages.at(-1), "line_membership");
    assert.deepEqual(
      (await pool.query("SELECT count(*) AS n FROM setup_intents")).rows,
      before.rows,
    );
    registration.ports.member = async () => false;
    await assert.rejects(
      management.startSetup(actor, groupId),
      /group_membership_required/,
    );
    registration.ports.member = async () => true;
    change(true, false, 2);
    await assert.rejects(
      management.startSetup(actor, groupId),
      /admin_binding_required/,
    );
    change(false, true, 3);
    await assert.rejects(
      management.startSetup(actor, groupId),
      /admin_required/,
    );
  },
);
test(
  "a concurrent deletion cannot be resurrected by opening Admin settings",
  { skip: !databaseEnabled },
  async (t) => {
    const { pool, registration, management } = await fixture(t);
    await registration.begin(group, line);
    const groupId = (await pool.query("SELECT id FROM groups")).rows[0].id;
    registration.ports.member = async () => {
      await pool.query("UPDATE groups SET state='deleted',revision=revision+1");
      return true;
    };
    await assert.rejects(
      management.startSetup(actor, groupId),
      /setup_expired_or_changed/,
    );
    assert.equal(
      (await pool.query("SELECT state FROM groups")).rows[0].state,
      "deleted",
    );
  },
);
test(
  "website setup is same verified actor only and exposes no message content",
  { skip: !databaseEnabled },
  async (t) => {
    const { registration, management, change } = await fixture(t);
    const id = await registration.begin(group, line);
    const context = await management.setup(actor, id);
    assert.equal(context.state, "bootstrap");
    assert.equal(JSON.stringify(context).includes(line), false);
    await assert.rejects(
      management.setup("22222222-2222-4222-8222-222222222222", id),
      /admin_required/,
    );
    await management.configure(actor, id, {
      sharing: false,
      expectedRevision: 1,
    });
    assert.equal((await management.setup(actor, id)).state, "draft");
    await assert.rejects(
      management.configure(actor, id, { sharing: false, expectedRevision: 1 }),
      /setup_expired_or_changed/,
    );
    change(true, false, 2);
    assert.equal((await management.setup(actor, id)).state, "binding_required");
    change(false, true, 3);
    await assert.rejects(management.setup(actor, id), /admin_required/);
  },
);
test(
  "unbound current Admin may preview and confirm shrink; old revisions never regain approval",
  { skip: !databaseEnabled },
  async (t) => {
    const { pool, registration, management, change } = await fixture(t);
    await registration.begin(group, line);
    const g = (
      await pool.query(
        "UPDATE groups SET state='active',active_from=$1 RETURNING id",
        [now],
      )
    ).rows[0];
    change(true, false, 2);
    const p = await management.preview(actor, g.id, "pause", 1);
    change(true, false, 3);
    await assert.rejects(
      management.confirm(actor, p.id, p.token),
      /management_changed/,
    );
    const fresh = await management.preview(actor, g.id, "pause", 1);
    await management.confirm(actor, fresh.id, fresh.token);
    assert.equal(
      (await pool.query("SELECT state FROM groups")).rows[0].state,
      "paused",
    );
    await management.confirm(actor, fresh.id, fresh.token);
    assert.equal(
      (await pool.query("SELECT count(*)::int n FROM audit_outbox")).rows[0].n,
      1,
    );
  },
);
test(
  "deletion denies immediately and queues cleanup without deleting unrelated group",
  { skip: !databaseEnabled },
  async (t) => {
    const { pool, store, registration, management } = await fixture(t);
    await registration.begin(group, line);
    const g = (
      await pool.query(
        "UPDATE groups SET state='active',active_from=$1 RETURNING id",
        [now],
      )
    ).rows[0];
    await store.ingest({
      id: "e",
      type: "message",
      scope: "group",
      scopeId: group,
      publishedAt: now,
      actorId: line,
      message: {
        id: "m",
        type: "text",
        text: "private original",
        mentionsBot: false,
      },
    });
    const p = await management.preview(actor, g.id, "delete", 1);
    await management.confirm(actor, p.id, p.token);
    assert.equal(
      (await pool.query("SELECT state FROM groups")).rows[0].state,
      "deleting",
    );
    const { sweepExpired } = await import("../src/domain/lifecycle.ts");
    await sweepExpired(store);
    assert.equal(
      (await pool.query("SELECT state FROM sources")).rows[0].state,
      "revoked",
    );
    assert.equal(
      (await pool.query("SELECT body FROM sources")).rows[0].body,
      null,
    );
    const list = await management.groups(actor);
    assert.equal(JSON.stringify(list).includes("private original"), false);
  },
);

test(
  "empty collection creation persists one actor-bound operation before an ambiguous Asset call",
  { skip: !databaseEnabled },
  async (t) => {
    const { pool, management } = await fixture(t);
    let calls = 0;
    management.ports.createCollection = async (id, name, owner) => {
      calls++;
      assert.equal(owner, actor);
      assert.equal(
        (
          await pool.query(
            "SELECT name FROM collection_creations WHERE id=$1",
            [id],
          )
        ).rows[0].name,
        name,
      );
      if (calls === 1) throw Error("unknown");
      return { id: "33333333-3333-4333-8333-333333333333", name };
    };
    const op = "22222222-2222-4222-8222-222222222222";
    await assert.rejects(
      management.createCollection(actor, op, "Dataset"),
      /unknown/,
    );
    await assert.rejects(
      management.createCollection(actor, op, "Changed"),
      /management_changed/,
    );
    assert.equal(
      (await management.createCollection(actor, op, "Dataset")).name,
      "Dataset",
    );
    assert.equal(calls, 2);
    assert.equal(
      (await pool.query("SELECT count(*)::int n FROM collection_creations"))
        .rows[0].n,
      1,
    );
  },
);

test(
  "ACL revoke closes sharing before remote mutation and recovers the same operation without restoring stale policy",
  { skip: !databaseEnabled },
  async (t) => {
    const { pool, registration, management, change } = await fixture(t);
    await registration.begin(group, line);
    const collection = "22222222-2222-4222-8222-222222222222",
      acl = "33333333-3333-4333-8333-333333333333";
    const g = (
      await pool.query(
        "UPDATE groups SET state='active',active_from=$1,sharing_enabled=true,collection_id=$2,acl_revision=1,binding_generation=1 RETURNING id",
        [now, collection],
      )
    ).rows[0];
    let revoked = false,
      unknown = true,
      key = "";
    registration.ports.collection = async (id) => ({
      id,
      aclRevision: revoked ? 2 : 1,
      bindingGeneration: 1,
      audience: revoked ? [] : [`role:${actor}`],
      readers: revoked ? [] : [{ id: acl, type: "role", subjectId: actor }],
    });
    management.ports.revokeReader = async (
      _collection,
      _acl,
      revision,
      operation,
    ) => {
      assert.equal(
        (await pool.query("SELECT sharing_enabled FROM groups")).rows[0]
          .sharing_enabled,
        false,
      );
      assert.equal(revision, 1);
      if (key) assert.equal(operation, key);
      else key = operation;
      revoked = true;
      if (unknown) throw Error("unknown");
    };
    change(true, false, 1);
    const p = await management.previewRevoke(actor, g.id, acl, 1);
    assert.match(p.text, /LINE 群組/);
    assert.ok(p.text.includes(`role:${actor}`));
    await assert.rejects(management.confirm(actor, p.id, p.token));
    assert.equal(
      (await pool.query("SELECT sharing_enabled FROM groups")).rows[0]
        .sharing_enabled,
      false,
    );
    unknown = false;
    await management.confirm(actor, p.id, p.token);
    const current = (await pool.query("SELECT * FROM groups")).rows[0];
    assert.equal(current.sharing_enabled, true);
    assert.equal(current.acl_revision, "2");
    await management.confirm(actor, p.id, p.token);
    assert.equal(
      (
        await pool.query(
          "SELECT count(*)::int n FROM management_operations WHERE state='completed'",
        )
      ).rows[0].n,
      1,
    );
  },
);

test(
  "metadata pagination is complete and expired interaction cannot create or consume approval",
  { skip: !databaseEnabled },
  async (t) => {
    const { pool, management } = await fixture(t);
    for (let i = 0; i < 7; i++)
      await pool.query(
        "INSERT INTO groups(channel_id,line_group_id,display_name) VALUES('channel',$1,$2)",
        ["C" + i.toString(16).padStart(32, "0"), "Group " + i],
      );
    const first = await management.groups(actor, "", 5);
    const rest = await management.groups(actor, first.at(-1)!.id, 5);
    assert.equal(first.length, 5);
    assert.equal(rest.length, 2);
    assert.equal(new Set([...first, ...rest].map((g) => g.id)).size, 7);
    const fence = { id: "99999999-9999-4999-8999-999999999999", fence: "1" };
    await assert.rejects(
      management.preview(actor, first[0]!.id, "pause", 1, undefined, fence),
      /interaction_expired/,
    );
    const p = await management.preview(actor, first[0]!.id, "pause", 1);
    await assert.rejects(
      management.confirm(actor, p.id, p.token, fence),
      /interaction_expired/,
    );
    assert.equal(
      (await pool.query("SELECT count(*)::int n FROM audit_outbox")).rows[0].n,
      0,
    );
  },
);

test(
  "confirmed group deletion completes cleanup then requires fresh announcement without restoring old sources",
  { skip: !databaseEnabled },
  async (t) => {
    const { pool, store, registration, management } = await fixture(t);
    const oldIntent = await registration.begin(group, line);
    const g = (
      await pool.query(
        "UPDATE groups SET state='active',active_from=$1 RETURNING id",
        [now],
      )
    ).rows[0];
    await store.ingest({
      id: "old-event",
      type: "message",
      scope: "group",
      scopeId: group,
      publishedAt: now,
      actorId: line,
      message: {
        id: "old-message",
        type: "text",
        text: "deleted original",
        mentionsBot: false,
      },
    });
    const p = await management.preview(actor, g.id, "delete", 1);
    await management.confirm(actor, p.id, p.token);
    const { sweepExpired } = await import("../src/domain/lifecycle.ts");
    await sweepExpired(store);
    await assert.rejects(registration.begin(group, line));
    const { CleanupWorker } = await import("../src/worker/cleanup.ts");
    const cleanup = new CleanupWorker(store, {
      lookup: async () => undefined,
      remove: async () => {
        throw Error("unexpected external remove");
      },
    });
    assert.equal(await cleanup.processOne(), true);
    await sweepExpired(store);
    assert.equal(
      (await pool.query("SELECT state FROM groups")).rows[0].state,
      "deleted",
    );
    const intent = await registration.begin(group, line);
    assert.notEqual(intent, oldIntent);
    assert.equal(
      (await pool.query("SELECT state FROM groups")).rows[0].state,
      "pending",
    );
    await assert.rejects(
      registration.configure(oldIntent, line, { sharing: false }),
    );
    await registration.configure(intent, line, { sharing: false });
    const preview = await registration.preview(intent, line, group);
    const delivery = await store.transaction((c) =>
      registration.deliveries.create(c, {
        eventId: "new-announcement",
        token: "fixture",
        publishedAt: now,
        actorId: line,
        scopeId: group,
      }),
    );
    assert.ok(delivery);
    await registration.confirm(intent, preview.token, line, group, delivery);
    assert.equal(
      (await pool.query("SELECT state FROM groups")).rows[0].state,
      "active",
    );
    assert.deepEqual(
      (await pool.query("SELECT state,body FROM sources")).rows,
      [{ state: "revoked", body: null }],
    );
  },
);
test(
  "deleting an empty group reaches a terminal state without fabricating cleanup work",
  { skip: !databaseEnabled },
  async (t) => {
    const { pool, store, registration, management } = await fixture(t);
    await registration.begin(group, line);
    const g = (
      await pool.query(
        "UPDATE groups SET state='active',active_from=$1 RETURNING id",
        [now],
      )
    ).rows[0];
    const p = await management.preview(actor, g.id, "delete", 1);
    await management.confirm(actor, p.id, p.token);
    const { sweepExpired } = await import("../src/domain/lifecycle.ts");
    await sweepExpired(store);
    assert.equal(
      (await pool.query("SELECT state FROM groups")).rows[0].state,
      "deleted",
    );
    assert.equal(
      (await pool.query("SELECT count(*)::int n FROM jobs")).rows[0].n,
      0,
    );
  },
);

for (const inFlight of [false, true]) {
  test(
    `ACL shrink preserves ${inFlight ? "in-flight" : "queued"} publication identity`,
    { skip: !databaseEnabled },
    async (t) => {
      const { pool, store, registration, management } = await fixture(t);
      const { PublicationWorker } =
        await import("../src/worker/publication.ts");
      type Remote = import("../src/worker/publication.ts").PublicationRecord;
      await registration.begin(group, line);
      const collection = "c".repeat(32),
        acl = "d".repeat(32);
      const g = (
        await pool.query(
          "UPDATE groups SET state='active',active_from=$1,sharing_enabled=true,collection_id=$2,acl_revision=1,binding_generation=1 RETURNING id",
          [now, collection],
        )
      ).rows[0];
      await store.ingest({
        id: "publication-event",
        type: "message",
        scope: "group",
        scopeId: group,
        publishedAt: now,
        message: {
          id: "publication-message",
          type: "file",
          fileName: "schedule.pdf",
          mentionsBot: false,
        },
      });
      await pool.query(
        "UPDATE sources SET state='ready',asset_id=$1,asset_etag='etag'",
        ["a".repeat(32)],
      );
      await pool.query(
        "INSERT INTO jobs(source_id,kind,runtime_generation,source_revision,created_at,available_at) SELECT id,'publish',1,revision,$1,$1 FROM sources",
        [now],
      );
      let revoked = false,
        remote: Remote | undefined,
        stages = 0;
      let releaseStage!: () => void,
        stageEntered!: () => void,
        releaseRevoke!: () => void,
        revokeEntered!: () => void;
      const staged = new Promise<void>((r) => {
          stageEntered = r;
        }),
        stageWait = new Promise<void>((r) => {
          releaseStage = r;
        });
      const revoking = new Promise<void>((r) => {
          revokeEntered = r;
        }),
        revokeWait = new Promise<void>((r) => {
          releaseRevoke = r;
        });
      registration.ports.collection = async (id) => ({
        id,
        aclRevision: revoked ? 2 : 1,
        bindingGeneration: 1,
        audience: revoked ? [] : [`role:${actor}`],
        readers: revoked ? [] : [{ id: acl, type: "role", subjectId: actor }],
      });
      management.ports.revokeReader = async () => {
        revokeEntered();
        await revokeWait;
        revoked = true;
      };
      const worker = new PublicationWorker(store, {
        lookup: async () => remote,
        stage: async (p, s) => {
          stages++;
          remote = {
            itemId: "e".repeat(32),
            collectionId: p.collection_id,
            assetId: s.asset_id!,
            revision: p.id,
            state: "staged",
          };
          stageEntered();
          if (inFlight) await stageWait;
          return remote;
        },
        activate: async () => {
          remote = { ...remote!, state: "active" };
          return remote;
        },
      });
      const old = inFlight ? worker.processOne() : undefined;
      if (inFlight) await staged;
      const preview = await management.previewRevoke(actor, g.id, acl, 1);
      const revoke = management.confirm(actor, preview.id, preview.token);
      await revoking;
      const claimedWhileRevoking = await worker.processOne();
      releaseRevoke();
      await revoke;
      releaseStage();
      if (old) await old;
      await worker.processOne();
      assert.equal(claimedWhileRevoking, false);
      assert.equal(
        (await pool.query("SELECT state FROM jobs WHERE kind='publish'"))
          .rows[0].state,
        "completed",
      );
      assert.equal(
        (await pool.query("SELECT count(*)::int n FROM publications")).rows[0]
          .n,
        1,
      );
      assert.equal(
        (await pool.query("SELECT acl_revision FROM publications")).rows[0]
          .acl_revision,
        "2",
      );
      assert.equal(stages, 1);
      assert.equal(remote?.state, "active");
    },
  );
}

test(
  "file management includes failed originals, retries once and unshares only the approved publication",
  { skip: !databaseEnabled },
  async (t) => {
    const { pool, management, change } = await fixture(t);
    const destination = "room-test";
    const g = (
      await pool.query(
        "INSERT INTO groups(channel_id,line_group_id,state,active_from,sharing_enabled,collection_id,acl_revision,binding_generation) VALUES('channel',$1,'active',$2,true,$3,1,1) RETURNING id",
        [group, now, destination],
      )
    ).rows[0].id;
    const add = async (
      message: string,
      state: string,
      collection: string | null = destination,
    ) =>
      (
        await pool.query(
          "INSERT INTO sources(group_id,message_id,kind,file_name,state,published_at,expires_at,publication_collection_id,publication_acl_revision,publication_binding_generation) VALUES($1,$2,'file','slides.pdf',$3,$4,$4::timestamptz+interval '2160 hours',$5,1,1) RETURNING id",
          [g, message, state, now, collection],
        )
      ).rows[0].id;
    const failed = await add("one", "failed"),
      active = await add("two", "ready"),
      other = await add("three", "ready");
    await add("private", "ready", null);
    await pool.query(
      "INSERT INTO jobs(source_id,kind,state,runtime_generation,source_revision,created_at,deadline,attempts,failure_code) VALUES($1,'download','failed',1,1,$2,$2::timestamptz+interval '10 minutes',5,'dependency_unavailable')",
      [failed, now],
    );
    await pool.query(
      "UPDATE sources SET asset_id=id::text,asset_etag='etag' WHERE id=ANY($1::uuid[])",
      [[active, other]],
    );
    for (const s of [active, other])
      await pool.query(
        "INSERT INTO publications(source_id,collection_id,item_id,source_revision,group_revision,acl_revision,binding_generation,state,created_at) VALUES($1::uuid,$2,$1::uuid::text,1,1,1,1,'active',$3)",
        [s, destination, now],
      );
    const { files } = await management.files.search(actor, {
      query: "slides.pdf",
    });
    assert.equal(files.length, 3);
    const a = files.find((f) => f.id === failed)!,
      b = files.find((f) => f.id === active)!;
    assert.equal(a.canRetry, true);
    assert.equal(b.canRemove, true);
    assert.deepEqual(
      (await management.files.search(actor, { attentionOnly: true })).files.map(
        (f) => f.id,
      ),
      [failed],
    );
    const retry = {
      operationId: "abcd1111-1111-4111-8111-111111111113",
      expectedRevision: a.revision,
    };
    await Promise.all([
      management.files.mutate(actor, failed, "retry", retry),
      management.files.mutate(actor, failed.toUpperCase(), "retry", {
        ...retry,
        operationId: retry.operationId.toUpperCase(),
      }),
    ]);
    assert.equal(
      (await pool.query("SELECT state FROM sources WHERE id=$1", [failed]))
        .rows[0].state,
      "queued",
    );
    await assert.rejects(
      management.files.mutate(actor, failed, "retry", {
        ...retry,
        operationId: "11111111-1111-4111-8111-111111111116",
      }),
      /management_changed/,
    );
    const remove = {
      operationId: "11111111-1111-4111-8111-111111111114",
      expectedRevision: b.revision,
    };
    await management.files.mutate(actor, active, "remove", remove);
    await management.files.mutate(actor, active, "remove", remove);
    assert.equal(
      (
        await pool.query("SELECT state FROM publications WHERE source_id=$1", [
          active,
        ])
      ).rows[0].state,
      "revoked",
    );
    assert.equal(
      (await pool.query("SELECT state FROM sources WHERE id=$1", [active]))
        .rows[0].state,
      "ready",
    );
    assert.equal(
      (
        await pool.query("SELECT state FROM publications WHERE source_id=$1", [
          other,
        ])
      ).rows[0].state,
      "active",
    );
    assert.deepEqual(
      (
        await pool.query("SELECT action FROM audit_outbox ORDER BY action")
      ).rows.map((r) => r.action),
      ["line.source.retry", "line.source.unshare"],
    );
    for (const state of ["deleting", "deleted"]) {
      await pool.query("UPDATE groups SET state=$2 WHERE id=$1", [g, state]);
      const listing = await management.files.search(actor, { groupId: g });
      assert.ok(
        listing.files.every(
          (f) =>
            f.name === "附件" &&
            f.itemId === null &&
            f.status === "removed" &&
            !f.canRemove &&
            !f.canRetry,
        ),
      );
      assert.equal(
        (
          await management.files.search(actor, {
            groupId: g,
            query: "slides.pdf",
          })
        ).files.length,
        0,
      );
    }
    change(false, false, 2);
    await assert.rejects(management.files.search(actor, {}), /admin_required/);
    await assert.rejects(
      management.files.mutate(actor, active, "remove", remove),
      /admin_required/,
    );
  },
);

test(
  "file pagination is stable across equal receipt times, redacts expired names, and rejects stale or unsafe retries",
  { skip: !databaseEnabled },
  async (t) => {
    const { pool, management } = await fixture(t);
    const g = (
      await pool.query(
        "INSERT INTO groups(channel_id,line_group_id,state,active_from,sharing_enabled,collection_id,acl_revision,binding_generation) VALUES('channel',$1,'active',$2,true,'folder_a',1,1) RETURNING id",
        [group, now],
      )
    ).rows[0].id;
    await pool.query(
      "INSERT INTO sources(group_id,message_id,kind,state,file_name,published_at,expires_at,publication_collection_id,publication_acl_revision,publication_binding_generation) SELECT $1,n::text,'file','queued','same.pdf',$2,$2::timestamptz+interval '2160 hours','folder_a',1,1 FROM generate_series(1,42) n",
      [g, now],
    );
    const filters = { groupId: g, collectionId: "folder_a", query: "same" };
    const first = await management.files.search(actor, filters);
    const second = await management.files.search(actor, {
      ...filters,
      cursor: first.cursor,
    });
    assert.equal(first.files.length, 40);
    assert.equal(second.files.length, 2);
    assert.equal(
      new Set([...first.files, ...second.files].map((f) => f.id)).size,
      42,
    );
    const id = first.files[0]!.id;
    await pool.query(
      "UPDATE sources SET state='failed',upload_state='intent' WHERE id=$1",
      [id],
    );
    await pool.query(
      "INSERT INTO jobs(source_id,kind,state,runtime_generation,source_revision,created_at,attempts,failure_code) VALUES($1,'download','failed',1,1,$2,5,'dependency_unavailable'),($1,'cleanup','leased',1,1,$2,1,NULL)",
      [id, now],
    );
    let row = (await management.files.search(actor, { status: "failed" }))
      .files[0]!;
    assert.equal(row.canRetry, false);
    await assert.rejects(
      management.files.mutate(actor, id, "retry", {
        operationId: "55d9a2df-0075-4cfb-ba9d-9eee9892f3aa",
        expectedRevision: row.revision,
      }),
      /management_changed/,
    );
    await pool.query("UPDATE sources SET state='expired' WHERE id=$1", [id]);
    row = (await management.files.search(actor, { attentionOnly: true }))
      .files[0]!;
    assert.equal(row.name, "附件");
    assert.equal(row.itemId, null);
    assert.equal(
      (
        await management.files.search(actor, {
          status: "expired",
          query: "same.pdf",
        })
      ).files.length,
      0,
    );
    await assert.rejects(
      management.files.search(actor, { cursor: "bad" }),
      /invalid_management_request/,
    );
  },
);

test(
  "group search finds the current actor's valid active-group draft before paging",
  { skip: !databaseEnabled },
  async (t) => {
    const { pool, management, registration, change } = await fixture(t);
    const intent = await registration.begin(group, line);
    const id = (
      await pool.query("SELECT group_id FROM setup_intents WHERE id=$1", [
        intent,
      ])
    ).rows[0].group_id;
    await pool.query(
      "UPDATE groups SET state='active',active_from=$2,collection_id='active-folder' WHERE id=$1",
      [id, now],
    );
    await registration.configure(intent, line, { sharing: false });
    await pool.query(
      "INSERT INTO groups(id,channel_id,line_group_id) SELECT ('00000000-0000-4000-8000-'||lpad(n::text,12,'0'))::uuid,'channel','C'||lpad(n::text,32,'0') FROM generate_series(1,105) n",
    );
    const query = { pendingOnly: true, collectionId: "active-folder" };
    const result = await management.searchGroups(actor, query);
    assert.deepEqual(
      result.groups.map((g) => [g.id, g.state, g.pendingSetup]),
      [[id, "active", true]],
    );
    assert.equal(result.hasMore, false);
    const first = await management.searchGroups(actor, {});
    assert.equal(first.groups.length, 100);
    assert.ok(first.cursor);
    const next = await management.searchGroups(actor, {
      cursor: first.cursor!,
    });
    assert.equal(next.groups.length, 6);
    assert.equal(
      (await management.searchGroups(actor, { groupId: id })).groups[0]
        ?.pendingSetup,
      true,
    );
    change(true, true, 2);
    assert.equal(
      (await management.searchGroups(actor, query)).groups.length,
      0,
    );
    change(true, false, 1);
    assert.equal(
      (await management.searchGroups(actor, query)).groups.length,
      0,
    );
    change(true, true, 1);
    const originalAuthority = management.ports.authority;
    management.ports.authority = async (actor) => ({
      ...(await originalAuthority(actor)),
      lineUserId: "U" + "f".repeat(32),
    });
    assert.equal(
      (await management.searchGroups(actor, query)).groups.length,
      0,
    );
    management.ports.authority = originalAuthority;
    await pool.query(
      "UPDATE setup_intents SET group_revision=group_revision+1 WHERE id=$1",
      [intent],
    );
    assert.equal(
      (await management.searchGroups(actor, query)).groups.length,
      0,
    );
    await pool.query(
      "UPDATE setup_intents SET group_revision=group_revision-1,runtime_generation=runtime_generation+1 WHERE id=$1",
      [intent],
    );
    assert.equal(
      (await management.searchGroups(actor, query)).groups.length,
      0,
    );
    await pool.query(
      "UPDATE setup_intents SET runtime_generation=runtime_generation-1 WHERE id=$1",
      [intent],
    );
    await pool.query("UPDATE setup_intents SET expires_at=$2 WHERE id=$1", [
      intent,
      now,
    ]);
    assert.equal(
      (await management.searchGroups(actor, query)).groups.length,
      0,
    );
  },
);

test(
  "setup collection pages respect live reservations and include the selected name across pages",
  { skip: !databaseEnabled },
  async (t) => {
    const { management, registration, change, pool } = await fixture(t);
    const own = "a".repeat(32),
      other = "b".repeat(32),
      free = "c".repeat(32);
    registration.ports.collection = async (id) => ({
      id,
      name: id === own ? "已選資料夾" : "其他資料夾",
      aclRevision: 1,
      bindingGeneration: 1,
      audience: [],
    });
    const id = await registration.begin(group, line);
    await registration.configure(id, line, {
      sharing: true,
      collectionId: own,
    });
    const otherSetup = await registration.begin("C" + "d".repeat(32), line);
    await registration.configure(otherSetup, line, {
      sharing: true,
      collectionId: other,
    });
    const choices = [
      { id: other, name: "其他資料夾" },
      { id: free, name: "可選資料夾" },
    ];
    management.ports.collections = async (cursor) => ({
      collections: cursor ? [{ id: own, name: "已選資料夾" }] : choices,
      hasMore: !cursor,
      ...(!cursor ? { cursor: "next" } : {}),
    });
    assert.deepEqual(await management.collections(actor, "", id), {
      collections: [choices[1]],
      selectedCollection: { id: own, name: "已選資料夾" },
      hasMore: true,
      cursor: "next",
    });
    assert.equal(
      (await management.collections(actor, "next", id)).collections.length,
      1,
    );
    assert.deepEqual(
      (await management.collections(actor)).collections,
      choices,
    );
    assert.deepEqual(
      (await management.collections(actor, "", undefined, own)).collections,
      [{ id: own, name: "已選資料夾" }],
    );
    await pool.query("UPDATE setup_intents SET expires_at=$2 WHERE id=$1", [
      otherSetup,
      new Date(now.getTime() - 1),
    ]);
    assert.deepEqual(
      (await management.collections(actor, "", id)).collections,
      choices,
    );
    registration.ports.collection = async () => {
      throw new CollectionUnavailableError();
    };
    assert.deepEqual(await management.collections(actor, "", undefined, own), {
      collections: [],
      hasMore: false,
    });
    assert.deepEqual(await management.collections(actor, "", id), {
      collections: choices,
      hasMore: true,
      cursor: "next",
    });
    const { AssetClient } = await import("../src/providers/asset.ts");
    for (const status of [403, 503, 404]) {
      const client = new AssetClient(
        "https://asset.invalid",
        "fixture",
        async () => Response.json({ error: { code: "OTHER" } }, { status }),
      );
      registration.ports.collection = (folder) => client.collection(folder);
      await assert.rejects(management.collections(actor, "", id), {
        message: "dependency_unavailable",
        status,
      });
    }
    registration.ports.collection = async (id) => ({
      id,
      aclRevision: 1,
      bindingGeneration: 1,
      audience: [],
    });
    await assert.rejects(
      management.collections(actor, "", id),
      /dependency_unavailable/,
    );
    await assert.rejects(
      management.collections(actor, "", id, own),
      /invalid_management_request/,
    );
    change(true, false, 1);
    await assert.rejects(
      management.collections(actor, "", id),
      /admin_binding_required/,
    );
    change(true, true, 2);
    await assert.rejects(
      management.collections(actor, "", id),
      /setup_expired_or_changed/,
    );
  },
);

test(
  "active group setup can replace a missing destination without swallowing authority or upstream faults",
  { skip: !databaseEnabled },
  async (t) => {
    const { management, registration, pool } = await fixture(t);
    const old = "a".repeat(32),
      next = "b".repeat(32);
    await registration.begin(group, line);
    const g = (
      await pool.query(
        "UPDATE groups SET state='active',active_from=now(),revision=revision+1,sharing_enabled=true,collection_id=$1,acl_revision=1,binding_generation=1 RETURNING id",
        [old],
      )
    ).rows[0];
    const { AssetClient } = await import("../src/providers/asset.ts");
    let status = 503,
      code = "AST_UNAVAILABLE";
    const client = new AssetClient(
      "https://asset.invalid",
      "fixture",
      async () => Response.json({ error: { code } }, { status }),
    );
    registration.ports.collection = (id) => client.collection(id);
    for (const [s, c] of [
      [503, "AST_UNAVAILABLE"],
      [403, "AST_FORBIDDEN"],
      [404, "OTHER"],
    ] as const) {
      status = s;
      code = c;
      await assert.rejects(
        management.startSetup(actor, g.id),
        /dependency_unavailable/,
      );
    }
    status = 404;
    code = "AST_NOT_FOUND";
    const setup = await management.startSetup(actor, g.id);
    assert.equal(setup.state, "bootstrap");
    registration.ports.collection = async (id) => ({
      id,
      name: "新的資料夾",
      aclRevision: 1,
      bindingGeneration: 1,
      audience: [],
    });
    const draft = await management.configure(actor, setup.id, {
      sharing: true,
      collectionId: next,
      expectedRevision: setup.revision!,
    });
    assert.equal(draft.collectionId, next);
    assert.equal(
      (await pool.query("SELECT collection_id FROM groups WHERE id=$1", [g.id]))
        .rows[0].collection_id,
      old,
    );
  },
);

test(
  "unbound setup response identifies the binding bot without exposing group details",
  { skip: !databaseEnabled },
  async (t) => {
    const { pool, registration, management, change } = await fixture(t);
    const id = await registration.begin(group, line);
    const intent = await registration.read(id, line);
    const { default: Fastify } = await import("fastify");
    const { managementRoutes } =
      await import("../src/bootstrap/management-routes.ts");
    const app = Fastify();
    const credential = "a".repeat(64);
    managementRoutes(app, management, credential);
    t.after(() => app.close());
    change(true, false, 2);
    for (const bookingOnly of [true, false]) {
      await pool.query("UPDATE groups SET booking_only=$1 WHERE id=$2", [
        bookingOnly,
        intent.group_id,
      ]);
      const response = await app.inject({
        method: "GET",
        url: `/api/line/harness/admin/setups/${id}`,
        headers: {
          "x-hhc-harness-gateway-token": credential,
          "x-hhc-principal-type": "user",
          "x-hhc-auth-provider": "account-api",
          "x-hhc-user-id": actor,
        },
      });
      assert.equal(response.statusCode, 200);
      assert.deepEqual(response.json(), {
        id,
        state: "binding_required",
        expiresAt: intent.expires_at.toISOString(),
        bookingOnly,
      });
    }
  },
);

test(
  "attention includes current index failures without changing publication access or retry eligibility",
  { skip: !databaseEnabled },
  async (t) => {
    const { management, pool } = await fixture(t);
    const destination = "index-folder";
    const g = (
      await pool.query(
        "INSERT INTO groups(channel_id,line_group_id,state,active_from,sharing_enabled,collection_id,acl_revision,binding_generation) VALUES('channel',$1,'active',$2,true,$3,1,1) RETURNING id",
        [group, now, destination],
      )
    ).rows[0].id;
    const id = (
      await pool.query(
        "INSERT INTO sources(group_id,message_id,kind,file_name,state,published_at,expires_at,publication_collection_id,publication_acl_revision,publication_binding_generation,asset_id,asset_etag) VALUES($1,'index-file','file','slides.pdf','ready',$2,$2::timestamptz+interval '2160 hours',$3,1,1,'asset','etag') RETURNING id",
        [g, now, destination],
      )
    ).rows[0].id;
    await pool.query(
      "INSERT INTO publications(source_id,collection_id,item_id,source_revision,group_revision,acl_revision,binding_generation,state,created_at) VALUES($1,$2,'active-item',1,1,1,1,'active',$3)",
      [id, destination, now],
    );
    await pool.query(
      "INSERT INTO jobs(source_id,kind,state,runtime_generation,source_revision,created_at) VALUES($1,'index','failed',1,1,$2)",
      [id, now],
    );
    const attention = async () =>
      (await management.files.search(actor, { attentionOnly: true })).files;
    const [failed] = await attention();
    assert.ok(failed);
    assert.equal(failed.indexStatus, "failed");
    assert.equal(failed.status, "available");
    assert.equal(failed.itemId, "active-item");
    assert.equal(failed.canRemove, true);
    assert.equal(failed.canRetry, false);
    await assert.rejects(
      management.files.mutate(actor, id, "retry", {
        operationId: "abcde123-1111-4111-8111-111111111111",
        expectedRevision: failed.revision,
      }),
      /management_changed/,
    );
    for (const [runtime, revision] of [
      [2, 1],
      [1, 2],
    ]) {
      await pool.query(
        "UPDATE jobs SET runtime_generation=$2,source_revision=$3 WHERE source_id=$1",
        [id, runtime, revision],
      );
      assert.deepEqual(await attention(), []);
    }
    await pool.query(
      "UPDATE jobs SET state='completed',runtime_generation=1,source_revision=1 WHERE source_id=$1",
      [id],
    );
    await pool.query(
      "INSERT INTO source_indexes(source_id,source_revision,runtime_generation,extractor_version,state,code,terms,indexed_at) VALUES($1,1,1,'v1','failed','internal_failure',ARRAY[]::text[],$2)",
      [id, now],
    );
    assert.equal((await attention())[0]?.indexStatus, "failed");
    for (const [runtime, revision] of [
      [2, 1],
      [1, 2],
    ]) {
      await pool.query(
        "UPDATE source_indexes SET runtime_generation=$2,source_revision=$3 WHERE source_id=$1",
        [id, runtime, revision],
      );
      assert.deepEqual(await attention(), []);
    }
    await pool.query(
      "UPDATE source_indexes SET runtime_generation=1,source_revision=1 WHERE source_id=$1",
      [id],
    );
    await pool.query("UPDATE jobs SET state='failed' WHERE source_id=$1", [id]);
    await pool.query(
      "UPDATE source_indexes SET state='ready' WHERE source_id=$1",
      [id],
    );
    assert.deepEqual(await attention(), []);
    await pool.query(
      "UPDATE source_indexes SET state='failed' WHERE source_id=$1",
      [id],
    );
    await pool.query("UPDATE groups SET state='paused' WHERE id=$1", [g]);
    assert.deepEqual(await attention(), []);
    await pool.query("UPDATE groups SET state='active' WHERE id=$1", [g]);
    await pool.query(
      "UPDATE publications SET state='revoked' WHERE source_id=$1",
      [id],
    );
    assert.deepEqual(await attention(), []);
    await pool.query("UPDATE groups SET state='deleting' WHERE id=$1", [g]);
    assert.deepEqual(await attention(), []);
    const [removed] = (await management.files.search(actor, {})).files;
    assert.ok(removed && !("indexStatus" in removed));
  },
);

test(
  "group readers response identifies the ACL destination during rebinding",
  { skip: !databaseEnabled },
  async (t) => {
    const { pool, registration, management } = await fixture(t);
    const id = (
      await pool.query(
        "INSERT INTO groups(channel_id,line_group_id,state,active_from,sharing_enabled,collection_id,acl_revision,binding_generation) VALUES('channel',$1,'active',$2,true,'folder-a',1,1) RETURNING id",
        [group, now],
      )
    ).rows[0].id;
    registration.ports.collection = async (folder) => {
      const subject = folder === "folder-a" ? "reader-a" : "reader-b";
      return {
        id: folder,
        bindingGeneration: 1,
        aclRevision: 1,
        audience: [subject],
        readers: [{ id: folder + "-acl", type: "role", subjectId: subject }],
      };
    };
    registration.ports.subject = async (_actor, type, subject) => {
      if (subject === "reader-a")
        await pool.query(
          "UPDATE groups SET collection_id='folder-b', revision=revision+1 WHERE id=$1",
          [id],
        );
      return { id: subject, type, label: subject };
    };
    const { default: Fastify } = await import("fastify");
    const { managementRoutes } =
      await import("../src/bootstrap/management-routes.ts");
    const app = Fastify();
    const token = "a".repeat(64);
    managementRoutes(app, management, token);
    t.after(() => app.close());
    for (const [folder, reader] of [
      ["folder-a", "reader-a"],
      ["folder-b", "reader-b"],
    ] as const) {
      const res = await app.inject({
        method: "GET",
        url: `/api/line/harness/admin/groups/${id}/readers`,
        headers: {
          "x-hhc-harness-gateway-token": token,
          "x-hhc-user-id": actor,
          "x-hhc-principal-type": "user",
          "x-hhc-auth-provider": "account-api",
        },
      });
      assert.equal(res.statusCode, 200);
      assert.deepEqual(res.json(), {
        collectionId: folder,
        readers: [
          {
            id: folder + "-acl",
            type: "role",
            subjectId: reader,
            label: reader,
          },
        ],
      });
    }
  },
);

test(
  "setup accepts only distinct users in a bounded batch and protects drafts from older clients",
  { skip: !databaseEnabled },
  async (t) => {
    const { registration, management, pool } = await fixture(t);
    const id = await registration.begin(group, line);
    const { default: Fastify } = await import("fastify");
    const { managementRoutes } =
      await import("../src/bootstrap/management-routes.ts");
    const app = Fastify();
    app.removeContentTypeParser("application/json");
    app.addContentTypeParser(
      "application/json",
      { parseAs: "buffer" },
      (_, body, done) => done(null, body),
    );
    const credential = "a".repeat(64);
    managementRoutes(app, management, credential);
    t.after(() => app.close());
    const request = (payload?: object) =>
      app.inject({
        method: payload ? "PUT" : "GET",
        url: `/api/line/harness/admin/setups/${id}`,
        headers: {
          "x-hhc-harness-gateway-token": credential,
          "x-hhc-principal-type": "user",
          "x-hhc-auth-provider": "account-api",
          "x-hhc-user-id": actor,
        },
        payload,
      });
    const users = Array.from({ length: 6 }, (_, i) => ({
      type: "user",
      id: `22222222-2222-4222-8222-22222222222${i}`,
    }));
    registration.ports.collection = async (id) => ({
      id,
      aclRevision: 1,
      bindingGeneration: 1,
      audience: [`user:${users[5]!.id}`],
    });
    registration.ports.subject = async (_, type, id) => ({
      type,
      id,
      label: `Reader ${id.slice(-1)}`,
    });
    registration.ports.addReaders = async () =>
      assert.fail("draft must not apply ACLs");
    const config = {
      sharing: true,
      collectionId: "folder",
      expectedRevision: 1,
    };
    const addReaders = users.slice(0, 5);
    assert.equal((await request()).json().maxUserReaders, 5);
    for (const invalid of [
      { addReaders: [] },
      { addReaders: users.slice(0, 1) },
      { addReaders: users },
      { addReaders: [users[0], users[0]] },
      { addReaders: [users[0], null] },
      { addReaders: [users[0], { ...users[1], type: "role" }] },
      { addReaders: [users[0], { ...users[1], label: "forged" }] },
      { addReaders, addReader: users[1] },
      { addReaders, sharing: false },
    ])
      assert.equal((await request({ ...config, ...invalid })).statusCode, 400);
    assert.equal(
      (await request({ ...config, addReaders: users.slice(4) })).statusCode,
      409,
    );
    assert.equal((await request({ ...config, addReaders })).statusCode, 200);
    const draft = (await request()).json();
    assert.deepEqual(
      draft.addReaders,
      addReaders.map((u, i) => ({ ...u, label: `Reader ${i}` })),
    );
    assert.equal(draft.addReader, undefined);
    assert.equal(draft.revision, 2);
    const update = { ...config, expectedRevision: 2 };
    assert.equal((await request(update)).statusCode, 409);
    assert.equal(
      (await request({ ...update, addReader: users[0] })).statusCode,
      409,
    );
    assert.deepEqual((await request()).json(), draft);
    const cleared = await request({ ...update, maxUserReaders: 5 });
    assert.equal(cleared.statusCode, 200);
    assert.equal(cleared.json().addReaders, undefined);
    await pool.query("UPDATE groups SET booking_only=true");
    assert.equal(
      (await request({ ...config, expectedRevision: 3, addReaders }))
        .statusCode,
      409,
    );
  },
);
