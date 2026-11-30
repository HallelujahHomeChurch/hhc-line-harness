import test from "node:test";
import assert from "node:assert/strict";
import {
  parseBookingGroups,
  bookingInteraction,
} from "../src/domain/booking.ts";
import { BookingClient } from "../src/providers/booking.ts";
import type { LineEvent } from "../src/domain/events.ts";
const groupId = "12345678-1234-4567-8901-123456789012";
const actor = "U" + "1".repeat(32);
test("booking configuration rejects broad grants and unscoped peers", () => {
  assert.deepEqual(parseBookingGroups(undefined), {});
  assert.deepEqual(
    parseBookingGroups(JSON.stringify({ [groupId]: ["gospel-van"] })),
    { [groupId]: ["gospel-van"] },
  );
  for (const invalid of [
    { "*": ["van"] },
    { [groupId]: ["*"] },
    { [groupId]: [] },
    { [groupId]: ["van", "van"] },
  ])
    assert.throws(() => parseBookingGroups(JSON.stringify(invalid)));
});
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
test("delegated operations calls carry original actor and a stable retry identity", async () => {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const client = new BookingClient(
    "https://operations.invalid",
    "a".repeat(64),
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
  );
});
