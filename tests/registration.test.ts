import assert from "node:assert/strict";
import { test } from "node:test";
import { database, databaseEnabled } from "./database.ts";
import { Store } from "../src/persistence/store.ts";
import { ReplyTokenCipher } from "../src/reply/token.ts";
import { Deliveries } from "../src/reply/deliveries.ts";
import { Registration } from "../src/domain/registration.ts";
const now = new Date("2026-11-12T12:00:00Z");
const line = `U${"a".repeat(32)}`,
  group = `C${"c".repeat(32)}`;
async function fixture(t: Parameters<typeof database>[0]) {
  const pool = await database(t);
  await pool.query("UPDATE runtime_state SET mode='open'");
  const store = new Store(
    pool,
    new ReplyTokenCipher("a".repeat(64)),
    "channel",
    () => now,
  );
  const deliveries = new Deliveries(store);
  const state = {
    admin: true,
    member: true,
    adminRevision: 1,
    binding: 1,
    acl: 1,
    sends: 0,
    failSend: false,
    afterSend: async () => {},
  };
  const registration = new Registration(store, {
    authority: async () => ({
      actorUserId: "11111111-1111-4111-8111-111111111111",
      bindingGeneration: state.binding,
      adminAuthorizationRevision: state.adminRevision,
      allowed: state.admin,
      bound: true,
    }),
    member: async () => state.member,
    collection: async (id: string) => ({
      id,
      aclRevision: state.acl,
      bindingGeneration: 1,
      audience: ["role:readers"],
    }),
    send: async () => {
      state.sends++;
      await state.afterSend();
      if (state.failSend) throw new Error("network");
    },
  });
  const intent = await registration.begin(group, line);
  async function delivery(eventId = "confirmation") {
    const id = await store.transaction((c) =>
      deliveries.create(c, {
        eventId,
        token: "token",
        publishedAt: now,
        actorId: line,
        scopeId: group,
      }),
    );
    assert.ok(id);
    return id;
  }
  return { pool, registration, state, intent, delivery };
}
test(
  "group-first setup only activates after same actor preview, successful Reply and unchanged approval",
  { skip: !databaseEnabled },
  async (t) => {
    const { pool, registration, intent, delivery, state } = await fixture(t);
    await registration.configure(intent, line, { sharing: false });
    const preview = await registration.preview(intent, line, group);
    assert.match(preview.text, /90/);
    assert.match(preview.text, /掃描/);
    assert.match(preview.text, /不分享至 Presenter/);
    assert.doesNotMatch(preview.text, /＋ → LINE 群組資料夾/);
    await registration.confirm(
      intent,
      preview.token,
      line,
      group,
      await delivery(),
    );
    assert.equal(state.sends, 1);
    assert.equal(
      (await pool.query("SELECT state FROM groups")).rows[0].state,
      "active",
    );
    await assert.rejects(
      registration.confirm(
        intent,
        preview.token,
        line,
        group,
        await delivery("duplicate"),
      ),
    );
    assert.equal(state.sends, 1);
    assert.equal(
      (await pool.query("SELECT count(*)::int AS n FROM audit_outbox")).rows[0]
        .n,
      2,
    );
  },
);
test(
  "foreign actor/group, nonmember, binding/admin changes and stale ACL cannot announce",
  { skip: !databaseEnabled },
  async (t) => {
    const { registration, intent, delivery, state } = await fixture(t);
    await registration.configure(intent, line, {
      sharing: true,
      collectionId: "22222222-2222-4222-8222-222222222222",
    });
    const preview = await registration.preview(intent, line, group);
    const id = await delivery();
    await assert.rejects(
      registration.confirm(
        intent,
        preview.token,
        `U${"b".repeat(32)}`,
        group,
        id,
      ),
    );
    await assert.rejects(
      registration.confirm(
        intent,
        preview.token,
        line,
        `C${"d".repeat(32)}`,
        id,
      ),
    );
    state.member = false;
    await assert.rejects(
      registration.confirm(intent, preview.token, line, group, id),
    );
    state.member = true;
    state.adminRevision++;
    await assert.rejects(
      registration.confirm(intent, preview.token, line, group, id),
    );
    state.adminRevision--;
    state.binding++;
    await assert.rejects(
      registration.confirm(intent, preview.token, line, group, id),
    );
    state.binding--;
    state.acl++;
    await assert.rejects(
      registration.confirm(intent, preview.token, line, group, id),
    );
    assert.equal(state.sends, 0);
  },
);
test(
  "ambiguous announcement and post-announcement authority changes remain inactive",
  { skip: !databaseEnabled },
  async (t) => {
    for (const failure of ["network", "role"] as const) {
      await t.test(failure, async (t) => {
        const { pool, registration, intent, delivery, state } =
          await fixture(t);
        await registration.configure(intent, line, { sharing: false });
        const preview = await registration.preview(intent, line, group);
        if (failure === "network") state.failSend = true;
        else
          state.afterSend = async () => {
            state.adminRevision++;
          };
        await assert.rejects(
          registration.confirm(
            intent,
            preview.token,
            line,
            group,
            await delivery(),
          ),
        );
        assert.notEqual(
          (await pool.query("SELECT state FROM groups")).rows[0].state,
          "active",
        );
        assert.equal(state.sends, 1);
      });
    }
  },
);
test(
  "collection reservation is unique across groups including pending approvals",
  { skip: !databaseEnabled },
  async (t) => {
    const { registration, intent } = await fixture(t);
    const other = await registration.begin(`C${"d".repeat(32)}`, line);
    const config = {
      sharing: true,
      collectionId: "22222222-2222-4222-8222-222222222222",
    };
    const outcomes = await Promise.allSettled([
      registration.configure(intent, line, config),
      registration.configure(other, line, config),
    ]);
    assert.equal(outcomes.filter((o) => o.status === "fulfilled").length, 1);
  },
);

