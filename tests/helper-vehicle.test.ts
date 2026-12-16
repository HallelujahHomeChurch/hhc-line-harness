import { BookingLiff } from "../src/bootstrap/booking-liff.ts";
import type { BookingClient } from "../src/providers/booking.ts";
import { DependencyError } from "../src/providers/http.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { database, databaseEnabled } from "./database.ts";
import { Store } from "../src/persistence/store.ts";
import { ReplyTokenCipher } from "../src/reply/token.ts";
import { Interactions } from "../src/domain/interactions.ts";
import { Bookings } from "../src/domain/booking.ts";
import {
  helperVehicle,
  loadHelperVehicle,
} from "../src/bootstrap/helper-vehicle.ts";
import { LineClient } from "../src/providers/line.ts";
import type { ReplyAction } from "../src/providers/line.ts";
import type { LineEvent } from "../src/domain/events.ts";
const group = "C" + "4".repeat(32),
  channel = "U" + "7".repeat(32);
const config = { group, resource: "van", previousChannel: "12345" };
test("helper group is one explicit scope with no vehicle webhook or overlapping accounts", () => {
  const env = { HELPER_VEHICLE_CONFIG: JSON.stringify(config) };
  assert.deepEqual(loadHelperVehicle(env, []), config);
  const valid = {
    ...env,
    LINE_LOGIN_CHANNEL_ID: "900",
    LINE_LIFF_ID: "900-oldapp",
    HELPER_VEHICLE_LIFF_ID: "900-booking",
  };
  assert.equal(loadHelperVehicle(valid, [])?.liffId, "900-booking");
  for (const bad of ["900-oldapp", "901-wrong", "900-", ""])
    assert.throws(() =>
      loadHelperVehicle({ ...valid, HELPER_VEHICLE_LIFF_ID: bad }, []),
    );
  assert.throws(() =>
    loadHelperVehicle({ ...valid, HELPER_VEHICLE_CONFIG: undefined }, []),
  );
  for (const other of [
    { ...config, group: "other" },
    { ...config, previousChannel: channel },
    { ...config, resource: "" },
    { ...config, extra: 1 },
  ])
    assert.throws(() =>
      loadHelperVehicle({ HELPER_VEHICLE_CONFIG: JSON.stringify(other) }, []),
    );
  assert.throws(() =>
    loadHelperVehicle({ ...env, BOOKING_VEHICLE_CONFIG: "{}" }, []),
  );
});
test(
  "dedicated group switches on signed join, carries no general messages and confirms only for the original actor",
  { skip: !databaseEnabled },
  async (t) => {
    const pool = await database(t),
      actor = "U" + "1".repeat(32),
      other = "U" + "2".repeat(32),
      owner = randomUUID();
    let now = new Date("2026-12-01T01:00:00Z");
    const store = new Store(
      pool,
      new ReplyTokenCipher("a".repeat(64)),
      channel,
      () => now,
    );
    await pool.query("UPDATE runtime_state SET mode='open',ingest_floor=$1", [
      now,
    ]);
    await pool.query(
      "INSERT INTO groups(channel_id,line_group_id,state,active_from,booking_only) VALUES($1,$2,'active',$3,true)",
      [config.previousChannel, group, now],
    );
    const assigned: Record<string, string[]> = {};
    let member = true,
      enabled = true,
      gen = 1,
      mode: "automatic" | "manual" = "automatic",
      writes = 0,
      reads = 0;
    const start = "2026-12-22T02:00:00Z",
      end = "2026-12-22T03:00:00Z";
    const identity = () => ({ actorUserId: owner, bindingGeneration: gen });
    const committed = {
      id: randomUUID(),
      resourceKey: "van",
      startsAt: start,
      endsAt: end,
      status: "approved" as const,
    };
    let purpose: string | null = null,
      custom = "",
      busy = false;
    let conflict = false;
    let selected: string | null = "van",
      from: string | null = start;
    const records = new Set<string>();
    const bookings = new Bookings(store, assigned, {
      helperVehicle: true,
      vehicleHistoryUrl: "https://booking.invalid/reservations",
      member: async () => member,
      interpret: async () => ({
        action: "reserve",
        resource: selected,
        from,
        to: end,
        purpose,
      }),
      client: {
        profile: "vehicle",
        resources: async () => {
          reads++;
          return {
            ...identity(),
            resources: [
              {
                key: "van",
                kind: "vehicle",
                timezone: "Asia/Taipei",
                name: "測試車",
                approvalMode: mode,
                groupVisible: false,
                vehicleGroupVisible: enabled,
              },
            ],
          };
        },
        availability: async () => ({
          ...identity(),
          busyIntervals: busy ? [{ startsAt: start, endsAt: end }] : [],
          groupVisible: false,
          vehicleGroupVisible: enabled,
        }),
        request: async (_, input, id) => {
          writes++;
          if (conflict)
            throw new DependencyError(409, "resource_time_conflict");
          records.add(id);
          custom = input.purpose;
          return committed;
        },
        status: async () => ({
          ...identity(),
          resources: [{ key: "van", name: "測試車" }],
          reservations: [committed],
        }),
      },
    });
    const answers: { text: string; actions?: ReplyAction[] }[] = [];
    const interactions = new Interactions(store, undefined, {
      bookings,
      adminOrigin: "https://admin.invalid",
      send: async (_, text, actions) => {
        answers.push({ text, actions });
      },
      binding: async () => {
        throw Error("unexpected");
      },
      finalize: async () => {},
    });
    const scoped = helperVehicle(store, config, assigned, interactions);
    await scoped.initialize();
    const event = async (changes: Partial<LineEvent>) => {
      const e: LineEvent = {
        id: randomUUID(),
        scopeId: group,
        scope: "group",
        type: "message",
        actorId: actor,
        publishedAt: now,
        replyToken: randomUUID(),
        ...changes,
      };
      await scoped.ingest(e);
      return interactions.processOne();
    };
    const ask = (text = "小哈 預約測試車 12 月 22 日 10:00 到 11:00") =>
      event({
        message: { id: randomUUID(), type: "text", text, mentionsBot: false },
      });
    const confirm = () => answers.at(-1)!.actions![0]!.data!;
    const click = (postback: string, actorId = actor) =>
      event({ type: "postback", postback, actorId });
    assert.equal(await ask(), false);
    await event({ type: "join", actorId: undefined });
    assert.equal(
      (
        await pool.query("SELECT state FROM groups WHERE channel_id=$1", [
          config.previousChannel,
        ])
      ).rows[0].state,
      "left",
    );
    for (const s of [
      "小哈 搜尋上週照片",
      "小哈 今天吃什麼",
      "場地預約 教室",
      "小哈 設定",
      "小哈 預約 測試車 驗證碼 123456",
      "小哈 預約測試車，驗證碼\n123456。",
    ])
      assert.equal(await ask(s), false);
    assert.equal(
      await event({
        message: { type: "image", mentionsBot: false, id: "img" },
      }),
      false,
    );
    assert.equal(await click("search:list:" + randomUUID()), false);
    assert.equal(reads, 0);
    const oldContexts = await pool.query("SELECT 1 FROM booking_contexts");
    assert.equal(oldContexts.rowCount, 0);
    let bound = true,
      lookups = 0,
      bindingCalls = 0;
    const isBound = async () => bound;
    bookings.ports.isBound = isBound;
    bookings.ports.liffId = "900-booking";
    const open = async (text: string) => {
      assert.equal(await ask(text), true);
      const answer = answers.at(-1)!;
      assert.ok(!answer.text.includes(owner) && !answer.text.includes(actor));
      const url = new URL(answer.actions![0]!.uri!);
      assert.equal(
        url.origin + url.pathname,
        "https://liff.line.me/900-booking",
      );
      return url.searchParams.get("context")!;
    };
    const ctx = await open("小哈 預約行事曆");
    let expireDuringLookup = "";
    const portal = new BookingLiff(
      store,
      assigned,
      bookings.ports.client as BookingClient,
      async (value) => value,
      async () => {
        if (++lookups === 2 && expireDuringLookup)
          await pool.query("DELETE FROM booking_contexts WHERE id=$1", [
            expireDuringLookup,
          ]);
        return member;
      },
      async () => {
        bindingCalls++;
        return "https://account.invalid/line/bind#token=fixture";
      },
      "https://booking.invalid",
      { isBound },
    );
    const call = (
      verb: "resources" | "bind" | "status",
      user = actor,
      id = ctx,
    ) => portal.call(verb, user, id, {});
    await assert.rejects(call("resources", other));
    await assert.rejects(call("bind"));
    assert.ok("resources" in (await call("resources")));
    await assert.rejects(
      portal.call("availability", actor, ctx, {
        resourceKey: "other",
        from: start,
        to: end,
      }),
    );
    enabled = false;
    await assert.rejects(call("status"));
    enabled = true;
    member = false;
    await assert.rejects(call("resources"));
    member = true;
    gen++;
    await assert.rejects(call("status"));
    expireDuringLookup = await open("小哈 預約行事曆");
    lookups = 0;
    await assert.rejects(
      portal.call(
        "requests",
        actor,
        expireDuringLookup,
        {
          resourceKey: "van",
          startsAt: start,
          endsAt: end,
          expectedApprovalMode: "automatic",
          purpose: "教會用車",
        },
        randomUUID(),
      ),
      { status: 403 },
    );
    assert.equal(lookups, 2);
    assert.equal(writes, 0);
    expireDuringLookup = "";
    const saved = bookings.ports.client.resources;
    bookings.ports.client.resources = async () => {
      throw new DependencyError(403);
    };
    await ask("小哈 我的預約");
    assert.equal(answers.at(-1)?.actions, undefined);
    bound = false;
    const unbound = await open("小哈 我的預約");
    await assert.rejects(call("resources", actor, unbound), {
      status: 403,
      publicCode: "booking_link_required",
    });
    bound = true;
    await assert.rejects(call("resources", actor, unbound), {
      status: 403,
      publicCode: undefined,
    });
    await assert.rejects(call("bind", actor, unbound), { status: 403 });
    assert.equal(bindingCalls, 0);
    bound = false;
    await assert.rejects(call("bind", other, unbound));
    assert.ok("bindingUrl" in (await call("bind", actor, unbound)));
    bookings.ports.client.resources = saved;
    await call("resources", actor, unbound);
    await assert.rejects(call("bind", actor, unbound));
    await pool.query("UPDATE booking_contexts SET expires_at=$1", [now]);
    await assert.rejects(call("resources", actor, unbound));
    await pool.query("DELETE FROM booking_contexts");
    assert.equal(writes, 0);
    for (const missing of ["name", "time", "future"]) {
      selected = missing === "name" ? null : "van";
      from =
        missing === "time"
          ? null
          : missing === "future"
            ? "2026-11-30T00:00:00Z"
            : start;
      await ask();
      assert.match(answers.at(-1)!.text, /小哈|未來/);
      assert.doesNotMatch(answers.at(-1)!.text, /綁定|預約助手|請提供用途/);
      assert.equal(answers.at(-1)!.actions, undefined);
    }
    from = start;
    assert.equal(await ask(), true);
    const first = confirm();
    assert.match(answers.at(-1)!.text, /預設.*教會用車/);
    assert.equal(writes, 0);
    await click(first, other);
    assert.equal(writes, 0);
    enabled = false;
    await click(first);
    assert.equal(writes, 0);
    enabled = true;
    gen++;
    await click(first);
    assert.equal(writes, 0);
    busy = true;
    await ask();
    assert.match(answers.at(-1)!.text, /占用/);
    assert.doesNotMatch(answers.at(-1)!.text, /可借空檔/);
    busy = false;
    await ask();
    const ok = confirm();
    await click(ok);
    assert.equal(custom, "教會用車");
    assert.match(answers.at(-1)!.text, /預約成立/);
    assert.ok(!answers.at(-1)!.text.includes(committed.id));
    await click(ok);
    assert.equal(records.size, 1);
    purpose = "私人探訪";
    await ask("小哈 預約測試車 明天 10:00 到 11:00 用途 私人探訪");
    assert.doesNotMatch(answers.at(-1)!.text, /私人探訪|教會用車/);
    const mine = confirm();
    await click(mine);
    assert.equal(custom, purpose);
    await ask();
    assert.equal(answers.at(-1)!.actions, undefined);
    purpose = null;
    mode = "manual";
    await ask();
    assert.equal(answers.at(-1)!.actions, undefined);
    mode = "automatic";
    await ask();
    const stale = confirm();
    conflict = true;
    await click(stale);
    assert.match(answers.at(-1)!.text, /未成立.*占用/);
    assert.equal(answers.at(-1)!.actions, undefined);
    const attempts = writes;
    conflict = false;
    await click(stale);
    assert.equal(writes, attempts);
    await ask();
    const last = confirm();
    member = false;
    await click(last);
    member = true;
    // The newer join can arrive before the older leave.
    const delayedLeave = new Date(now.getTime() + 1000);
    now = new Date(now.getTime() + 2000);
    await event({ type: "join", actorId: undefined });
    await event({ type: "leave", publishedAt: delayedLeave });
    await click(last);
    assert.equal(records.size, 2);
    await ask();
    assert.ok(confirm());
    await event({ type: "leave" });
    await click(last);
    assert.equal(records.size, 2);
    const change = async (state: string) =>
      pool.query(
        "UPDATE groups SET state=$1,revision=revision+1 WHERE channel_id=$2",
        [state, channel],
      );
    const setup = () =>
      scoped.ingest({
        id: randomUUID(),
        scopeId: group,
        scope: "group",
        type: "message",
        actorId: actor,
        publishedAt: now,
        replyToken: randomUUID(),
        message: {
          id: randomUUID(),
          type: "text",
          text: "@小哈 恢復",
          mentionsBot: true,
        },
      });
    await setup();
    await change("paused");
    now = new Date(now.getTime() + 1000);
    await event({ type: "join", actorId: undefined });
    assert.equal(
      (
        await pool.query("SELECT state FROM groups WHERE channel_id=$1", [
          channel,
        ])
      ).rows[0].state,
      "paused",
    );
    await setup();
    assert.equal(
      (await pool.query("SELECT 1 FROM interactions WHERE kind='bootstrap'"))
        .rowCount,
      1,
    );
    for (const state of ["deleting", "deleted"]) {
      await change(state);
      now = new Date(now.getTime() + 1000);
      await scoped.initialize();
      await setup();
      await scoped.ingest({
        type: "join",
        scope: "group",
        scopeId: group,
        id: randomUUID(),
        publishedAt: now,
      });
      assert.equal(
        (
          await pool.query("SELECT state FROM groups WHERE channel_id=$1", [
            channel,
          ])
        ).rows[0].state,
        state,
      );
      assert.equal(
        (await pool.query("SELECT 1 FROM interactions WHERE kind='bootstrap'"))
          .rowCount,
        1,
      );
    }
    for (const table of ["sources", "group_turns", "booking_contexts"])
      assert.equal(
        (await pool.query("SELECT count(*)::int n FROM " + table)).rows[0].n,
        0,
      );
  },
);
test("group confirmation is a durable postback, not a link or a text command", async () => {
  let sent: any;
  const client = new LineClient("fixture", async (_, init) => {
    sent = JSON.parse(String(init?.body));
    return Response.json({});
  });
  const data = "booking:confirm:" + randomUUID();
  const a = { label: "確認送出", data, vehicleConfirm: true as const };
  await client.reply("test", "preview", [a]);
  const action = sent.messages[1].contents.footer.contents[0].action;
  assert.deepEqual(action, { type: "postback", data, label: a.label });
  await assert.rejects(
    client.reply("test", "preview", [{ ...a, data: "manage:pause" }]),
  );
});

test("helper calendar retains its own link in a durable card and rejects foreign destinations", async () => {
  let sent: any;
  const client = new LineClient("fixture", async (_, init) => {
    sent = JSON.parse(String(init?.body));
    return Response.json({});
  });
  const uri = "https://liff.line.me/900-booking?context=" + randomUUID();
  for (const history of [false, true]) {
    const a = {
      label: history ? "查看我的預約" : "開啟預約行事曆",
      uri: uri + (history ? "&view=history" : ""),
      bookingPortal: true as const,
    };
    await client.reply("fixture", "test", [a]);
    assert.deepEqual(sent.messages[1].contents.footer.contents[0].action, {
      type: "uri",
      uri: a.uri,
      label: a.label,
    });
    await assert.rejects(
      client.reply("fixture", "test", [
        { ...a, uri: "https://invalid.example/" },
      ]),
    );
  }
});
