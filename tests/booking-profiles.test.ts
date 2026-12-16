import test from "node:test";
import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { Usage, type Model } from "@openai/agents";
import { createServer } from "../src/bootstrap/server.ts";
import { createBookingChannel } from "../src/bootstrap/booking-channel.ts";
import { loadBookingProfiles } from "../src/bootstrap/booking-profiles.ts";
import type { BookingIntent } from "../src/agent/booking.ts";
import { database, databaseEnabled } from "./database.ts";

const uid = (c: string) => "U" + c.repeat(32),
  gid = (c: string) => "C" + c.repeat(32);
const spec = {
  channelId: "241",
  loginChannelId: "242",
  botId: uid("c"),
  liffId: "242-test",
  groups: { [gid("c")]: ["van"] },
};
const env = {
  BOOKING_VEHICLE_CONFIG: JSON.stringify(spec),
  BOOKING_VEHICLE_CHANNEL_SECRET: "1".repeat(32),
  BOOKING_VEHICLE_ACCESS_TOKEN: "vehicle-token",
};
test("profile activation is independent and rejects shared groups, audiences and webhook identities", () => {
  assert.deepEqual(loadBookingProfiles({}), []);
  assert.equal(loadBookingProfiles(env)[0]?.profile, "vehicle");
  const venue = {
    BOOKING_VENUE_CONFIG: JSON.stringify({
      ...spec,
      channelId: "341",
      loginChannelId: "342",
      liffId: "342-test",
      botId: uid("d"),
    }),
    BOOKING_VENUE_CHANNEL_SECRET: "2".repeat(32),
    BOOKING_VENUE_ACCESS_TOKEN: "venue-token",
  };
  assert.throws(() => loadBookingProfiles({ ...env, ...venue }));
  assert.throws(() =>
    loadBookingProfiles({
      ...env,
      LINE_CHANNEL_SECRET: env.BOOKING_VEHICLE_CHANNEL_SECRET,
    }),
  );
  assert.throws(() =>
    loadBookingProfiles({
      ...env,
      BOOKING_VEHICLE_CONFIG: JSON.stringify({ ...spec, liffId: "342-test" }),
    }),
  );
});
for (const liffEnabled of [true, false])
  for (const bookingKind of ["vehicle", "venue"] as const)
    test(
      `signed ${bookingKind} booking account with LIFF ${liffEnabled ? "enabled" : "disabled"} keeps private owner changes fenced`,
      { skip: !databaseEnabled },
      async (t) => {
        const pool = await database(t);
        await pool.query("UPDATE runtime_state SET mode='open'");
        const startsAt = new Date(Date.now() + 86400000).toISOString(),
          endsAt = new Date(Date.now() + 90000000).toISOString();
        const actor = uid("a"),
          other = uid("b"),
          actorUserId = randomUUID(),
          id = randomUUID();
        const tier = bookingKind === "vehicle" ? "" : "-test";
        const bookingOrigin = "https://booking" + tier + ".alive.org.tw";
        const environment =
          ".internal.gentleriver-81abd7bc.eastasia.azurecontainerapps.io";
        const resourceKey = bookingKind === "vehicle" ? "van" : "room",
          resourceName = bookingKind === "vehicle" ? "福音車" : "教室";
        let mode = bookingKind === "vehicle" ? "automatic" : "manual";
        const challengeId = randomUUID(),
          replayKey = randomUUID(),
          rescheduledKey = randomUUID(),
          proof = "p".repeat(43);
        let maskedEmail = "te***@example.invalid";
        let inspectGroupCatalogue = false,
          invalidInterpretation = false;
        const modelCatalogues: string[] = [];
        let lastModelInput = "";
        let emailRequired = false,
          emailVerifications = 0,
          changed = 0,
          created = 0;
        let intent: BookingIntent = {
          action: "status",
          resource: resourceKey,
          from: null,
          to: null,
          purpose: null,
        };
        const model: Model = {
          async getResponse(req) {
            lastModelInput = JSON.stringify(req.input);
            if (inspectGroupCatalogue)
              modelCatalogues.push(JSON.stringify(req.input));
            if (invalidInterpretation) throw Error("invalid structured intent");
            assert.deepEqual(req.tools, []);
            assert.ok(!JSON.stringify(req.input).includes("128359"));
            return {
              output: [
                {
                  type: "message",
                  role: "assistant",
                  status: "completed",
                  content: [
                    { type: "output_text", text: JSON.stringify(intent) },
                  ],
                },
              ],
              usage: new Usage({ inputTokens: 8, outputTokens: 8 }),
              rawUsage: {
                input_tokens: 8,
                output_tokens: 8,
                input_tokens_details: {
                  cached_tokens: 0,
                  cache_write_tokens: 0,
                },
              },
            };
          },
          async *getStreamedResponse() {
            throw Error("unexpected streaming");
          },
        };
        const provider = {
          model,
          name: "fixture",
          price: { inputMicrosPerMillion: 1, outputMicrosPerMillion: 2 },
        };
        let groupVisible: boolean | undefined = true,
          windowVisible: boolean | undefined = true,
          pendingMove = false,
          includeRestricted = false,
          isLinked = true;
        const restrictedName = "僅限指定同工的錄音室";
        let restrictAfterWindow = false,
          withdrawOnWindow = false,
          availabilityCalls = 0;
        let namedBusy: { startsAt: string; endsAt: string }[] | undefined;
        let duplicateNames = false;
        let fleetFixture: "busy" | "failed" | "free" | undefined;
        let many = false;
        let ownerPage: { ids: string[]; nextCursor?: string } | undefined;
        let outcome: Record<string, unknown> = {};
        let afterWrite: Record<string, unknown> | undefined;
        let missingReceipt = false;
        let writeReply: (() => Response) | undefined;
        let duringWindow: (() => Promise<void>) | undefined;
        let duringMembership: (() => Promise<void>) | undefined;
        let receiptFailure: "rebind" | "leave" | number | undefined;
        let expireOnReceipt: string | undefined;
        let historyName = resourceName;
        let past = false;
        let held = false;
        let windowHeld = false;
        let failure: { status: number; error: string } | undefined;
        const recentIds = Array.from({ length: 20 }, () => randomUUID());
        let bindingGeneration = 1,
          member = true,
          status = "approved",
          writes = 0;
        let operationsCalls = 0,
          membershipChecks = 0;
        const cards = new Map<object, string>();
        const outputs: {
          text: string;
          quickReply?: {
            items: { action: { label: string; data?: string; uri?: string } }[];
          };
        }[] = [];
        let botIdentity = spec.botId;
        let linkTokens = 0,
          bindingRequests = 0;
        const bindingURL =
          "https://account" +
          tier +
          ".alive.org.tw/line/bind#token=" +
          "a".repeat(43) +
          "%3D";
        const fetcher: typeof fetch = async (url, init) => {
          const u = new URL(String(url));
          if (u.pathname === "/oauth2/v2.1/verify") {
            const form = new URLSearchParams(String(init?.body));
            assert.equal(form.get("client_id"), spec.loginChannelId);
            return Response.json({
              iss: "https://access.line.me",
              aud: spec.loginChannelId,
              exp: Math.floor(Date.now() / 1000) + 120,
              sub: form.get("id_token") === "mine" ? actor : other,
            });
          }
          if (u.hostname === "api.line.me") {
            assert.equal(
              new Headers(init?.headers).get("Authorization"),
              "Bearer " + bookingKind + "-token",
            );
            if (u.pathname === "/v2/bot/info") {
              assert.equal(init?.method, "GET");
              return Response.json({
                userId: botIdentity,
                basicId: "@" + bookingKind,
                displayName: "HHC " + bookingKind,
              });
            }
            if (u.pathname === "/v2/bot/user/" + actor + "/linkToken") {
              assert.equal(init?.method, "POST");
              linkTokens++;
              return Response.json({ linkToken: "synthetic-link-token" });
            }
            if (u.pathname === `/v2/bot/group/${gid("c")}/member/${actor}`) {
              membershipChecks++;
              await duringMembership?.();
              return Response.json({ userId: member ? actor : other });
            }
            if (u.pathname === "/v2/bot/message/reply") {
              const [message, card] = JSON.parse(String(init!.body)).messages;
              outputs.push(message);
              if (card) {
                assert.equal(card.type, "flex");
                const action = card.contents.footer.contents[0].action;
                assert.equal(action.type, "uri");
                assert.equal(action.label, "繼續預約");
                cards.set(message, action.uri);
              }
              return Response.json({ sentMessages: [] });
            }
          }
          if (u.pathname === "/priv/account/v1/line-harness/bindings") {
            bindingRequests++;
            assert.equal(u.origin, "https://account-api" + tier + environment);
            assert.equal(init?.method, "POST");
            assert.deepEqual(JSON.parse(String(init?.body)), {
              expected_line_user_id: actor,
              profile_name: "booking-" + bookingKind,
              channel_id: spec.channelId,
              line_account_name: "HHC " + bookingKind,
              line_account_id: "@" + bookingKind,
              line_link_token: "synthetic-link-token",
            });
            return Response.json({ binding_url: bindingURL }, { status: 201 });
          }
          operationsCalls++;
          const data = JSON.parse(String(init?.body));
          assert.equal(u.origin, "https://operations-api" + tier + environment);
          assert.equal(data.profile, bookingKind);
          assert.equal(data.lineUserId, actor);
          const identity = { actorUserId, bindingGeneration },
            resource = {
              groupVisible,
              key: resourceKey,
              name: resourceName,
              kind: bookingKind,
              timezone: "Asia/Taipei",
              approvalMode: mode,
              requiresEmailVerification: emailRequired,
              temporaryUnavailable: held || undefined,
            };
          if (!isLinked)
            return Response.json({ error: "forbidden" }, { status: 403 });
          const receipt = {
            ...outcome,
            groupVisible,
            ...(pendingMove ? { pendingReschedule: { startsAt, endsAt } } : {}),
            id,
            resourceKey,
            status,
            version: 1,
            startsAt,
            endsAt,
          };
          if (failure)
            return Response.json(
              { error: failure.error, detail: "upstream private detail" },
              { status: failure.status },
            );
          if (u.pathname.endsWith("/resources")) {
            assert.deepEqual(data.resourceKeys, [resourceKey, "restricted"]);
            return Response.json({
              ...identity,
              maskedEmail,
              resources: includeRestricted
                ? [
                    resource,
                    {
                      ...resource,
                      key: "restricted",
                      name: duplicateNames ? resourceName : restrictedName,
                      groupVisible: false,
                    },
                  ]
                : [resource],
            });
          }
          if (u.pathname.endsWith("/status") && expireOnReceipt)
            await pool.query(
              "UPDATE booking_drafts SET expires_at=now()-interval '1 second' WHERE id=$1",
              [expireOnReceipt],
            );
          if (u.pathname.endsWith("/status") && receiptFailure) {
            if (receiptFailure === "rebind") identity.bindingGeneration++;
            else if (receiptFailure === "leave") member = false;
            else return Response.json({}, { status: receiptFailure });
          }
          if (u.pathname.endsWith("/status") && ownerPage)
            return Response.json({
              ...identity,
              resources: [{ key: resourceKey, name: historyName }],
              reservations: ownerPage.ids.map((id) => ({ ...receipt, id })),
              nextCursor: ownerPage.nextCursor,
            });
          if (u.pathname.endsWith("/status"))
            return Response.json({
              ...identity,
              resources: [{ key: resourceKey, name: historyName }],
              reservations: data.reservationId
                ? data.reservationId === id && !missingReceipt
                  ? [{ ...receipt, ...afterWrite }]
                  : []
                : many && !data.cursor
                  ? recentIds.map((number) => ({
                      ...receipt,
                      id: number,
                      status: "cancelled",
                    }))
                  : [
                      past
                        ? {
                            ...receipt,
                            startsAt: "2020-01-01T00:00:00Z",
                            endsAt: "2020-01-01T02:00:00Z",
                          }
                        : receipt,
                    ],
              ...(many && !data.cursor && !data.reservationId
                ? { nextCursor: "ownerPage2" }
                : {}),
            });
          if (u.pathname.endsWith("/availability")) {
            availabilityCalls++;
            await duringWindow?.();
            if (withdrawOnWindow) {
              includeRestricted = false;
              withdrawOnWindow = false;
            }
            if (data.resourceKey === "restricted" && fleetFixture === "failed")
              return Response.json({}, { status: 503 });
            const visible = windowVisible;
            if (restrictAfterWindow) {
              windowVisible = false;
              restrictAfterWindow = false;
            }
            return Response.json({
              ...identity,
              maskedEmail,
              groupVisible: visible,
              temporaryUnavailable: windowHeld || undefined,
              busyIntervals:
                namedBusy ??
                (data.resourceKey === "restricted" && fleetFixture === "busy"
                  ? [{ startsAt, endsAt }]
                  : []),
            });
          }
          if (u.pathname.endsWith("/reschedule")) {
            changed++;
            if (writeReply) return writeReply();
            assert.equal(data.expectedApprovalMode, mode);
            assert.equal(data.version, 1);
            return Response.json({
              ...receipt,
              pendingReschedule:
                bookingKind === "venue"
                  ? { startsAt: data.startsAt, endsAt: data.endsAt }
                  : undefined,
            });
          }
          if (u.pathname.endsWith("/email-challenges"))
            return Response.json({ challengeId, expiresAt: endsAt });
          if (u.pathname.endsWith("/verify-email-challenge")) {
            assert.equal(data.challengeId, challengeId);
            assert.equal(data.code, "128359");
            emailVerifications++;
            return Response.json({ proof, expiresAt: endsAt });
          }
          if (u.pathname.endsWith("/requests")) {
            if (data.purpose === "x".repeat(601)) {
              const key = new Headers(init?.headers).get("idempotency-key");
              if (key === replayKey || key === rescheduledKey)
                return Response.json(receipt);
              return Response.json(
                { error: "invalid_request" },
                { status: 400 },
              );
            }
            if (emailRequired) assert.equal(data.guestProof, proof);
            created++;
            if (writeReply) return writeReply();
            return Response.json({
              ...receipt,
              startsAt: data.startsAt,
              endsAt: data.endsAt,
              status: mode === "manual" ? "requested" : "approved",
            });
          }
          if (u.pathname.endsWith("/cancel")) {
            writes++;
            if (writeReply) return writeReply();
            assert.equal(data.expectedBindingGeneration, 1);
            assert.equal(data.reservationId, id);
            assert.equal(data.version, 1);
            status = "cancelled";
            return Response.json({ ...receipt, status, version: 2 });
          }
          throw Error("unexpected " + u.pathname);
        };
        const prefix = "BOOKING_" + bookingKind.toUpperCase() + "_";
        const profile = loadBookingProfiles({
          [prefix + "CONFIG"]: JSON.stringify({
            ...spec,
            liffId:
              liffEnabled || bookingKind === "vehicle"
                ? spec.liffId
                : undefined,
            privateOnly:
              !liffEnabled && bookingKind === "vehicle" ? true : undefined,
            groups: { [gid("c")]: [resourceKey, "restricted"] },
          }),
          [prefix + "CHANNEL_SECRET"]: env.BOOKING_VEHICLE_CHANNEL_SECRET,
          [prefix + "ACCESS_TOKEN"]: bookingKind + "-token",
        })[0]!;
        const makeChannel = (settings: typeof profile) =>
          createBookingChannel(
            pool,
            {
              replyEncryptionKey: "4".repeat(64),
              accountOrigin: "https://account-api" + tier + environment,
              accountToken: "6".repeat(64),
              adminOrigin: "https://admin.invalid",
            },
            settings,
            {
              origin: "https://operations-api" + tier + environment,
              token: "8".repeat(64),
            },
            { openai: provider, azure: provider },
            fetcher,
          );
        const channel = makeChannel(profile);
        if (bookingKind === "vehicle" && liffEnabled) {
          const staged = makeChannel(
            loadBookingProfiles({
              ...env,
              BOOKING_VEHICLE_CONFIG: JSON.stringify({
                ...spec,
                groups: {},
                standby: true,
              }),
            })[0]!,
          );
          assert.equal(staged.standby, true);
          assert.equal(staged.liff, undefined);
          assert.deepEqual(staged.groups, []);
          await assert.rejects(
            staged.intake.ingest({
              id: "staged",
              scope: "user",
              scopeId: actor,
              actorId: actor,
              type: "message",
              publishedAt: new Date(),
            }),
            /booking_not_enabled/,
          );
          assert.ok(channel.liff);
          for (const closed of [false, true]) {
            const probe = createServer({
              channelSecret: "helper",
              bookingChannels: [{ ...channel, standby: closed }],
              checkDatabase: async () => {},
            });
            try {
              assert.equal(
                (
                  await probe.inject({
                    method: "POST",
                    url: "/api/line/booking/vehicle/liff/status",
                  })
                ).statusCode,
                closed ? 404 : 401,
              );
            } finally {
              await probe.close();
            }
          }
        }
        await channel.initialize();
        const app = createServer({
          channelSecret: "helper",
          bookingChannels: [channel],
          checkDatabase: async () => {},
        });
        t.after(() => app.close());
        const event = async (
          scope: "group" | "user",
          content: object,
          user = actor,
          group = gid("c"),
        ) => {
          const payload = JSON.stringify({
            destination: spec.botId,
            events: [
              {
                webhookEventId: randomUUID(),
                timestamp: Date.now(),
                source:
                  scope === "group"
                    ? { type: scope, groupId: group, userId: user }
                    : { type: scope, userId: user },
                replyToken: randomUUID(),
                ...content,
              },
            ],
          });
          const response = await app.inject({
            method: "POST",
            url: "/api/line/webhook/booking-" + bookingKind,
            headers: {
              "content-type": "application/json",
              "x-line-signature": createHmac("sha256", profile.secret)
                .update(payload)
                .digest("base64"),
            },
            payload,
          });
          assert.equal(response.statusCode, 200);
          return channel.interactions.processOne();
        };
        const text = (value: string, group = false) => ({
          type: "message",
          message: {
            id: randomUUID(),
            type: "text",
            text: value,
            ...(group
              ? {
                  mention: {
                    mentionees: [
                      {
                        type: "user",
                        userId: spec.botId,
                        isSelf: true,
                        ...(value.includes("@福音車預約")
                          ? {
                              index: value.indexOf("@福音車預約"),
                              length: "@福音車預約".length,
                            }
                          : {}),
                      },
                    ],
                  },
                }
              : {}),
          },
        });
        const getContext = (response: (typeof outputs)[number]) => {
          if (!profile.privateOnly) {
            assert.equal(cards.get(response), undefined);
            return response.text.match(/預約 ([a-f0-9-]{36}) 繼續/)![1]!;
          }
          assert.doesNotMatch(response.text, /貼上|複製|[a-f0-9-]{36}/);
          const link = cards.get(response)!;
          const base = "https://line.me/R/oaMessage/%40vehicle/?";
          assert.ok(link.startsWith(base));
          const command = decodeURIComponent(link.slice(base.length));
          const id = command.match(/^預約 ([a-f0-9-]{36}) 繼續$/)![1]!;
          assert.equal(link, base + encodeURIComponent(command));
          assert.ok(response.text.includes("R-" + id.slice(0, 8)));
          return id;
        };
        const confirm = (data: string) => ({
          type: "postback",
          postback: { data },
        });
        assert.equal(
          await event("group", text("查預約", true), actor, gid("e")),
          false,
        );
        assert.equal(
          await event("group", {
            type: "message",
            message: { type: "image", id: randomUUID() },
          }),
          false,
        );
        assert.equal(await event("user", text("查全部預約")), false);
        await t.test(
          "private binding verifies the bot and provides the paired account name and ID",
          async () => {
            assert.equal(await event("group", text("綁定")), false);
            const deliveries = channel.interactions.deliveries;
            const reserve = deliveries.reserve.bind(deliveries);
            let staged: string | undefined;
            deliveries.reserve = async (id) => {
              staged = (
                await pool.query(
                  "SELECT body FROM deliveries WHERE id=$1 AND state='pending'",
                  [id],
                )
              ).rows[0]?.body;
              return reserve(id);
            };
            try {
              assert.equal(await event("user", text("綁定")), true);
            } finally {
              deliveries.reserve = reserve;
            }
            assert.ok(staged);
            assert.doesNotMatch(staged, /#token=|https:/);

            assert.ok(outputs.at(-1)!.text.endsWith(bindingURL));
            assert.equal(linkTokens, 1);
            assert.equal(bindingRequests, 1);
            botIdentity = other;
            try {
              assert.equal(await event("user", text("登入")), true);
              assert.doesNotMatch(
                outputs.at(-1)!.text,
                /https:|synthetic-link-token/,
              );
              assert.equal(linkTokens, 1);
              assert.equal(bindingRequests, 1);
            } finally {
              botIdentity = spec.botId;
            }
          },
        );
        if (bookingKind === "vehicle") {
          for (const query of [
            "我要還車 @福音車預約",
            "@福音車預約 我要還福音車",
            "小哈，如何歸還車輛？",
            "腓利，我要還車",
          ]) {
            const checks = membershipChecks;
            const reads = operationsCalls;
            assert.equal(
              await event("group", text(query, !query.startsWith("腓利"))),
              true,
            );
            assert.ok(
              outputs.at(-1)!.text.endsWith(bookingOrigin + "/reservations"),
              query,
            );
            assert.doesNotMatch(outputs.at(-1)!.text, /[?#]|已成立|待審核/);
            assert.equal(
              operationsCalls,
              reads,
              "the personal URL needs no resources or reservation history",
            );
            assert.ok(
              membershipChecks >= checks + 2,
              "recheck membership before reply",
            );
          }
          for (const query of [
            "我想明天下午借車，五點還車。",
            "我不是要還車",
            "@其他人 我要還車",
          ]) {
            assert.equal(await event("group", text(query, true)), true);
            assert.ok(lastModelInput.includes(query));
            assert.ok(
              !outputs.at(-1)!.text.includes(bookingOrigin + "/reservations"),
            );
          }
        }
        if (profile.privateOnly) {
          await t.test(
            "vehicle private handoff is actor-scoped and never assumes a choice",
            async () => {
              const before = writes;
              await pool.query(
                "UPDATE booking_contexts SET expires_at=now()-interval '1 second'",
              );
              await event("group", text("腓利 我的預約"));
              const first = getContext(outputs.at(-1)!);
              const mobile = decodeURIComponent(
                new URL(cards.get(outputs.at(-1)!)!).search.slice(1),
              );
              assert.equal(await event("user", text(mobile)), true);
              assert.match(outputs.at(-1)!.text, /預約成立/);
              const short = "R-" + first.slice(0, 8);
              assert.equal(
                await event("user", text("預約 " + first + " 繼續"), other),
                false,
              );
              const calls = operationsCalls;
              assert.equal(
                await event("user", text("我要預約 R-123 探訪")),
                true,
              );
              assert.match(outputs.at(-1)!.text, /代碼格式/);
              await event("user", text("繼續預約 " + short), other);
              assert.equal(operationsCalls, calls);
              assert.equal(await event("user", text("繼續預約")), true);
              assert.match(outputs.at(-1)!.text, /預約成立/);
              assert.equal(
                await event(
                  "user",
                  text("我要預約 RAV4 明早十點到十一點 探訪"),
                ),
                true,
              );
              assert.match(lastModelInput, /RAV4/);
              const previous = intent;
              try {
                intent = {
                  action: "reserve",
                  resource: resourceKey,
                  from: startsAt,
                  to: endsAt,
                  purpose: "探訪",
                };
                assert.equal(
                  await event(
                    "user",
                    text("我要預約福音車明天十點到十一點，用途探訪"),
                  ),
                  true,
                );
                assert.match(outputs.at(-1)!.text, /請確認借用/);
                assert.match(lastModelInput, /我要預約福音車明天/);
              } finally {
                intent = previous;
              }
              await event("group", text("腓利 我的預約"));
              const reads = operationsCalls;
              assert.equal(await event("user", text("繼續預約")), true);
              assert.match(outputs.at(-1)!.text, /多筆/);
              assert.equal(operationsCalls, reads);
              assert.equal(
                await event("user", text("繼續預約 " + short)),
                true,
              );
              assert.match(outputs.at(-1)!.text, /預約成立/);
              await pool.query(
                "UPDATE booking_contexts SET expires_at=now()-interval '1 second' WHERE id=$1",
                [first],
              );
              const remaining = operationsCalls;
              await event("user", text("繼續預約 " + short));
              assert.equal(operationsCalls, remaining);
              assert.equal(writes, before);
              botIdentity = other;
              try {
                await event("group", text("腓利 我的預約"));
                assert.equal(cards.has(outputs.at(-1)!), false);
                assert.match(outputs.at(-1)!.text, /繼續預約/);
              } finally {
                botIdentity = spec.botId;
              }
            },
          );
        } else assert.equal(await event("user", text("繼續預約")), false);
        assert.equal(await event("group", text("我的預約", true)), true);
        await t.test(
          "plain-text owner history command needs no LINE mention",
          async () => {
            assert.equal(await event("group", text("腓利，平安")), false);
            if (bookingKind === "venue")
              assert.equal(await event("group", text("腓利 我的預約")), false);
            for (const command of bookingKind === "vehicle"
              ? ["小哈", "福音車預約", "腓利"]
              : ["小哈", "場地預約"]) {
              const prior = outputs.length;
              lastModelInput = "";
              assert.equal(
                await event("group", text(command + " 我的預約")),
                true,
              );
              assert.equal(lastModelInput, "");
              assert.equal(outputs.length, prior + 1);
              assert.match(outputs.at(-1)!.text, /本人預約資料.*私訊/);
            }
          },
        );
        const response = outputs.at(-1)!;
        assert.doesNotMatch(response.text, /預約成立|已拒絕/);
        const context = getContext(response);
        if (liffEnabled)
          assert.equal(
            new URL(
              response.quickReply!.items[0]!.action.uri!,
            ).searchParams.get("context"),
            context,
          );
        else assert.equal(response.quickReply, undefined);
        const liff = async (
          action: string,
          body: object,
          token = "mine",
          kind: string = bookingKind,
          key?: string,
        ) =>
          app.inject({
            method: "POST",
            url: `/api/line/booking/${kind}/liff/${action}`,
            headers: {
              ...(key ? { "idempotency-key": key } : {}),
              origin: bookingOrigin,
              authorization: "Bearer " + token,
              "x-hhc-booking-context": context,
            },
            payload: body,
          });
        if (liffEnabled) {
          const crossOrigin = await app.inject({
            method: "POST",
            url: "/api/line/booking/" + bookingKind + "/liff/status",
            headers: {
              origin:
                "https://booking" + (tier ? "" : "-test") + ".alive.org.tw",
              authorization: "Bearer mine",
              "x-hhc-booking-context": context,
            },
            payload: {},
          });
          assert.equal(crossOrigin.statusCode, 403);
          assert.equal((await liff("resources", {}, "other")).statusCode, 403);
          assert.equal(
            (
              await liff(
                "resources",
                {},
                "mine",
                bookingKind === "vehicle" ? "venue" : "vehicle",
              )
            ).statusCode,
            404,
          );
          assert.equal(
            (await liff("status", { resourceKey: "other" })).statusCode,
            403,
          );
          const list = await liff("status", {});
          assert.equal(list.statusCode, 200);
          assert.equal(list.json().reservations[0].id, id);
          assert.equal(list.json().actorUserId, undefined);
          const legacy = {
            resourceKey,
            purpose: "x".repeat(601),
            startsAt,
            endsAt,
            expectedApprovalMode: mode,
          };
          outcome = { reviewOutcome: "expired", availableActions: [] };
          status = "requested";
          const replay = await liff(
            "requests",
            legacy,
            "mine",
            bookingKind,
            replayKey,
          );
          assert.equal(replay.statusCode, 200);
          assert.equal(replay.json().reviewOutcome, "expired");
          assert.deepEqual(replay.json().availableActions, []);
          outcome = {};
          status = "approved";
          // Same key and original request after an approved reschedule. A cancellation
          // can then land between the write response and the exact owner lookup.
          const original = {
            ...legacy,
            startsAt: "2026-12-01T01:00:00Z",
            endsAt: "2026-12-01T02:00:00Z",
          };
          const retry = () =>
            liff("requests", original, "mine", bookingKind, rescheduledKey);
          const moved = await retry();
          assert.equal(moved.statusCode, 200);
          assert.equal(moved.json().startsAt, startsAt);
          afterWrite = { status: "cancelled", version: 4 };
          const cancelled = await retry();
          assert.equal(cancelled.json().status, "cancelled");
          assert.equal(cancelled.json().version, 4);
          missingReceipt = true;
          assert.equal((await retry()).statusCode, 503);
          missingReceipt = false;
          afterWrite = undefined;
          assert.equal(
            (await liff("requests", legacy, "mine", bookingKind, randomUUID()))
              .statusCode,
            400,
          );
          assert.equal(
            (await liff("email-challenges", legacy)).statusCode,
            400,
          );
          for (const [status, error] of [
            [409, "nonmember_limit_reached"],
            [409, "policy_changed"],
            [409, "resource_time_conflict"],
            [409, "vehicle_unavailable"],
            [428, "booking_email_verification_required"],
            [428, "verified_review_contact_required"],
            [412, "version_mismatch"],
            [429, "booking_verification_limited"],
            [409, "private-detail"],
            [409, "booking_email_verification_required"],
          ] as const) {
            failure = { status, error };
            const denied = await liff("resources", {});
            assert.equal(denied.statusCode, status);
            assert.deepEqual(denied.json(), {
              error:
                error === "private-detail" ||
                (status === 409 &&
                  error === "booking_email_verification_required")
                  ? "booking_request_failed"
                  : error,
            });
          }
          failure = undefined;
        } else assert.equal((await liff("status", {})).statusCode, 404);
        assert.equal(
          await event("user", text("預約 " + context + " 我的預約"), other),
          false,
        );
        lastModelInput = "";
        invalidInterpretation = true;
        try {
          assert.equal(
            await event("user", text("預約 " + context + " 繼續")),
            true,
          );
          assert.equal(lastModelInput, "");
          assert.match(outputs.at(-1)!.text, /預約成立/);
        } finally {
          invalidInterpretation = false;
        }
        const ask = (query: string) =>
          event("user", text("預約 " + context + " " + query));
        const expectWithdrawn = async (
          send: () => Promise<unknown>,
          expected: RegExp,
          onPrepared: () => void | Promise<void>,
        ) => {
          const deliveries = channel.interactions.deliveries;
          const prepare = deliveries.prepare.bind(deliveries);
          let staged: string | undefined;
          const prior = outputs.length;
          deliveries.prepare = async (...args) => {
            await prepare(...args);
            if (staged !== undefined) return;
            staged = args[1];
            await onPrepared();
          };
          try {
            await send();
            assert.match(staged ?? "", expected);
            assert.equal(outputs.length, prior + 1);
            assert.doesNotMatch(outputs.at(-1)!.text, expected);
            assert.equal(outputs.at(-1)!.quickReply, undefined);
          } finally {
            deliveries.prepare = prepare;
          }
        };
        const testRetry = async (scope: "group" | "user", original: string) => {
          failure = { status: 503, error: "unavailable" };
          try {
            await event(scope, confirm(original));
          } finally {
            failure = undefined;
          }
          const reply = outputs.at(-1)!;
          assert.match(reply.text, /重試/);
          assert.doesNotMatch(
            reply.text,
            /探訪|福音車|教室|台灣時間|example|private detail/,
          );
          const actions = reply.quickReply?.items.map((item) => item.action);
          const retry = actions?.find((a) => a.data)?.data;
          assert.equal(retry, original);
          assert.equal(
            actions?.some((a) => a.uri),
            scope === "group" && liffEnabled,
          );
          if (scope === "user")
            assert.equal(await event(scope, confirm(retry), other), false);
          await event(scope, confirm(retry));
        };
        if (bookingKind === "vehicle" && liffEnabled) {
          const second = randomUUID();
          for (const [label, before, after] of [
            ["empty to one", { ids: [] }, { ids: [id] }],
            ["new reservation", { ids: [id] }, { ids: [second, id] }],
            ["reordered", { ids: [id, second] }, { ids: [second, id] }],
            [
              "cursor changed",
              { ids: [id], nextCursor: "old" },
              { ids: [id], nextCursor: "new" },
            ],
          ] satisfies [
            string,
            NonNullable<typeof ownerPage>,
            NonNullable<typeof ownerPage>,
          ][]) {
            await t.test(
              "owner page rechecked after prepare: " + label,
              async () => {
                ownerPage = before;
                try {
                  await expectWithdrawn(
                    () => ask("我的預約"),
                    before.ids.length ? /你最近的預約/ : /目前查無符合條件/,
                    () => {
                      ownerPage = after;
                    },
                  );
                } finally {
                  ownerPage = undefined;
                }
              },
            );
          }
        }
        status = "requested";
        outcome = { reviewOutcome: "expired", availableActions: [] };
        await ask("我的預約");
        assert.match(outputs.at(-1)!.text, /已到期/);
        assert.doesNotMatch(outputs.at(-1)!.text, /待審核/);
        intent = { ...intent, action: "cancel" };
        await ask("取消 #" + id);
        assert.equal(outputs.at(-1)!.quickReply, undefined);
        status = "approved";
        outcome = { availableActions: ["reschedule"] };
        await ask("取消 #" + id);
        assert.equal(outputs.at(-1)!.quickReply, undefined);
        intent = { ...intent, action: "status" };
        outcome = {
          reviewOutcome: "change_expired",
          availableActions: ["cancel", "reschedule"],
        };
        await ask("我的預約");
        assert.match(outputs.at(-1)!.text, /改期申請已失效.*原時段.*有效/);
        if (liffEnabled) {
          await t.test(
            "expired proposals on past or returned bookings do not claim current validity",
            async () => {
              past = bookingKind === "venue";
              if (!past)
                outcome = {
                  reviewOutcome: "change_expired",
                  handoffState: "returned",
                };
              await ask("我的預約");
              past = false;
              assert.match(
                outputs.at(-1)!.text,
                /改期申請已失效，原預約時段未變/,
              );
              assert.doesNotMatch(outputs.at(-1)!.text, /仍有效/);
            },
          );
          await t.test(
            "private booking names never split emoji near the display limit",
            async () => {
              historyName = "車".repeat(44) + "🚙".repeat(5);
              await ask("我的預約");
              historyName = resourceName;
              const reply = outputs.at(-1)!.text;
              assert.match(reply, /車.*🚙/);
              assert.equal(Buffer.from(reply).toString(), reply);
            },
          );
        }
        if (bookingKind === "vehicle") {
          for (const [handoffState, label] of [
            ["return_unconfirmed", "補登"],
            ["returned", "已還車"],
            ["confirmed_by_staff", "同工已確認交接"],
            ["issue", "異常"],
            ["resolved", "已處理"],
          ] as const) {
            outcome = {
              handoffState,
              availableActions: [],
              issueNotes: "private detail",
            };
            await ask("我的預約");
            assert.ok(outputs.at(-1)!.text.includes(label));
            assert.equal(
              outputs.at(-1)!.text.includes(bookingOrigin + "/reservations"),
              handoffState === "return_unconfirmed",
            );
            assert.doesNotMatch(outputs.at(-1)!.text, /private detail|違規/);
          }
          if (liffEnabled) {
            const booking = (await liff("status", {})).json().reservations[0];
            assert.equal(booking.handoffState, "resolved");
            assert.deepEqual(booking.availableActions, []);
            assert.equal(booking.issueNotes, undefined);
            for (const canReturn of [true, false, undefined]) {
              outcome = { canReturn };
              const row = (await liff("status", {})).json().reservations[0];
              assert.equal(row.canReturn, canReturn);
            }
          }
          outcome = { handoffState: "return_unconfirmed", canReturn: false };
          await ask("我的預約");
          assert.match(outputs.at(-1)!.text, /還車待確認/);
          assert.doesNotMatch(outputs.at(-1)!.text, /補登|reservations/);
        }
        outcome = {};
        many = true;
        if (liffEnabled) {
          const firstPage = (await liff("status", {})).json();
          assert.equal(firstPage.reservations.length, 20);
          assert.equal(firstPage.nextCursor, "ownerPage2");
          const second = (
            await liff("status", { cursor: firstPage.nextCursor })
          ).json();
          assert.equal(second.reservations[0].id, id);
          assert.deepEqual(
            (
              await liff("status", { resourceKey, reservationId: randomUUID() })
            ).json().reservations,
            [],
          );
          assert.equal(
            (await liff("status", { cursor: "ownerPage2", reservationId: id }))
              .statusCode,
            400,
          );
        }
        await event("user", text("預約 " + context + " 我的預約"));
        assert.ok(outputs.at(-1)!.text.includes(recentIds[19]!));
        const next = outputs.at(-1)!.quickReply!.items[0]!.action.data!;
        assert.equal(await event("user", confirm(next), other), false);
        await event("user", confirm(next));
        assert.ok(outputs.at(-1)!.text.includes(id));
        intent = { ...intent, action: "cancel" };
        status = "requested";
        await event("user", text("預約 " + context + " 取消 #" + id));
        assert.match(outputs.at(-1)!.text, /請確認是否取消/);
        status = "approved";
        pendingMove = true;
        assert.equal(
          await event("user", text("預約 " + context + " 取消 #" + id)),
          true,
        );
        assert.equal(writes, 0);
        assert.match(outputs.at(-1)!.text, /請確認是否取消/);
        const button = outputs.at(-1)!.quickReply!.items[0]!.action.data!;
        assert.equal(await event("user", confirm(button), other), false);
        await event("group", confirm(button));
        assert.equal(writes, 0);
        assert.equal(await event("user", confirm(button)), true);
        assert.equal(writes, 1);
        assert.match(outputs.at(-1)!.text, /已取消/);
        pendingMove = false;
        intent = {
          action: "reschedule",
          resource: resourceKey,
          from: startsAt,
          to: endsAt,
          purpose: null,
        };
        status = "requested";
        await event("user", text("預約 " + context + " 改期 #" + id));
        assert.equal(outputs.at(-1)!.quickReply, undefined);
        status = "approved";
        pendingMove = true;
        await event("user", text("預約 " + context + " 改期 #" + id));
        assert.equal(outputs.at(-1)!.quickReply, undefined);
        pendingMove = false;
        outcome = { availableActions: [] };
        await ask("改期 #" + id);
        assert.equal(outputs.at(-1)!.quickReply, undefined);
        outcome = {
          reviewOutcome: "change_expired",
          availableActions: ["reschedule"],
        };
        if (bookingKind === "vehicle" && liffEnabled) {
          await t.test(
            "reschedule hold lifted during reply preparation",
            async () => {
              held = true;
              await expectWithdrawn(
                () => ask("改期 #" + id),
                /暫不可借/,
                () => {
                  held = false;
                },
              );
            },
          );
          await t.test(
            "reschedule hold added during preview preparation",
            async () => {
              try {
                await expectWithdrawn(
                  () => ask("改期 #" + id),
                  /請確認是否/,
                  () => {
                    held = true;
                  },
                );
              } finally {
                held = false;
              }
            },
          );
        }
        if (liffEnabled) {
          await t.test(
            "withdraw reschedule when review requirements change",
            async () => {
              const previous = mode;
              try {
                await expectWithdrawn(
                  () => ask("改期 #" + id),
                  /請確認是否/,
                  () => {
                    mode = previous === "manual" ? "automatic" : "manual";
                  },
                );
                assert.match(outputs.at(-1)!.text, /重新預覽/);
              } finally {
                mode = previous;
              }
            },
          );
        }
        const changedEmail = async (send: () => Promise<unknown>) => {
          const previous = maskedEmail;
          try {
            await expectWithdrawn(send, /te\*\*\*@example/, () => {
              maskedEmail = "new***@example.invalid";
            });
            assert.match(outputs.at(-1)!.text, /重新預覽/);
          } finally {
            maskedEmail = previous;
          }
        };
        if (bookingKind === "venue" && liffEnabled)
          await t.test(
            "withdraw reschedule when notification address changes",
            () => changedEmail(() => ask("改期 #" + id)),
          );
        await event("user", text("預約 " + context + " 改期 #" + id));
        const move = outputs.at(-1)!.quickReply!.items[0]!.action.data!;
        assert.equal(changed, 0);
        outcome =
          bookingKind === "venue"
            ? {
                reviewOutcome: "pending",
                reviewDeadline: "2030-01-01T01:15:00Z",
                availableActions: ["cancel"],
              }
            : {};
        await testRetry("user", move);
        assert.equal(changed, 1);
        if (bookingKind === "venue") {
          assert.match(outputs.at(-1)!.text, /原時段保留.*09:15/);
          if (liffEnabled) {
            const receipt = (
              await liff(
                "reschedule",
                {
                  resourceKey,
                  reservationId: id,
                  version: 1,
                  startsAt,
                  endsAt,
                  expectedApprovalMode: mode,
                },
                "mine",
                bookingKind,
                randomUUID(),
              )
            ).json();
            assert.equal(receipt.reviewDeadline, outcome.reviewDeadline);
            assert.equal(receipt.reviewOutcome, "pending");
            assert.deepEqual(receipt.availableActions, ["cancel"]);
          }
        }
        outcome = {};
        intent = {
          action: "reserve",
          resource: resourceKey,
          from: startsAt,
          to: endsAt,
          purpose: "探訪",
        };
        await event("group", text("預約 " + resourceName, true));
        if (bookingKind === "vehicle") {
          assert.doesNotMatch(outputs.at(-1)!.text, /用途|example/);
          await testRetry(
            "group",
            outputs.at(-1)!.quickReply!.items[0]!.action.data!,
          );
          assert.equal(created, 1);
          assert.doesNotMatch(
            outputs.at(-1)!.text,
            /台灣時間|預約成立|探訪|example/,
          );
          await event("group", text("預約公開福音車", true));
          const old = outputs.at(-1)!.quickReply!.items[0]!.action.data!;
          groupVisible = false;
          await event("group", confirm(old));
          assert.equal(created, 1);
          assert.doesNotMatch(
            outputs.at(-1)!.text,
            /福音車|台灣時間|預約成立|探訪/,
          );
          groupVisible = true;
        } else {
          assert.doesNotMatch(outputs.at(-1)!.text, /example|探訪/);
          if (liffEnabled)
            await t.test(
              "withdraw booking when notification address changes",
              () => changedEmail(() => ask("預約教室")),
            );
          await event("user", text("預約 " + context + " 預約教室"));
          assert.ok(outputs.at(-1)!.text.includes(maskedEmail));
          await event(
            "user",
            confirm(outputs.at(-1)!.quickReply!.items[0]!.action.data!),
          );
          assert.equal(created, 1);
        }
        includeRestricted = true;
        if (bookingKind === "vehicle") {
          const previousIntent = intent;
          intent = {
            action: "fleet_availability",
            resource: null,
            from: startsAt,
            to: endsAt,
            purpose: null,
          };
          fleetFixture = "busy";
          const groupInstant = Date.now();
          await event("group", {
            ...text("明天哪台車可借？", true),
            timestamp: groupInstant,
          });
          assert.doesNotMatch(outputs.at(-1)!.text, /僅限指定同工|福音車/);
          const fleetContext = getContext(outputs.at(-1)!);
          const askFleet = () =>
            event("user", text("預約 " + fleetContext + " 繼續"));
          if (liffEnabled) {
            await t.test(
              "withdraw empty fleet answer when only vehicle reopens",
              async () => {
                includeRestricted = false;
                held = true;
                try {
                  await expectWithdrawn(askFleet, /沒有全程可借/, () => {
                    held = false;
                  });
                } finally {
                  held = false;
                  includeRestricted = true;
                }
              },
            );
            await t.test(
              "withdraw fleet answer when an eligible vehicle is added",
              async () => {
                includeRestricted = false;
                fleetFixture = "free";
                try {
                  await expectWithdrawn(askFleet, /全程可借：/, () => {
                    includeRestricted = true;
                  });
                } finally {
                  includeRestricted = true;
                  fleetFixture = "busy";
                }
              },
            );
          }
          const initialWrites = writes;
          await askFleet();
          assert.ok(
            lastModelInput.includes(new Date(groupInstant).toISOString()),
          );
          assert.match(outputs.at(-1)!.text, /全程可借：福音車/);
          held = true;
          await askFleet();
          assert.doesNotMatch(outputs.at(-1)!.text, /全程可借：|福音車/);
          if (liffEnabled)
            assert.equal(
              (await liff("resources", {})).json().resources[0]
                .temporaryUnavailable,
              true,
            );
          held = false;
          windowHeld = true;
          await askFleet();
          assert.doesNotMatch(outputs.at(-1)!.text, /全程可借：|福音車/);
          if (liffEnabled) {
            const window = await liff("availability", {
              resourceKey,
              from: startsAt,
              to: endsAt,
            });
            assert.equal(window.json().temporaryUnavailable, true);
          }
          windowHeld = false;
          const followInstant = Date.now();
          await event("user", {
            ...text("預約 " + fleetContext + " " + "🚗".repeat(1000)),
            timestamp: followInstant,
          });
          assert.ok(
            lastModelInput.includes(new Date(followInstant).toISOString()),
          );
          await event(
            "user",
            text("預約 " + fleetContext + " " + "🚗".repeat(1001)),
          );
          assert.match(outputs.at(-1)!.text, /1000 字以內/);
          await askFleet();
          assert.ok(!outputs.at(-1)!.text.includes(restrictedName));
          const originalTimes = intent;
          intent = {
            ...intent,
            from: startsAt.replace(/:\d{2}\.\d{3}Z$/, ":30.123456Z"),
            to: endsAt.replace(/:\d{2}\.\d{3}Z$/, ":45.000500Z"),
          };
          await askFleet();
          const intervalReply = outputs.at(-1)!.text;
          assert.equal(intervalReply.split(":30.123456").length, 3);
          assert.equal(intervalReply.split(":45.0005").length, 3);
          const microBase = startsAt.split(".")[0];
          intent = {
            ...originalTimes,
            action: "availability",
            resource: resourceKey,
            from: microBase + ".000100Z",
            to: microBase + ".000900Z",
          };
          namedBusy = [
            {
              startsAt: microBase + ".000200Z",
              endsAt: microBase + ".000600Z",
            },
          ];
          await askFleet();
          for (const boundary of [".0001", ".0002", ".0006", ".0009"])
            assert.ok(outputs.at(-1)!.text.includes(boundary));
          namedBusy = undefined;
          intent = originalTimes;
          duplicateNames = true;
          await askFleet();
          assert.ok(
            outputs
              .at(-1)!
              .text.includes(resourceName + "（" + resourceKey + "）"),
          );
          duplicateNames = false;
          fleetFixture = "failed";
          await askFleet();
          assert.match(outputs.at(-1)!.text, /無法確認/);
          assert.ok(!outputs.at(-1)!.text.includes(restrictedName));
          fleetFixture = "free";
          await askFleet();
          assert.ok(outputs.at(-1)!.text.includes(restrictedName));
          withdrawOnWindow = true;
          const sent = outputs.length;
          await askFleet();
          assert.ok(
            outputs
              .slice(sent)
              .every((reply) => !reply.text.includes(restrictedName)),
          );
          includeRestricted = true;
          const fullQuery = intent;
          for (const from of [
            null,
            new Date(Date.now() - 60000).toISOString(),
          ]) {
            intent = { ...fullQuery, from };
            const calls = availabilityCalls;
            await askFleet();
            assert.equal(availabilityCalls, calls);
            assert.match(outputs.at(-1)!.text, /請補上/);
          }
          // A context saved by an earlier revision cannot safely resolve relative dates.
          await pool.query(
            "UPDATE booking_contexts SET query_published_at=NULL WHERE id=$1",
            [fleetContext],
          );
          await askFleet();
          assert.match(outputs.at(-1)!.text, /重新指定日期/);
          assert.equal(writes, initialWrites);
          fleetFixture = undefined;
          intent = previousIntent;
        }
        inspectGroupCatalogue = true;
        intent = { ...intent, action: "resources", resource: null };
        await event("group", text("所有資源", true));
        assert.ok(outputs.at(-1)!.text.includes(resourceName));
        assert.ok(!outputs.at(-1)!.text.includes(restrictedName));
        intent = { ...intent, action: "reserve", resource: "restricted" };
        await event("group", text("請預約", true));
        assert.ok(!outputs.at(-1)!.text.includes(restrictedName));
        intent = { ...intent, action: "availability", resource: resourceKey };
        windowVisible = undefined;
        await event("group", text("查空檔", true));
        assert.doesNotMatch(outputs.at(-1)!.text, /空檔。|台灣時間|錄音室/);
        windowVisible = true;
        restrictAfterWindow = true;
        await event("group", text("查空檔", true));
        assert.doesNotMatch(
          outputs.at(-1)!.text,
          new RegExp(resourceName + "|台灣時間|占用時段"),
        );
        windowVisible = true;
        invalidInterpretation = true;
        await event("group", text("請幫我查詢", true));
        assert.match(outputs.at(-1)!.text, /私訊/);
        assert.doesNotMatch(
          outputs.at(-1)!.text,
          new RegExp(resourceName + "|" + restrictedName + "|台灣時間"),
        );
        invalidInterpretation = false;
        inspectGroupCatalogue = false;
        assert.ok(
          modelCatalogues.length > 0 &&
            modelCatalogues.every((v) => !v.includes(restrictedName)),
        );
        intent = { ...intent, action: "reserve", resource: resourceKey };
        groupVisible = undefined;
        isLinked = false;
        await event("group", text("預約限定資源", true));
        const resume = getContext(outputs.at(-1)!);
        isLinked = true;
        await event("group", text("預約限定資源", true));
        assert.doesNotMatch(
          outputs.at(-1)!.text,
          new RegExp(resourceName + "|台灣時間|探訪|example"),
        );
        assert.equal(
          await event("user", text("預約 " + resume + " 繼續"), other),
          false,
        );
        await event("user", text("預約 " + resume + " 繼續"));
        assert.match(outputs.at(-1)!.text, /請確認借用/);
        assert.ok(outputs.at(-1)!.text.includes(resourceName));
        if (profile.privateOnly) {
          const oldWrites = writes;
          await event(
            "user",
            text(
              "我要預約 R-" +
                resume.slice(0, 8) +
                " 福音車明早十點到十一點，用途探訪",
            ),
          );
          assert.match(outputs.at(-1)!.text, /請確認借用/);
          assert.match(lastModelInput, /我要預約 福音車明早/);
          assert.equal(writes, oldWrites);
        }
        const restrictedConfirm =
          outputs.at(-1)!.quickReply!.items[0]!.action.data!;
        await event("group", confirm(restrictedConfirm));
        assert.equal(created, 1);
        afterWrite =
          bookingKind === "vehicle"
            ? { status: "cancelled", version: 5 }
            : {
                status: "requested",
                reviewOutcome: "expired",
                availableActions: [],
              };
        await testRetry("user", restrictedConfirm);
        assert.equal(created, 2);
        assert.match(outputs.at(-1)!.text, /台灣時間/);
        assert.match(
          outputs.at(-1)!.text,
          bookingKind === "vehicle" ? /已取消/ : /已到期/,
        );
        assert.doesNotMatch(outputs.at(-1)!.text, /預約成立|待審核/);
        afterWrite = undefined;
        if (bookingKind === "vehicle") {
          await ask("預約");
          const blocked = outputs.at(-1)!.quickReply!.items[0]!.action.data!;
          failure = { status: 409, error: "vehicle_unavailable" };
          await event("user", confirm(blocked));
          assert.match(outputs.at(-1)!.text, /暫不可借/);
          assert.doesNotMatch(outputs.at(-1)!.text, /private detail/);
          // Without a visible resource, even an upstream hold goes through private continuation.
          await event("group", text("查預約", true));
          assert.match(outputs.at(-1)!.text, /私訊/);
          assert.doesNotMatch(outputs.at(-1)!.text, /暫不可借|private detail/);
          failure = undefined;
        }
        groupVisible = true;
        emailRequired = true;
        await event("user", text("預約 " + context + " 預約"));
        const draft = outputs
          .at(-1)!
          .text.match(/驗證 ([0-9a-f-]{36}) 000000/)![1]!;
        assert.equal(
          await event("group", text("驗證 " + draft + " 128359", true)),
          false,
        );
        assert.equal(
          await event("user", text("驗證 " + draft + " 128359"), other),
          false,
        );
        assert.equal(
          await event("user", text("驗證 " + draft + " 128359")),
          true,
        );
        assert.equal(emailVerifications, 1);
        assert.equal(created, 2);
        assert.match(outputs.at(-1)!.text, /驗證完成/);
        await event(
          "user",
          confirm(outputs.at(-1)!.quickReply!.items[0]!.action.data!),
        );
        assert.equal(created, 3);
        assert.ok(!JSON.stringify(outputs).includes("128359"));
        const draftBody = {
          resourceKey,
          purpose: "接送",
          startsAt,
          endsAt,
          expectedApprovalMode: mode,
        };
        if (liffEnabled) {
          assert.equal(
            (await liff("email-challenges", draftBody)).json().challengeId,
            challengeId,
          );
          assert.equal(
            (
              await liff("verify-email-challenge", {
                ...draftBody,
                challengeId,
                code: "128359",
              })
            ).json().proof,
            proof,
          );
        }
        if (bookingKind === "venue" && liffEnabled)
          await t.test(
            "withdraw verified booking when notification address changes",
            async () => {
              await ask("預約");
              const verified = outputs
                .at(-1)!
                .text.match(/驗證 ([0-9a-f-]{36}) 000000/)![1]!;
              await changedEmail(() =>
                event("user", text("驗證 " + verified + " 128359")),
              );
            },
          );
        if (liffEnabled)
          await t.test("do not reissue an expired confirmation", async () => {
            failure = { status: 503, error: "unavailable" };
            try {
              await expectWithdrawn(
                () => event("user", confirm("booking:confirm:" + draft)),
                /重試/,
                async () => {
                  await pool.query(
                    "UPDATE booking_drafts SET expires_at=now()-interval '1 second' WHERE id=$1",
                    [draft],
                  );
                },
              );
              assert.match(outputs.at(-1)!.text, /請勿重複送件.*我的預約/);
            } finally {
              failure = undefined;
            }
          });
        if (bookingKind === "vehicle" && liffEnabled) {
          await t.test(
            "verification hold lifted during reply preparation",
            async () => {
              await ask("預約");
              const verified = outputs
                .at(-1)!
                .text.match(/驗證 ([0-9a-f-]{36}) 000000/)![1]!;
              held = true;
              await expectWithdrawn(
                () => event("user", text("驗證 " + verified + " 128359")),
                /暫不可借/,
                () => {
                  held = false;
                },
              );
            },
          );
          emailRequired = false;
          for (const cause of ["expiry", "unsend", "private expiry"] as const) {
            await t.test(
              "confirmation stops before writing on " +
                cause +
                " during preflight",
              async () => {
                const scope = cause === "private expiry" ? "user" : "group";
                if (scope === "group")
                  await event(scope, text("預約公開福音車", true));
                else await ask("預約");
                const confirmation =
                  outputs.at(-1)!.quickReply!.items[0]!.action.data!;
                const prior = created;
                const invalidate = async () => {
                  const update = await pool.query(
                    cause === "unsend"
                      ? "INSERT INTO source_tombstones SELECT source_key,now(),now()+interval '1 day' FROM booking_drafts WHERE id=$1"
                      : "UPDATE booking_drafts SET expires_at=now()-interval '1 second' WHERE id=$1",
                    [confirmation.split(":")[2]],
                  );
                  assert.equal(update.rowCount, 1);
                };
                try {
                  if (scope === "group") duringWindow = invalidate;
                  else {
                    const checks = membershipChecks;
                    duringMembership = async () => {
                      if (membershipChecks === checks + 2) await invalidate();
                    };
                  }
                  await event(scope, confirm(confirmation));
                  assert.equal(created, prior);
                  assert.equal(outputs.at(-1)!.quickReply, undefined);
                  assert.match(outputs.at(-1)!.text, /請勿重複送件.*我的預約/);
                } finally {
                  duringWindow = undefined;
                  duringMembership = undefined;
                }
              },
            );
          }
          for (const cause of [
            "paused",
            "left",
            "member left",
            "revision",
            "delivery",
            "lease",
            "context",
          ] as const) {
            await t.test(
              "stops confirmation before writing when authority changes during preflight: " +
                cause,
              async () => {
                const scope = cause === "context" ? "user" : "group";
                if (scope === "group")
                  await event(scope, text("預約公開福音車", true));
                else await ask("預約");
                const confirmation =
                  outputs.at(-1)!.quickReply!.items[0]!.action.data!;
                const prior = created;
                const initial = (
                  await pool.query(
                    "SELECT id,state,revision FROM groups WHERE channel_id=$1",
                    [spec.channelId],
                  )
                ).rows[0];
                const expiresAt = (
                  await pool.query(
                    "SELECT expires_at FROM booking_contexts WHERE id=$1",
                    [context],
                  )
                ).rows[0].expires_at;
                let invalidated = false;
                const invalidate = async () => {
                  if (cause === "member left") member = false;
                  else if (cause === "paused" || cause === "left")
                    await pool.query("UPDATE groups SET state=$1 WHERE id=$2", [
                      cause,
                      initial.id,
                    ]);
                  else if (cause === "revision")
                    await pool.query(
                      "UPDATE groups SET revision=revision+1 WHERE id=$1",
                      [initial.id],
                    );
                  else if (cause === "delivery")
                    await pool.query(
                      "UPDATE deliveries SET expires_at=now()-interval '1 second' WHERE state='pending' AND group_id=$1",
                      [initial.id],
                    );
                  else if (cause === "lease")
                    await pool.query(
                      "UPDATE interactions SET lease_until=now()-interval '1 second' WHERE state='running' AND channel_id=$1",
                      [spec.channelId],
                    );
                  else
                    await pool.query(
                      "UPDATE booking_contexts SET expires_at=now()-interval '1 second' WHERE id=$1",
                      [context],
                    );
                  invalidated = true;
                };
                try {
                  if (
                    cause === "member left" ||
                    cause === "paused" ||
                    cause === "left"
                  )
                    duringWindow = invalidate;
                  else {
                    const checks = membershipChecks;
                    duringMembership = async () => {
                      if (membershipChecks === checks + 2) await invalidate();
                    };
                  }
                  await event(scope, confirm(confirmation));
                  assert.ok(invalidated);
                  assert.equal(created, prior);
                } finally {
                  duringWindow = undefined;
                  duringMembership = undefined;
                  member = true;
                  await pool.query(
                    "UPDATE groups SET state=$2,revision=$3 WHERE id=$1",
                    [initial.id, initial.state, initial.revision],
                  );
                  if (cause === "context")
                    await pool.query(
                      "UPDATE booking_contexts SET expires_at=$2 WHERE id=$1",
                      [context, expiresAt],
                    );
                }
              },
            );
          }
          for (const [scope, stage] of [
            ["group", "success"],
            ["group", "retry"],
            ["group", "precheck"],
            ["group", "lost write reply"],
            ["user", "lost write reply"],
          ] as const) {
            await t.test(
              scope +
                " " +
                stage +
                " continuation withdrawn on rebind after prepare",
              async () => {
                if (scope === "group")
                  await event("group", text("預約公開福音車", true));
                const confirmation =
                  scope === "group"
                    ? outputs.at(-1)!.quickReply!.items[0]!.action.data!
                    : restrictedConfirm;
                const prior = created;
                try {
                  if (stage === "retry") receiptFailure = 503;
                  if (stage === "precheck")
                    failure = { status: 503, error: "unavailable" };
                  if (stage === "lost write reply")
                    writeReply = () => Response.json({}, { status: 503 });
                  await expectWithdrawn(
                    () => event(scope, confirm(confirmation)),
                    stage === "success" ? /已收到這次操作/ : /重試送件/,
                    () => {
                      receiptFailure = undefined;
                      failure = undefined;
                      writeReply = undefined;
                      bindingGeneration++;
                    },
                  );
                  assert.equal(
                    created,
                    stage === "precheck" ? prior : prior + 1,
                  );
                  const reply = outputs.at(-1)!.text;
                  assert.match(reply, /請勿重複送件.*我的預約/);
                  assert.doesNotMatch(
                    reply,
                    /預約 [a-f0-9-]{36}|探訪|福音車|台灣時間|綁定/,
                  );
                } finally {
                  receiptFailure = undefined;
                  failure = undefined;
                  writeReply = undefined;
                  bindingGeneration = 1;
                }
              },
            );
          }
          await t.test(
            "group keeps its original retry key while receipt lookup remains offline",
            async () => {
              await event("group", text("預約公開福音車", true));
              const confirmation =
                outputs.at(-1)!.quickReply!.items[0]!.action.data!;
              try {
                receiptFailure = 503;
                await event("group", confirm(confirmation));
                const reply = outputs.at(-1)!;
                assert.match(reply.text, /重試送件/);
                assert.equal(
                  reply.quickReply!.items[0]!.action.data,
                  confirmation,
                );
              } finally {
                receiptFailure = undefined;
              }
            },
          );
          await t.test(
            "a retry expiring during the final receipt check is withdrawn",
            async () => {
              await event("group", text("預約公開福音車", true));
              const confirmation =
                outputs.at(-1)!.quickReply!.items[0]!.action.data!;
              try {
                receiptFailure = 503;
                await expectWithdrawn(
                  () => event("group", confirm(confirmation)),
                  /重試送件/,
                  () => {
                    expireOnReceipt = confirmation.split(":")[2];
                  },
                );
                assert.match(outputs.at(-1)!.text, /請勿重複送件.*我的預約/);
              } finally {
                receiptFailure = undefined;
                expireOnReceipt = undefined;
              }
            },
          );
          const target = { resourceKey, reservationId: id, version: 1 };
          for (const [action, body] of [
            ["requests", draftBody],
            [
              "reschedule",
              { ...target, startsAt, endsAt, expectedApprovalMode: mode },
            ],
            ["cancel", target],
          ] as const) {
            const submit = () =>
              liff(action, body, "mine", bookingKind, randomUUID());
            await t.test(
              "LIFF " + action + " preserves a refused write",
              async () => {
                failure = { status: 403, error: "forbidden" };
                try {
                  const denied = await submit();
                  assert.equal(denied.statusCode, 403);
                  assert.deepEqual(denied.json(), {
                    error: "booking_forbidden",
                  });
                } finally {
                  failure = undefined;
                }
              },
            );
            for (const [label, reply] of [
              ["malformed", () => Response.json({ id })],
              ["invalid JSON", () => new Response("{")],
              [
                "wrong booking",
                () =>
                  Response.json({
                    id: randomUUID(),
                    resourceKey:
                      action === "requests" ? "restricted" : resourceKey,
                    startsAt,
                    endsAt,
                    status: "approved",
                  }),
              ],
            ] as const) {
              await t.test(
                "LIFF " +
                  action +
                  " treats " +
                  label +
                  " successful receipt as unknown",
                async () => {
                  writeReply = reply;
                  try {
                    const response = await submit();
                    assert.equal(response.statusCode, 503);
                    assert.deepEqual(response.json(), {
                      error: "booking_result_unknown",
                    });
                  } finally {
                    writeReply = undefined;
                  }
                },
              );
            }
            await t.test(
              "LIFF " + action + " rejects invalid input before writing",
              async () => {
                const prior = created + changed + writes;
                const response = await liff(
                  action,
                  { ...body, resourceKey: "" },
                  "mine",
                  bookingKind,
                  randomUUID(),
                );
                assert.equal(response.statusCode, 400);
                assert.equal(created + changed + writes, prior);
              },
            );
            for (const reason of ["rebind", "leave", 403, 404, 503] as const) {
              await t.test(
                "LIFF " + action + " result unknown after write: " + reason,
                async () => {
                  const prior = created + changed + writes;
                  receiptFailure = reason;
                  try {
                    const response = await submit();
                    assert.equal(created + changed + writes, prior + 1);
                    assert.equal(response.statusCode, 503);
                    assert.deepEqual(response.json(), {
                      error: "booking_result_unknown",
                    });
                  } finally {
                    receiptFailure = undefined;
                    member = true;
                    status = "approved";
                  }
                },
              );
            }
          }
          await t.test(
            "a refused write still explains account eligibility",
            async () => {
              failure = { status: 403, error: "forbidden" };
              try {
                await event("user", confirm(restrictedConfirm));
                assert.match(outputs.at(-1)!.text, /帳號綁定.*借用資格/);
                assert.equal(outputs.at(-1)!.quickReply, undefined);
              } finally {
                failure = undefined;
              }
            },
          );
          for (const [operation, confirmation] of [
            ["request", restrictedConfirm],
            ["reschedule", move],
            ["cancel", button],
          ] as const) {
            for (const reason of ["rebind", 404] as const) {
              await t.test(
                "private " +
                  operation +
                  " loses first receipt lookup after write: " +
                  reason,
                async () => {
                  const prior = created + changed + writes;
                  receiptFailure = reason;
                  try {
                    await event("user", confirm(confirmation));
                    assert.equal(created + changed + writes, prior + 1);
                    const reply = outputs.at(-1)!;
                    assert.match(reply.text, /請勿重複送件.*我的預約/);
                    assert.doesNotMatch(
                      reply.text,
                      /綁定|借用資格|台灣時間|福音車|探訪|example|預約成立|已取消/,
                    );
                    assert.equal(reply.quickReply, undefined);
                  } finally {
                    receiptFailure = undefined;
                    status = "approved";
                  }
                },
              );
            }
            await t.test(
              "private " + operation + " receipt loses final status lookup",
              async () => {
                try {
                  await expectWithdrawn(
                    () => event("user", confirm(confirmation)),
                    /台灣時間/,
                    () => {
                      failure = { status: 503, error: "unavailable" };
                    },
                  );
                  assert.equal(
                    outputs.at(-1)!.text,
                    `暫時無法確認最新結果，請勿重複送件。請回原群組傳送「${bookingKind === "vehicle" ? "腓利" : "場地預約"} 我的預約」，再依指示私訊查看。`,
                  );
                } finally {
                  failure = undefined;
                  status = "approved";
                }
              },
            );
          }
          const deliveries = channel.interactions.deliveries;
          const prepare = deliveries.prepare.bind(deliveries);
          for (const change of [
            "rebind",
            "cancel",
            "expire",
            "move",
            "return",
          ] as const) {
            await t.test(
              "private receipt rechecks owner after preparation: " + change,
              async () => {
                let prepared = false;
                afterWrite =
                  change === "expire"
                    ? {
                        status: "requested",
                        reviewOutcome: "pending",
                        reviewDeadline: startsAt,
                      }
                    : { status: "approved" };
                const prior = outputs.length;
                deliveries.prepare = async (...args) => {
                  await prepare(...args);
                  if (prepared) return;
                  prepared = args[1].includes("台灣時間");
                  if (change === "rebind") bindingGeneration++;
                  else if (change === "cancel")
                    afterWrite = { status: "cancelled" };
                  else if (change === "expire")
                    afterWrite = {
                      status: "requested",
                      reviewOutcome: "expired",
                    };
                  else if (change === "move")
                    afterWrite = {
                      startsAt: endsAt,
                      endsAt: new Date(
                        Date.parse(endsAt) + 3600000,
                      ).toISOString(),
                    };
                  else afterWrite = { handoffState: "returned" };
                };
                try {
                  await event("user", confirm(restrictedConfirm));
                  assert.ok(prepared);
                  assert.equal(outputs.length, prior + 1);
                  assert.doesNotMatch(
                    outputs.at(-1)!.text,
                    /台灣時間|預約成立|待審核|審核期限|reservations/,
                  );
                } finally {
                  deliveries.prepare = prepare;
                  bindingGeneration = 1;
                  afterWrite = undefined;
                }
              },
            );
          }
          for (const [operation, confirmation] of [
            ["request", restrictedConfirm],
            ["reschedule", move],
            ["cancel", button],
          ] as const) {
            await t.test(
              "private " +
                operation +
                " retry expires after write and first receipt lookup fails",
              async () => {
                const prior = created + changed + writes;
                receiptFailure = 503;
                try {
                  await expectWithdrawn(
                    () => event("user", confirm(confirmation)),
                    /重試送件/,
                    async () => {
                      await pool.query(
                        "UPDATE booking_drafts SET expires_at=now()-interval '1 second' WHERE id=$1",
                        [confirmation.split(":")[2]],
                      );
                    },
                  );
                  assert.equal(created + changed + writes, prior + 1);
                  const reply = outputs.at(-1)!.text;
                  assert.match(reply, /請勿重複送件.*我的預約/);
                  assert.doesNotMatch(
                    reply,
                    /重新預覽|台灣時間|福音車|探訪|example|預約成立|已取消/,
                  );
                } finally {
                  receiptFailure = undefined;
                  status = "approved";
                }
              },
            );
          }
        }
        const first = Date.now() - 30;
        const state = async () =>
          (
            await pool.query(
              "SELECT state,revision FROM groups WHERE channel_id=$1",
              [spec.channelId],
            )
          ).rows[0];
        await event("group", { type: "join", timestamp: first + 12 });
        const latest = await state();
        await event("group", { type: "leave", timestamp: first + 6 });
        assert.deepEqual(await state(), latest);
        await event("group", { type: "leave", timestamp: first + 18 });
        assert.equal((await state()).state, "left");
        await event("group", { type: "join", timestamp: first + 15 });
        assert.equal((await state()).state, "left");
        await event("group", { type: "join", timestamp: first + 24 });
        assert.equal((await state()).state, "active");
        await event("group", { type: "leave", timestamp: first + 24 });
        assert.equal((await state()).state, "left");
        await event("group", { type: "join", timestamp: first + 24 });
        assert.equal((await state()).state, "left");
        await pool.query(
          "UPDATE groups SET state='paused',revision=revision+1 WHERE channel_id=$1",
          [spec.channelId],
        );
        await event("group", { type: "leave", timestamp: first + 25 });
        await event("group", { type: "join", timestamp: first + 26 });
        assert.equal((await state()).state, "paused");
        bindingGeneration++;
        assert.equal(
          (await liff("status", {})).statusCode,
          liffEnabled ? 403 : 404,
        );
        member = false;
        assert.equal(
          (await liff("status", {})).statusCode,
          liffEnabled ? 403 : 404,
        );
        assert.equal(
          (await pool.query("SELECT count(*) n FROM sources")).rows[0].n,
          "0",
        );
      },
    );