test(
  "confirmation expires and group mutation after announcement blocks activation",
  { skip: !databaseEnabled },
  async (t) => {
    const { pool, registration, intent, delivery, state } = await fixture(t);
    await registration.configure(intent, line, { sharing: false });
    let preview = await registration.preview(intent, line, group);
    await pool.query("UPDATE setup_intents SET confirmation_expires_at=$1", [
      new Date(now.getTime() - 1),
    ]);
    await assert.rejects(
      registration.confirm(
        intent,
        preview.token,
        line,
        group,
        await delivery("expired"),
      ),
    );
    preview = await registration.preview(intent, line, group);
    state.afterSend = async () => {
      await pool.query("UPDATE groups SET state='left',revision=revision+1");
    };
    await assert.rejects(
      registration.confirm(
        intent,
        preview.token,
        line,
        group,
        await delivery("changed"),
      ),
    );
    assert.equal(
      (await pool.query("SELECT state FROM groups")).rows[0].state,
      "left",
    );
  },
);
test(
  "activation and audit outbox roll back together",
  { skip: !databaseEnabled },
  async (t) => {
    const { pool, registration, intent, delivery } = await fixture(t);
    await registration.configure(intent, line, { sharing: false });
    const preview = await registration.preview(intent, line, group);
    await pool.query(
      "CREATE FUNCTION fail_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'synthetic'; END $$; CREATE TRIGGER fail_audit BEFORE INSERT ON audit_outbox FOR EACH ROW EXECUTE FUNCTION fail_audit()",
    );
    await assert.rejects(
      registration.confirm(
        intent,
        preview.token,
        line,
        group,
        await delivery(),
      ),
    );
    assert.equal(
      (await pool.query("SELECT state FROM groups")).rows[0].state,
      "pending",
    );
  },
);

