import {
  projectorCommand,
  projectorDescription,
  projectorResults,
  type ProjectorAccess,
  type ProjectorCommand,
} from "./projectors.ts";
import { vehicleAnswer, rememberPrompt } from "./vehicle-dialog.ts";
import {
  bookingInteraction,
  bookingResultUnknown,
  type Bookings,
} from "./booking.ts";
import type {
  GroupTurns,
  TurnRequest,
  PublicTurnDraft,
} from "./group-turns.ts";
import type { AdminQueries } from "./admin-queries.ts";
import type { SourceEdits } from "./source-edits.ts";
import type { Conversations } from "./conversations.ts";
import type { Management } from "./management.ts";
import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import type { Store, IntakeGroup } from "../persistence/store.ts";
import type { LineEvent } from "./events.ts";
import { Registration } from "./registration.ts";
import type { ReplyReceipt, ReplyAction } from "../providers/line.ts";
import { Deliveries } from "../reply/deliveries.ts";
interface Ports {
  projectors?: ProjectorAccess;
  projectorMemberLabel?: (group: string, actor: string) => Promise<string>;
  bookings?: Bookings;
  bookingProfile?: "vehicle" | "venue";
  groupTurns?: GroupTurns;
  adminQueries?: AdminQueries;
  conversations?: Conversations;
  sourceEdits?: SourceEdits;
  liffId?: string;
  management?: Management;
  binding: (userId: string) => Promise<string>;
  finalize: (
    userId: string,
    nonce: string,
    result: "ok" | "failed",
    eventId: string,
  ) => Promise<void>;
  send: (
    token: string,
    text: string,
    actions?: ReplyAction[],
    options?: { quoteToken?: string },
  ) => Promise<ReplyReceipt | void>;
  adminOrigin: string;
}
interface Interaction {
  id: string;
  event_id: string;
  actor_id: string;
  scope_id: string;
  kind: string;
  payload_ciphertext: string | null;
  delivery_id: string | null;
  fence: string;
  search_result_id: string | null;
  group_id: string | null;
  booking_only: boolean | null;
  published_at: Date;
}
export class Interactions {
  readonly store: Store;
  private readonly registrationService: Registration | undefined;
  get registration(): Registration {
    if (!this.registrationService) throw Error("registration_unavailable");
    return this.registrationService;
  }
  readonly ports: Ports;
  readonly deliveries: Deliveries;
  constructor(
    store: Store,
    registration: Registration | undefined,
    ports: Ports,
  ) {
    this.store = store;
    this.registrationService = registration;
    this.ports = ports;
    this.deliveries = new Deliveries(store);
    const origin = new URL(ports.adminOrigin);
    if (origin.protocol !== "https:" || origin.origin !== ports.adminOrigin)
      throw new Error("invalid_admin_origin");
  }
  async record(
    c: PoolClient,
    event: LineEvent,
    group?: IntakeGroup,
    privateBooking?: {
      kind:
        | "booking-query"
        | "booking-confirm"
        | "booking-otp-ready"
        | "booking-otp-failed"
        | "booking-help";
      payload: object;
    },
  ): Promise<void> {
    if (!event.actorId || event.scope === "room") return;
    const bookingOnly =
      group && (group.booking_only || this.ports.bookings?.groups[group.id]);
    const deviceCommand =
      !bookingOnly &&
      group?.state === "active" &&
      event.scope === "group" &&
      event.type === "message" &&
      event.message?.type === "text" &&
      !event.message.mentionsOthers
        ? projectorCommand(event.message.text ?? "", event.message.mentionsBot)
        : undefined;
    const deviceConfirm =
      !bookingOnly &&
      group?.state === "active" &&
      this.ports.projectors &&
      event.scope === "group" &&
      event.type === "postback" &&
      /^projector:confirm:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(
        event.postback ?? "",
      );
    const deviceEnabled =
      group &&
      this.ports.projectors &&
      (deviceCommand || deviceConfirm) &&
      (
        await c.query(
          "SELECT p.enabled AND p.runtime_generation=r.generation AND p.activation_at=g.active_from AS enabled FROM projector_groups p JOIN groups g ON g.id=p.group_id CROSS JOIN runtime_state r WHERE p.group_id=$1",
          [group.id],
        )
      ).rows[0]?.enabled === true;
    const turnRequest =
      !deviceCommand &&
      !deviceEnabled &&
      !bookingOnly &&
      group &&
      event.type === "message"
        ? await this.ports.groupTurns?.candidate(c, event, group)
        : undefined;
    let kind: string | undefined;
    let payload: unknown = {};
    const setup =
      (event.type === "postback" &&
        /^setup:(preview|confirm):/.test(event.postback ?? "")) ||
      (event.type === "message" &&
        event.message?.mentionsBot &&
        /^(?:@\S+\s+)?(?:啟用|設定|恢復)[。！!]?\s*$/.test(
          event.message.text ?? "",
        ));
    if (
      bookingOnly &&
      setup &&
      this.ports.bookings?.ports.helperVehicle &&
      this.ports.bookings.groups[group.id] &&
      group.state !== "paused"
    )
      return;
    if (deviceCommand) {
      kind = deviceEnabled ? "projector-command" : "projector-unavailable";
      payload = { projector: deviceCommand };
    } else if (deviceEnabled && deviceConfirm) {
      const id = event.postback!.split(":")[2];
      const owner = await c.query(
        "SELECT 1 FROM projector_confirmations WHERE id=$1 AND group_id=$2 AND line_user_id=$3 AND state='pending' AND expires_at>$4",
        [id, group!.id, event.actorId, this.store.now()],
      );
      if (!owner.rowCount) return;
      kind = "projector-confirm";
      payload = { id };
    } else if (
      this.ports.bookingProfile &&
      privateBooking &&
      group?.booking_only &&
      event.scope === "user"
    ) {
      kind = privateBooking.kind;
      payload = privateBooking.payload;
    } else if (this.ports.bookingProfile && event.scope === "user") {
      if (privateBooking?.kind === "booking-help") {
        kind = "booking-help";
        payload = privateBooking.payload;
      } else if (event.type === "accountLink" && event.accountLink) {
        kind = "binding";
        payload = event.accountLink;
      } else if (
        event.message?.type === "text" &&
        /^(?:登入|綁定)(?: HHC 帳戶)?$/.test(event.message.text?.trim() ?? "")
      )
        kind = "booking-bind";
      else if (
        event.message?.type === "text" &&
        /^(?:說明|help)$/.test(event.message.text?.trim() ?? "")
      )
        kind = "booking-help";
      else return;
    } else if (bookingOnly && (!setup || this.ports.bookingProfile)) {
      if (
        group?.state !== "active" ||
        !group.active_from ||
        event.publishedAt < group.active_from ||
        !event.replyToken
      )
        return;
      if (!this.ports.bookings?.groups[group.id]) return;
      const action = bookingInteraction(event, this.ports.bookingProfile);
      if (action) {
        kind = action.kind;
        payload = action.payload;
      } else if (
        this.ports.bookings.ports.helperVehicle &&
        group.booking_only
      ) {
        const answer = await vehicleAnswer(this.store, c, event, group);
        if (!answer) return;
        kind = "booking-query";
        payload = answer;
      } else return;
    } else if (event.type === "accountLink" && event.accountLink) {
      kind = "binding";
      payload = event.accountLink;
    } else if (
      event.scope === "user" &&
      event.type === "postback" &&
      /^manage:(page|select|pause|delete|confirm):[0-9a-f-]{36}(?::[0-9]+|:[A-Za-z0-9_-]{43})?$/.test(
        event.postback ?? "",
      )
    ) {
      const [, action, id, value] = event.postback!.split(":");
      kind = "management";
      payload = { action, id, value };
    } else if (
      event.type === "postback" &&
      /^setup:(preview|confirm):[0-9a-f-]{36}(?::[A-Za-z0-9_-]{43})?$/.test(
        event.postback ?? "",
      )
    ) {
      const [, action, intent, token] = event.postback!.split(":");
      // Setup cards are visible to the whole group, but only the initiator can act.
      // Ignore foreign and completed cards before reserving a public reply.
      if (
        !group ||
        event.scope !== "group" ||
        !intent ||
        !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(intent)
      )
        return;
      const owner = await c.query(
        "SELECT 1 FROM setup_intents WHERE id=$1 AND group_id=$2 AND line_actor_id=$3 AND state IN ('bootstrap','draft','preview')",
        [intent, group.id, event.actorId],
      );
      if (!owner.rowCount) return;
      kind = action;
      payload = { intent, token };
    } else if (
      event.scope === "group" &&
      event.message?.mentionsBot &&
      /^(?:@\S+\s+)?(?:啟用|設定|恢復)[。！!]?\s*$/.test(
        event.message.text ?? "",
      )
    ) {
      kind = "bootstrap";
    } else if (
      event.scope === "group" &&
      group?.state === "active" &&
      /^agent:preview:[0-9a-f-]{36}$/.test(event.postback ?? "")
    ) {
      kind = "source-proposal";
      payload = { id: event.postback!.split(":")[2] };
    } else if (
      event.scope === "group" &&
      group?.state === "active" &&
      /^edit:confirm:[0-9a-f-]{36}:[A-Za-z0-9_-]{43}$/.test(
        event.postback ?? "",
      )
    ) {
      const [, , id, token] = event.postback!.split(":");
      kind = "source-confirm";
      payload = { id, token };
    } else if (
      event.scope === "group" &&
      group?.state === "active" &&
      event.message?.mentionsBot &&
      event.message.quotedMessageId &&
      /(?:補充說明|刪除此資料)/.test(event.message.text ?? "")
    ) {
      kind = "source-preview";
      payload = {
        messageId: event.message.quotedMessageId,
        edit: /刪除此資料/.test(event.message.text ?? "")
          ? { kind: "delete" }
          : {
              kind: "description",
              text: (event.message.text ?? "")
                .split("補充說明")
                .slice(1)
                .join("補充說明")
                .trim(),
            },
      };
    } else if (
      event.scope === "group" &&
      group?.state === "active" &&
      event.message?.text &&
      (event.message.mentionsBot || turnRequest)
    ) {
      kind = /^(?:@\S+\s+)?(?:重設對話|重置對話)\s*$/.test(event.message.text)
        ? "conversation-reset"
        : /^(?:@\S+\s+)?查看(?:查詢)?結果\s*$/.test(event.message.text)
          ? "search-list"
          : "search";
      payload = {
        messageId: event.message.id,
        useAgent: true,
        query: event.message.text,
        turnRequest,
        quoteToken: event.message.quoteToken,
      };
    } else if (
      event.scope === "group" &&
      group?.state === "active" &&
      /^search:(?:get|list):[0-9a-f-]{36}$/.test(event.postback ?? "")
    ) {
      kind = event.postback!.startsWith("search:list:")
        ? "search-list"
        : "search-get";
      payload = { id: event.postback!.split(":")[2] };
    } else if (
      event.scope === "user" &&
      this.ports.adminQueries &&
      /^admin-agent:(?:get:[0-9a-f-]{36}|list(?::[0-9a-f-]{36})?|reset)$/.test(
        event.postback ?? "",
      )
    ) {
      const [, action, id] = event.postback!.split(":");
      kind = `admin-${action}`;
      payload = { id };
    } else if (
      event.scope === "user" &&
      this.ports.adminQueries &&
      event.message?.type === "text" &&
      event.message.text &&
      !/^(?:管理|選單|綁定|help)$/i.test(event.message.text.trim())
    ) {
      kind = /(?:重設對話|重置對話)/.test(event.message.text)
        ? "admin-reset"
        : /查看(?:查詢)?結果/.test(event.message.text)
          ? "admin-list"
          : "admin-query";
      payload = { query: event.message.text.slice(0, 200) };
    } else if (event.scope === "user" && event.type === "message")
      kind = "help";
    if (!kind) return;
    const id = randomUUID();
    const delivery = event.replyToken
      ? await this.deliveries.create(c, {
          eventId: event.id,
          token: event.replyToken,
          publishedAt: event.publishedAt,
          actorId: event.actorId,
          scopeId: event.scopeId,
          groupId: group?.id,
          groupRevision: group?.revision,
        })
      : undefined;
    await c.query(
      `INSERT INTO interactions(id,channel_id,event_id,actor_id,scope_id,runtime_generation,kind,payload_ciphertext,delivery_id,created_at,expires_at,published_at,routing_reason)
   SELECT $1,$2,$3,$4,$5,generation,$6,$7,$8,$9,$10,$11,$12 FROM runtime_state WHERE mode='open'`,
      [
        id,
        this.store.channelId,
        event.id,
        event.actorId,
        event.scopeId,
        kind,
        this.store.cipher.sealPayload(
          JSON.stringify(payload),
          `interaction:${id}`,
        ),
        delivery,
        this.store.now(),
        new Date(this.store.now().getTime() + 10 * 60_000),
        event.publishedAt,
        turnRequest?.mode ?? kind,
      ],
    );
  }
  groupState(state: string, bookingOnly = false) {
    if (state === "active" && bookingOnly) return "僅預約";
    return (
      (
        {
          pending: "等待確認",
          active: "收錄中",
          paused: "已暫停",
          left: "Bot 已離群",
          deleting: "刪除中",
          deleted: "已刪除",
        } as Record<string, string>
      )[state] ?? "請重新確認狀態"
    );
  }
  async claim(): Promise<Interaction | undefined> {
    return this.store.transaction(async (c) => {
      const now = this.store.now();
      // A crashed command is recovered by a new interaction, never by replaying its side effects.
      await c.query(
        "UPDATE interactions SET state='failed',payload_ciphertext=NULL WHERE (state='running' AND lease_until<=$1) OR (state='queued' AND expires_at<=$1)",
        [now],
      );
      const row = (
        await c.query<Interaction>(
          `SELECT i.*,d.search_result_id,d.group_id,g.booking_only FROM interactions i JOIN runtime_state r ON r.mode='open' AND r.generation=i.runtime_generation
    LEFT JOIN deliveries d ON d.id=i.delivery_id LEFT JOIN groups g ON g.id=d.group_id LEFT JOIN search_jobs j ON j.id=d.search_result_id
    WHERE i.channel_id=$1 AND i.state='queued'
    AND (i.kind<>'search' OR d.search_result_id IS NULL OR j.state NOT IN ('queued','running') OR d.received_at <= $2::timestamptz - interval '20 seconds' OR d.expires_at <= $2::timestamptz + interval '5 seconds')
    AND NOT EXISTS(SELECT 1 FROM interactions older WHERE older.channel_id=i.channel_id AND older.scope_id=i.scope_id AND older.actor_id=i.actor_id AND older.sequence<i.sequence AND older.state IN ('queued','running')) ORDER BY i.sequence FOR UPDATE OF i SKIP LOCKED LIMIT 1`,
          [this.store.channelId, now],
        )
      ).rows[0];
      if (!row) return;
      const fence = (
        await c.query(
          "UPDATE interactions SET state='running',fence=fence+1,lease_until=$2 WHERE id=$1 RETURNING fence",
          [row.id, new Date(now.getTime() + 30_000)],
        )
      ).rows[0].fence;
      return { ...row, fence };
    });
  }
  async processOne(): Promise<boolean> {
    const row = await this.claim();
    if (!row) return false;
    let state = "completed";
    let mayReply = true;
    let replyKind = "silent";
    // Confirmation can replay a committed write, even when its receipt or
    // retry button cannot be prepared or is withdrawn before delivery.
    const bookingFailure =
      row.kind === "booking-bind"
        ? "暫時無法取得教會帳號連結，請稍後在這裡重新輸入「綁定」。"
        : row.kind === "booking-confirm"
          ? bookingResultUnknown(
              this.ports.bookingProfile,
              this.ports.bookings?.ports.helperVehicle
                ? this.ports.bookings.ports.vehicleHistoryUrl
                : undefined,
            )
          : "目前無法完成預約操作，請確認群組、帳號及借用資格後再試。若預約資料有變動，請重新預覽。";
    try {
      if (
        row.group_id &&
        (row.booking_only || this.store.bookingOnlyGroups.has(row.group_id)) &&
        ![
          "booking-query",
          "booking-confirm",
          "booking-otp-ready",
          "booking-otp-failed",
          "bootstrap",
          "preview",
          "confirm",
        ].includes(row.kind)
      ) {
        mayReply = false;
        throw Error("booking_scope_changed");
      }
      const payload = JSON.parse(
        this.store.cipher.openPayload(
          row.payload_ciphertext!,
          `interaction:${row.id}`,
        ),
      ) as {
        shortcut?: "multiple" | "missing" | "invalid";
        messageId?: string;
        turnRequest?: TurnRequest;
        vehicleTurn?: { parentId: string };
        quoteToken?: string;
        edit?: { kind: "description"; text: string } | { kind: "delete" };
        query?: string;
        useAgent?: boolean;
        action?: string;
        id?: string;
        value?: string;
        intent?: string;
        token?: string;
        nonce?: string;
        result?: "ok" | "failed";
        projector?: ProjectorCommand;
      };
      mayReply =
        !payload.vehicleTurn &&
        (!payload.turnRequest || payload.turnRequest.mode === "explicit");
      let publicTurn: PublicTurnDraft | undefined;
      let beforeReply: (() => Promise<unknown>) | undefined;
      let text: string | undefined;
      let send = this.ports.send;
      let promptIds: string[] | undefined;
      // Only persist the prompt. Add the one-time URL after reserve has
      // checked the interaction lease and consumed this private reply.
      const prepareBinding = async (prompt: string) => {
        if (row.group_id || row.scope_id !== row.actor_id || !row.delivery_id)
          throw Error("private_binding_required");
        const link = await this.ports.binding(row.actor_id);
        send = (token, body) => {
          if (body !== prompt) throw Error("binding_reply_changed");
          return this.ports.send(token, body + "\n" + link);
        };
        return prompt;
      };
      let actions: ReplyAction[] | undefined;
      if (row.kind === "projector-unavailable") {
        text = "本群組尚未開放投影機控制。";
        replyKind = "answer";
      } else if (
        row.kind === "projector-command" ||
        row.kind === "projector-confirm"
      ) {
        const projectors = this.ports.projectors;
        if (!projectors || !row.group_id || !row.delivery_id)
          throw Error("projector_forbidden");
        if (row.kind === "projector-confirm") {
          const results = await projectors.confirm(
            row.group_id,
            row.actor_id,
            payload.id!,
            row,
          );
          text = projectorResults(results);
        } else {
          if (!payload.projector) throw Error("projector_forbidden");
          try {
            const result = await projectors.prepare(
              row.group_id,
              row.actor_id,
              payload.projector,
              row,
            );
            text = projectorResults(result.results);
            if (result.id) {
              text += `\n\n執行 ${projectorDescription(payload.projector)}？僅本人可於兩分鐘內確認。`;
              actions = [
                { label: "確認操作", data: `projector:confirm:${result.id}` },
              ];
            }
          } catch (error) {
            if (
              !(error instanceof Error) ||
              error.message !== "projector_forbidden" ||
              !this.ports.projectorMemberLabel
            )
              throw error;
            const label = await this.ports.projectorMemberLabel(
              row.scope_id,
              row.actor_id,
            );
            await projectors.request(row.group_id, row.actor_id, label);
            text = "目前你沒有此群組的投影機操作權限，已提供全域管理員確認。";
          }
        }
        replyKind = "answer";
      } else if (
        row.kind === "booking-otp-ready" ||
        row.kind === "booking-otp-failed"
      ) {
        if (!this.ports.bookingProfile || row.actor_id !== row.scope_id)
          throw Error("booking_forbidden");
        if (row.kind === "booking-otp-ready") {
          const response = await this.ports.bookings!.verified(
            row,
            payload.id!,
          );
          text = response.text;
          actions = response.actions;
          beforeReply = response.beforeReply;
        } else
          text =
            "未能完成本次驗證。請核對信中的六碼；若已過期或已經使用，請重新預覽。";
      } else if (row.kind === "booking-bind") {
        text = await prepareBinding("請在這個私聊完成教會帳號綁定。");
      } else if (row.kind === "booking-help") {
        const command =
          this.ports.bookingProfile === "vehicle" ? "福音車預約" : "場地預約";
        text =
          payload.shortcut === "invalid"
            ? "代碼格式不符。請使用原群組按鈕，或輸入完整代碼（R- 加上八碼）。"
            : payload.shortcut === "multiple"
              ? "有多筆查詢。請回原群組點對應按鈕，或在指令後加上該筆的 R- 開頭代碼，再填借車需求。"
              : payload.shortcut === "missing"
                ? "找不到可接續的查詢。請由發起人在 30 分鐘內使用，或回原群組重新查詢。"
                : `請在指定群組輸入「${command}」加上資源、日期與起訖時間，再依提示操作。需要連結教會帳號時，請在這裡輸入「綁定」。`;
      } else if (
        row.kind === "booking-query" ||
        row.kind === "booking-confirm"
      ) {
        const bookings = this.ports.bookings;
        if (!bookings) throw Error("booking_disabled");
        const response = await bookings.reply(row, row.kind, payload);
        if (response.vehiclePrompt)
          send = async (...args) => {
            const receipt = await this.ports.send(...args);
            promptIds = receipt?.messageIds;
            return receipt;
          };
        text = response.text;
        actions = response.actions;
        beforeReply = response.beforeReply;
        replyKind = "answer";
      } else if (
        ["source-preview", "source-confirm", "source-proposal"].includes(
          row.kind,
        )
      ) {
        const edits = this.ports.sourceEdits;
        if (!edits) throw new Error("edit_unavailable");
        const group = (
          await this.store.pool.query(
            "SELECT id FROM groups WHERE channel_id=$1 AND line_group_id=$2",
            [this.store.channelId, row.scope_id],
          )
        ).rows[0];
        if (!group) throw new Error("edit_forbidden");
        if (row.kind === "source-preview" || row.kind === "source-proposal") {
          const draft =
            row.kind === "source-proposal"
              ? (
                  await this.ports.conversations?.read(
                    payload.id!,
                    row.actor_id,
                    group.id,
                    row,
                  )
                )?.result?.proposal
              : undefined;
          if (row.kind === "source-proposal" && !draft)
            throw new Error("edit_expired");
          const source = draft
            ? { id: draft.sourceId }
            : (
                await this.store.pool.query(
                  "SELECT id FROM sources WHERE group_id=$1 AND message_id=$2",
                  [group.id, payload.messageId],
                )
              ).rows[0];
          if (!source) throw new Error("edit_expired");
          const preview = await edits.preview(
            group.id,
            row.actor_id,
            source.id,
            draft
              ? draft.kind === "delete"
                ? { kind: "delete" }
                : { kind: "description", text: draft.text }
              : payload.edit!,
            row,
          );
          text = preview.text;
          actions = [
            {
              label: "確認變更",
              data: `edit:confirm:${preview.id}:${preview.token}`,
            },
          ];
        } else {
          await edits.confirm(
            group.id,
            row.actor_id,
            payload.id!,
            payload.token!,
            row,
          );
          text = "資料變更已完成。";
        }
      } else if (
        ["search", "search-get", "search-list", "conversation-reset"].includes(
          row.kind,
        )
      ) {
        const conversations = this.ports.conversations;
        if (!conversations) throw new Error("search_unavailable");
        const group = (
          await this.store.pool.query(
            "SELECT id FROM groups WHERE channel_id=$1 AND line_group_id=$2",
            [this.store.channelId, row.scope_id],
          )
        ).rows[0];
        if (!group) throw new Error("search_forbidden");
        beforeReply = () => conversations.search.scope(group.id, row.actor_id);
        if (
          payload.turnRequest &&
          !conversations.groupTurns.enabled(group.id)
        ) {
          mayReply = false;
          throw Error("turns_disabled");
        }
        if (row.kind === "conversation-reset") {
          await conversations.reset(group.id, row.actor_id, row, {
            at: row.published_at,
            eventId: row.event_id,
          });
          text = "已重設你的本群組對話；群組原始資料仍保留。";
        } else if (row.kind === "search" && !row.search_result_id) {
          if (!row.delivery_id) throw new Error("reply_expired");
          const excluded = (
            await this.store.pool.query(
              "SELECT id FROM sources WHERE group_id=$1 AND message_id=$2",
              [group.id, payload.messageId],
            )
          ).rows[0]?.id;
          await conversations.start(
            group.id,
            row.actor_id,
            { query: payload.query! },
            row,
            excluded,
            payload.useAgent,
            payload.turnRequest,
          );
          return true;
        } else if (row.kind === "search-list") {
          const jobs = await conversations.candidates(
            group.id,
            row.actor_id,
            payload.id,
          );
          const stateName = (state: string) =>
            state === "ready"
              ? "可領取"
              : state === "failed"
                ? "失敗"
                : "處理中";
          text = jobs.length
            ? "你的查詢工作，請選擇要查看的結果：\n" +
              jobs
                .map(
                  (j, i) =>
                    `${i + 1}. ${j.created_at.toISOString()} · ${stateName(j.state)}`,
                )
                .join("\n")
            : "目前沒有可領取的查詢工作，請重新提出查詢。";
          actions = jobs.map((j, i) => ({
            label: `${i + 1}. ${stateName(j.state)}`,
            data: `search:get:${j.id}`,
          }));
          if (jobs.length === 5)
            actions.push({
              label: "更多工作",
              data: `search:list:${jobs.at(-1)!.id}`,
            });
        } else {
          const resultId =
            row.kind === "search" ? row.search_result_id! : payload.id!;
          const status = await conversations.read(
            resultId,
            row.actor_id,
            group.id,
            row,
          );
          beforeReply = () =>
            conversations.read(resultId, row.actor_id, group.id);
          replyKind =
            row.kind === "search-get"
              ? "pickup"
              : status.result?.status === "unavailable"
                ? "error"
                : (status.result?.turn?.kind ??
                  (status.result ? "answer" : "pickup"));
          if (status.result?.turn?.kind === "silent") {
            await this.store.pool.query(
              "UPDATE deliveries SET state='cancelled',token_ciphertext=NULL,body=NULL,actions=NULL WHERE id=$1 AND state='pending'",
              [row.delivery_id],
            );
          } else if (row.kind === "search-get") {
            text = this.ports.liffId
              ? "請開啟私人結果頁查看；只有提出查詢的本人能領取。"
              : "結果已受理，目前沒有可用的私人領取入口。";
            if (this.ports.liffId)
              actions = [
                {
                  label: "查看私人回答",
                  uri: `https://liff.line.me/${this.ports.liffId}?group=${group.id}&result=${resultId}`,
                },
              ];
          } else if (
            !status.result &&
            payload.turnRequest &&
            payload.turnRequest.mode !== "explicit"
          ) {
            if (status.state !== "failed") {
              await this.store.pool.query(
                "UPDATE interactions SET state='queued',lease_until=NULL WHERE id=$1 AND fence=$2 AND state='running'",
                [row.id, row.fence],
              );
              return true;
            }
          } else if (status.result) {
            text =
              status.result.answer ??
              (status.result.items
                .map(
                  (i, n) =>
                    `${n + 1}. ${i.name.slice(0, 120)}\n${i.snippet.slice(0, 200)}`,
                )
                .join("\n\n") ||
                (status.result.status === "not_found"
                  ? "未找到符合的資料。"
                  : status.result.status === "unavailable"
                    ? "文字搜尋暫時無法完成，請稍後重試。"
                    : "索引尚未完成，請稍後重試。"));
          } else
            text =
              status.state === "failed"
                ? "查詢暫時無法完成，請重新提出查詢。"
                : "還在處理，稍後可點下方查看回答。";
          if (
            row.kind !== "search-get" &&
            (!payload.turnRequest || payload.turnRequest.mode === "explicit") &&
            !status.result &&
            status.state !== "failed"
          )
            actions = [{ label: "查看回答", data: `search:get:${resultId}` }];
          if (
            row.kind !== "search-get" &&
            status.result?.turn?.kind !== "silent" &&
            status.result?.items.length &&
            this.ports.liffId
          )
            actions = [
              {
                label: "查看資料",
                uri: `https://liff.line.me/${this.ports.liffId}?group=${group.id}&result=${resultId}`,
              },
            ];
          if (
            row.kind !== "search-get" &&
            text &&
            status.result?.gaps.includes("agent_unavailable_basic_search")
          )
            text += "\n智能查詢暫時無法完成，目前顯示關鍵字搜尋結果。";
          if (row.kind !== "search-get" && status.result?.proposal) {
            text += "\n有一項變更草稿；尚未修改資料，請先預覽。";
            (actions ??= []).push({
              label: "預覽變更草稿",
              data: `agent:preview:${resultId}`,
            });
          }
          if (
            text &&
            row.kind === "search" &&
            payload.turnRequest &&
            status.result &&
            status.result.status !== "unavailable" &&
            !status.result.proposal &&
            status.result.turn?.kind !== "silent"
          ) {
            const source = (
              await this.store.pool.query(
                "SELECT id,revision,description_revision,expires_at FROM sources WHERE group_id=$1 AND message_id=$2 AND state='ready'",
                [group.id, payload.messageId],
              )
            ).rows[0];
            if (!source) throw Error("search_gone");
            const dependencies = [
              ...new Map(
                [
                  ...(status.result.dependencies ?? []),
                  {
                    id: source.id,
                    revision: source.revision,
                    descriptionRevision: source.description_revision,
                    expiresAt: source.expires_at.toISOString(),
                  },
                ].map((d) => [d.id, d]),
              ).values(),
            ];
            publicTurn = {
              messageId: payload.messageId!,
              publishedAt: payload.turnRequest.publishedAt,
              question: payload.query!,
              kind:
                status.result.turn?.kind === "clarification"
                  ? "clarification"
                  : "answer",
              followUp: status.result.turn?.followUp ?? "continue",
              dependencies,
              ...(status.result.turn?.answeredPending
                ? { parent: status.result.turn.answeredPending }
                : {}),
            };
          }
        }
      } else if (
        ["admin-query", "admin-get", "admin-list", "admin-reset"].includes(
          row.kind,
        )
      ) {
        const queries = this.ports.adminQueries;
        if (!queries) throw new Error("management_unavailable");
        beforeReply = () => this.registration.admin(row.actor_id);
        if (row.kind === "admin-query") {
          const job = await queries.start(row.actor_id, payload.query!, row);
          text = "已受理管理查詢。請稍後領取結果；不會另行推播。";
          actions = [
            { label: "查看管理查詢結果", data: `admin-agent:get:${job.id}` },
          ];
        } else if (row.kind === "admin-reset") {
          await queries.reset(row.actor_id, row);
          text = "已重設你的管理對話；群組資料與設定仍保留。";
        } else if (row.kind === "admin-list") {
          const jobs = await queries.candidates(row.actor_id, payload.id);
          text = jobs.length
            ? "請選擇要查看的管理查詢工作。"
            : "目前沒有可領取的管理查詢工作。";
          actions = jobs.map((j, i) => ({
            label: `${i + 1}. ${j.state === "ready" ? "可領取" : j.state === "failed" ? "失敗" : "處理中"}`,
            data: `admin-agent:get:${j.id}`,
          }));
          if (jobs.length === 5)
            actions.push({
              label: "更多工作",
              data: `admin-agent:list:${jobs.at(-1)!.id}`,
            });
        } else {
          const status = await queries.read(payload.id!, row.actor_id, row);
          beforeReply = () => queries.read(payload.id!, row.actor_id);
          if (!status.result) {
            text =
              status.state === "failed"
                ? "管理查詢未完成，請重新查詢或使用管理選單。"
                : "管理查詢處理中，請稍後查看。";
            actions = [
              { label: "再次查看", data: `admin-agent:get:${payload.id}` },
            ];
          } else {
            const result = status.result;
            text =
              "管理查詢結果（僅狀態，不提供群組內容）：\n" +
              result.groups
                .map(
                  (g) =>
                    `${g.name}：${this.groupState(g.state)}，有效資料 ${g.sourceCount}，保存失敗 ${g.failedCount}`,
                )
                .join("\n");
            if (result.usage)
              text +=
                "\n" +
                result.usage
                  .map(
                    (u) =>
                      `${u.month} ${u.provider}：已記帳 USD ${(Number(u.chargedMicros) / 1e6).toFixed(4)}；預留 USD ${(Number(u.reservedMicros) / 1e6).toFixed(4)}`,
                  )
                  .join("\n");
            actions = result.groups.map((g, i) => ({
              label: `${i + 1}. 管理選單`,
              data: `manage:select:${g.id}`,
            }));
            if (result.proposal) {
              const draft = result.proposal;
              text += "\n有一項管理草稿，尚未執行。";
              if (draft.action === "setup")
                text += "啟用、恢復與設定變更請回原群組 @Bot 設定。";
              else
                actions.push({
                  label: `預覽${draft.action === "pause" ? "暫停" : "刪除"}`,
                  data: `manage:${draft.action}:${draft.groupId}:${draft.revision}`,
                });
            }
          }
        }
      } else if (row.kind === "binding") {
        await this.ports.finalize(
          row.actor_id,
          payload.nonce!,
          payload.result!,
          row.event_id,
        );
        text = "LINE 綁定流程已處理。請返回設定頁接續；綁定不會自動啟用群組。";
      } else if (row.kind === "bootstrap") {
        const intent = await this.registration.begin(
          row.scope_id,
          row.actor_id,
          row,
        );
        const setup = await this.registration.read(intent, row.actor_id);
        if (["draft", "preview"].includes(setup.state)) {
          const preview = await this.registration.preview(
            intent,
            row.actor_id,
            row.scope_id,
            row,
          );
          text = preview.text;
          actions = [
            {
              label: setup.booking_only ? "確認並啟用" : "確認並公告",
              ...(!setup.booking_only ? { setupCard: true as const } : {}),
              data: `setup:confirm:${intent}:${preview.token}`,
            },
          ];
        } else {
          const uri = this.ports.adminOrigin + "/line-harness#intent=" + intent;
          if (setup.booking_only) {
            text = `設定此群組：${uri}\n儲存後回本群組 @小哈 設定，即可確認啟用。`;
          } else {
            text = `開啟後台設定：${uri}\n儲存後回到本群組的這則訊息，點「查看最新設定」；也可輸入 @小哈 設定。`;
            actions = [
              { label: "開啟後台設定", uri, setupCard: true },
              {
                label: "查看最新設定",
                data: "setup:preview:" + intent,
                setupCard: true,
              },
            ];
          }
        }
      } else if (row.kind === "preview") {
        const intent = await this.registration.read(
          payload.intent!,
          row.actor_id,
        );
        if (intent.line_group_id !== row.scope_id)
          throw Error("setup_expired_or_changed");
        if (intent.state === "bootstrap") {
          text = intent.booking_only
            ? "尚未儲存設定。請先開啟後台儲存草稿，再回原群組確認預約設定。"
            : "尚未儲存設定。請先開啟後台，選擇只收錄或分享至 Presenter。儲存草稿後，回這裡點「查看最新設定」。";
        } else {
          const preview = await this.registration.preview(
            payload.intent!,
            row.actor_id,
            row.scope_id,
            row,
          );
          text = preview.text;
          actions = [
            {
              label: "確認並公告",
              ...(!row.booking_only ? { setupCard: true as const } : {}),
              data: `setup:confirm:${payload.intent}:${preview.token}`,
            },
          ];
        }
      } else if (row.kind === "confirm") {
        if (!row.delivery_id) throw new Error("reply_expired");
        await this.registration.confirm(
          payload.intent!,
          payload.token!,
          row.actor_id,
          row.scope_id,
          row.delivery_id,
          row,
        );
      } else {
        const a = await this.registration.ports.authority(row.actor_id);
        if (!a.bound)
          text = await prepareBinding(
            "群組設定請回原群組 @Bot 啟用，私聊不提供群組內容。請先完成教會帳號綁定。",
          );
        else if (!a.allowed)
          text = "私聊僅供目前網站全域管理員管理；請回群組使用群組服務。";
        else {
          const admin = await this.registration.admin(row.actor_id);
          const management = this.ports.management;
          if (!management) throw Error("management_unavailable");
          const action = row.kind === "management" ? payload.action : "page";
          if (action === "confirm") {
            await management.confirm(
              admin.actorUserId,
              payload.id!,
              payload.value!,
              row,
            );
            text = "管理操作已完成。";
          } else if (action === "pause" || action === "delete") {
            const p = await management.preview(
              admin.actorUserId,
              payload.id!,
              action,
              Number(payload.value),
              undefined,
              row,
            );
            text = p.text;
            actions = [
              { label: "確認執行", data: `manage:confirm:${p.id}:${p.token}` },
            ];
          } else if (action === "select") {
            const g = await management.group(admin.actorUserId, payload.id!);
            text = `${g.display_name}：${this.groupState(g.state, g.bookingOnly)}。${g.bookingOnly ? "群組預約恢復請回原群組 @Bot 設定。" : "恢復、目的地或分享變更請回原群組 @Bot 設定。"}\n管理頁：${this.ports.adminOrigin}/line-harness`;
            if (!["deleting", "deleted"].includes(g.state))
              actions = [
                {
                  label: "預覽暫停",
                  data: `manage:pause:${g.id}:${g.revision}`,
                },
                {
                  label: "預覽刪除",
                  data: `manage:delete:${g.id}:${g.revision}`,
                },
              ];
          } else {
            const groups = await management.groups(
              admin.actorUserId,
              row.kind === "management" ? payload.id : "",
              5,
            );
            text =
              "群組管理（僅狀態，不提供內容或下載）：\n" +
              (groups
                .map(
                  (g) =>
                    `${g.display_name}：${this.groupState(g.state, g.bookingOnly)}，有效資料 ${g.source_count}，保存失敗 ${g.failed_count}`,
                )
                .join("\n") || "尚無群組；請回目標群組 @Bot 啟用。");
            actions = groups.map((g, i) => ({
              label: `${i + 1}. ${g.display_name}`.slice(0, 20),
              data: `manage:select:${g.id}`,
            }));
            if (groups.length === 5)
              actions.push({
                label: "下一頁",
                data: `manage:page:${groups.at(-1)!.id}`,
              });
          }
        }
      }
      if (text && row.delivery_id) {
        await this.deliveries.prepare(row.delivery_id, text, actions, {
          publicTurn,
          quoteToken: payload.quoteToken,
        });
        await beforeReply?.();
        const outcome = await this.deliveries.deliver(row.delivery_id, send);
        if (outcome === "delivered" && promptIds) {
          // Receipt correlation is optional. Failure can only disable quoting,
          // never turn a successful LINE send into another reply.
          await rememberPrompt(this.store, row.id, promptIds).catch(
            () => undefined,
          );
        }
      } else if (row.delivery_id)
        await this.store.pool.query(
          "UPDATE deliveries SET state='cancelled',token_ciphertext=NULL,body=NULL,actions=NULL,turn_ciphertext=NULL,quote_token_ciphertext=NULL WHERE id=$1 AND state='pending'",
          [row.delivery_id],
        );
    } catch {
      state = "failed";
      replyKind = mayReply ? "error" : "silent";
      if (row.delivery_id)
        await this.store.pool.query(
          "UPDATE deliveries SET body=NULL,actions=NULL,turn_ciphertext=NULL,quote_token_ciphertext=NULL WHERE id=$1 AND state='pending'",
          [row.delivery_id],
        );
      if (row.delivery_id && !mayReply)
        await this.store.pool.query(
          "UPDATE deliveries SET state='cancelled',token_ciphertext=NULL WHERE id=$1 AND state='pending'",
          [row.delivery_id],
        );
      if (row.delivery_id && mayReply) {
        await this.deliveries.prepare(
          row.delivery_id,
          row.kind.startsWith("projector-")
            ? "無法確認投影機操作。請重新查詢設備狀態與本人的群組授權，勿直接重送。"
            : row.kind.startsWith("booking-")
              ? bookingFailure
              : row.kind === "preview" || row.kind === "confirm"
                ? "無法完成群組設定。請由發起設定的管理員先查看後台狀態，若仍待確認，請回原群組 @小哈 設定。"
                : [
                      "search",
                      "search-get",
                      "search-list",
                      "conversation-reset",
                      "source-preview",
                      "source-confirm",
                    ].includes(row.kind)
                  ? "目前無法完成。請確認仍為原群組成員，或稍後重新查詢；資料異動請重新預覽。"
                  : "目前無法完成。請確認登入、綁定與管理員資格，再回原群組重新預覽。",
        );
        await this.deliveries.deliver(row.delivery_id, this.ports.send);
      }
    }
    await this.store.pool.query(
      "UPDATE interactions SET state=$3,payload_ciphertext=NULL,lease_until=NULL,reply_kind=$4,finished_at=$5 WHERE id=$1 AND fence=$2 AND state='running'",
      [row.id, row.fence, state, replyKind, this.store.now()],
    );
    return true;
  }
}
