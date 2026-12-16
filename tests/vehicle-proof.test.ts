import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { createServer } from "../src/bootstrap/server.ts";
import {
  VehicleProof,
  controlProof,
  serveProof,
  openVehicleProof,
} from "../src/bootstrap/vehicle-proof.ts";
test("only an armed vehicle standby accepts a fresh exact signed group proof, never booking intake", async (t) => {
  let now = Date.now();
  const proof = new VehicleProof(() => now);
  const groupId = "C" + "d".repeat(32),
    botId = "U" + "b".repeat(32);
  let writes = 0;
  const app = createServer({
    checkDatabase: async () => {},
    channelSecret: "helper",
    vehicleProof: proof,
    bookingChannels: [
      {
        profile: "vehicle",
        secret: "test",
        standby: true,
        intake: {
          botId,
          ingest: async () => {
            writes++;
          },
        },
      },
    ],
  });
  t.after(() => app.close());
  const post = async (events: unknown[], destination = botId, key = "test") => {
    const payload = JSON.stringify({ destination, events });
    return (
      await app.inject({
        method: "POST",
        url: "/api/line/webhook/booking-vehicle",
        headers: {
          "content-type": "application/json",
          "x-line-signature": createHmac("sha256", key)
            .update(payload)
            .digest("base64"),
        },
        payload,
      })
    ).statusCode;
  };
  assert.equal(proof.control("read"), "idle");
  const code = proof.control("start");
  assert.match(code, /^[a-f0-9]{32}$/);
  assert.equal(proof.control("start"), "busy");
  const text = "腓利連線驗證 " + code + "（無需回覆）";
  const event = {
    type: "message",
    source: { type: "group", groupId },
    message: { type: "text", text },
    timestamp: now,
  };
  assert.equal(await post([event], botId, "wrong"), 400);
  for (const change of [
    { source: { type: "user", groupId } },
    { source: { type: "group", groupId: "invalid" } },
    { message: { type: "image", text } },
    { message: { type: "text", text: text + "!" } },
    { timestamp: now - 60000 },
    { timestamp: now + 60000 },
    { type: "postback" },
  ])
    assert.equal(await post([{ ...event, ...change }]), 403);
  assert.notEqual(await post([event], "U" + "c".repeat(32)), 200);
  assert.equal(proof.control("read"), "pending");
  assert.equal(await post([{ type: "join" }, event]), 200);
  assert.equal(proof.control("read"), groupId);
  assert.equal(
    await post([
      { ...event, source: { type: "group", groupId: "C" + "1".repeat(32) } },
    ]),
    403,
  );
  assert.equal(proof.control("read"), groupId);
  now += 300001;
  assert.equal(proof.control("read"), "idle");
  assert.equal(await post([event]), 403);
  assert.equal(writes, 0);
});
test("local control socket arms and clears without exposing a network endpoint", async (t) => {
  const proof = new VehicleProof();
  const local = await serveProof(proof);
  t.after(() => local.close());
  assert.match(await controlProof(local.path, "start"), /^[a-f0-9]{32}$/);
  assert.equal(await controlProof(local.path, "read"), "pending");
  assert.equal(await controlProof(local.path, "clear"), "idle");
  assert.equal(await controlProof(local.path, "read"), "idle");
});

test("a failed standby socket leaves the helper healthy and verification disabled", async (t) => {
  const local = await openVehicleProof(async () => {
    throw Error("unavailable");
  });
  assert.equal(local, undefined);
  const app = createServer({
    checkDatabase: async () => {},
    channelSecret: "helper",
    vehicleProof: local,
    bookingChannels: [
      {
        profile: "vehicle",
        secret: "vehicle",
        standby: true,
        intake: {
          botId: "U" + "b".repeat(32),
          ingest: async () => {
            assert.fail();
          },
        },
      },
    ],
  });
  t.after(() => app.close());
  assert.equal(
    (await app.inject({ method: "GET", url: "/readyz" })).statusCode,
    200,
  );
  for (const [url, key, events, expected] of [
    ["/api/line/webhook", "helper", [], 200],
    [
      "/api/line/webhook/booking-vehicle",
      "vehicle",
      [{ type: "message" }],
      403,
    ],
  ] as const) {
    const payload = JSON.stringify({
      events,
      destination: "U" + "b".repeat(32),
    });
    const response = await app.inject({
      method: "POST",
      url,
      payload,
      headers: {
        "content-type": "application/json",
        "x-line-signature": createHmac("sha256", key)
          .update(payload)
          .digest("base64"),
      },
    });
    assert.equal(response.statusCode, expected);
  }
});
