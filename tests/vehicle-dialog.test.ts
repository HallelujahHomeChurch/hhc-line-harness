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