test(
  "sharing changes retain the same destination when disabled and never migrate historical publications",
  { skip: !databaseEnabled },
  async (t) => {
    const { pool, registration, intent, delivery } = await fixture(t);
    const collection = "22222222-2222-4222-8222-222222222222";
    await registration.configure(intent, line, {
      sharing: true,
      collectionId: collection,
    });
    let p = await registration.preview(intent, line, group);
    await registration.confirm(
      intent,
      p.token,
      line,
      group,
      await delivery("first"),
    );
    const off = await registration.begin(group, line);
    await registration.configure(off, line, { sharing: false });
    p = await registration.preview(off, line, group);
    await registration.confirm(
      off,
      p.token,
      line,
      group,
      await delivery("off"),
    );
    let g = (await pool.query("SELECT * FROM groups")).rows[0];
    assert.equal(g.collection_id, collection);
    assert.equal(g.sharing_enabled, false);
    const on = await registration.begin(group, line);
    await registration.configure(on, line, {
      sharing: true,
      collectionId: collection,
    });
    p = await registration.preview(on, line, group);
    assert.match(p.text, /重啟或切回.*未到期且未撤銷/);
    await registration.confirm(on, p.token, line, group, await delivery("on"));
    const move = await registration.begin(group, line);
    await registration.configure(move, line, {
      sharing: true,
      collectionId: "33333333-3333-4333-8333-333333333333",
    });
    p = await registration.preview(move, line, group);
    assert.match(p.text, /更換資料夾會停止原分享/);
    assert.match(p.text, /＋ → LINE 群組資料夾/);
    await registration.confirm(
      move,
      p.token,
      line,
      group,
      await delivery("move"),
    );
    g = (await pool.query("SELECT * FROM groups")).rows[0];
    assert.equal(g.collection_id, "33333333-3333-4333-8333-333333333333");
    assert.equal(
      (await pool.query("SELECT count(*)::int n FROM collection_reservations"))
        .rows[0].n,
      2,
    );
  },
);

test(
  "ACL expansion waits for original group announcement and exact current subject; ambiguous mutation stays closed",
  { skip: !databaseEnabled },
  async (t) => {
    for (const mode of [
      "success",
      "reply_unknown",
      "mutation_unknown",
      "role_changed",
    ] as const)
      await t.test(mode, async (t) => {
        const f = await fixture(t);
        const id = "33333333-3333-4333-8333-333333333333";
        let additions = 0;
        const audience = ["role:readers"];
        f.registration.ports.subject = async (_actor, type, subjectId) => ({
          id: subjectId,
          type,
          label: "群組讀者",
        });
        f.registration.ports.collection = async (collectionId) => ({
          id: collectionId,
          aclRevision: f.state.acl,
          bindingGeneration: 1,
          audience: [...audience],
        });
        f.registration.ports.addReader = async (
          _collection,
          subject,
          expected,
        ) => {
          assert.equal(f.state.sends, 1);
          assert.equal(expected, 1);
          additions++;
          audience.push(`${subject.type}:${subject.id}`);
          f.state.acl++;
          if (mode === "mutation_unknown") throw Error("unknown");
          if (mode === "role_changed") f.state.adminRevision++;
        };
        await f.registration.configure(f.intent, line, {
          sharing: true,
          collectionId: "22222222-2222-4222-8222-222222222222",
          addReader: { type: "role", id },
        });
        assert.equal(additions, 0);
        const p = await f.registration.preview(f.intent, line, group);
        assert.match(p.text, /群組讀者/);
        assert.match(p.text, /新讀者也能看分享中的舊檔/);
        f.state.failSend = mode === "reply_unknown";
        const confirmation = f.registration.confirm(
          f.intent,
          p.token,
          line,
          group,
          await f.delivery(),
        );
        if (mode === "success") await confirmation;
        else await assert.rejects(confirmation);
        assert.equal(additions, mode === "reply_unknown" ? 0 : 1);
        const g = (await f.pool.query("SELECT * FROM groups")).rows[0];
        assert.equal(g.state === "active", mode === "success");
        if (mode === "success") assert.equal(g.acl_revision, "2");
      });
  },
);

