import { closesConversation, pendingTurn } from "./group-turns.ts";
import type { LineEvent } from "./events.ts";
import type { BookingIntent } from "../agent/booking.ts";
import type { Store } from "../persistence/store.ts";
import type { PoolClient } from "pg";
import { z } from "zod";
import { bookingInputTime, bookingPurpose } from "../providers/booking.ts";

export type VehicleParts = {
  action: "reserve" | "availability" | "reschedule";
  purpose?: string;
  day?: string;
  start?: string;
  end?: string;
};
type Pending = {
  needsTime?: boolean;
  messageIds?: string[];
  parts: VehicleParts;
  sources: string[];
  resource: string;
};
export type VehicleWindow = {
  kind: "overlap" | "reschedule";
  startsAt: string;
  endsAt: string;
};
type Identity = { actorUserId: string; bindingGeneration: number };
type Group = { id: string; revision: string };
type Turn = { id: string; actor_id: string; published_at: Date; fence: string };

const pad = (n: number) => String(n).padStart(2, "0");
const one = "零一二三四五六七八九";
function number(s: string) {
  if (/^\d+$/.test(s)) return Number(s);
  if (s === "兩") return 2;
  if (s.length === 1 && one.includes(s)) return one.indexOf(s);
  const a = s.match(/^([一二三四五]?)十([一二三四五六七八九]?)$/);
  if (!a) return NaN;
  return (a[1] ? one.indexOf(a[1]) : 1) * 10 + (a[2] ? one.indexOf(a[2]) : 0);
}
function clock(s: string) {
  const m = s.match(
    /^(凌晨|早上|上午|中午|下午|晚上)?([0-9一二三四五六七八九十零兩]{1,3})(?:點(半|[0-9一二三四五六七八九十零]{1,3}分?)?|:(\d{2}))$/u,
  );
  if (!m) return;
  let hour = number(m[2]!);
  const minute =
    m[3] === "半" ? 30 : number(m[3]?.replace(/分$/u, "") ?? m[4] ?? "0");
  if (!(hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59)) return;
  if (m[1]) {
    if (hour < 1 || hour > 12) return;
    if (m[1] === "中午" && hour > 2 && hour < 11) return;
    if (m[1] === "中午" && hour < 3) hour += 12;
    if ((m[1] === "下午" || m[1] === "晚上") && hour < 12) hour += 12;
    if (hour === 12 && m[1] === "凌晨") hour = 0;
    if (hour === 12 && ["上午", "早上", "晚上"].includes(m[1])) return;
  } else if (!m[4] && hour < 12) return; // ask for AM/PM instead of guessing
  return pad(hour) + ":" + pad(minute);
}
function day(text: string, now: Date) {
  const today = new Date(now.getTime() + 8 * 3600000);
  const d = today.getUTCDay() || 7;
  const days = ["今天", "明天", "後天"];
  const week = text.match(
    /^(這個|這|本|下個|下)?(?:週|周|星期|禮拜)([一二三四五六日天])$/,
  );
  if (week) {
    const target = "一二三四五六日".indexOf(week[2]!.replace("天", "日")) + 1;
    const offset = week[1]?.startsWith("下")
      ? 7
      : !week[1] && target < d
        ? 7
        : 0;
    today.setUTCDate(today.getUTCDate() + offset + target - d);
  } else if (days.includes(text))
    today.setUTCDate(today.getUTCDate() + days.indexOf(text));
  else {
    const m = text.match(/^(?:(\d{4})[年/-])?(\d{1,2})[月/-](\d{1,2})日?$/);
    if (!m) return;
    today.setUTCFullYear(
      m[1] ? Number(m[1]) : today.getUTCFullYear(),
      Number(m[2]) - 1,
      Number(m[3]),
    );
    if (
      today.getUTCMonth() + 1 !== Number(m[2]) ||
      today.getUTCDate() !== Number(m[3])
    )
      return;
  }
  return today.toISOString().slice(0, 10);
}
function vehicleText(s: string) {
  const cleaned = s
    .trim()
    .replace(/^(?:小哈|福音車預約)[，,、\s]+/u, "")
    .replace(/^[，,、]\s*/u, "")
    .replace(/[。.!！?？]+$/u, "")
    // Never concatenate the last date digit with a following hour.
    .replace(/(\d)\s+(?=\d)/gu, "$1,")
    .replace(/\s+/gu, "")
    .replace(/：/g, ":");
  // In the older command the address itself also supplies the booking verb.
  return /^\s*福音車預約[，,、\s]/u.test(s) && fragment(cleaned)
    ? "預約" + cleaned
    : cleaned;
}
const datePattern =
  /^(今天|明天|後天|(?:這個|這|本|下個|下)?(?:週|周|星期|禮拜)[一二三四五六日天]|(?:\d{4}[年/-])?\d{1,2}[月/-]\d{1,2}日?)/;
