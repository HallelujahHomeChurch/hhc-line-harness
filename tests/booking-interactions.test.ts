import { Management } from "../src/domain/management.ts";
import { Maintenance } from "../src/domain/maintenance.ts";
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
    await store.designateBookingGroups();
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
      name: key === "room" ? "舞蹈教室" : key,
      kind: key === "van" ? ("vehicle" as const) : ("venue" as const),
      timezone: "Asia/Taipei",
      groupVisible: true,
      approvalMode:
        key === "van" ? ("automatic" as const) : ("manual" as const),
    }));
    let busy = false,
      paused = false,
      loseReceipt = false,
      rebindAfterWrite = false;
    const records = new Map<string, BookingRequest>();
    let partialBusy = false;
    let held = false;
    let windowDenied = false;
    let longList = false;
    const fleet = Array.from({ length: 40 }, (_, index) => ({
      ...resources[0]!,
      key: "fleet-" + index,
      name: "車輛" + index + "🚙".repeat(190) + "末" + index,
      temporaryUnavailable: true,
    }));
    const allowed = ["van", "room"];
    let writes = 0;
    let onlyVehiclesEligible = false;
    const result = (key: string, x: BookingRequest) => ({
      id: key,
      handoffState: "return_unconfirmed" as const,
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
      { [group]: allowed },
      {
        interpret: async (q) => {
          assert.ok(q.resources.every((r) => allowed.includes(r.key)));
          return intent;
        },
        member: async () => currentMember,
        client: {
          resources: async () => {
            if (paused) throw new DependencyError(428);
            if (longList) return { ...current(), resources: fleet };
            return {
              ...current(),
              resources: onlyVehiclesEligible
                ? resources.filter((r) => r.key === "van")
                : resources.map((r) => ({
                    ...r,
                    temporaryUnavailable: held && r.key === "van",
                  })),
            };
          },
          availability: async () => {
            if (windowDenied)
              throw new DependencyError(409, "vehicle_unavailable");
            return {
              groupVisible: true,
              ...current(),
              busyIntervals: partialBusy
                ? [
                    {
                      startsAt: "2026-12-02T08:30:00Z",
                      endsAt: "2026-12-02T09:00:00Z",
                    },
                    {
                      startsAt: "2026-12-02T08:20:00Z",
                      endsAt: "2026-12-02T08:45:00Z",
                    },
                  ]
                : busy || held
                  ? [{ startsAt: intent.from!, endsAt: intent.to! }]
                  : [],
            };
          },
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
            if (rebindAfterWrite) generation++;
            if (loseReceipt) throw new DependencyError(503);
            return result(key, records.get(key)!);
          },
          status: async (id, key, lookup) => {
            assert.equal(id, actor);
            const selected = typeof key === "string" ? [key] : key;
            return {
              ...current(),
              resources: resources
                .filter((r) => selected.includes(r.key))
                .map(({ key, name }) => ({ key, name })),
              reservations: [...records]
                .filter(
                  ([i, x]) =>
                    selected.includes(x.resourceKey) &&
                    (!lookup?.reservationId || i === lookup.reservationId),
                )
                .map(([i, x]) => result(i, x)),
            };
          },
        },
      },
    );
    const staff = "U" + "c".repeat(32),
      staffUser = randomUUID();
    const staffAuthority = async () => ({
      allowed: true,
      bound: true,
      actorUserId: staffUser,
      lineUserId: staff,
      adminAuthorizationRevision: 1,
      bindingGeneration: 1,
    });
    const registration = new Registration(store, {
      authority: async (id) =>
        id === staff ? staffAuthority() : { bound: true, allowed: false },
      collection: async () => {
        throw Error("unexpected asset");
      },
      member: async () => true,
      send,
    });
    const management = new Management(store, registration, {
      authority: staffAuthority,
    });
    const interactions = new Interactions(store, registration, {
      bookings,
      send,
      binding: async () => "",
      finalize: async () => {},
      adminOrigin: "https://admin.invalid",
    });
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
    const maintenance = new Maintenance(store),
      session = randomUUID();
    await maintenance.begin("1", "0", session, "a".repeat(64));
    await assert.rejects(dispatch(), /intake_closed/);
    assert.equal(sent.length, 0);
    assert.equal(writes, 0);
    await maintenance.resume("1", "1", session, null, "b".repeat(64));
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
    const draftSession = randomUUID();
    await maintenance.begin("1", "2", draftSession, "c".repeat(64));
    await assert.rejects(
      dispatch({ type: "postback", postback: van }),
      /intake_closed/,
    );
    assert.equal(writes, 0);
    await maintenance.resume("1", "3", draftSession, null, "d".repeat(64));
    assert.doesNotMatch(sent.at(-1)!.text, /探訪/);
    await dispatch({ type: "postback", postback: van, actorId: other });
    assert.equal(writes, 0);
    await dispatch({
      type: "postback",
      postback: van,
      scopeId: "C" + "a".repeat(32),
    });
    assert.equal(writes, 0);
    const delivery = randomUUID();
    loseReceipt = true;
    await dispatch({ type: "postback", postback: van }, delivery);
    loseReceipt = false;
    assert.match(sent.at(-1)!.text, /重試/);
    assert.doesNotMatch(sent.at(-1)!.text, /探訪|台灣時間|預約成立/);
    const retryWrite = confirmation();
    assert.equal(retryWrite, van);
    assert.equal(records.size, 1);
    await dispatch({ type: "postback", postback: retryWrite });
    assert.equal(records.size, 1);
    assert.match(sent.at(-1)!.text, /已收到這次操作/);
    assert.doesNotMatch(sent.at(-1)!.text, /還車|歸還|補登|return_unconfirmed/);
    const n = sent.length;
    await dispatch({ type: "postback", postback: van }, delivery);
    assert.equal(sent.length, n);
    // A later hold must not prevent Operations from replaying a committed receipt.
    held = true;
    windowDenied = true;
    await dispatch({ type: "postback", postback: van });
    assert.equal(writes, 2, "no public confirmation without visibility");
    assert.match(sent.at(-1)!.text, /重試/);
    assert.doesNotMatch(sent.at(-1)!.text, /還車|歸還|補登|暫不可借|預約成立/);
    const retry = confirmation();
    assert.equal(retry, van);
    await dispatch({ type: "postback", postback: retry, actorId: other });
    assert.equal(sent.at(-1)!.actions?.[0]?.data, undefined);
    windowDenied = false;
    await dispatch({ type: "postback", postback: retry });
    assert.equal(records.size, 1);
    assert.equal(writes, 3);
    assert.match(sent.at(-1)!.text, /已收到這次操作/);
    assert.doesNotMatch(sent.at(-1)!.text, /還車|歸還|補登|return_unconfirmed/);
    await dispatch();
    assert.match(sent.at(-1)!.text, /暫不可借/);
    assert.doesNotMatch(sent.at(-1)!.text, /還車|歸還|補登|探訪|異常/);
    assert.equal(sent.at(-1)!.actions?.[0]?.data, undefined);
    held = false;
    await t.test(
      "group catalogue fits 40 long Unicode names and holds plus private continuation",
      async () => {
        const previous = intent;
        allowed.splice(0, allowed.length, ...fleet.map((car) => car.key));
        longList = true;
        intent = { ...intent, action: "resources", resource: null };
        await dispatch();
        intent = previous;
        longList = false;
        allowed.splice(0, allowed.length, "van", "room");
        const answer = sent.at(-1)!.text;
        assert.ok(answer.length <= 5000);
        assert.equal(answer.match(/暫不可借/g)?.length, 40);
        assert.match(answer, /車輛39.*末39/);
        assert.match(answer, /預約 [0-9a-f-]{36} 繼續/);
        assert.equal(Buffer.from(answer).toString(), answer);
      },
    );
    intent = { ...intent, resource: "room" };
    await dispatch();
    assert.match(sent.at(-1)!.text, /私下確認/);
    intent = { ...intent, action: "status" };
    await dispatch();
    assert.match(sent.at(-1)!.text, /私訊/);
    assert.doesNotMatch(sent.at(-1)!.text, /待審核|舞蹈教室|探訪|hidden/);
    onlyVehiclesEligible = true;
    intent = { ...intent, resource: "舞蹈教室" };
    await dispatch();
    assert.doesNotMatch(sent.at(-1)!.text, /舞蹈教室|待審核/);
    onlyVehiclesEligible = false;
    paused = true;
    await dispatch();
    assert.doesNotMatch(sent.at(-1)!.text, /舞蹈教室|待審核/);
    paused = false;
    intent = { ...intent, action: "availability", resource: "room" };
    busy = true;
    await dispatch();
    assert.match(sent.at(-1)!.text, /占用/);
    busy = false;
    partialBusy = true;
    await dispatch();
    assert.match(sent.at(-1)!.text, /16:20/);
    assert.match(sent.at(-1)!.text, /17:00/);
    partialBusy = false;
    intent = { ...intent, action: "reserve", resource: "van" };
    await dispatch();
    const blocked = confirmation();
    busy = true;
    await dispatch({ type: "postback", postback: blocked });
    assert.match(sent.at(-1)!.text, /私訊確認/);
    busy = false;
    const attempts = writes;
    await dispatch({ type: "postback", postback: blocked });
    assert.equal(writes, attempts);
    await dispatch();
    const pending = confirmation();
    generation++;
    await dispatch({ type: "postback", postback: pending });
    assert.equal(records.size, 1);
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
    await dispatch();
    const staleReceipt = confirmation();
    rebindAfterWrite = true;
    await dispatch({ type: "postback", postback: staleReceipt });
    rebindAfterWrite = false;
    assert.ok(records.has(staleReceipt.split(":")[2]!));
    assert.match(sent.at(-1)!.text, /請勿重複送件.*我的預約/);
    assert.doesNotMatch(
      sent.at(-1)!.text,
      /預約成立|待審核|綁定|探訪|台灣時間/,
    );
    assert.equal(sent.at(-1)!.actions?.length ?? 0, 0);
    const pause = await management.preview(
      staffUser,
      group,
      "pause",
      Number((await management.group(staffUser, group)).revision),
    );
    await management.confirm(staffUser, pause.id, pause.token);
    const silent = sent.length;
    await dispatch();
    assert.equal(sent.length, silent);
    const recover = () =>
      dispatch({
        actorId: staff,
        message: {
          id: randomUUID(),
          type: "text",
          text: "@小哈 恢復",
          mentionsBot: true,
        },
      });
    await recover();
    const intentId = (
      await pool.query(
        "SELECT id FROM setup_intents WHERE group_id=$1 ORDER BY expires_at DESC LIMIT 1",
        [group],
      )
    ).rows[0].id;
    assert.equal(
      (await management.setup(staffUser, intentId)).bookingOnly,
      true,
    );
    await assert.rejects(
      registration.configure(intentId, staff, {
        sharing: true,
        collectionId: randomUUID(),
      }),
      /setup_expired_or_changed/,
    );
    await assert.rejects(
      registration.configure(intentId, staff, {
        sharing: false,
        addReader: { id: randomUUID(), type: "user" },
      }),
      /setup_expired_or_changed/,
    );
    await registration.configure(intentId, staff, { sharing: false });
    await recover();
    assert.match(sent.at(-1)!.text, /一般聊天與附件不收錄/);
    assert.doesNotMatch(sent.at(-1)!.text, /90 天|收錄全體/);
    const activate = confirmation();
    await dispatch({ actorId: staff, type: "postback", postback: activate });
    assert.equal(
      (await pool.query("SELECT state FROM groups WHERE id=$1", [group]))
        .rows[0].state,
      "active",
    );
    await dispatch();
    const afterRestore = confirmation();
    assert.equal(
      (
        await pool.query(
          "SELECT count(*)::int AS n FROM collection_reservations",
        )
      ).rows[0].n,
      0,
    );
    await dispatch({ type: "postback", postback: afterRestore });
    assert.match(sent.at(-1)!.text, /已收到這次操作/);
    // Roll back the API settings. The registry keeps archive intake closed even on a fresh process.
    const disabled = new Store(pool, store.cipher, "channel", () => clock);
    const disabledInteractions = new Interactions(disabled, registration, {
      send,
      binding: async () => "",
      finalize: async () => {},
      adminOrigin: "https://admin.invalid",
    });
    const queuedBefore = (
      await pool.query("SELECT count(*) AS n FROM interactions")
    ).rows[0].n;
    await disabled.ingest(
      {
        id: "after-disabled",
        type: "message",
        actorId: actor,
        scope: "group",
        scopeId: scope,
        publishedAt: clock,
        replyToken: "disabled-token",
        message: {
          type: "text",
          id: "no-archive",
          mentionsBot: true,
          text: "我不希望這段被收錄",
        },
      },
      (c, e, g) => disabledInteractions.record(c, e, g),
    );
    assert.equal(
      (await pool.query("SELECT count(*) AS n FROM interactions")).rows[0].n,
      queuedBefore,
    );
    const writesBeforeExpiry = writes;
    clock = new Date(clock.getTime() + 11 * 60000);
    await dispatch({ type: "postback", postback: lost });
    assert.equal(writes, writesBeforeExpiry);
    assert.match(sent.at(-1)!.text, /請勿重複送件.*我的預約/);
    assert.equal(sent.at(-1)!.actions?.length ?? 0, 0);
    assert.equal(
      (await pool.query("SELECT count(*)::integer n FROM sources")).rows[0].n,
      0,
    );
  },
);
