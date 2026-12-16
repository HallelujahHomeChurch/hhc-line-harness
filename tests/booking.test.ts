import {
  availableVehicles,
  compareInstants,
} from "../src/domain/vehicle-availability.ts";
import { bookingInputTime, bookingPurpose } from "../src/providers/booking.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { bookingInteraction } from "../src/domain/booking.ts";
import { BookingClient } from "../src/providers/booking.ts";
import type { LineEvent } from "../src/domain/events.ts";
const groupId = "12345678-1234-4567-8901-123456789012";
const actor = "U" + "1".repeat(32);
test("booking group accepts only explicit text or booking confirmation", () => {
  const event: LineEvent = {
    id: "event",
    publishedAt: new Date(),
    actorId: actor,
    type: "message",
    scope: "group",
    scopeId: "C" + "1".repeat(32),
    message: {
      id: "m",
      type: "text",
      text: "@小哈 查詢空檔",
      mentionsBot: true,
    },
  };
  assert.equal(bookingInteraction(event)?.kind, "booking-query");
  assert.equal(
    bookingInteraction({
      ...event,
      message: { ...event.message!, mentionsBot: false, text: "一般聊天" },
    }),
    undefined,
  );
  assert.equal(
    bookingInteraction({
      ...event,
      type: "postback",
      postback: "edit:confirm:" + groupId,
    }),
    undefined,
  );
  assert.equal(
    bookingInteraction({
      ...event,
      type: "postback",
      postback: "booking:confirm:" + groupId,
    })?.kind,
    "booking-confirm",
  );
});
test("the vehicle name addresses only the vehicle profile", () => {
  const event: LineEvent = {
    id: "event",
    type: "message",
    publishedAt: new Date(),
    actorId: actor,
    scope: "group",
    scopeId: "C" + "1".repeat(32),
    message: {
      id: "msg",
      type: "text",
      mentionsBot: false,
      text: "腓利 我要還車",
    },
  };
  assert.equal(bookingInteraction(event, "vehicle")?.kind, "booking-query");
  assert.equal(bookingInteraction(event, "venue"), undefined);
  assert.equal(bookingInteraction(event), undefined);
  assert.equal(
    bookingInteraction(
      { ...event, message: { ...event.message!, text: "腓利，今天在嗎？" } },
      "vehicle",
    ),
    undefined,
  );
});

test("delegated operations calls carry original actor and a stable retry identity", async () => {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const client = new BookingClient(
    "https://operations.invalid",
    "a".repeat(64),
    "vehicle",
    async (url, init) => {
      calls.push({ url: String(url), init });
      return Response.json({
        id: groupId,
        resourceKey: "van",
        startsAt: "2026-12-02T08:00:00Z",
        endsAt: "2026-12-02T09:00:00Z",
        status: "approved",
      });
    },
  );
  const input = {
    resourceKey: "van",
    purpose: "接送",
    startsAt: "2026-12-02T08:00:00Z",
    endsAt: "2026-12-02T09:00:00Z",
    expectedActorUserId: groupId,
    expectedBindingGeneration: 1,
    expectedApprovalMode: "automatic" as const,
  };
  assert.equal(
    (await client.request(actor, input, groupId)).status,
    "approved",
  );
  assert.equal(
    calls[0]!.url,
    "https://operations.invalid/priv/operations/line-booking/requests",
  );
  assert.deepEqual(JSON.parse(String(calls[0]!.init?.body)), {
    profile: "vehicle",
    lineUserId: actor,
    ...input,
  });
  assert.equal(
    new Headers(calls[0]!.init?.headers).get("Idempotency-Key"),
    groupId,
  );
  assert.equal(
    new Headers(calls[0]!.init?.headers).get("X-HHC-Operations-Token"),
    "a".repeat(64),
    "vehicle",
  );
});

test("booking purpose counts Unicode code points for bot and LIFF submissions", () => {
  const exact = "接送".repeat(200) + "🚗".repeat(200);
  assert.equal(bookingPurpose.parse(" " + exact + " "), exact);
  assert.equal(bookingPurpose.safeParse(exact + "車").success, false);
});

test("fleet scan reserves reply time and keeps adjacent intervals free", async () => {
  const cars = Array.from({ length: 9 }, (_, i) => ({
    key: "car-" + i,
    name: "車" + i,
    kind: "vehicle" as const,
    approvalMode: "automatic" as const,
    timezone: "Asia/Taipei",
  }));
  const identity = { actorUserId: groupId, bindingGeneration: 1 };
  const from = "2030-01-01T02:00:00Z",
    to = "2030-01-01T04:00:00Z";
  let calls = 0;
  const client = {
    async availability() {
      calls++;
      return {
        ...identity,
        busyIntervals: [
          { startsAt: "2030-01-01T00:00:00Z", endsAt: from },
          { startsAt: to, endsAt: "2030-01-02T00:00:00Z" },
        ],
      };
    },
  };
  const found = await availableVehicles(
    client,
    actor,
    identity,
    cars,
    from,
    to,
    () => calls === 0,
  );
  assert.equal(calls, 4);
  const fractional = await availableVehicles(
    {
      async availability() {
        return {
          ...identity,
          busyIntervals: [
            {
              startsAt: "2030-01-01T00:00:00Z",
              endsAt: "2030-01-01T10:00:00.000500+08:00",
            },
          ],
        };
      },
    },
    actor,
    identity,
    cars.slice(0, 1),
    from,
    to,
    () => true,
  );
  assert.deepEqual(fractional, { free: [], incomplete: false });
  assert.deepEqual(found.free, cars.slice(0, 4));
  assert.equal(found.incomplete, true);
  await assert.rejects(
    availableVehicles(
      client,
      actor,
      { ...identity, bindingGeneration: 2 },
      cars,
      from,
      to,
      () => true,
    ),
    /booking_binding_changed/,
  );
});

test("RFC3339 interval limits keep submillisecond precision", () => {
  assert.equal(
    bookingInputTime.safeParse("2030-01-01T00:00:00.0000001Z").success,
    false,
  );
  assert.ok(
    bookingInputTime.safeParse("2030-01-01T00:00:00.000001000Z").success,
  );
  assert.ok(
    compareInstants(
      "2030-01-01T00:00:00.000900Z",
      "2030-01-01T00:00:00.000100Z",
    ) > 0,
  );
  assert.ok(
    compareInstants(
      "2031-01-02T00:00:00.000500Z",
      "2030-01-01T00:00:00Z",
      366 * 86400000,
    ) > 0,
  );
});
