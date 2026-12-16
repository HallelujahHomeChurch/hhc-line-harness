import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { loadBookingProfiles } from "../src/bootstrap/booking-profiles.ts";
import { createServer } from "../src/bootstrap/server.ts";

const botId = "U" + "c".repeat(32);
const secret = "1".repeat(32);
const standby = {
  channelId: "241",
  botId,
  loginChannelId: "242",
  liffId: "242-test",
  groups: {},
  standby: true,
};
const load = (spec: unknown, kind = "VEHICLE") =>
  loadBookingProfiles({
    ["BOOKING_" + kind + "_CONFIG"]: JSON.stringify(spec),
    ["BOOKING_" + kind + "_CHANNEL_SECRET"]: secret,
    ["BOOKING_" + kind + "_ACCESS_TOKEN"]: "test-only",
  });

test("only explicit vehicle standby may have zero groups and cannot mix with admission", () => {
  assert.equal(load(standby)[0]?.standby, true);
  for (const length of [1, 3, 33])
    assert.throws(() =>
      load({ ...standby, liffId: "242-" + "x".repeat(length) }),
    );
  for (const length of [4, 32])
    assert.equal(
      load({ ...standby, liffId: "242-" + "x".repeat(length) })[0]?.standby,
      true,
    );
  assert.throws(() => load({ ...standby, standby: undefined }));
  assert.throws(() => load({ ...standby, standby: false }));
  assert.throws(() =>
    load({ ...standby, groups: { ["C" + "b".repeat(32)]: ["van"] } }),
  );
  assert.throws(() => load(standby, "VENUE"));
  assert.throws(() => load({ ...standby, liffId: undefined }));
});

test("vehicle standby only verifies an empty signed batch for this destination", async (t) => {
  let writes = 0;
  const server = createServer({
    channelSecret: "helper",
    checkDatabase: async () => {},
    bookingChannels: [
      {
        profile: "vehicle",
        standby: true,
        secret,
        intake: {
          botId,
          ingest: async () => {
            writes++;
          },
        },
      },
    ],
  });
  t.after(() => server.close());
  const post = async (events: unknown[], destination = botId, key = secret) => {
    const payload = JSON.stringify({ destination, events });
    return (
      await server.inject({
        method: "POST",
        url: "/api/line/webhook/booking-vehicle",
        payload,
        headers: {
          "content-type": "application/json",
          "x-line-signature": createHmac("sha256", key)
            .update(payload)
            .digest("base64"),
        },
      })
    ).statusCode;
  };
  assert.equal(await post([]), 200);
  assert.equal(await post([], botId, "helper"), 400);
  assert.equal(await post([], "U" + "b".repeat(32)), 400);
  for (const type of ["message", "join", "accountLink", "postback", "unsend"])
    assert.equal(await post([{ type }]), 403);
  assert.equal(
    (
      await server.inject({
        method: "POST",
        url: "/api/line/booking/vehicle/liff/status",
      })
    ).statusCode,
    404,
  );
  assert.equal(writes, 0);
});

test("private pilot preserves the LIFF identity but cannot mix with venue or standby", () => {
  const pilot = {
    ...standby,
    standby: undefined,
    groups: { ["C" + "c".repeat(32)]: ["van"] },
    privateOnly: true,
  };
  assert.equal(load(pilot)[0]?.privateOnly, true);
  assert.equal(load(pilot)[0]?.liffId, standby.liffId);
  assert.throws(() => load(pilot, "VENUE"));
  assert.throws(() => load({ ...standby, privateOnly: true }));
  assert.throws(() => load({ ...pilot, liffId: undefined }));
  assert.throws(() => load({ ...pilot, privateOnly: false }));
});
