import { createServer } from "../src/bootstrap/server.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { database, databaseEnabled } from "./database.ts";
import { Store } from "../src/persistence/store.ts";
import { ReplyTokenCipher } from "../src/reply/token.ts";
import { Bookings } from "../src/domain/booking.ts";
import { Interactions } from "../src/domain/interactions.ts";
import { Registration } from "../src/domain/registration.ts";
import { DependencyError } from "../src/providers/http.ts";
import type { BookingIntent } from "../src/agent/booking.ts";
import type { BookingRequest } from "../src/providers/booking.ts";
import type { ReplyAction } from "../src/providers/line.ts";
import type { LineEvent } from "../src/domain/events.ts";

test(
  "group members can reserve a vehicle or submit a classroom for review through scoped, durable interactions",
  { skip: !databaseEnabled },
  async (t) => {
    const pool = await database(t);
    const group = randomUUID(),
      actor = "U" + "1".repeat(32),
      other = "U" + "2".repeat(32),
      scope = "C" + "2".repeat(32),
      user = randomUUID();
    let clock = new Date("2026-12-01T01:00:00Z");
    await pool.query("UPDATE runtime_state SET mode='open',ingest_floor=$1", [
      clock,
    ]);
    await pool.query(
      "INSERT INTO groups(id,channel_id,line_group_id,state,active_from) VALUES ($1,'channel',$2,'active',$3)",
      [group, scope, clock],
    );
    const store = new Store(
      pool,
      new ReplyTokenCipher("c".repeat(64)),
      "channel",
      () => clock,
      [group],
    );
    const sent: { text: string; actions?: ReplyAction[] }[] = [];
    const send = async (
      _token: string,
      text: string,
      actions?: ReplyAction[],
    ) => {
      sent.push({ text, actions });
    };
    let currentMember = true,
      generation = 1;
    const current = () => ({
      actorUserId: user,
      bindingGeneration: generation,
    });
    const resources = ["van", "room", "hidden"].map((key) => ({
      key,
      name: key,
      kind: key === "van" ? ("vehicle" as const) : ("venue" as const),
      timezone: "Asia/Taipei",
      approvalMode:
        key === "van" ? ("automatic" as const) : ("manual" as const),
    }));
    let busy = false;
    const records = new Map<string, BookingRequest>();
    let writes = 0;
    const result = (key: string, x: BookingRequest) => ({
      id: key,
      resourceKey: x.resourceKey,
      startsAt: x.startsAt,
      endsAt: x.endsAt,
      status: (x.resourceKey === "van" ? "approved" : "requested") as
        "approved" | "requested",
    });
    let intent: BookingIntent = {
      action: "reserve",
      resource: "van",
      from: "2026-12-02T08:00:00Z",
      to: "2026-12-02T10:00:00Z",
      purpose: "探訪",
    };
    const bookings = new Bookings(
      store,
      { [group]: ["van", "room"] },
      {
        interpret: async (q) => {
          assert.deepEqual(
            q.resources.map((r) => r.key),
            ["van", "room"],
          );
          return intent;
        },
        member: async () => currentMember,
        client: {
          resources: async () => ({ ...current(), resources }),
          availability: async () => ({
            ...current(),
            busyIntervals: busy
              ? [{ startsAt: intent.from!, endsAt: intent.to! }]
              : [],
          }),
          request: async (id, x, key) => {
            writes++;
            assert.equal(id, actor);
            if (
              x.expectedBindingGeneration !== generation ||
              x.expectedApprovalMode !==
                resources.find((r) => r.key === x.resourceKey)?.approvalMode ||
              busy
            )
              throw new DependencyError(409);
            if (!records.has(key)) records.set(key, x);
            return result(key, records.get(key)!);
          },
          status: async (id, key) => {
            assert.equal(id, actor);
            return [...records]
              .filter(([, x]) => x.resourceKey === key)
              .map(([i, x]) => result(i, x));
          },
        },
      },
    );
    const interactions = new Interactions(
      store,
      new Registration(store, {
        authority: async () => {
          throw Error("unexpected admin check");
        },
        collection: async () => {
          throw Error();
        },
        member: async () => true,
        send,
      }),
      {
        bookings,
        send,
        binding: async () => "",
        finalize: async () => {},
        adminOrigin: "https://admin.invalid",
      },
    );
    const dispatch = async (
      overrides: Partial<LineEvent> = {},
      id = randomUUID(),
    ) => {
      const event: LineEvent = {
        id,
        type: "message",
        actorId: actor,
        scope: "group",
        scopeId: scope,
        publishedAt: clock,
        replyToken: id,
        message: {
          id,
          type: "text",
          mentionsBot: true,
          text: "@小哈 我想預約",
        },
        ...overrides,
      };
      await store.ingest(event, (c, e, g) => interactions.record(c, e, g));
      await interactions.processOne();
    };
    const confirmation = () => {
      const action = sent.at(-1)?.actions?.[0];
      assert.ok(action?.data);
      return action.data;
    };
    await dispatch({
      message: {
        id: "chat",
        type: "text",
        text: "普通訊息",
        mentionsBot: false,
      },
    });
    await dispatch({
      type: "postback",
      postback: "search:list:" + randomUUID(),
    });
    assert.equal(sent.length, 0);
    const channelSecret = "synthetic-channel-secret",
      botId = "U" + "b".repeat(32);
    const server = createServer({
      channelSecret,
      checkDatabase: async () => {},
      intake: {
        botId,
        ingest: (event) =>
          store.ingest(event, (c, e, g) => interactions.record(c, e, g)),
      },
    });
    t.after(() => server.close());
    const signed = JSON.stringify({
      destination: botId,
      events: [
        {
          webhookEventId: "signed-request",
          timestamp: clock.getTime(),
          replyToken: "signed-reply",
          type: "message",
          source: { type: "group", groupId: scope, userId: actor },
          message: { type: "text", id: "original", text: "小哈，請預約福音車" },
        },
      ],
    });
    const response = await server.inject({
      method: "POST",
      url: "/api/line/webhook",
      headers: {
        "content-type": "application/json",
        "x-line-signature": createHmac("sha256", channelSecret)
          .update(signed)
          .digest("base64"),
      },
      payload: signed,
    });
    assert.equal(response.statusCode, 200);
    await interactions.processOne();
    const van = confirmation();
    assert.match(sent.at(-1)!.text, /探訪/);
    await dispatch({ type: "postback", postback: van, actorId: other });
    assert.equal(writes, 0);
    await dispatch({
      type: "postback",
      postback: van,
      scopeId: "C" + "a".repeat(32),
    });
    assert.equal(writes, 0);
    const delivery = randomUUID();
    await dispatch({ type: "postback", postback: van }, delivery);
    assert.match(sent.at(-1)!.text, /預約成立/);
    const n = sent.length;
    await dispatch({ type: "postback", postback: van }, delivery);
    assert.equal(sent.length, n);
    await dispatch({ type: "postback", postback: van });
    assert.equal(records.size, 1);
    intent = { ...intent, resource: "room" };
    await dispatch();
    const room = confirmation();
    await dispatch({ type: "postback", postback: room });
    assert.match(sent.at(-1)!.text, /待審核/);
    intent = { ...intent, action: "status" };
    await dispatch();
    assert.match(sent.at(-1)!.text, /待審核/);
    assert.doesNotMatch(sent.at(-1)!.text, /探訪|hidden/);
    intent = { ...intent, action: "availability" };
    busy = true;
    await dispatch();
    assert.match(sent.at(-1)!.text, /占用/);
    busy = false;
    intent = { ...intent, action: "reserve" };
    await dispatch();
    const pending = confirmation();
    generation++;
    await dispatch({ type: "postback", postback: pending });
    assert.equal(records.size, 2);
    await dispatch();
    const withdrawnId = randomUUID();
    await dispatch({}, withdrawnId);
    const withdrawn = confirmation();
    await dispatch({ type: "unsend", unsentMessageId: withdrawnId });
    const priorWrites = writes;
    await dispatch({ type: "postback", postback: withdrawn });
    assert.equal(writes, priorWrites);
    await dispatch();
    const lost = confirmation();
    currentMember = false;
    const count = writes;
    await dispatch({ type: "postback", postback: lost });
    assert.equal(writes, count);
    currentMember = true;
    clock = new Date(clock.getTime() + 11 * 60000);
    await dispatch({ type: "postback", postback: lost });
    assert.equal(writes, count);
    assert.equal(
      (await pool.query("SELECT count(*)::integer n FROM sources")).rows[0].n,
      0,
    );
  },
);