test(
  "draft configuration and its audit fact roll back atomically",
  { skip: !databaseEnabled },
  async (t) => {
    const { pool, registration, intent } = await fixture(t);
    await pool.query(
      "CREATE FUNCTION reject_draft_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'synthetic'; END $$; CREATE TRIGGER reject_draft_audit BEFORE INSERT ON audit_outbox FOR EACH ROW EXECUTE FUNCTION reject_draft_audit()",
    );
    await assert.rejects(
      registration.configure(intent, line, { sharing: false }),
    );
    assert.equal(
      (
        await pool.query("SELECT state FROM setup_intents WHERE id=$1", [
          intent,
        ])
      ).rows[0].state,
      "bootstrap",
    );
    assert.equal(
      (await pool.query("SELECT count(*)::int AS n FROM audit_outbox")).rows[0]
        .n,
      0,
    );
  },
);

test(
  "abandoned draft reservations are reclaimed but unknown effects retain ownership",
  { skip: !databaseEnabled },
  async (t) => {
    const { pool, registration, intent } = await fixture(t);
    const x = "collection-x",
      y = "collection-y",
      other = `C${"d".repeat(32)}`;
    await registration.configure(intent, line, {
      sharing: true,
      collectionId: x,
    });
    await registration.configure(intent, line, {
      sharing: true,
      collectionId: y,
    });
    const second = await registration.begin(other, line);
    await registration.configure(second, line, {
      sharing: true,
      collectionId: x,
    });
    await pool.query("UPDATE setup_intents SET expires_at=$2 WHERE id=$1", [
      second,
      new Date(now.getTime() - 1),
    ]);
    await registration.configure(intent, line, {
      sharing: true,
      collectionId: x,
    });
    await pool.query(
      "UPDATE setup_intents SET state='unknown',expires_at=$2 WHERE id=$1",
      [intent, new Date(now.getTime() - 1)],
    );
    const third = await registration.begin(other, line);
    await assert.rejects(
      registration.configure(third, line, { sharing: true, collectionId: x }),
    );
  },
);

test(
  "active setup ACL expansion fences a staged publication and resumes the same identity",
  { skip: !databaseEnabled },
  async (t) => {
    const f = await fixture(t),
      collection = "c".repeat(32),
      reader = "33333333-3333-4333-8333-333333333333";
    await f.pool.query("UPDATE runtime_state SET ingest_floor=$1", [now]);
    await f.registration.configure(f.intent, line, {
      sharing: true,
      collectionId: collection,
    });
    let preview = await f.registration.preview(f.intent, line, group);
    await f.registration.confirm(
      f.intent,
      preview.token,
      line,
      group,
      await f.delivery("initial"),
    );
    const store = f.registration.store;
    await store.ingest({
      id: "expansion-event",
      type: "message",
      scope: "group",
      scopeId: group,
      publishedAt: now,
      message: {
        id: "expansion-message",
        type: "file",
        fileName: "file.pdf",
        mentionsBot: false,
      },
    });
    await f.pool.query(
      "UPDATE sources SET state='ready',asset_id=$1,asset_etag='etag'",
      ["a".repeat(32)],
    );
    await f.pool.query(
      "INSERT INTO jobs(source_id,kind,runtime_generation,source_revision,created_at,available_at) SELECT id,'publish',1,revision,$1,$1 FROM sources",
      [now],
    );
    const { PublicationWorker } = await import("../src/worker/publication.ts");
    type Remote = import("../src/worker/publication.ts").PublicationRecord;
    let remote: Remote | undefined,
      stages = 0,
      release!: () => void,
      entered!: () => void;
    const waiting = new Promise<void>((r) => {
        release = r;
      }),
      started = new Promise<void>((r) => {
        entered = r;
      });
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
        entered();
        await waiting;
        return remote;
      },
      activate: async () => {
        remote = { ...remote!, state: "active" };
        return remote;
      },
    });
    const work = worker.processOne();
    await started;
    const audience = ["role:readers"];
    f.registration.ports.subject = async (_a, type, id) => ({
      id,
      type,
      label: "Reader",
    });
    f.registration.ports.collection = async (id) => ({
      id,
      aclRevision: f.state.acl,
      bindingGeneration: 1,
      audience: [...audience],
    });
    f.registration.ports.addReader = async (_id, subject) => {
      f.state.acl++;
      audience.push(`${subject.type}:${subject.id}`);
    };
    const intent = await f.registration.begin(group, line);
    await f.registration.configure(intent, line, {
      sharing: true,
      collectionId: collection,
      addReader: { type: "role", id: reader },
    });
    preview = await f.registration.preview(intent, line, group);
    await f.registration.confirm(
      intent,
      preview.token,
      line,
      group,
      await f.delivery("expansion"),
    );
    release();
    await work;
    await worker.processOne();
    assert.equal(
      (await f.pool.query("SELECT state FROM jobs WHERE kind='publish'"))
        .rows[0].state,
      "completed",
    );
    assert.equal(
      (await f.pool.query("SELECT count(*)::int n FROM publications")).rows[0]
        .n,
      1,
    );
    assert.equal(stages, 1);
    assert.equal(remote?.state, "active");
  },
);