function fragment(text: string) {
  text = text
    .replace(/^(?:就|那就|我要|時間是|日期是)/, "")
    .replace(/(?:吧|就好|謝謝)$/, "");
  const date = text.match(datePattern)?.[0];
  const tail = text.slice(date?.length ?? 0);
  if (date && /\d$/.test(date) && /^\d/.test(tail)) return;
  let rest = tail.replace(/^[，,從]/, "").replace(/[，,](?=到|至)/, "");
  const pickup = /^(?:取車時間是|取車)/.test(rest) || /取車$/.test(rest);
  rest = rest
    .replace(/^(?:取車時間是|取車)/, "")
    .replace(/取車[，,]?(?=凌晨|早上|上午|中午|下午|晚上|[0-9])/, "到")
    .replace(/[，,](?=還車.)/, "到")
    .replace(/取車(?=到|至|$)/, "")
    .replace(/([到至])還車/, "$1");
  const ending =
    /^(?:到|至|還車)/.test(rest) ||
    (/還車$/.test(rest) && !/[到至~～-]/.test(rest));
  if (pickup && ending) return;
  rest = rest.replace(/^(?:到|至|還車時間是|還車)/, "").replace(/還車$/, "");
  const times = rest.split(/(?:到|至|~|～|-)/);
  if (
    times.length > 2 ||
    (!date && !rest) ||
    times.some(
      (v) =>
        v &&
        !/^(?:凌晨|早上|上午|中午|下午|晚上)?[0-9一二三四五六七八九十零兩]{1,3}(?:點(?:半|[0-9一二三四五六七八九十零]{1,3}分?)?|:\d{2})$/.test(
          v,
        ),
    )
  )
    return;
  return { date, times, ending, pickup };
}
export function followUp(query: string) {
  return !!fragment(vehicleText(query));
}
export function historyRequest(query: string) {
  return (
    /^(?:(?:請|麻煩)?(?:幫我|替我|我想|我要)?(?:查詢|查一下|查看|查|看一下|看看|看)?(?:一下)?(?:我|本人)?(?:之前|已經|已|有|目前|現在|的|已有|接下來|還有){0,4}(?:預約|借車|借用)(?:了嗎|嗎|紀錄|記錄|哪些時段|什麼時候|哪幾天|清單|狀況|狀態)?|我的借單)$/.test(
      vehicleText(query),
    ) &&
    /查|看|嗎|紀錄|記錄|哪些|什麼|哪幾|清單|狀況|狀態|我的預約|我的借單/.test(
      query,
    )
  );
}
export function parseVehicle(
  query: string,
  now: Date,
  prior?: VehicleParts,
  vehicle?: string,
) {
  let text = vehicleText(query);
  let action = prior?.action;
  if (!prior) {
    text = text.replace(
      /^(?:請|麻煩)?(?:幫我|替我|我想要|我想|我要|我需要)?/,
      "",
    );
    const verb = text.match(
      /^(?:把我的預約|我的預約|將預約)?(改期|改時間|改到|改成|改為|預約|借用|借車|用車|借|查空檔|查詢空檔)/,
    );
    if (verb) {
      action = verb[1]!.startsWith("改")
        ? "reschedule"
        : verb[1]!.startsWith("查")
          ? "availability"
          : "reserve";
      text = text.slice(verb[0].length).replace(/^(?:為|在|，|,)/, "");
      if (action === "reschedule") text = text.replace(/^[到至]/, "");
    }
    const name = vehicle?.replace(/\s+/g, "");
    if (name && text.startsWith(name))
      text = text.slice(name.length).replace(/^[，,]/, "");
    if (/(?:有空嗎|可以借嗎|能借嗎|可借嗎|有空檔嗎)$/.test(text)) {
      if (action === "reschedule") return;
      action = "availability";
      text = text.replace(/(?:有空嗎|可以借嗎|能借嗎|可借嗎|有空檔嗎)$/, "");
    }
  }
  if (!action) return;
  const f = fragment(text);
  if (!f && text) return;
  const parts: VehicleParts = { ...prior, action };
  if (f?.date) {
    const nextDay = day(f.date, now);
    if (
      prior?.day &&
      nextDay !== prior.day &&
      (prior.start || prior.end) &&
      !f.times[1]
    ) {
      return {
        parts: { action, purpose: prior.purpose },
        ask: "日期不同或無效。跨日請用「小哈 預約行事曆」，同日請在 5 分鐘內直接回覆完整日期與起訖時間。",
      };
    }
    parts.day = nextDay;
    if (!parts.day)
      return {
        parts: { action, purpose: prior?.purpose },
        ask: "請在 5 分鐘內補上正確日期，例如「週六上午11點到下午2點」。",
      };
  }
  if (f?.times[0]) {
    const a = clock(f.times[0]);
    const range = f.times.length > 1;
    const b = f.times[1] ? clock(f.times[1]) : undefined;
    // A replacement range owns both endpoints even if one still needs clarification.
    if (range) {
      parts.start = f.ending ? undefined : a;
      parts.end = f.ending ? undefined : b;
    } else if (f.ending || (!f.pickup && parts.start && !parts.end))
      parts.end = a;
    else parts.start = a;
    if (!a || (range && (!b || f.ending)))
      return {
        parts,
        needsTime: true,
        ask: "請在 5 分鐘內用上午、下午或 24 小時制說明起訖時間，例如「上午11點到下午2點」。",
      };
  }
  if (parts.end && parts.start && parts.end <= parts.start)
    return {
      parts: { ...parts, start: undefined, end: undefined },
      needsTime: true,
      ask: "還車時間要晚於取車時間。請在 5 分鐘內直接回覆新的起訖時間，或輸入「小哈 預約行事曆」選擇跨日時段。",
    };
  return finishParts(parts);
}
export function modelQuestion(intent: BookingIntent, query: string) {
  const { partial, action } = intent;
  if (
    !partial ||
    !(
      action === "reserve" ||
      action === "reschedule" ||
      action === "availability"
    )
  )
    return;
  const day = partial.day ?? undefined,
    start = partial.start ?? undefined,
    end = partial.end ?? undefined;
  const purpose = intent.purpose?.trim() || undefined;
  if (
    (day !== undefined && !z.iso.date().safeParse(day).success) ||
    [start, end].some(
      (t) => t !== undefined && !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(t),
    ) ||
    (start && end && end <= start) ||
    (purpose &&
      (!query.includes(purpose) || !bookingPurpose.safeParse(purpose).success))
  )
    return;
  const result = finishParts({ action, day, start, end, purpose });
  return result.ask ? result : undefined;
}
function finishParts(parts: VehicleParts) {
  if (!parts.day || !parts.start || !parts.end) {
    const ask = !parts.day
      ? "哪一天用車？例如「週六」。"
      : !parts.start && !parts.end
        ? "幾點取車、幾點還車？例如「上午11點到下午2點」。"
        : !parts.end
          ? "幾點還車？例如「下午2點」。"
          : "幾點取車？例如「上午11點」。";
    return { parts, ask: ask + "請在 5 分鐘內直接回覆。" };
  }
  return {
    action: parts.action,
    purpose: parts.purpose,
    from: parts.day + "T" + parts.start + ":00+08:00",
    to: parts.day + "T" + parts.end + ":00+08:00",
  };
}
export function windowFor(
  kind: VehicleWindow["kind"],
  intent: BookingIntent,
): VehicleWindow | undefined {
  const { from, to } = intent;
  if (
    !from ||
    !to ||
    !bookingInputTime.safeParse(from).success ||
    !bookingInputTime.safeParse(to).success ||
    Date.parse(from) >= Date.parse(to) ||
    Date.parse(from) % 60000 ||
    Date.parse(to) % 60000
  )
    return;
  return { kind, startsAt: from, endsAt: to };
}

