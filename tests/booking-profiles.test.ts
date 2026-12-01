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
        const resourceKey = bookingKind === "vehicle" ? "van" : "room",
          resourceName = bookingKind === "vehicle" ? "福音車" : "教室";
        const mode = bookingKind === "vehicle" ? "automatic" : "manual";
        const challengeId = randomUUID(),
          proof = "p".repeat(43),
          maskedEmail = "te***@example.invalid";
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
        let bindingGeneration = 1,
          member = true,
          status = "approved",
          writes = 0;
        const outputs: {
          text: string;
          quickReply?: {
            items: { action: { label: string; data?: string; uri?: string } }[];
          };
        }[] = [];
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
            if (u.pathname === `/v2/bot/group/${gid("c")}/member/${actor}`)
              return Response.json({ userId: member ? actor : other });
            if (u.pathname === "/v2/bot/message/reply") {
              outputs.push(JSON.parse(String(init!.body)).messages[0]);
              return Response.json({ sentMessages: [] });
            }
          }
          const data = JSON.parse(String(init?.body));
          assert.equal(u.origin, "https://operations.invalid");
          assert.equal(data.profile, bookingKind);
          assert.equal(data.lineUserId, actor);
          const identity = { actorUserId, bindingGeneration },
            resource = {
              key: resourceKey,
              name: resourceName,
              kind: bookingKind,
              timezone: "Asia/Taipei",
              approvalMode: mode,
              requiresEmailVerification: emailRequired,
            };
          const receipt = {
            id,
            resourceKey,
            status,
            version: 1,
            startsAt,
            endsAt,
          };
          if (u.pathname.endsWith("/resources")) {
            assert.deepEqual(data.resourceKeys, [resourceKey]);
            return Response.json({
              ...identity,
              maskedEmail,
              resources: [resource],
            });
          }
          if (u.pathname.endsWith("/status"))
            return Response.json({
              ...identity,
              resources: [{ key: resourceKey, name: resourceName }],
              reservations: [receipt],
            });
          if (u.pathname.endsWith("/availability"))
            return Response.json({
              ...identity,
              maskedEmail,
              busyIntervals: [],
            });
          if (u.pathname.endsWith("/reschedule")) {
            changed++;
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
            if (emailRequired) assert.equal(data.guestProof, proof);
            created++;
            return Response.json({
              ...receipt,
              startsAt: data.startsAt,
              endsAt: data.endsAt,
              status: mode === "manual" ? "requested" : "approved",
            });
          }
          if (u.pathname.endsWith("/cancel")) {
            writes++;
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
            liffId: liffEnabled ? spec.liffId : undefined,
            groups: { [gid("c")]: [resourceKey] },
          }),
          [prefix + "CHANNEL_SECRET"]: env.BOOKING_VEHICLE_CHANNEL_SECRET,
          [prefix + "ACCESS_TOKEN"]: bookingKind + "-token",
        })[0]!;
        const channel = createBookingChannel(
          pool,
          {
            replyEncryptionKey: "4".repeat(64),
            accountOrigin: "https://account.invalid",
            accountToken: "6".repeat(64),
            adminOrigin: "https://admin.invalid",
          },
          profile,
          { origin: "https://operations.invalid", token: "8".repeat(64) },
          { openai: provider, azure: provider },
          fetcher,
        );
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
                    mentionees: [{ type: "user", userId: spec.botId }],
                  },
                }
              : {}),
          },
        });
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
        assert.equal(await event("group", text("我的預約", true)), true);
        const response = outputs.at(-1)!;
        assert.doesNotMatch(response.text, /預約成立|已拒絕/);
        const context = response.text.match(/預約 ([a-f0-9-]{36}) 繼續/)![1]!;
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
        ) =>
          app.inject({
            method: "POST",
            url: `/api/line/booking/${kind}/liff/${action}`,
            headers: {
              origin: "https://booking.alive.org.tw",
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
              origin: "https://account.alive.org.tw",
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
        } else assert.equal((await liff("status", {})).statusCode, 404);
        assert.equal(
          await event("user", text("預約 " + context + " 我的預約"), other),
          false,
        );
        assert.equal(
          await event("user", text("預約 " + context + " 繼續")),
          true,
        );
        assert.match(outputs.at(-1)!.text, /預約成立/);
        intent = { ...intent, action: "cancel" };
        assert.equal(
          await event(
            "user",
            text("預約 " + context + " 取消 #" + id.slice(-8)),
          ),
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
        status = "approved";
        intent = {
          action: "reschedule",
          resource: resourceKey,
          from: startsAt,
          to: endsAt,
          purpose: null,
        };
        await event("user", text("預約 " + context + " 改期 #" + id.slice(-8)));
        const move = outputs.at(-1)!.quickReply!.items[0]!.action.data!;
        assert.equal(changed, 0);
        await event("user", confirm(move));
        assert.equal(changed, 1);
        if (bookingKind === "venue")
          assert.match(outputs.at(-1)!.text, /原時段保留/);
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
          await event(
            "group",
            confirm(outputs.at(-1)!.quickReply!.items[0]!.action.data!),
          );
          assert.equal(created, 1);
        } else {
          assert.doesNotMatch(outputs.at(-1)!.text, /example|探訪/);
          await event("user", text("預約 " + context + " 預約教室"));
          assert.ok(outputs.at(-1)!.text.includes(maskedEmail));
          await event(
            "user",
            confirm(outputs.at(-1)!.quickReply!.items[0]!.action.data!),
          );
          assert.equal(created, 1);
        }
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
        assert.equal(created, 1);
        assert.match(outputs.at(-1)!.text, /驗證完成/);
        await event(
          "user",
          confirm(outputs.at(-1)!.quickReply!.items[0]!.action.data!),
        );
        assert.equal(created, 2);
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