test(
  "sharing confirmation identifies existing folder readers and falls back to IDs if name lookup fails",
  { skip: !databaseEnabled },
  async (t) => {
    const { registration, intent } = await fixture(t);
    const reader = "22222222-2222-4222-8222-222222222222";
    registration.ports.collection = async (id) => ({
      id,
      aclRevision: 1,
      bindingGeneration: 1,
      audience: [`role:${reader}`],
    });
    registration.ports.subject = async (_actor, type, id) => ({
      id,
      type,
      label: "影音同工",
    });
    await registration.configure(intent, line, {
      sharing: true,
      collectionId: "a".repeat(32),
    });
    assert.match(
      (await registration.preview(intent, line, group)).text,
      /影音同工/,
    );
    registration.ports.subject = async () => {
      throw Error("unavailable");
    };
    assert.match(
      (await registration.preview(intent, line, group)).text,
      new RegExp(reader),
    );
  },
);

test(
  "switching a draft validates the actual LINE notice using the newly approved folder",
  { skip: !databaseEnabled },
  async (t) => {
    const { registration, intent } = await fixture(t);
    const old = "a".repeat(32),
      next = "b".repeat(32),
      name = "新".repeat(100);
    await registration.configure(intent, line, {
      sharing: true,
      collectionId: old,
    });
    const draft = await registration.read(intent, line);
    const calls: string[] = [];
    let audience: string[] = [];
    registration.ports.collection = async (id) => {
      calls.push(id);
      if (id !== next) throw Error("old_folder_gone");
      return { id, name, aclRevision: 1, bindingGeneration: 1, audience };
    };
    // Measure the compact notice to test its exact upper bound.
    const sample = Array<string>(20).fill("x".repeat(206));
    const baseline =
      (
        await registration.notice({
          ...draft,
          collection_id: next,
          audience: sample,
        })
      ).length -
      sample.join("、").length +
      1;
    // The original notice used 246 fixed characters plus the group, folder and audience.
    assert.ok(
      baseline <= 246 + (draft.group_name ?? "本群組").length + name.length + 1,
    );
    const length = 4500 - baseline + 2;
    audience = Array.from({ length: 20 }, (_, i) =>
      "x".repeat(
        Math.floor((length - 19) / 20) + (i < (length - 19) % 20 ? 1 : 0),
      ),
    );
    calls.length = 0;
    await assert.rejects(
      registration.configure(intent, line, {
        sharing: true,
        collectionId: next,
      }),
      /audience_too_large/,
    );
    assert.deepEqual(calls, [next]);
    audience[0] = audience[0]!.slice(1);
    calls.length = 0;
    await registration.configure(intent, line, {
      sharing: true,
      collectionId: next,
    });
    assert.deepEqual(calls, [next]);
    const { text } = await registration.preview(intent, line, group);
    assert.equal(text.length, 4500);
    assert.ok(text.includes(name));
    assert.ok(text.includes([...audience].sort().join("、")));
    assert.match(text, /停.*分享/);
    assert.match(text, /舊檔/);
  },
);