// Only the latest delivered prompt in this actor's current booking scope
// may consume a time-only answer. Never search past a newer interaction.
export async function pendingEntry(
  c: Pick<PoolClient, "query">,
  group: Group,
  actor: string,
  now: Date,
  turn?: Turn,
  publishedAt = turn?.published_at ?? now,
) {
  return (
    await c.query(
      `WITH previous AS (
 SELECT i.id,i.published_at,i.state AS outcome,i.reply_kind,d.state,d.finished_at FROM interactions i JOIN deliveries d ON d.id=i.delivery_id
 WHERE d.group_id=$1 AND i.actor_id=$2 AND i.kind IN ('booking-query','booking-confirm')
 AND ($3::uuid IS NULL OR i.sequence<(SELECT sequence FROM interactions WHERE id=$3))
 ORDER BY i.sequence DESC LIMIT 1)
 SELECT b.* FROM previous p JOIN booking_contexts b ON p.id=b.id
 JOIN runtime_state r ON r.generation=b.runtime_generation AND r.mode='open'
 WHERE p.outcome='completed' AND p.reply_kind='answer' AND p.state='delivered' AND p.published_at<=$6 AND p.finished_at<=$6 AND b.group_id=$1 AND b.group_revision=$4 AND b.actor_id=$2
 AND b.expires_at>$5 AND b.resume_ciphertext LIKE 'question:%'
 AND NOT EXISTS(SELECT 1 FROM source_tombstones WHERE source_key=b.source_key)`,
      [group.id, actor, turn?.id ?? null, group.revision, now, publishedAt],
    )
  ).rows[0];
}
// Screen before storing an interaction. No arbitrary group prose, names,
// control commands, attachments or general conversation context are admitted.
export function vehicleFragment(event: LineEvent, addressed?: string) {
  const m = event.message;
  if (
    event.type !== "message" ||
    !event.actorId ||
    !event.replyToken ||
    m?.type !== "text" ||
    !m.text ||
    m.text.length > 100
  )
    return;
  // An explicitly addressed sign-off ends this question too. Never turn
  // an addressed booking command into an implicit time fragment.
  const closing = (addressed ?? m.text)
    .trim()
    .replace(/^(?:@?小哈|福音車預約)[，,、：:\s]+/u, "")
    .replace(/^[，,、\s]+/u, "")
    .replace(
      /^(?:(?:謝謝你?|感謝)[，,、\s]*)?(先?不用了|先這樣|結束)(?:[，,、\s]*(?:謝謝你?|感謝))?[！!。]*$/u,
      "$1",
    )
    .replace(/^先不用了$/u, "不用了");
  if (closesConversation({ ...m, text: closing }))
    return { close: true as const };
  if (addressed !== undefined || m.mentionsBot) return;
  if (m.mentionsOthers || /[@\r\n]|[0-9]{6}/u.test(m.text)) return;
  const query = m.text
    .trim()
    .replace(
      /^(?:那就|那)?(?:改成|改為|改到|改|從|就|大概是|時間是)?[，,]?\s*/u,
      "",
    )
    .replace(/[，,]?\s*(?:呢|可以嗎|好嗎|就好|謝謝)[。！!？?]*$/u, "");
  const f = fragment(vehicleText(query));
  if (!f || (!f.date && !f.times[0]) || (!f.times[0] && f.times.length > 1))
    return;
  return { query, fragment: f };
}
function readQuestion(
  store: Store,
  prev: { id: string; resume_ciphertext: string },
): Pending {
  return JSON.parse(
    store.cipher.openPayload(
      prev.resume_ciphertext.slice(9),
      "vehicle-question:" + prev.id,
    ),
  );
}
export async function rememberPrompt(
  store: Store,
  id: string,
  messageIds: string[],
) {
  if (
    !messageIds.length ||
    messageIds.length > 5 ||
    !messageIds.every((x) => /^[A-Za-z0-9_-]{1,128}$/.test(x))
  )
    return;
  const prev = (
    await store.pool.query(
      "SELECT id,resume_ciphertext FROM booking_contexts WHERE id=$1 AND resume_ciphertext LIKE 'question:%'",
      [id],
    )
  ).rows[0];
  if (!prev) return;
  const question = { ...readQuestion(store, prev), messageIds };
  await store.pool.query(
    "UPDATE booking_contexts SET resume_ciphertext=$2 WHERE id=$1 AND resume_ciphertext=$3",
    [
      id,
      "question:" +
        store.cipher.sealPayload(
          JSON.stringify(question),
          "vehicle-question:" + id,
        ),
      prev.resume_ciphertext,
    ],
  );
}
export async function vehicleAnswer(
  store: Store,
  c: PoolClient,
  event: LineEvent,
  group: Group,
  candidate = vehicleFragment(event),
) {
  if (!candidate || !event.actorId || !event.message) return;
  const prev = await pendingEntry(
    c,
    group,
    event.actorId,
    store.now(),
    undefined,
    event.publishedAt,
  );
  if (!prev) return;
  const question = readQuestion(store, prev);
  const turn = pendingTurn(
    event.actorId,
    {
      id: prev.id,
      actor_id: prev.actor_id,
      line_message_ids: question.messageIds ?? [],
    },
    event.message.quotedMessageId,
  );
  if (!turn) return;
  if (candidate.close) {
    await c.query(
      "DELETE FROM booking_contexts WHERE id=$1 AND resume_ciphertext LIKE 'question:%'",
      [prev.id],
    );
    return;
  }
  // Short answers must supply the detail actually requested. Never replace
  // a known date or endpoint with an unrelated time in the conversation.
  const { parts } = question,
    f = candidate.fragment;
  const expectsTime = question.needsTime || !!parts.day;
  if (expectsTime ? !f.times[0] : !f.date) return;
  if (f.date && parts.day && day(f.date, event.publishedAt) !== parts.day)
    return;
  if (
    f.times.length === 1 &&
    ((parts.end && f.ending) || (parts.start && f.pickup))
  )
    return;
  if (
    (
      await c.query(
        "SELECT 1 FROM source_tombstones WHERE source_key=ANY($1::text[])",
        [question.sources],
      )
    ).rowCount
  )
    return;
  return {
    query: candidate.query,
    messageId: event.message.id,
    vehicleTurn: turn,
  };
}
export async function checkSources(store: Store, sources: string[]) {
  if (
    sources.length &&
    (
      await store.pool.query(
        "SELECT 1 FROM source_tombstones WHERE source_key=ANY($1::text[])",
        [sources],
      )
    ).rowCount
  )
    throw Error("booking_context_unavailable");
}
export async function resumeVehicle(
  store: Store,
  turn: Turn,
  group: Group,
  list: Identity,
  resource: string,
  parentId?: string,
) {
  const prev = await pendingEntry(
    store.pool,
    group,
    turn.actor_id,
    store.now(),
    turn,
  );
  if (
    !prev ||
    (parentId && prev.id !== parentId) ||
    prev.actor_user_id !== list.actorUserId ||
    Number(prev.binding_generation) !== list.bindingGeneration
  )
    return;
  const saved = readQuestion(store, prev);
  if (saved.resource !== resource || saved.sources.length > 3) return;
  await checkSources(store, saved.sources);
  return saved;
}
export async function askVehicle(
  store: Store,
  turn: Turn,
  group: Group,
  list: Identity,
  source: string,
  question: Pending,
) {
  await store.transaction(async (c) => {
    await store.requireInteraction(c, turn);
    await c.query(
      `INSERT INTO booking_contexts(id,group_id,group_revision,actor_id,runtime_generation,
 expires_at,source_key,actor_user_id,binding_generation,resume_ciphertext,query_published_at)
 SELECT $1,$2,$3,$4,generation,$5,$6,$7,$8,$9,$10 FROM runtime_state WHERE mode='open' ON CONFLICT DO NOTHING`,
      [
        turn.id,
        group.id,
        group.revision,
        turn.actor_id,
        new Date(store.now().getTime() + 300000),
        source,
        list.actorUserId,
        list.bindingGeneration,
        "question:" +
          store.cipher.sealPayload(
            JSON.stringify(question),
            "vehicle-question:" + turn.id,
          ),
        turn.published_at,
      ],
    );
  });
}
export function sealHint(
  store: Store,
  id: string,
  vehicleWindow: VehicleWindow | undefined,
  sources: string[],
) {
  return (
    "window:" +
    store.cipher.sealPayload(
      JSON.stringify({ vehicleWindow, sources }),
      "vehicle-window:" + id,
    )
  );
}
export function readHint(
  store: Store,
  id: string,
  data?: string,
): { vehicleWindow?: VehicleWindow; sources: string[] } | undefined {
  if (!data?.startsWith("window:")) return;
  return JSON.parse(
    store.cipher.openPayload(data.slice(7), "vehicle-window:" + id),
  );
}
