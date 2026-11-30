import { sourceKey } from "./lifecycle.ts";
import { z } from "zod";
import type { LineEvent } from "./events.ts";
import type { Store, InteractionFence } from "../persistence/store.ts";
import type { BookingQuestion, BookingIntent } from "../agent/booking.ts";
import {
  resourceKey,
  time,
  type BookingClient,
  type BookingRequest,
} from "../providers/booking.ts";
import { DependencyError } from "../providers/http.ts";
import type { ReplyAction } from "../providers/line.ts";
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
export type BookingGroups = Record<string, string[]>;
export function parseBookingGroups(value: string | undefined): BookingGroups {
  if (!value) return {};
  const parsed = z
    .record(z.string().regex(uuid), z.array(resourceKey).min(1).max(40))
    .parse(JSON.parse(value));
  if (
    Object.keys(parsed).length > 20 ||
    Object.values(parsed).some((keys) => new Set(keys).size !== keys.length)
  )
    throw Error("invalid_booking_groups");
  return parsed;
}
export function bookingInteraction(e: LineEvent) {
  if (e.scope !== "group" || !e.actorId) return;
  if (e.type === "postback" && e.postback?.startsWith("booking:confirm:")) {
    const id = e.postback.slice("booking:confirm:".length);
    if (uuid.test(id)) return { kind: "booking-confirm", payload: { id } };
  }
  if (
    e.type === "message" &&
    e.message?.type === "text" &&
    (e.message.mentionsBot ||
      /^\s*小哈[，,、\s]/u.test(e.message.text ?? "")) &&
    e.message.text?.trim()
  )
    return {
      kind: "booking-query",
      payload: { query: e.message.text, messageId: e.message.id },
    };
}
type BookingRow = InteractionFence & {
  scope_id: string;
  actor_id: string;
  delivery_id: string | null;
  published_at: Date;
};
type Reply = {
  text: string;
  actions?: ReplyAction[];
  beforeReply?: () => Promise<unknown>;
};
const formatTime = (v: string) =>
  new Intl.DateTimeFormat("zh-TW", {
    timeZone: "Asia/Taipei",
    month: "numeric",
    day: "numeric",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(new Date(v));
const period = (start: string, end: string) =>
  formatTime(start) + " 至 " + formatTime(end);
const labels = {
  approved: "預約成立",
  requested: "待審核",
  rejected: "已拒絕",
  cancelled: "已取消",
} as const;
function availableWindows(
  from: string,
  to: string,
  busy: { startsAt: string; endsAt: string }[],
) {
  let cursor = Date.parse(from);
  const end = Date.parse(to),
    free: string[] = [];
  const intervals = busy
    .map((r) => [Date.parse(r.startsAt), Date.parse(r.endsAt)] as const)
    .sort((a, b) => a[0] - b[0]);
  for (const [start, finish] of intervals) {
    if (finish <= start) throw Error("invalid_operations_response");
    if (finish <= cursor || start >= end) continue;
    if (start > cursor)
      free.push(
        period(new Date(cursor).toISOString(), new Date(start).toISOString()),
      );
    cursor = Math.max(cursor, finish);
  }
  if (cursor < end) free.push(period(new Date(cursor).toISOString(), to));
  return free;
}
const help =
  "本群提供查空檔、送出預約及查自己的預約。請 @小哈 並說明資源與時段。";
type Ports = {
  client: Pick<
    BookingClient,
    "resources" | "request" | "availability" | "status"
  >;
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
  async reply(
    row: BookingRow,
    kind: string,
    payload: { query?: string; id?: string; messageId?: string },
  ): Promise<Reply> {
    let origin = payload.messageId
      ? sourceKey(this.store.channelId, row.scope_id, payload.messageId)
      : undefined;
    const group = await this.authorize(row, origin);
    const actor = row.actor_id;
    const authorize = () =>
      this.authorize(row, origin, group.id, group.revision).then(() => {});
    const client = this.ports.client;
    try {
      if (kind === "booking-confirm") {
        if (!payload.id || !uuid.test(payload.id))
          throw Error("invalid_preview");
        const draft = (
          await this.store.pool.query(
            "SELECT ciphertext,source_key FROM booking_drafts WHERE id=$1 AND actor_id=$2 AND group_id=$3 AND group_revision=$4 AND runtime_generation=(SELECT generation FROM runtime_state WHERE mode='open') AND expires_at>$5",
            [payload.id, actor, group.id, group.revision, this.store.now()],
          )
        ).rows[0];
        if (!draft)
          return { text: "請由原申請人使用有效的確認按鈕，或重新提出預約。" };
        origin = draft.source_key;
        const input = JSON.parse(
          this.store.cipher.openPayload(
            draft.ciphertext,
            "booking:" + payload.id,
          ),
        ) as BookingRequest;
        if (!this.groups[group.id]?.includes(input.resourceKey))
          throw Error("booking_forbidden");
        await authorize();
        const reservation = await client.request(actor, input, payload.id);
        return {
          text:
            labels[reservation.status] +
            "：" +
            period(reservation.startsAt, reservation.endsAt) +
            "（台灣時間）。",
          beforeReply: async () => {
            await authorize();
            const live = await client.status(actor, input.resourceKey);
            if (
              live.actorUserId !== input.expectedActorUserId ||
              live.bindingGeneration !== input.expectedBindingGeneration
            )
              throw Error("booking_binding_changed");
          },
        };
      }
      const allowed = this.groups[group.id]!;
      if (!payload.query?.trim() || [...payload.query].length > 500)
        return { text: "請用 500 字以內說明資源、用途和時段。" };
      let history: Awaited<ReturnType<BookingClient["status"]>> | undefined;
      let eligibilityError: DependencyError | undefined;
      let list: Awaited<ReturnType<BookingClient["resources"]>>;
      try {
        list = await client.resources(actor);
      } catch (e) {
        if (!(e instanceof DependencyError) || ![403, 428].includes(e.status))
          throw e;
        eligibilityError = e;
        history = await client.status(actor, allowed);
        list = {
          actorUserId: history.actorUserId,
          bindingGeneration: history.bindingGeneration,
          resources: [],
        };
      }
      const resources = list.resources.filter((r) => allowed.includes(r.key));
      const fresh = async () => {
        await authorize();
        const current = await client.resources(actor);
        if (
          current.actorUserId !== list.actorUserId ||
          current.bindingGeneration !== list.bindingGeneration
        )
          throw Error("booking_binding_changed");
        return current;
      };
      const intent = await this.ports.interpret({
        id: row.id,
        group: group.id,
        actor,
        question: payload.query,
        resources:
          history?.resources ??
          resources.map(({ name, key }) => ({ name, key })),
        now: row.published_at,
        authorize,
      });
      if (intent.action === "unsupported") return { text: help };
      if (intent.action === "status") {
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
        const own = key
          ? await client.status(actor, key)
          : (history ?? (await client.status(actor, scope)));
        if (
          own.actorUserId !== list.actorUserId ||
          own.bindingGeneration !== list.bindingGeneration
        )
          throw Error("booking_binding_changed");
        const names = new Map(own.resources.map((r) => [r.key, r.name]));
        const rows = own.reservations.slice(0, 10);
        if (rows.some((r) => !names.has(r.resourceKey)))
          throw Error("invalid_operations_response");
        return {
          text: rows.length
            ? "你最近的預約（台灣時間）\n" +
              rows
                .map(
                  (r) =>
                    names.get(r.resourceKey) +
                    " " +
                    period(r.startsAt, r.endsAt) +
                    " " +
                    labels[r.status],
                )
                .join("\n")
            : "目前查無符合條件的本人預約。",
          beforeReply: async () => {
            await authorize();
            const current = await client.status(actor, scope);
            if (
              current.actorUserId !== own.actorUserId ||
              current.bindingGeneration !== own.bindingGeneration ||
              rows.some(
                (r) =>
                  !current.reservations.some(
                    (c) => c.id === r.id && c.status === r.status,
                  ),
              )
            )
              throw Error("booking_status_changed");
          },
        };
      }
      if (eligibilityError) throw eligibilityError;
      if (!resources.length) return { text: "目前沒有可預約的資源。" };
      const resource = resources.find((r) => r.key === intent.resource);
      const options = resources.map((r) => r.name).join("、");
      if (intent.action === "resources" || !resource)
        return {
          text: "本群可使用：" + options + "。請說明要查詢或預約的資源。",
          beforeReply: async () => {
            const current = await fresh();
            if (
              resources.some(
                (r) => !current.resources.some((c) => c.key === r.key),
              )
            )
              throw Error("booking_forbidden");
          },
        };
      const valid = async () => {
        if (!(await fresh()).resources.some((r) => r.key === resource.key))
          throw Error("booking_forbidden");
      };
      await valid();
      const { from, to } = intent;
      if (
        !time.safeParse(from).success ||
        !time.safeParse(to).success ||
        !from ||
        !to ||
        Date.parse(to) <= Date.parse(from) ||
        Date.parse(to) - Date.parse(from) > 366 * 86400000
      )
        return { text: "請再 @小哈，並提供資源、明確日期與起訖時間。" };
      const window = await client.availability(actor, resource.key, from, to);
      if (
        window.actorUserId !== list.actorUserId ||
        window.bindingGeneration !== list.bindingGeneration
      )
        throw Error("booking_binding_changed");
      const when = period(from, to) + "（台灣時間）";
      if (window.busyIntervals.length) {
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
          beforeReply: valid,
        };
      }
      if (intent.action === "availability")
        return {
          text: resource.name + " " + when + " 目前有空檔。",
          beforeReply: valid,
        };
      const purpose = intent.purpose?.trim();
      if (
        !purpose ||
        purpose.length > 1000 ||
        Date.parse(from) < this.store.now().getTime()
      )
        return { text: "請再 @小哈，提供資源、用途與未來的完整借用時段。" };
      const input: BookingRequest = {
        resourceKey: resource.key,
        purpose,
        startsAt: from,
        endsAt: to,
        expectedActorUserId: list.actorUserId,
        expectedBindingGeneration: list.bindingGeneration,
        expectedApprovalMode: resource.approvalMode,
      };
      await this.store.transaction(async (c) => {
        await this.store.requireInteraction(c, row);
        await c.query(
          "INSERT INTO booking_drafts(id,group_id,group_revision,actor_id,runtime_generation,ciphertext,expires_at,source_key) SELECT $1,$2,$3,$4,generation,$5,$6,$7 FROM runtime_state WHERE mode='open' ON CONFLICT DO NOTHING",
          [
            row.id,
            group.id,
            group.revision,
            actor,
            this.store.cipher.sealPayload(
              JSON.stringify(input),
              "booking:" + row.id,
            ),
            new Date(this.store.now().getTime() + 10 * 60000),
            origin,
          ],
        );
      });
      return {
        text:
          "請確認借用 " +
          resource.name +
          "\n" +
          when +
          "\n用途：" +
          purpose +
          "\n" +
          (resource.approvalMode === "automatic"
            ? "目前免審核，確認送出後會回報預約結果。"
            : "目前須由管理同工審核，確認送出後會回報申請狀態。"),
        actions: [{ label: "確認送出", data: "booking:confirm:" + row.id }],
        beforeReply: valid,
      };
    } catch (e) {
      if (e instanceof DependencyError && e.status === 403)
        return {
          text: "目前無法使用這項預約。請先在私聊完成帳號綁定，並確認資源借用資格。",
        };
      if (e instanceof DependencyError && e.status === 428)
        return { text: "請先到會員帳戶確認借用條款，再回群組預約。" };
      if (e instanceof DependencyError && e.status === 404)
        return { text: "目前無法使用這項資源，請重新查詢可預約資源。" };
      if (e instanceof DependencyError && [409, 412].includes(e.status)) {
        if (kind === "booking-confirm" && payload.id)
          await this.store.pool.query(
            "DELETE FROM booking_drafts WHERE id=$1 AND actor_id=$2 AND group_id=$3",
            [payload.id, actor, group.id],
          );
        return { text: "時段、借用資格或審核規則已變更，請重新查詢並確認。" };
      }
      if (e instanceof DependencyError && kind === "booking-confirm")
        return {
          text: "暫時無法確認送件結果。請使用同一個確認按鈕重試，或查詢自己的預約。",
        };
      throw e;
    }
  }
  private async authorize(
    row: BookingRow,
    source?: string,
    id?: string,
    revision?: string,
  ): Promise<{ id: string; revision: string }> {
    if (
      !row.delivery_id ||
      !(await this.ports.member(row.scope_id, row.actor_id))
    )
      throw Error("booking_forbidden");
    const group = (
      await this.store.pool.query(
        `SELECT g.id,g.revision FROM groups g JOIN deliveries d ON d.group_id=g.id AND d.group_revision=g.revision JOIN runtime_state r ON r.generation=d.runtime_generation AND r.mode='open' JOIN interactions i ON i.delivery_id=d.id
       WHERE i.id=$1 AND i.fence=$2 AND i.state='running' AND i.lease_until>$3 AND d.state='pending' AND d.expires_at>$3 AND d.id=$4 AND g.channel_id=$5 AND g.line_group_id=$6 AND g.state='active' AND g.active_from<=$7 AND NOT EXISTS(SELECT 1 FROM source_tombstones WHERE source_key=$8)`,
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
      (id && (group.id !== id || group.revision !== revision))
    )
      throw Error("booking_forbidden");
    return group;
  }
}
