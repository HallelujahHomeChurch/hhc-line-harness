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
    let receipt = randomUUID();
    const answers: { text: string; actions?: ReplyAction[] }[] = [];
    const interactions = new Interactions(store, undefined, {
      bookings,
      adminOrigin: "https://admin.invalid",
      send: async (_, text, actions) => {
        answers.push({ text, actions });
        receipt = randomUUID();
        return { messageIds: [receipt] };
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
    const ask = (
      text = "小哈 可以替我預約測試車 12 月 22 日 10:00 到 11:00 嗎",
    ) =>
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
    // A group with exactly one authorized vehicle needs no repeated name.
    const interpreter = bookings.ports.interpret;
    bookings.ports.interpret = async () => {
      throw Error("unavailable");
    };
    const sentence = "小哈，幫我預約週六上午11點到下午2點";
    await ask(sentence);
    assert.match(
      answers.at(-1)!.text,
      /測試車.*12\/5.*11:00.*14:00.*教會用車/s,
    );
    assert.ok(confirm());
    const classic = "福音車預約 12 月 22 日 10:00 到 11:00";
    assert.equal(await ask(classic), true);
    assert.ok(confirm());
    await ask("小哈，幫我改期到週六");
    assert.equal(await ask(classic), true);
    assert.ok(confirm());
    assert.match(answers.at(-1)!.text, /12\/22.*10:00.*11:00/);
    assert.equal(await ask("小哈，我想改為下週六上午9點到中午12點"), true);
    assert.ok(answers.at(-1)!.actions?.[0]?.uri?.endsWith("&view=history"));
    assert.equal(
      await ask("小哈，幫我改為測試車下週六上午9點到中午12點"),
      true,
    );
    assert.ok(answers.at(-1)!.actions?.[0]?.uri?.endsWith("&view=history"));
    const follow = "小哈，上午11點到下午2點";
    assert.equal(await ask(follow), false);
    const question = "小哈，幫我預約週六";
    await ask(question);
    await pool.query(
      "UPDATE interactions SET reply_kind='error' WHERE id IN (SELECT id FROM booking_contexts WHERE resume_ciphertext LIKE 'question:%')",
    );
    assert.equal(await ask(follow), false);
    const firstMessage = randomUUID();
    await event({
      message: {
        id: firstMessage,
        type: "text",
        text: question,
        mentionsBot: false,
      },
    });
    assert.match(answers.at(-1)!.text, /幾點.*幾點/);
    assert.equal(
      await event({
        actorId: other,
        message: {
          id: randomUUID(),
          type: "text",
          text: follow,
          mentionsBot: false,
        },
      }),
      false,
    );
    const bare = "上午11點到下午2點";
    const reply = (
      text: string,
      extra: Partial<NonNullable<LineEvent["message"]>> = {},
      actorId = actor,
    ) =>
      event({
        actorId,
        message: {
          id: randomUUID(),
          type: "text",
          text,
          mentionsBot: false,
          ...extra,
        },
      });
    const before = answers.length;
    const initialReads = reads;
    for (const msg of [
      "午餐吃什麼？",
      "上午11點到下午2點一起吃飯",
      "下午2點見",
      "週日",
      "搜尋週報",
      "好",
      "確認送出",
      "驗證碼 123456",
      "@阿明 上午11點到下午2點",
    ])
      assert.equal(await ask(msg), false);
    assert.equal(await reply(bare, {}, other), false);
    assert.equal(await reply(bare, { quotedMessageId: receipt }, other), false);
    assert.equal(await reply(bare, { quotedMessageId: randomUUID() }), false);
    assert.equal(await reply(bare, { mentionsOthers: true }, other), false);
    assert.equal(await ask("小哈，今晚一起吃飯嗎"), false);
    assert.equal(answers.length, before);
    assert.equal(reads, initialReads);
    assert.equal(await ask(bare), true);
    assert.match(answers.at(-1)!.text, /12\/5.*11:00.*14:00/);
    const withdrawn = confirm();
    await event({ type: "unsend", unsentMessageId: firstMessage });
    await click(withdrawn);
    assert.equal(writes, 0);
    assert.equal(await ask(bare), false);
    await ask(question);
    const staleReceipt = receipt;
    await ask(question);
    assert.equal(await reply(bare, { quotedMessageId: staleReceipt }), false);
    assert.equal(await reply(bare, { quotedMessageId: receipt }), true);
    assert.ok(confirm());
    for (const ending of [
      "不用了",
      "先不用了",
      "謝謝你，先不用了！",
      "不用了 謝謝",
      "不用了，謝謝",
      "謝謝，不用了",
      "小哈，不用了",
      "小哈，先這樣，謝謝",
      "@小哈 不用了",
    ]) {
      await ask(question);
      const was = answers.length;
      await reply(
        ending,
        ending.startsWith("@")
          ? { mentionsBot: true, botMentionRanges: [{ start: 0, end: 3 }] }
          : {},
      );
      assert.equal(await ask(bare), false, ending);
      assert.equal(answers.length, was);
    }
    for (const invalid of ["3點到5點", "下午3點到上午11點"]) {
      await ask("小哈，借車" + invalid);
      assert.match(answers.at(-1)!.text, /起訖時間/);
      assert.equal(await ask(bare), true);
      assert.match(answers.at(-1)!.text, /哪一天/);
      assert.equal(await ask("週六"), true);
      assert.ok(confirm());
    }
    await ask(question);
    assert.equal(await reply(bare, { mentionsOthers: true }), false);
    assert.equal(await ask(bare), false);
    await ask(question);
    gen++;
    const count = answers.length;
    await ask(bare);
    assert.equal(answers.length, count);
    await ask("小哈 幫我預約週六上午11點");
    assert.equal(await ask("那改下午三點還車呢？"), true);
    assert.match(answers.at(-1)!.text, /11:00.*15:00/);
    await ask("小哈 幫我預約上午11點到下午2點");
    assert.equal(await ask("下午兩點"), false);
    assert.equal(await ask("這個週六"), true);
    assert.ok(confirm());
    await ask(question);
    await ask("小哈 3點到5點");
    assert.match(answers.at(-1)!.text, /上午.*下午/);
    await ask("小哈 下午3點到下午5點");
    assert.match(answers.at(-1)!.text, /12\/5.*15:00.*17:00/);
    await ask(question);
    gen++;
    await ask(follow);
    assert.equal(answers.at(-1)!.actions, undefined);
    await ask("小哈，我想借車明天");
    await ask("小哈 上午九點");
    assert.match(answers.at(-1)!.text, /還車|結束/);
    await ask("小哈 中午十二點");
    assert.match(answers.at(-1)!.text, /12\/2.*09:00.*12:00/);
    await ask(question);
    now = new Date(now.getTime() + 301000);
    assert.equal(await ask(bare), false);
    assert.equal(await ask(follow), false);
    await ask("小哈 我之前有預約嗎");
    assert.ok(answers.at(-1)!.actions?.[0]?.uri?.endsWith("&view=history"));
    assert.ok(!answers.at(-1)!.text.includes(committed.id));
    const firstChange = randomUUID();
    await event({
      message: {
        id: firstChange,
        type: "text",
        text: "小哈 我想改期",
        mentionsBot: false,
      },
    });
    await ask("小哈 週六");
    const partialChange = new URL(
      answers.at(-1)!.actions![0]!.uri!,
    ).searchParams.get("context")!;
    await event({ type: "unsend", unsentMessageId: firstChange });
    await assert.rejects(call("status", actor, partialChange), { status: 403 });
    await ask("小哈 我想改期到週六");
    assert.match(answers.at(-1)!.text, /幾點.*幾點/);
    await ask(follow);
    const changeUrl = new URL(answers.at(-1)!.actions![0]!.uri!);
    const privateId = changeUrl.searchParams.get("context")!;
    assert.equal(changeUrl.searchParams.get("view"), "history");
    await assert.rejects(call("status", other, privateId));
    const personal = await call("status", actor, privateId);
    assert.ok("vehicleWindow" in personal);
    assert.deepEqual(personal.vehicleWindow, {
      kind: "reschedule",
      startsAt: "2026-12-05T11:00:00+08:00",
      endsAt: "2026-12-05T14:00:00+08:00",
    });
    busy = true;
    await ask(sentence);
    const occupied = answers.at(-1)!;
    assert.match(occupied.text, /已占用/);
    assert.doesNotMatch(occupied.text, /是你|你已|本人已有|你的借單/);
    const overlap = new URL(occupied.actions![0]!.uri!);
    assert.equal(overlap.searchParams.get("view"), "history");
    const overlapStatus = await call(
      "status",
      actor,
      overlap.searchParams.get("context")!,
    );
    assert.ok("vehicleWindow" in overlapStatus);
    assert.equal(overlapStatus.vehicleWindow?.kind, "overlap");
    busy = false;
    await ask("小哈 幫我預約另一台車週六上午11點到下午2點");
    assert.equal(answers.at(-1)!.actions, undefined);
    await ask("小哈 預約週六下午兩點到一點");
    assert.equal(answers.at(-1)!.actions, undefined);
    assert.equal(writes, 0);
    bookings.ports.interpret = async () => ({
      action: "reserve",
      resource: "van",
      purpose: null,
      from: null,
      to: null,
      partial: { day: "2026-12-05", start: "09:00", end: null },
    });
    await ask("小哈，週六早上九點想借車接人");
    assert.match(answers.at(-1)!.text, /幾點還車/);
    await ask("小哈，下午三點");
    assert.match(answers.at(-1)!.text, /12\/5.*09:00.*15:00/);
    for (const resource of [null, "other"]) {
      bookings.ports.interpret = async () => ({
        action: "reschedule",
        resource,
        from: start,
        to: end,
        purpose: null,
      });
      await ask("小哈，請幫我把另一台車改期到週六上午11點到下午2點");
      assert.equal(answers.at(-1)!.actions, undefined);
      assert.match(answers.at(-1)!.text, /車名/);
    }
    bookings.ports.interpret = interpreter;
    await pool.query("DELETE FROM booking_contexts");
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
    // The one busy response issued a private history link, now revoked by leave.
    const contexts = await pool.query("SELECT id FROM booking_contexts");
    assert.equal(contexts.rowCount, 1);
    await assert.rejects(call("status", actor, contexts.rows[0].id));
    for (const table of ["sources", "group_turns"])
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
