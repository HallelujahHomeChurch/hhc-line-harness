import {
  askVehicle,
  checkSources,
  followUp,
  historyRequest,
  parseVehicle,
  modelQuestion,
  resumeVehicle,
  sealHint,
  windowFor,
  type VehicleWindow,
  type VehicleParts,
} from "./vehicle-dialog.ts";
import { availableVehicles, compareInstants } from "./vehicle-availability.ts";
import { randomUUID } from "node:crypto";
import { sourceKey } from "./lifecycle.ts";
import type { LineEvent } from "./events.ts";
import type { Store, InteractionFence } from "../persistence/store.ts";
import type { BookingQuestion, BookingIntent } from "../agent/booking.ts";
import {
  bookingInputTime,
  bookingPurpose,
  currentBookingReceipt,
  type BookingClient,
  type BookingProfile,
  type BookingRequest,
  type BookingResource,
  type BookingResult,
  type BookingChange,
  type Reschedule,
} from "../providers/booking.ts";
import { DependencyError } from "../providers/http.ts";
import type { ReplyAction } from "../providers/line.ts";
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
export type BookingGroups = Record<string, string[]>;
export function bookingInteraction(e: LineEvent, profile?: BookingProfile) {
  if (e.scope !== "group" || !e.actorId) return;
  if (e.type === "postback" && e.postback?.startsWith("booking:confirm:")) {
    const id = e.postback.slice("booking:confirm:".length);
    if (uuid.test(id)) return { kind: "booking-confirm", payload: { id } };
  }
  if (
    e.type === "message" &&
    e.message?.type === "text" &&
    (e.message.mentionsBot ||
      (profile === "vehicle" &&
        /^\s*腓利[，,、\s]+(?:我的預約|我要還車)[。.!！?？]*\s*$/u.test(
          e.message.text ?? "",
        )) ||
      /^\s*(?:小哈|福音車預約|場地預約)[，,、\s]/u.test(
        e.message.text ?? "",
      )) &&
    e.message.text?.trim()
  ) {
    // LINE supplies UTF-16 offsets. Work from the end to keep earlier offsets stable.
    let query = e.message.text;
    let untouchedEnd = query.length;
    for (const { start, end } of (e.message.botMentionRanges ?? []).toSorted(
      (a, b) => b.start - a.start,
    )) {
      if (end > untouchedEnd) {
        query = e.message.text;
        break;
      }
      query = query.slice(0, start) + " " + query.slice(end);
      untouchedEnd = start;
    }
    return {
      kind: "booking-query",
      payload: { query: query.trim(), messageId: e.message.id },
    };
  }
}
type BookingRow = InteractionFence & {
  scope_id: string;
  actor_id: string;
  delivery_id: string | null;
  published_at: Date;
};
type Reply = {
  vehiclePrompt?: boolean;
  text: string;
  actions?: ReplyAction[];
  beforeReply?: () => Promise<unknown>;
};
export function bookingResultUnknown(
  profile?: BookingProfile,
  history?: string,
) {
  if (history)
    return "暫時無法確認結果，請勿重複送件。請至「我的申請」查詢。\n" + history;
  const prefix =
    profile === "vehicle" ? "腓利" : profile === "venue" ? "場地預約" : "小哈";
  return `暫時無法確認最新結果，請勿重複送件。請回原群組傳送「${prefix} 我的預約」，再依指示私訊查看。`;
}
function retryableConfirmation(error: unknown, submitting: boolean) {
  return (
    error instanceof DependencyError &&
    (!error.status ||
      error.status >= 500 ||
      (error.status === 429 && !error.publicCode) ||
      (!submitting && [409, 412].includes(error.status)))
  );
}
const formatTime = (v: string) => {
  const minute = new Intl.DateTimeFormat("zh-TW", {
    timeZone: "Asia/Taipei",
    month: "numeric",
    day: "numeric",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(new Date(v));
  const seconds = v.match(/T\d{2}:\d{2}:(\d{2})(?:\.(\d+))?/i);
  const fraction = seconds?.[2]?.slice(0, 9).replace(/0+$/, "");
  return seconds && (seconds[1] !== "00" || fraction)
    ? minute + ":" + seconds[1] + (fraction ? "." + fraction : "")
    : minute;
};
const period = (start: string, end: string) =>
  formatTime(start) + " 至 " + formatTime(end);
const labels = {
  approved: "預約成立",
  requested: "待審核",
  rejected: "已拒絕",
  cancelled: "已取消",
} as const;
const vehicleUnavailable = "這台車暫不可借，請改查其他車輛。";
const handoffLabels = {
  not_due: "",
  return_unconfirmed: "還車待確認，請補登",
  returned: "已還車",
  confirmed_by_staff: "同工已確認交接",
  issue: "已回報異常",
  resolved: "異常已處理",
} as const;

const graphemes = new Intl.Segmenter("zh-TW", { granularity: "grapheme" });

// LINE limits replies in UTF-16 units. Keep both ends of the name and
// round each cut inward to avoid splitting a user-visible character.
function compactName(name: string, limit: number) {
  if (name.length <= limit) return name;
  const parts = graphemes.segment(name);
  const head = Math.floor(limit * 0.7);
  const tail = parts.containing(name.length - (limit - head))!;
  return (
    name.slice(0, parts.containing(head)!.index) +
    "…" +
    name.slice(tail.index + tail.segment.length)
  );
}

function ownerStatus(r: BookingResult, now: Date) {
  if (r.reviewOutcome === "expired") return "申請已到期，未成立";
  let status: string = labels[r.status];
  if (r.status === "approved") {
    if (r.reviewOutcome === "change_expired") {
      const historical =
        (r.handoffState && r.handoffState !== "not_due") ||
        compareInstants(r.endsAt, now.toISOString()) <= 0;
      status = historical
        ? "改期申請已失效，原預約時段未變"
        : "改期申請已失效，原時段仍有效";
    } else if (r.reviewOutcome === "pending" || r.pendingReschedule)
      status = "改期申請待審，原時段保留";
  }
  if (r.reviewDeadline)
    status += "（審核期限 " + formatTime(r.reviewDeadline) + "）";
  const handoff =
    r.handoffState === "return_unconfirmed" && r.canReturn === false
      ? "還車待確認"
      : r.handoffState && handoffLabels[r.handoffState];
  return handoff ? status + "，" + handoff : status;
}

function sameOwnerDisplay(
  shown: BookingResult,
  live: BookingResult,
  shownAt: Date,
  now: Date,
) {
  return (
    live.id === shown.id &&
    live.resourceKey === shown.resourceKey &&
    live.version === shown.version &&
    live.status === shown.status &&
    live.startsAt === shown.startsAt &&
    live.endsAt === shown.endsAt &&
    live.reviewOutcome === shown.reviewOutcome &&
    live.reviewDeadline === shown.reviewDeadline &&
    live.handoffState === shown.handoffState &&
    live.canReturn === shown.canReturn &&
    ownerStatus(live, now) === ownerStatus(shown, shownAt)
  );
}

function sameResource(shown: BookingResource, current: BookingResource) {
  return (
    current.key === shown.key &&
    current.name === shown.name &&
    current.kind === shown.kind &&
    !!current.temporaryUnavailable === !!shown.temporaryUnavailable
  );
}

function checkPreview(
  shown: BookingResource,
  current: BookingResource | undefined,
  shownEmail?: string,
  currentEmail?: string,
) {
  if (
    !current ||
    !sameResource(shown, current) ||
    current.approvalMode !== shown.approvalMode ||
    !!current.requiresEmailVerification !== !!shown.requiresEmailVerification ||
    ((shown.approvalMode === "manual" || shown.requiresEmailVerification) &&
      currentEmail !== shownEmail)
  )
    throw Error("booking_status_changed");
}

function returnLink(rows: BookingResult[], url?: string) {
  return url &&
    rows.some((r) => r.canReturn ?? r.handoffState === "return_unconfirmed")
    ? "\n請到「我的申請」確認還車。\n" + url
    : "";
}

function availableWindows(
  from: string,
  to: string,
  busy: { startsAt: string; endsAt: string }[],
) {
  let cursor = from;
  const free: string[] = [];
  const intervals = [...busy].sort((a, b) =>
    compareInstants(a.startsAt, b.startsAt),
  );
  for (const { startsAt, endsAt } of intervals) {
    if (compareInstants(endsAt, startsAt) <= 0)
      throw Error("invalid_operations_response");
    if (
      compareInstants(endsAt, cursor) <= 0 ||
      compareInstants(startsAt, to) >= 0
    )
      continue;
    if (compareInstants(startsAt, cursor) > 0)
      free.push(period(cursor, startsAt));
    cursor = endsAt;
  }
  if (compareInstants(cursor, to) < 0) free.push(period(cursor, to));
  return free;
}
const help =
  "本群提供查空檔、送出預約、查本人紀錄、取消與改期。請 @預約助手 說明資源與時段。";
type Ports = {
  helperVehicle?: true;
  client: Pick<
    BookingClient,
    "resources" | "request" | "availability" | "status"
  > &
    Partial<Pick<BookingClient, "profile" | "change" | "emailChallenge">>;
  liffId?: string;
  isBound?: (actor: string) => Promise<boolean>;
  vehicleHistoryUrl?: string;
  vehicleAction?: (context: string, resume: boolean) => Promise<ReplyAction>;
  member: (group: string, actor: string) => Promise<boolean>;
  interpret: (input: BookingQuestion) => Promise<BookingIntent>;
};
export class Bookings {
  readonly store: Store;
  readonly groups: BookingGroups;
  readonly ports: Ports;
  constructor(store: Store, groups: BookingGroups, ports: Ports) {
    this.store = store;
    this.groups = groups;
    this.ports = ports;
  }
  private async saveDraft(
    row: BookingRow,
    group: { id: string; revision: string },
    source: string | undefined,
    input: object,
    contextId?: string,
    challengeId?: string,
  ) {
    await this.store.transaction(async (c) => {
      await this.store.requireInteraction(c, row);
      await c.query(
        "INSERT INTO booking_drafts(id,group_id,group_revision,actor_id,runtime_generation,ciphertext,expires_at,source_key,private_reply,context_id,challenge_id) SELECT $1,$2,$3,$4,generation,$5,$6,$7,$8,$9,$10 FROM runtime_state WHERE mode='open' ON CONFLICT DO NOTHING",
        [
          row.id,
          group.id,
          group.revision,
          row.actor_id,
          this.store.cipher.sealPayload(
            JSON.stringify(input),
            "booking:" + row.id,
          ),
          new Date(this.store.now().getTime() + 600000),
          source,
          row.scope_id === row.actor_id,
          contextId,
          challengeId,
        ],
      );
    });
  }
  async reply(
    row: BookingRow,
    kind: string,
    payload: {
      query?: string;
      queryPublishedAt?: string;
      vehicleTurn?: { parentId: string };
      id?: string;
      contextId?: string;
      pageCursor?: string;
      pageResource?: string;
      messageId?: string;
    },
  ): Promise<Reply> {
    let origin = payload.messageId
      ? sourceKey(this.store.channelId, row.scope_id, payload.messageId)
      : undefined;
    const group = await this.authorize(row, origin);
    const actor = row.actor_id;
    let priorSources: string[] = [];
    const authorize = async () => {
      await this.authorize(row, origin, group.id, group.revision);
      await checkSources(this.store, priorSources);
      if (
        payload.contextId &&
        !(
          await this.store.pool.query(
            `SELECT 1 FROM booking_contexts x JOIN runtime_state r ON r.mode='open' AND r.generation=x.runtime_generation
         WHERE x.id=$1 AND x.group_id=$2 AND x.group_revision=$3 AND x.actor_id=$4 AND x.expires_at>$5
         AND NOT EXISTS(SELECT 1 FROM source_tombstones WHERE source_key=x.source_key)`,
            [
              payload.contextId,
              group.id,
              group.revision,
              actor,
              this.store.now(),
            ],
          )
        ).rowCount
      )
        throw Error("booking_context_unavailable");
    };
    const client = this.ports.client;
    const privateReply = row.scope_id === actor;
    const inGroup = this.ports.helperVehicle === true;
    if (
      inGroup &&
      (privateReply ||
        client.profile !== "vehicle" ||
        !this.ports.vehicleHistoryUrl)
    )
      throw Error("booking_forbidden");
    const visibleToGroup = (r: {
      groupVisible?: boolean;
      vehicleGroupVisible?: boolean;
    }) => (inGroup ? r.vehicleGroupVisible === true : r.groupVisible === true);
    const guidance =
      "請告訴小哈借車的日期和起訖時間，例如「小哈，幫我預約週六上午11點到下午2點」。也可以說「小哈 我的預約」。";
    const manage =
      "請至「我的申請」查詢或管理本人借單。\n" + this.ports.vehicleHistoryUrl;
    const continuation = async (
      preamble: string,
      identity?: { actorUserId: string; bindingGeneration: number },
      resume = false,
      retrying = false,
      calendar = false,
      history = false,
      hint?: VehicleWindow,
    ) => {
      await authorize();
      if (inGroup && !calendar)
        return {
          text: retrying
            ? "暫時無法確認結果，請重試同一筆送件。"
            : "目前無法在群內辦理。尚未綁定者請先私訊小哈「綁定」。\n" + manage,
          beforeReply: authorize,
        };
      if (!origin) throw Error("booking_context_unavailable");
      const contextId = randomUUID();
      const context = (
        await this.store.pool.query(
          "INSERT INTO booking_contexts(group_id,group_revision,actor_id,runtime_generation,expires_at,source_key,actor_user_id,binding_generation,id,resume_ciphertext,query_published_at) SELECT $1,$2,$3,generation,$4,$5,$6,$7,$8,$9,$10 FROM runtime_state WHERE mode='open' RETURNING id",
          [
            group.id,
            group.revision,
            actor,
            new Date(this.store.now().getTime() + 30 * 60000),
            origin,
            identity?.actorUserId,
            identity?.bindingGeneration,
            contextId,
            hint || priorSources.length
              ? sealHint(this.store, contextId, hint, priorSources)
              : resume && payload.query
                ? this.store.cipher.sealPayload(
                    payload.query,
                    "booking-context:" + contextId,
                  )
                : null,
            resume && payload.query ? row.published_at : null,
          ],
        )
      ).rows[0];
      if (!context) throw Error("booking_context_unavailable");
      if (inGroup && calendar) {
        if (!this.ports.liffId) throw Error("booking_disabled");
        history ||= !!payload.query?.includes("我的預約");
        return {
          text: "請由發起人開啟個人預約頁。入口 30 分鐘內有效，開啟不會送單。",
          actions: [
            {
              label: history ? "查看我的預約" : "開啟預約行事曆",
              bookingPortal: true as const,
              uri:
                "https://liff.line.me/" +
                this.ports.liffId +
                "?context=" +
                context.id +
                (history ? "&view=history" : ""),
            },
          ],
          beforeReply: authorize,
        };
      }
      if (this.ports.vehicleAction) {
        const button = retrying
          ? undefined
          : await this.ports
              .vehicleAction(context.id, resume)
              .catch(() => undefined);
        return {
          text:
            preamble +
            "\n" +
            (button
              ? "點下方按鈕，在私訊送出預填訊息。電腦版可"
              : "請在 30 分鐘內") +
            "私訊「繼續預約」。多筆時請加上 R-" +
            context.id.slice(0, 8) +
            "。",
          actions: button ? [button] : undefined,
          beforeReply: authorize,
        };
      }
      const actions = this.ports.liffId
        ? [
            {
              label: "開啟預約行事曆",
              uri:
                "https://liff.line.me/" +
                this.ports.liffId +
                "?context=" +
                context.id,
            },
          ]
        : [];
      return {
        text:
          preamble +
          "\n請在本帳號私訊貼上以下指令，也可將最後兩字換成要辦理的預約事項。\n預約 " +
          context.id +
          (resume ? " 繼續" : " 查詢"),
        actions,
        beforeReply: authorize,
      };
    };
    // A failed visibility check must not discard a key that may already have committed.
    let phase: "preview" | "submitting" | "submitted" = "preview";
    let retry: (() => Promise<Reply>) | undefined;
    try {
      if (kind === "booking-confirm") {
        if (!payload.id || !uuid.test(payload.id))
          throw Error("invalid_preview");
        const id = payload.id;
        const activeDraft = async () =>
          (
            await this.store.pool.query<{
              ciphertext: string;
              source_key: string;
            }>(
              `SELECT b.ciphertext,b.source_key FROM booking_drafts b
               JOIN runtime_state r ON r.generation=b.runtime_generation AND r.mode='open'
               JOIN groups g ON g.id=b.group_id AND g.revision=b.group_revision
                 AND g.state='active' AND g.booking_only AND g.channel_id=$7 AND g.active_from<=$8
               JOIN deliveries d ON d.id=$9 AND d.group_id=g.id AND d.group_revision=g.revision
                 AND d.runtime_generation=r.generation AND d.state='pending' AND d.expires_at>$5
               JOIN interactions i ON i.delivery_id=d.id AND i.id=$10 AND i.fence=$11
                 AND i.state='running' AND i.lease_until>$5
               WHERE b.id=$1 AND b.actor_id=$2 AND b.group_id=$3 AND b.group_revision=$4
                 AND b.expires_at>$5 AND b.private_reply=$6 AND b.challenge_id IS NULL
                 AND NOT EXISTS(SELECT 1 FROM source_tombstones WHERE source_key=b.source_key OR source_key=ANY($12::text[]))
                 AND (b.context_id IS NULL OR EXISTS (
                   SELECT 1 FROM booking_contexts x WHERE x.id=b.context_id AND x.actor_id=b.actor_id
                     AND x.group_id=b.group_id AND x.group_revision=b.group_revision
                     AND x.runtime_generation=b.runtime_generation AND x.expires_at>$5
                     AND NOT EXISTS(SELECT 1 FROM source_tombstones WHERE source_key=x.source_key)))`,
              [
                id,
                actor,
                group.id,
                group.revision,
                this.store.now(),
                privateReply,
                this.store.channelId,
                row.published_at,
                row.delivery_id,
                row.id,
                row.fence,
                priorSources,
              ],
            )
          ).rows[0];
        const draft = await activeDraft();
        if (!draft)
          return {
            text: bookingResultUnknown(
              this.ports.client.profile,
              this.ports.helperVehicle
                ? this.ports.vehicleHistoryUrl
                : undefined,
            ),
          };
        origin = draft.source_key;
        const requireCurrentDraft = async () => {
          const live = await activeDraft();
          if (
            live?.ciphertext !== draft.ciphertext ||
            live.source_key !== draft.source_key
          )
            throw Error("invalid_preview");
        };
        const { priorSources: dependencies = [], ...input } = JSON.parse(
          this.store.cipher.openPayload(
            draft.ciphertext,
            "booking:" + payload.id,
          ),
        ) as (
          BookingRequest | (BookingChange & { action: "cancel" | "reschedule" })
        ) & { priorSources?: string[] };
        priorSources = dependencies;
        await checkSources(this.store, priorSources);
        if (!this.groups[group.id]?.includes(input.resourceKey))
          throw Error("booking_forbidden");
        const identity = {
          actorUserId: input.expectedActorUserId,
          bindingGeneration: input.expectedBindingGeneration,
        };
        const currentResources = async () => {
          const current = await client.resources(actor, this.groups[group.id]!);
          if (
            current.actorUserId !== identity.actorUserId ||
            current.bindingGeneration !== identity.bindingGeneration
          )
            throw Error("booking_binding_changed");
          return current;
        };
        let receipt: BookingResult | undefined;
        // LINE removes a quick reply once tapped. Reissue the same opaque key
        // without depending on the unavailable service or extending the draft.
        retry = async () => {
          const message =
            "暫時無法確認送件結果。請按「重試送件」，或在本人私訊查詢預約。";
          const response: Reply = privateReply
            ? { text: message }
            : await continuation(message, identity, false, true);
          return {
            text: response.text,
            actions: [
              {
                label: "重試送件",
                data: "booking:confirm:" + id,
                ...(inGroup ? { vehicleConfirm: true as const } : {}),
              },
              ...(response.actions ?? []),
            ],
            beforeReply: async () => {
              await authorize();
              try {
                if (receipt)
                  await currentBookingReceipt(client, actor, input, receipt);
                else await currentResources();
              } catch (error) {
                // Preserve the same key during an outage, but withdraw it
                // if the restored service reports a changed owner.
                if (!retryableConfirmation(error, false)) throw error;
              }
              await requireCurrentDraft();
            },
          };
        };
        if (!privateReply) {
          const current = await currentResources();
          const eligible = current.resources.find(
            (r) => r.key === input.resourceKey,
          );
          if (
            "action" in input ||
            !eligible ||
            !visibleToGroup(eligible) ||
            eligible.approvalMode !== "automatic" ||
            eligible.requiresEmailVerification
          )
            return continuation(
              "請在本人私訊查看預約紀錄，並確認要辦理的事項。",
              current,
            );
          const window = await client.availability(
            actor,
            input.resourceKey,
            input.startsAt,
            input.endsAt,
          );
          if (
            window.actorUserId !== current.actorUserId ||
            window.bindingGeneration !== current.bindingGeneration
          )
            throw Error("booking_binding_changed");
          if (!visibleToGroup(window))
            return continuation(
              "請在本人私訊查看預約紀錄，並確認要辦理的事項。",
              current,
            );
        }
        // Recheck membership after preflight, then read the draft and local
        // authorization together in case either changed during the LINE call.
        await authorize();
        await requireCurrentDraft();
        phase = "submitting";
        receipt =
          "action" in input
            ? await client.change!(input.action, actor, input, payload.id)
            : await client.request(actor, input, payload.id);
        phase = "submitted";
        await authorize();
        const { row: reservation } = await currentBookingReceipt(
          client,
          actor,
          input,
          receipt,
        );
        if (inGroup) {
          if ("action" in input) throw Error("booking_forbidden");
          const approved = (r: BookingResult) =>
            r.status === "approved" &&
            compareInstants(r.startsAt, input.startsAt) === 0 &&
            compareInstants(r.endsAt, input.endsAt) === 0;
          if (!approved(reservation))
            return { text: manage, beforeReply: authorize };
          const resource = (await currentResources()).resources.find(
            (r) => r.key === input.resourceKey && visibleToGroup(r),
          );
          if (!resource) throw Error("booking_forbidden");
          return {
            text:
              resource.name +
              " " +
              period(input.startsAt, input.endsAt) +
              "（台灣時間）預約成立。",
            beforeReply: async () => {
              await authorize();
              const live = (await currentResources()).resources.find(
                (r) => r.key === input.resourceKey && visibleToGroup(r),
              );
              if (
                !live ||
                !sameResource(resource, live) ||
                !approved(
                  (await currentBookingReceipt(client, actor, input, receipt))
                    .row,
                )
              )
                throw Error("booking_status_changed");
            },
          };
        }
        if (!privateReply) {
          const response = await continuation(
            "已收到這次操作。請在本人私訊查看預約結果。",
            identity,
          );
          return {
            ...response,
            beforeReply: async () => {
              await response.beforeReply();
              await currentBookingReceipt(client, actor, input, receipt);
            },
          };
        }
        const shownAt = this.store.now();
        return {
          text:
            ownerStatus(reservation, shownAt) +
            "：" +
            period(reservation.startsAt, reservation.endsAt) +
            "（台灣時間）。" +
            returnLink([reservation], this.ports.vehicleHistoryUrl),
          beforeReply: async () => {
            await authorize();
            const { row: live } = await currentBookingReceipt(
              client,
              actor,
              input,
              receipt,
            );
            if (!sameOwnerDisplay(reservation, live, shownAt, this.store.now()))
              throw Error("booking_status_changed");
          },
        };
      }
      const allowed = this.groups[group.id]!;
      // Older queued private questions have no trusted reference instant.
      if (
        privateReply &&
        payload.contextId &&
        !payload.pageCursor &&
        !payload.queryPublishedAt
      )
        return {
          text:
            "請重新指定日期與時段，例如「預約 " +
            payload.contextId +
            " 12 月 12 日 14:00 到 17:00 有哪些車可借？」",
        };
      if (!payload.query?.trim() || [...payload.query].length > 1000)
        return { text: "請用 1000 字以內說明資源、用途和時段。" };
      const calendar =
        inGroup &&
        this.ports.helperVehicle &&
        !!this.ports.liffId &&
        /^(?:(?:小哈|福音車預約)[，,、\s]+)?(?:開啟)?(?:預約行事曆|預約月曆|預約|我的預約|借車)[。.!！?？]*$/u.test(
          payload.query.trim().replace(/^[，,、]\s*/u, ""),
        );
      // The destination authorizes the owner independently via their session or guest proof.
      if (
        this.ports.vehicleHistoryUrl &&
        /^(?:(?:小哈|腓利|福音車預約)[，,、\s]+)?(?:我要|我想要?|請問怎麼|怎麼|如何)?\s*(?:(?:歸還|還)(?:車|車輛|福音車)|return (?:my |the )?(?:vehicle|van|car))[。.!！?？]*$/iu.test(
          payload.query.trim().replace(/^[，,、]\s*|[，,、]$/gu, ""),
        )
      ) {
        return {
          text:
            "請到「我的申請」選擇車輛並確認還車，可在個人頁面附上照片。\n" +
            this.ports.vehicleHistoryUrl,
          beforeReply: authorize,
        };
      }
      let history: Awaited<ReturnType<BookingClient["status"]>> | undefined;
      let eligibilityError: DependencyError | undefined;
      let list: Awaited<ReturnType<BookingClient["resources"]>>;
      try {
        list = await client.resources(actor, allowed);
      } catch (e) {
        if (!(e instanceof DependencyError) || ![403, 428].includes(e.status))
          throw e;
        if (
          calendar &&
          e.status === 403 &&
          (await this.ports.isBound?.(actor)) === false
        )
          return continuation("", undefined, false, false, true);
        if (inGroup) throw e;
        eligibilityError = e;
        history = await client.status(actor, allowed);
        list = {
          actorUserId: history.actorUserId,
          bindingGeneration: history.bindingGeneration,
          resources: [],
        };
      }
      if (calendar) return continuation("", list, false, false, true);
      if (payload.contextId) {
        const verified = await this.store.pool.query(
          "UPDATE booking_contexts SET actor_user_id=$2,binding_generation=$3 WHERE id=$1 AND (actor_user_id IS NULL OR (actor_user_id=$2 AND binding_generation=$3)) AND expires_at>$4",
          [
            payload.contextId,
            list.actorUserId,
            list.bindingGeneration,
            this.store.now(),
          ],
        );
        if (!verified.rowCount) throw Error("booking_binding_changed");
      }
      const continuePrivately = () =>
        continuation("請在本人私訊繼續查詢或辦理預約。", list, true);
      const visible = (r: BookingResource) =>
        allowed.includes(r.key) && (privateReply || visibleToGroup(r));
      const resources = list.resources.filter(visible);
      if (
        payload.vehicleTurn &&
        (!inGroup ||
          resources.length !== 1 ||
          resources[0]?.kind !== "vehicle" ||
          allowed.length !== 1)
      )
        throw Error("booking_forbidden");
      if (!privateReply && !resources.length) return continuePrivately();
      const fresh = async () => {
        await authorize();
        const current = await client.resources(actor, allowed);
        if (
          current.actorUserId !== list.actorUserId ||
          current.bindingGeneration !== list.bindingGeneration
        )
          throw Error("booking_binding_changed");
        return current;
      };
      const checkCatalogue = async (fleet = false) => {
        const selected = (r: BookingResource) =>
          visible(r) && (!fleet || r.kind === "vehicle");
        const shown = resources.filter(selected);
        const current = (await fresh()).resources.filter(selected);
        if (
          current.length !== shown.length ||
          shown.some((r) => !current.some((c) => sameResource(r, c)))
        )
          throw Error("booking_status_changed");
      };
      const checkResource = async (resource: BookingResource) => {
        const current = await fresh();
        checkPreview(
          resource,
          current.resources.find((r) => r.key === resource.key && visible(r)),
          privateReply ? list.maskedEmail : undefined,
          privateReply ? current.maskedEmail : undefined,
        );
      };
      if (
        payload.pageCursor &&
        (!privateReply ||
          !payload.contextId ||
          (payload.pageResource && !allowed.includes(payload.pageResource)))
      )
        throw Error("booking_forbidden");
      // Recovery commands must still work when intent inference is unavailable.
      const exactHistory =
        /^(?:(?:小哈|福音車預約|場地預約|腓利)[，,、\s]+)?我的預約[。.!！?？]*$/u.test(
          payload.query.trim(),
        ) &&
        (!payload.query.trim().startsWith("腓利") ||
          client.profile === "vehicle");
      const single =
        inGroup &&
        allowed.length === 1 &&
        resources.length === 1 &&
        resources[0]?.kind === "vehicle"
          ? resources[0]
          : undefined;
      const ownerLink = async (message: string, hint?: VehicleWindow) => {
        if (!this.ports.liffId) return { text: manage, beforeReply: authorize };
        const response = await continuation(
          "",
          list,
          false,
          false,
          true,
          true,
          hint,
        );
        return { ...response, text: message + "\n" + response.text };
      };
      const prompt = async (parsed: {
        parts: VehicleParts;
        ask: string;
        needsTime?: boolean;
      }) => {
        if (!single || !origin) throw Error("booking_forbidden");
        if (priorSources.length >= 3)
          return { text: guidance, beforeReply: authorize };
        await authorize();
        await askVehicle(this.store, row, group, list, origin, {
          parts: parsed.parts,
          needsTime: parsed.needsTime,
          resource: single.key,
          sources: [...priorSources, origin],
        });
        if (parsed.parts.action === "reschedule")
          return {
            ...(await ownerLink(
              parsed.ask + "也可直接在本人頁面選擇借單改期。",
            )),
            vehiclePrompt: true,
          };
        return {
          text: parsed.ask,
          beforeReply: authorize,
          vehiclePrompt: true,
        };
      };
      let spoken: BookingIntent | undefined;
      if (single && origin) {
        if (historyRequest(payload.query))
          return ownerLink("請在本人頁面查看借單，或選取要改期的借單。");
        const replyOnly = followUp(payload.query);
        const previous = replyOnly
          ? await resumeVehicle(
              this.store,
              row,
              group,
              list,
              single.key,
              payload.vehicleTurn?.parentId,
            )
          : undefined;
        if (payload.vehicleTurn && !previous)
          throw Error("booking_context_unavailable");
        if (replyOnly && !previous)
          return {
            text: "這次追問已失效，請重新告訴小哈借車日期和時間。",
            beforeReply: authorize,
          };
        priorSources = previous?.sources ?? [];
        const parsed = parseVehicle(
          payload.query,
          row.published_at,
          previous?.parts,
          single.name,
        );

        if (parsed?.parts && parsed.ask) return prompt(parsed);
        if (parsed && "action" in parsed && parsed.action)
          spoken = {
            action: parsed.action,
            resource: single.key,
            from: parsed.from,
            to: parsed.to,
            purpose: parsed.purpose ?? null,
          };
      }
      if (payload.vehicleTurn && !spoken)
        throw Error("booking_context_unavailable");
      const intent: BookingIntent =
        spoken ??
        (payload.pageCursor || exactHistory
          ? {
              action: "status",
              resource: payload.pageResource || null,
              from: null,
              to: null,
              purpose: null,
            }
          : await this.ports
              .interpret({
                id: row.id,
                group: group.id,
                actor,
                singleVehicle: !!single,
                question: payload.query.replace(
                  /#[a-f0-9-]{8,36}/gi,
                  "#預約編號",
                ),
                resources:
                  (privateReply ? history?.resources : undefined) ??
                  resources.map(({ name, key }) => ({ name, key })),
                now: payload.queryPublishedAt
                  ? new Date(payload.queryPublishedAt)
                  : row.published_at,
                authorize,
              })
              .catch((e) => {
                if (privateReply) throw e;
                return {
                  action: "unsupported" as const,
                  resource: null,
                  from: null,
                  to: null,
                  purpose: null,
                };
              }));
      if (
        single &&
        intent.resource === single.key &&
        (!intent.from || !intent.to)
      ) {
        const question = modelQuestion(intent, payload.query);
        if (question) return prompt(question);
      }
      if (
        single &&
        ["status", "reschedule", "cancel"].includes(intent.action)
      ) {
        if (intent.action === "reschedule" && intent.resource !== single.key)
          return {
            text: "請確認是本群可借的車輛，再告訴小哈車名和要改的時段。",
            beforeReply: authorize,
          };
        const suggested =
          intent.action === "reschedule"
            ? windowFor("reschedule", intent)
            : undefined;
        return ownerLink(
          suggested
            ? "請選擇原借單，再核對新時段並確認改期。"
            : "請在本人頁面查看借單，或選取要更動的借單。",
          suggested,
        );
      }
      if (inGroup && !["availability", "reserve"].includes(intent.action))
        return {
          text: ["status", "cancel", "reschedule"].includes(intent.action)
            ? manage
            : guidance,
          beforeReply: authorize,
        };
      if (intent.action === "unsupported")
        return privateReply ? { text: help } : continuePrivately();
      if (
        !privateReply &&
        ["status", "cancel", "reschedule"].includes(intent.action)
      )
        return continuation("本人預約資料及審核結果會在私訊顯示。", list, true);
      if (["status", "cancel", "reschedule"].includes(intent.action)) {
        const requested = intent.resource;
        let key =
          requested && allowed.includes(requested) ? requested : undefined;
        if (requested && !key) {
          const match = resources.filter((r) => r.name === requested);
          if (match.length === 1) key = match[0]!.key;
          else {
            history ??= await client.status(actor, allowed);
            const historical = history.resources.filter(
              (r) => r.name === requested,
            );
            if (historical.length !== 1)
              return {
                text: "查無此資源的本人預約。請確認資源名稱，或查詢全部本人預約。",
              };
            key = historical[0]!.key;
          }
        }
        const scope = key ?? allowed;
        const reference = !payload.pageCursor
          ? payload.query.match(/#([A-Za-z0-9_-]+)/)?.[1]?.toLowerCase()
          : undefined;
        if (
          reference &&
          !uuid.test(reference) &&
          !/^[0-9a-f]{8}$/.test(reference)
        )
          return {
            text: "請複製「我的預約」中的完整預約編號，再重新提出異動。",
          };
        const lookup =
          reference && uuid.test(reference)
            ? { reservationId: reference }
            : payload.pageCursor
              ? { cursor: payload.pageCursor }
              : {};
        const read = () => client.status(actor, scope, lookup);
        const own =
          !key && !payload.pageCursor && !lookup.reservationId && history
            ? history
            : await read();
        const pageActions =
          privateReply && payload.contextId && own.nextCursor
            ? [
                {
                  label: "下一頁預約",
                  data:
                    "booking:page:" +
                    payload.contextId +
                    ":" +
                    (key ?? "") +
                    ":" +
                    own.nextCursor,
                },
              ]
            : undefined;
        if (
          own.actorUserId !== list.actorUserId ||
          own.bindingGeneration !== list.bindingGeneration
        )
          throw Error("booking_binding_changed");
        const names = new Map(own.resources.map((r) => [r.key, r.name]));
        const rows = own.reservations;
        if (rows.some((r) => !names.has(r.resourceKey)))
          throw Error("invalid_operations_response");
        const shownAt = this.store.now();
        const checkOwnerPage = async () => {
          await authorize();
          const current = await read();
          const now = this.store.now();
          if (
            current.actorUserId !== own.actorUserId ||
            current.bindingGeneration !== own.bindingGeneration ||
            current.nextCursor !== own.nextCursor ||
            current.reservations.length !== rows.length ||
            rows.some(
              (r, i) =>
                !sameOwnerDisplay(r, current.reservations[i]!, shownAt, now) ||
                !current.resources.some(
                  (c) =>
                    c.key === r.resourceKey &&
                    c.name === names.get(r.resourceKey),
                ),
            )
          )
            throw Error("booking_status_changed");
          return current;
        };
        if (intent.action === "cancel" || intent.action === "reschedule") {
          const action = intent.action;
          const canChange = (r: BookingResult) => {
            // Only older Operations responses need the legacy preview rules.
            if (r.availableActions) return r.availableActions.includes(action);
            return (
              r.reviewOutcome !== "expired" &&
              (action === "reschedule"
                ? r.status === "approved" && !r.pendingReschedule
                : ["approved", "requested"].includes(r.status)) &&
              Date.parse(r.startsAt) > this.store.now().getTime()
            );
          };
          const matches = own.reservations.filter(
            (r) =>
              (!reference ||
                r.id === reference ||
                r.id.slice(-8) === reference) &&
              canChange(r),
          );
          if (matches.length !== 1 || own.nextCursor)
            return {
              text: matches.length
                ? "請指定要異動的紀錄，例如「取消 #編號」：\n" +
                  matches
                    .map((r) => "#" + r.id + " " + period(r.startsAt, r.endsAt))
                    .join("\n")
                : own.nextCursor
                  ? "本頁沒有符合的紀錄。請查看下一頁，並使用完整預約編號提出異動。"
                  : "查無可異動的本人預約。",
              actions: pageActions,
              beforeReply: async () => {
                const current = await checkOwnerPage();
                if (
                  rows.some(
                    (r, i) =>
                      canChange(r) !== canChange(current.reservations[i]!),
                  )
                )
                  throw Error("booking_status_changed");
              },
            };
          const target = matches[0]!;
          if (!target.version) throw Error("invalid_operations_response");
          const common: BookingChange = {
            resourceKey: target.resourceKey,
            reservationId: target.id,
            version: target.version,
            expectedActorUserId: own.actorUserId,
            expectedBindingGeneration: own.bindingGeneration,
          };
          const resource = resources.find((r) => r.key === target.resourceKey);
          let data: BookingChange | Reschedule = common;
          let summary =
            "取消 " +
            names.get(target.resourceKey) +
            " " +
            period(target.startsAt, target.endsAt);
          if (intent.action === "reschedule") {
            if (resource?.temporaryUnavailable)
              return {
                text: vehicleUnavailable,
                beforeReply: async () => {
                  await checkOwnerPage();
                  await checkResource(resource);
                },
              };
            if (
              !resource ||
              !intent.from ||
              !intent.to ||
              !bookingInputTime.safeParse(intent.from).success ||
              !bookingInputTime.safeParse(intent.to).success ||
              compareInstants(intent.from, this.store.now().toISOString()) <=
                0 ||
              compareInstants(intent.to, intent.from) <= 0 ||
              compareInstants(intent.to, intent.from, 366 * 86400000) > 0
            )
              return { text: "請提供可借資源與新的完整起訖時間。" };
            if (resource.approvalMode === "manual" && !list.maskedEmail)
              return { text: "請先在教會帳戶補驗改期通知信箱，再重新預覽。" };
            data = {
              ...common,
              startsAt: intent.from,
              endsAt: intent.to,
              expectedApprovalMode: resource.approvalMode,
            };
            summary =
              "將 " +
              names.get(resource.key) +
              " 從 " +
              period(target.startsAt, target.endsAt) +
              " 改至 " +
              period(intent.from, intent.to) +
              (resource.approvalMode === "manual"
                ? "，核准前保留原時段；審核通知信箱：" + list.maskedEmail
                : "");
          }
          await this.saveDraft(
            row,
            group,
            origin,
            {
              ...data,
              action: intent.action,
            },
            payload.contextId,
          );
          return {
            text: "請確認是否" + summary + "（台灣時間）？",
            actions: [
              {
                label: "確認" + (intent.action === "cancel" ? "取消" : "改期"),
                data: "booking:confirm:" + row.id,
              },
            ],
            beforeReply: async () => {
              if (action === "reschedule" && resource)
                await checkResource(resource);
              else await authorize();
              const current = await client.status(actor, target.resourceKey, {
                reservationId: target.id,
              });
              if (
                current.actorUserId !== own.actorUserId ||
                current.bindingGeneration !== own.bindingGeneration ||
                !current.resources.some(
                  (r) =>
                    r.key === target.resourceKey &&
                    r.name === names.get(target.resourceKey),
                ) ||
                !current.reservations.some(
                  (r) =>
                    sameOwnerDisplay(target, r, shownAt, this.store.now()) &&
                    canChange(r),
                )
              )
                throw Error("booking_status_changed");
            },
          };
        }
        return {
          text: rows.length
            ? "你最近的預約（台灣時間）\n" +
              rows
                .map(
                  (r) =>
                    compactName(names.get(r.resourceKey)!, 45) +
                    " " +
                    period(r.startsAt, r.endsAt) +
                    " " +
                    ownerStatus(r, shownAt) +
                    (" #" + r.id),
                )
                .join("\n") +
              returnLink(rows, this.ports.vehicleHistoryUrl)
            : "目前查無符合條件的本人預約。",
          actions: pageActions,
          beforeReply: checkOwnerPage,
        };
      }
      if (eligibilityError) throw eligibilityError;
      if (!resources.length)
        return { text: "目前沒有可預約的資源。", beforeReply: checkCatalogue };
      if (intent.action === "fleet_availability") {
        if (!privateReply) return continuePrivately();
        const cars = resources.filter((r) => r.kind === "vehicle");
        if (!cars.length)
          return {
            text: "這個預約入口目前沒有可查詢的車輛。",
            beforeReply: () => checkCatalogue(true),
          };
        const { from, to } = intent;
        if (!payload.contextId) throw Error("booking_context_unavailable");
        const follow = this.ports.vehicleAction
          ? "預約 R-" + payload.contextId.slice(0, 8) + " "
          : "預約 " + payload.contextId + " ";
        if (
          !from ||
          !to ||
          !bookingInputTime.safeParse(from).success ||
          !bookingInputTime.safeParse(to).success ||
          compareInstants(from, this.store.now().toISOString()) <= 0 ||
          compareInstants(to, from) <= 0 ||
          compareInstants(to, from, 366 * 86400000) > 0
        ) {
          return {
            text:
              "請補上要借車的日期、開始與結束時間。例如在此私訊輸入「" +
              follow +
              "本週六 14:00 到 17:00 有哪些車可借？」",
          };
        }
        const { free, incomplete } = await availableVehicles(
          client,
          actor,
          list,
          cars,
          from,
          to,
          () =>
            this.store.now().getTime() + 8000 < group.reply_deadline.getTime(),
        );
        const when = period(from, to) + "（台北時間）";
        const names = free
          .map((car) =>
            cars.some(
              (other) => other.key !== car.key && other.name === car.name,
            )
              ? car.name + "（" + car.key + "）"
              : car.name,
          )
          .join("、");
        const partial = incomplete
          ? "\n部分車輛暫時無法確認，可稍後再查。"
          : "";
        const summary = free.length
          ? "全程可借：" + names
          : incomplete
            ? "目前尚未找到可確認的空車。"
            : "這個時段沒有全程可借的車。";
        const instructions = free.length
          ? "\n要借車請填上車名（同名請填代號）與用途，再確認送出。\n" +
            follow +
            "借用「車名」，" +
            when +
            "，用途："
          : "";
        const answer = when + "\n" + summary + partial + instructions;
        // For a full fleet of long display names, all 40 ASCII keys fit in one reply.
        return {
          text:
            answer.length <= 5000
              ? answer
              : when +
                "\n全程可借（車輛代號）：" +
                free.map((car) => car.key).join("、") +
                partial +
                "\n私訊輸入「" +
                follow +
                "借用 車輛代號、日期時段、用途」。",
          beforeReply: async () => {
            // A released hold or newly eligible car can change even an empty answer.
            await checkCatalogue(true);
            if (compareInstants(from, this.store.now().toISOString()) <= 0)
              throw Error("booking_window_elapsed");
          },
        };
      }
      const resource = resources.find((r) => r.key === intent.resource);
      if (intent.action === "resources" || !resource) {
        if (inGroup) return { text: guidance, beforeReply: authorize };
        if (!privateReply && intent.action !== "resources")
          return continuePrivately();
        // Leave room for 40 names, hold notices and the group continuation.
        const catalog = (compact: boolean) =>
          resources
            .map((r) => {
              const name = compact ? compactName(r.name, 100) : r.name;
              return name + (r.temporaryUnavailable ? "（暫不可借）" : "");
            })
            .join("、");
        const full = catalog(false);
        const names = full.length > 4800 ? catalog(true) : full;
        const text =
          (privateReply ? "目前可查詢：" : "本群可公開查詢：") +
          names +
          "。請說明要查詢或預約的資源。";
        const response: Reply = privateReply
          ? { text }
          : await continuation(text, list, true);
        response.beforeReply = checkCatalogue;
        return response;
      }
      const valid = () => checkResource(resource);
      await valid();
      if (resource.temporaryUnavailable)
        return { text: vehicleUnavailable, beforeReply: valid };
      const { from, to } = intent;
      if (
        !bookingInputTime.safeParse(from).success ||
        !bookingInputTime.safeParse(to).success ||
        !from ||
        !to ||
        compareInstants(to, from) <= 0 ||
        compareInstants(to, from, 366 * 86400000) > 0
      )
        return {
          text: inGroup
            ? guidance
            : "請再 @預約助手，並提供資源、明確日期與起訖時間。",
        };
      const window = await client.availability(actor, resource.key, from, to);
      if (
        window.actorUserId !== list.actorUserId ||
        window.bindingGeneration !== list.bindingGeneration
      )
        throw Error("booking_binding_changed");
      if (!privateReply && !visibleToGroup(window)) return continuePrivately();
      const checkWindow = async () => {
        await valid();
        if (!privateReply) {
          const current = await client.availability(
            actor,
            resource.key,
            from,
            to,
          );
          if (
            !visibleToGroup(current) ||
            (inGroup &&
              !!current.busyIntervals.length !==
                !!window.busyIntervals.length) ||
            !!current.temporaryUnavailable !== !!window.temporaryUnavailable ||
            current.actorUserId !== list.actorUserId ||
            current.bindingGeneration !== list.bindingGeneration
          )
            throw Error("booking_forbidden");
          await checkSources(this.store, priorSources);
        }
      };
      if (window.temporaryUnavailable)
        return { text: vehicleUnavailable, beforeReply: checkWindow };
      const when = period(from, to) + "（台灣時間）";
      if (window.busyIntervals.length) {
        if (inGroup) {
          const occupied = resource.name + " " + when + " 已占用。";
          if (!single || !this.ports.liffId)
            return { text: occupied, beforeReply: checkWindow };
          const response = await ownerLink(
            occupied + "可查看本人預約或改期。",
            windowFor("overlap", intent),
          );
          return {
            ...response,
            beforeReply: async () => {
              await checkWindow();
              await authorize();
            },
          };
        }
        const free = availableWindows(from, to, window.busyIntervals);
        return {
          text:
            resource.name +
            " 在指定期間有占用時段。" +
            (free.length
              ? "可借空檔（台灣時間）\n" +
                free.slice(0, 10).join("\n") +
                (free.length > 10 ? "\n僅列前十段，請縮小查詢區間。" : "")
              : "此區間沒有可借空檔。"),
          beforeReply: checkWindow,
        };
      }
      if (intent.action === "availability")
        return {
          text:
            resource.name +
            " " +
            when +
            " 目前有空檔。" +
            (privateReply && this.ports.vehicleAction && payload.contextId
              ? "\n如要借車，請直接在這裡輸入「我要預約 " +
                resource.name +
                " 日期、起訖時間、用途」。多筆時在「我要預約」後加上 R-" +
                payload.contextId.slice(0, 8) +
                "。"
              : ""),
          beforeReply: checkWindow,
        };
      const stated = intent.purpose?.trim();
      if (inGroup && stated && !spoken && !payload.query.includes(stated))
        return {
          text: "請在預約訊息中明確標示用途，或省略以使用預設用途「教會用車」。",
          beforeReply: authorize,
        };
      const purpose = stated || (inGroup ? "教會用車" : undefined);
      if (purpose && !bookingPurpose.safeParse(purpose).success)
        return { text: "借用用途最多 600 字，請縮短用途後再提出預約。" };
      if (
        !purpose ||
        compareInstants(from, this.store.now().toISOString()) <= 0
      )
        return {
          text: inGroup
            ? "請提供未來的借用日期與起訖時間。"
            : "請再 @預約助手，提供資源、用途與未來的完整借用時段。",
        };
      const input: BookingRequest = {
        resourceKey: resource.key,
        purpose,
        startsAt: from,
        endsAt: to,
        expectedActorUserId: list.actorUserId,
        expectedBindingGeneration: list.bindingGeneration,
        expectedApprovalMode: resource.approvalMode,
      };
      if (
        !privateReply &&
        (resource.approvalMode === "manual" ||
          resource.requiresEmailVerification)
      )
        return continuation("請私下確認申請與通知方式。", list, true);
      if (resource.requiresEmailVerification) {
        if (!privateReply || !payload.contextId || !list.maskedEmail)
          return { text: "請先在教會帳戶補驗信箱，再由原群組提出預約。" };
        const challenge = await client.emailChallenge!(actor, input);
        await this.saveDraft(
          row,
          group,
          origin,
          input,
          payload.contextId,
          challenge.challengeId,
        );
        return {
          text:
            "本次預約驗證信將寄到 " +
            list.maskedEmail +
            "。請在這個私訊輸入以下指令，將最後六碼換成信中驗證碼。驗證後仍須確認送出。\n驗證 " +
            row.id +
            " 000000",
          beforeReply: checkWindow,
        };
      }
      if (resource.approvalMode === "manual" && !list.maskedEmail)
        return { text: "請先在教會帳戶補驗通知信箱再提出申請。" };
      await this.saveDraft(
        row,
        group,
        origin,
        priorSources.length ? { ...input, priorSources } : input,
        payload.contextId,
      );
      if (inGroup)
        return {
          text:
            resource.name +
            " " +
            when +
            " 目前可借。" +
            (!stated ? "\n預設用途：教會用車" : "") +
            "\n尚未送出，僅發起人可確認。",
          actions: [
            {
              label: "確認送出",
              data: "booking:confirm:" + row.id,
              vehicleConfirm: true,
            },
          ],
          beforeReply: checkWindow,
        };
      return {
        text:
          "請確認借用 " +
          resource.name +
          (privateReply ? "（" + resource.key + "）" : "") +
          "\n" +
          when +
          (privateReply ? "\n用途：" + purpose : "") +
          (privateReply &&
          resource.approvalMode === "manual" &&
          list.maskedEmail
            ? "\n審核通知：" + list.maskedEmail
            : "") +
          "\n" +
          (resource.approvalMode === "automatic"
            ? "目前免審核，確認送出後會回報預約結果。"
            : "目前須由管理同工審核，確認送出後會回報申請狀態。"),
        actions: [{ label: "確認送出", data: "booking:confirm:" + row.id }],
        beforeReply: checkWindow,
      };
    } catch (e) {
      if (payload.vehicleTurn) throw e;
      if (
        e instanceof DependencyError &&
        phase === "submitting" &&
        payload.id &&
        [409, 412].includes(e.status)
      ) {
        await this.store.pool.query(
          "DELETE FROM booking_drafts WHERE id=$1 AND actor_id=$2 AND group_id=$3",
          [payload.id, actor, group.id],
        );
      }
      if (
        inGroup &&
        phase === "submitting" &&
        e instanceof DependencyError &&
        e.status === 409
      ) {
        if (e.publicCode === "resource_time_conflict")
          return {
            text: "預約未成立，時段已占用，請另選時段。",
            beforeReply: authorize,
          };
        if (
          [
            "vehicle_unavailable",
            "reservation_start_elapsed",
            "policy_changed",
          ].includes(e.publicCode ?? "")
        )
          return {
            text: "預約未成立，時段或借用條件已變更，請重新預覽。",
            beforeReply: authorize,
          };
      }
      if (retry && retryableConfirmation(e, phase === "submitting"))
        return retry();
      // A denied receipt lookup (including a changed binding) says nothing
      // about the write that already succeeded. Never offer a new submission.
      if (phase === "submitted" && e instanceof DependencyError)
        return {
          text: bookingResultUnknown(
            this.ports.client.profile,
            this.ports.helperVehicle ? this.ports.vehicleHistoryUrl : undefined,
          ),
        };
      if (
        privateReply &&
        e instanceof DependencyError &&
        e.publicCode === "vehicle_unavailable"
      )
        return { text: vehicleUnavailable, beforeReply: authorize };
      if (e instanceof DependencyError && !privateReply && origin) {
        return continuation(
          this.ports.vehicleAction
            ? "請在本人私訊確認預約資訊。未連結教會帳號時，請先私訊「綁定」。"
            : "請在本帳號私訊確認預約資訊。首次使用請先輸入「綁定」，再使用以下指令。",
          undefined,
          !!payload.query,
        );
      }
      if (e instanceof DependencyError && e.status === 403)
        return {
          text: "目前無法使用這項預約。請先在私聊完成帳號綁定，並確認資源借用資格。",
        };
      if (
        e instanceof DependencyError &&
        e.publicCode === "booking_email_verification_required"
      )
        return {
          text: "請在本人預約畫面確認驗證碼；若已逾時，請重新取得驗證碼。",
        };
      if (
        e instanceof DependencyError &&
        e.publicCode === "verified_review_contact_required"
      )
        return { text: "請到教會帳戶驗證收件信箱，再重新預約。" };
      if (
        e instanceof DependencyError &&
        e.publicCode === "booking_verification_limited"
      )
        return { text: "驗證信申請次數已達上限，請稍後再試。" };
      if (e instanceof DependencyError && e.status === 428)
        return { text: "請先到會員帳戶確認借用條款，再回群組預約。" };
      if (e instanceof DependencyError && e.status === 404)
        return { text: "目前無法使用這項資源，請重新查詢可預約資源。" };
      if (e instanceof DependencyError && [409, 412].includes(e.status)) {
        if (e.publicCode === "nonmember_limit_reached")
          return { text: "目前已達非會員預約上限，請先查看本人預約。" };
        if (e.publicCode === "resource_time_conflict")
          return { text: "該時段已被預約，請重新查空檔並選擇其他時段。" };
        if (e.publicCode === "reservation_start_elapsed")
          return { text: "所選時段已開始，請重新選擇未來的時段。" };
        if (e.publicCode === "policy_changed")
          return { text: "借用規則已變更，請重新查詢並確認。" };
        return { text: "時段、借用資格或審核規則已變更，請重新查詢並確認。" };
      }
      if (e instanceof DependencyError && kind === "booking-confirm")
        return {
          text: bookingResultUnknown(
            this.ports.client.profile,
            this.ports.helperVehicle ? this.ports.vehicleHistoryUrl : undefined,
          ),
        };
      throw e;
    }
  }
  async verified(row: BookingRow, id: string): Promise<Reply> {
    const group = await this.authorize(row);
    const draft = (
      await this.store.pool.query(
        "SELECT ciphertext,source_key FROM booking_drafts WHERE id=$1 AND group_id=$2 AND group_revision=$3 AND actor_id=$4 AND private_reply AND challenge_id IS NULL AND expires_at>$5",
        [id, group.id, group.revision, row.actor_id, this.store.now()],
      )
    ).rows[0];
    if (!draft) throw Error("booking_forbidden");
    const input = JSON.parse(
      this.store.cipher.openPayload(draft.ciphertext, "booking:" + id),
    ) as BookingRequest;
    const check = async () => {
      await this.authorize(row, draft.source_key, group.id, group.revision);
      const list = await this.ports.client.resources(
        row.actor_id,
        this.groups[group.id]!,
      );
      const r = list.resources.find((r) => r.key === input.resourceKey);
      if (
        !r ||
        !input.guestProof ||
        r.approvalMode !== input.expectedApprovalMode ||
        list.actorUserId !== input.expectedActorUserId ||
        list.bindingGeneration !== input.expectedBindingGeneration
      )
        throw Error("booking_binding_changed");
      return { resource: r, maskedEmail: list.maskedEmail };
    };
    const { resource, maskedEmail } = await check();
    const beforeReply = async () => {
      const current = await check();
      checkPreview(
        resource,
        current.resource,
        maskedEmail,
        current.maskedEmail,
      );
    };
    if (resource.temporaryUnavailable)
      return { text: vehicleUnavailable, beforeReply };
    return {
      text:
        "驗證完成。請確認借用 " +
        resource.name +
        "（" +
        resource.key +
        "）" +
        "，" +
        period(input.startsAt, input.endsAt) +
        "（台灣時間）\n用途：" +
        input.purpose +
        (resource.approvalMode === "manual"
          ? "\n待同工審核，通知信箱：" + (maskedEmail ?? "尚未設定")
          : "\n目前可免審核。"),
      actions: [{ label: "確認送出", data: "booking:confirm:" + id }],
      beforeReply,
    };
  }
  private async authorize(
    row: BookingRow,
    source?: string,
    id?: string,
    revision?: string,
  ): Promise<{ id: string; revision: string; reply_deadline: Date }> {
    if (!row.delivery_id) throw Error("booking_forbidden");
    const group = (
      await this.store.pool.query(
        `SELECT g.id,g.revision,g.line_group_id,LEAST(i.lease_until,d.expires_at) AS reply_deadline FROM groups g JOIN deliveries d ON d.group_id=g.id AND d.group_revision=g.revision JOIN runtime_state r ON r.generation=d.runtime_generation AND r.mode='open' JOIN interactions i ON i.delivery_id=d.id
       WHERE i.id=$1 AND i.fence=$2 AND i.state='running' AND i.lease_until>$3 AND d.state='pending' AND d.expires_at>$3 AND d.id=$4 AND g.channel_id=$5 AND (g.line_group_id=$6 OR (i.scope_id=i.actor_id AND i.actor_id=$6)) AND g.state='active' AND g.active_from<=$7 AND NOT EXISTS(SELECT 1 FROM source_tombstones WHERE source_key=$8)`,
        [
          row.id,
          row.fence,
          this.store.now(),
          row.delivery_id,
          this.store.channelId,
          row.scope_id,
          row.published_at,
          source ?? null,
        ],
      )
    ).rows[0];
    if (
      !group ||
      !this.groups[group.id] ||
      !(await this.ports.member(group.line_group_id, row.actor_id)) ||
      (id && (group.id !== id || group.revision !== revision))
    )
      throw Error("booking_forbidden");
    return group;
  }
}