test(
  "preserves the full audience for a large pre-existing sharing draft",
  { skip: !databaseEnabled },
  async (t) => {
    const { registration, intent, delivery } = await fixture(t);
    const audience = Array.from(
      { length: 100 },
      (_, i) => "user:11111111-1111-4111-8111-" + String(i).padStart(12, "0"),
    );
    registration.ports.collection = async (id) => ({
      id,
      name: "主日",
      aclRevision: 1,
      bindingGeneration: 1,
      audience,
    });
    await registration.configure(intent, line, {
      sharing: true,
      collectionId: "a".repeat(32),
    });
    const preview = await registration.preview(intent, line, group);
    assert.ok(preview.text.length <= 4500);
    assert.ok(preview.text.includes([...audience].sort().join("、")));
    assert.match(preview.text, /90/);
    assert.match(preview.text, /不掃描/);
    assert.match(preview.text, /舊檔/);
    await registration.confirm(
      intent,
      preview.token,
      line,
      group,
      await delivery(),
    );
  },
);

test(
  "group approval applies every new user in one ACL batch only after the announcement",
  { skip: !databaseEnabled },
  async (t) => {
    for (const mode of [
      "success",
      "changed",
      "group_changed",
      "partial",
      "unknown",
      "reply_failed",
    ] as const)
      await t.test(mode, async (t) => {
        const f = await fixture(t);
        const ids = [
          "11111111-1111-4111-8111-111111111111",
          "22222222-2222-4222-8222-222222222222",
        ];
        const audience = ["role:readers"];
        let changed = false,
          calls = 0;
        f.registration.ports.subject = async (_, type, id) => ({
          id,
          type,
          label: id === ids[0] ? "甲" : changed ? "丙" : "乙",
        });
        f.registration.ports.collection = async (id) => ({
          id,
          aclRevision: f.state.acl,
          bindingGeneration: 4,
          audience: [...audience],
        });
        f.registration.ports.addReaders = async (
          folder,
          users,
          expected,
          binding,
          key,
          actor,
        ) => {
          calls++;
          assert.equal(f.state.sends, 1);
          assert.equal(folder, "folder");
          assert.deepEqual(users, ids);
          assert.equal(expected, 1);
          assert.equal(binding, 4);
          assert.match(key, /^[0-9a-f]{64}$/);
          assert.equal(actor, ids[0]);
          if (mode === "unknown") throw Error("timeout");
          f.state.acl += users.length;
          for (const id of mode === "partial" ? users.slice(0, 1) : users)
            audience.push(`user:${id}`);
        };
        await f.registration.configure(f.intent, line, {
          sharing: true,
          collectionId: "folder",
          addReaders: ids.map((id) => ({ id, type: "user" })),
        });
        const preview = await f.registration.preview(f.intent, line, group);
        assert.match(preview.text, /新增讀者：使用者：甲、使用者：乙/);
        assert.match(preview.text, /多媒體 → 文件 → 首頁/);
        assert.equal(calls, 0);
        f.state.failSend = mode === "reply_failed";
        f.state.afterSend = async () => {
          changed = mode === "changed";
          if (mode === "group_changed")
            await f.pool.query("UPDATE groups SET revision=revision+1");
        };
        const confirmation = f.registration.confirm(
          f.intent,
          preview.token,
          line,
          group,
          await f.delivery(),
        );
        if (mode === "success") await confirmation;
        else await assert.rejects(confirmation);
        assert.equal(
          calls,
          mode === "changed" ||
            mode === "group_changed" ||
            mode === "reply_failed"
            ? 0
            : 1,
        );
        const g = (await f.pool.query("SELECT state,acl_revision FROM groups"))
          .rows[0];
        assert.equal(g.state === "active", mode === "success");
        if (mode === "success") assert.equal(g.acl_revision, "3");
      });
  },
);
