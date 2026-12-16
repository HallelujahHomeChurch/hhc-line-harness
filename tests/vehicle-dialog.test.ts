import assert from "node:assert/strict";
import test from "node:test";
import {
  parseVehicle,
  followUp,
  modelQuestion,
} from "../src/domain/vehicle-dialog.ts";
const now = new Date("2026-12-16T08:59:32Z");
test("the one-vehicle conversation resolves relative dates at publication in Taipei", () => {
  for (const q of [
    "小哈，幫我預約週六上午11點到下午2點",
    "小哈 我想借大白這週六11:00到14:00",
    "小哈，請幫我借車星期六上午十一點至下午兩點",
  ]) {
    const parsed = parseVehicle(q, now, undefined, "大白");
    assert.ok(parsed && "from" in parsed);
    assert.equal(parsed.from, "2026-12-19T11:00:00+08:00");
    assert.equal(parsed.to, "2026-12-19T14:00:00+08:00");
  }
  const late = parseVehicle(
    "小哈，預約明天早上八點半到中午十二點",
    new Date("2026-12-31T16:01:00Z"),
  );
  assert.ok(late && "from" in late);
  assert.equal(late.from, "2027-01-02T08:30:00+08:00");
});
test("incomplete, contradictory and non-booking turns cannot turn into a booking", () => {
  for (const q of [
    "小哈 預約2月30日08:00到14:00",
    "小哈 預約週六3點到5點",
    "小哈 預約下週一下午2點到下午1點",
    "小哈，幫他借車明天11:00到14:00",
    "小哈 預約另一台車星期六11:00到14:00",
    "小哈 查我的預約",
  ]) {
    const result = parseVehicle(q, now, undefined, "大白");
    assert.ok(!result || !("from" in result));
  }
  for (const q of [
    "小哈 我也要",
    "小哈 確認送出",
    "小哈 訂餐時間是12:00",
    "小哈 下午2點見",
  ])
    assert.equal(followUp(q), false);
  const base = {
    action: "reserve" as const,
    resource: "van",
    purpose: null,
    from: null,
    to: null,
  };
  for (const day of ["2026-02-31", "today"])
    assert.equal(
      modelQuestion({ ...base, partial: { day, start: null, end: null } }, ""),
      undefined,
    );
});
test("numeric dates retain the boundary between day and hour", () => {
  for (const [query, day, start] of [
    ["小哈 預約12/2 09:00 - 14:00", "2026-12-02", "09:00"],
    ["小哈 我想改期到12/1 11:00 到 13:00", "2026-12-01", "11:00"],
    ["小哈 預約2027-01-03 09:00 到 14:00", "2027-01-03", "09:00"],
  ] as const) {
    const result = parseVehicle(query, now);
    assert.ok(result && "from" in result);
    assert.equal(result.from, day + "T" + start + ":00+08:00");
  }
});
test("explicit pickup and return roles survive the order and number of replies", () => {
  const partial = { action: "reserve" as const, day: "2026-12-19" };
  const end = parseVehicle("小哈，下午2點還車", now, partial);
  assert.ok(end && "parts" in end && end.parts);
  assert.equal(end.parts.start, undefined);
  assert.equal(end.parts.end, "14:00");
  for (const r of [
    parseVehicle("小哈 上午11點取車", now, end.parts),
    parseVehicle("小哈 上午11點取車，下午2點還車", now, partial),
    parseVehicle("小哈 取車上午11點，還車下午2點", now, partial),
  ]) {
    assert.ok(r && "from" in r);
    assert.equal(r.from, "2026-12-19T11:00:00+08:00");
    assert.equal(r.to, "2026-12-19T14:00:00+08:00");
  }
});

test("a return deadline is not a pickup and different days need an explicit range", () => {
  for (const verb of ["借車到", "借用至", "借到", "預約到"]) {
    const result = parseVehicle("小哈，我想" + verb + "下午三點", now);
    assert.ok(result?.parts);
    assert.equal(result.parts.start, undefined);
    assert.equal(result.parts.end, "15:00");
    assert.match(
      parseVehicle("小哈，明天", now, result.parts)?.ask ?? "",
      /幾點取車/,
    );
  }
  for (const action of ["reserve", "reschedule"] as const) {
    const result = parseVehicle("小哈，週日下午2點還車", now, {
      action,
      day: "2026-12-19",
      start: "11:00",
    });
    assert.match(result?.ask ?? "", /跨日/);
    assert.equal(result?.parts?.start, undefined);
    assert.equal(result?.parts?.day, undefined);
  }
});

test("replacement ranges with one ambiguous time cannot inherit a stale endpoint", () => {
  const first = parseVehicle("小哈 預約週六上午10點", now);
  assert.ok(first?.parts);
  const next = parseVehicle("小哈 週日上午11點到3點", now, first.parts);
  assert.ok(next?.parts);
  assert.equal(next.parts.start, "11:00");
  assert.equal(next.parts.end, undefined);
  const final = parseVehicle("小哈 下午3點還車", now, next.parts);
  assert.ok(final && "from" in final);
  assert.equal(final.from, "2026-12-20T11:00:00+08:00");
  assert.equal(final.to, "2026-12-20T15:00:00+08:00");
});
