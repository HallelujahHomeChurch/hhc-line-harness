import { z } from "zod";
import { isAssetId } from "./asset-id.ts";
import { createHash, randomBytes } from "node:crypto";
import type { PoolClient } from "pg";
import type { Store, InteractionFence } from "../persistence/store.ts";
import { Deliveries } from "../reply/deliveries.ts";
export interface AdminAuthority {
  allowed: boolean;
  bound: boolean;
  actorUserId?: string;
  lineUserId?: string;
  bindingGeneration?: number;
  adminAuthorizationRevision?: number;
}
export class CollectionUnavailableError extends Error {
  constructor() {
    super("management_changed");
    this.name = "CollectionUnavailableError";
  }
}
export interface CollectionApproval {
  name?: string;
  id: string;
  aclRevision: number;
  bindingGeneration: number;
  audience: string[];
  readers?: { id: string; type: "user" | "role"; subjectId: string }[];
}
export interface ReaderSubject {
  id: string;
  type: "user" | "role";
  label: string;
}
export interface RegistrationPorts {
  subject?: (
    actor: string,
    type: "user" | "role",
    id: string,
  ) => Promise<ReaderSubject>;
  addReader?: (
    collection: string,
    subject: ReaderSubject,
    expected: number,
    operation: string,
    actor: string,
  ) => Promise<void>;
  addReaders?: (
    collection: string,
    userIds: string[],
    expected: number,
    bindingGeneration: number,
    operation: string,
    actor: string,
  ) => Promise<void>;
  groupName?: (groupId: string) => Promise<string>;
  authority: (lineId: string) => Promise<AdminAuthority>;
  member: (
    groupId: string,
    lineId: string,
    retryTransient?: boolean,
  ) => Promise<boolean>;
  collection: (collectionId: string) => Promise<CollectionApproval>;
  send: (token: string, text: string) => Promise<void>;
}
interface Intent {
  group_name?: string;
  id: string;
  group_id: string;
  booking_only: boolean;
  line_group_id: string;
  line_actor_id: string;
  account_actor_id: string | null;
  account_binding_generation: string | null;
  admin_authorization_revision: string | null;
  runtime_generation: string;
  group_revision: string;
  revision: string;
  sharing_enabled: boolean;
  collection_id: string | null;
  acl_revision: string | null;
  binding_generation: string | null;
  audience: string[] | null;
  add_reader: ReaderSubject | ReaderSubject[] | null;
  state: string;
  expires_at: Date;
  confirmation_hash: string | null;
  confirmation_expires_at: Date | null;
  delivery_id: string | null;
}
const digest = (token: string) =>
  createHash("sha256").update(token).digest("hex");
const positive = (value: unknown) =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;
const uuid = (value: string) =>
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
    value,
  );
export const maxUserReaders = 5;
export const readerIds = z
  .array(z.string().refine(uuid))
  .min(2)
  .max(maxUserReaders)
  .refine((ids) => new Set(ids).size === ids.length);
const reader = z.strictObject({
  type: z.enum(["user", "role"]),
  id: z.string().refine(uuid),
});
const user = reader.extend({ type: z.literal("user") });
const label = z
  .string()
  .min(1)
  .max(200)
  .regex(/^[^\x00-\x1f]+$/);
const persistedReaders = z.union([
  reader.extend({ label }),
  z.array(user.extend({ label })).refine(validBatch),
]);
function validBatch(users: { id: string }[]) {
  return readerIds.safeParse(users.map((r) => r.id)).success;
}
const setupOptions = z
  .strictObject({
    sharing: z.boolean(),
    collectionId: z.string().optional(),
    addReader: reader.optional(),
    addReaders: z.array(user).refine(validBatch).optional(),
    maxUserReaders: z.literal(maxUserReaders).optional(),
  })
  .refine(
    (c) =>
      !(c.addReader && c.addReaders) &&
      (c.sharing || !(c.addReader || c.addReaders)),
  );
export const setupRequest = setupOptions.safeExtend({
  expectedRevision: z.number().int().positive(),
});
export type SetupRequest = z.infer<typeof setupRequest>;
function additions(intent: Intent) {
  const r = intent.add_reader;
  return Array.isArray(r) ? r : r ? [r] : [];
}
function conflict(): never {
  throw new Error("setup_expired_or_changed");
}
const reservationIsUnused = `NOT EXISTS(SELECT 1 FROM groups g WHERE g.id=r.group_id AND g.collection_id=r.collection_id)
      AND NOT EXISTS(SELECT 1 FROM setup_intents i JOIN groups g ON g.id=i.group_id CROSS JOIN runtime_state rt WHERE i.group_id=r.group_id AND i.collection_id=r.collection_id AND
        (i.state IN ('announcing','unknown','active') OR i.expires_at>$2 AND i.group_revision=g.revision AND i.runtime_generation=rt.generation))
      AND NOT EXISTS(SELECT 1 FROM publications p WHERE p.collection_id=r.collection_id AND p.removed_at IS NULL)
      AND NOT EXISTS(SELECT 1 FROM sources s WHERE s.group_id=r.group_id AND s.publication_collection_id=r.collection_id)`;

export class Registration {
  readonly store: Store;
  readonly ports: RegistrationPorts;
  readonly deliveries: Deliveries;
  constructor(store: Store, ports: RegistrationPorts) {
    this.store = store;
    this.ports = ports;
    this.deliveries = new Deliveries(store);
  }
  async begin(
    groupId: string,
    lineId: string,
    fence?: InteractionFence,
    expectedGroupRevision?: string,
  ): Promise<string> {
    if (!/^C[0-9a-f]{32}$/.test(groupId) || !/^U[0-9a-f]{32}$/.test(lineId))
      conflict();
    const displayName = this.ports.groupName
      ? await this.ports.groupName(groupId)
      : "LINE 群組";
    if (
      !displayName ||
      displayName.length > 200 ||
      /[\x00-\x1f]/.test(displayName)
    )
      conflict();
    const previous = (
      await this.store.pool.query(
        "SELECT state,revision FROM groups WHERE channel_id=$1 AND line_group_id=$2",
        [this.store.channelId, groupId],
      )
    ).rows[0];
    const authority = previous ? await this.ports.authority(lineId) : undefined;
    if (previous?.state === "deleted") {
      await this.admin(lineId);
      if (!(await this.ports.member(groupId, lineId))) conflict();
    }
    return this.store.transaction(async (c) => {
      const runtime = (await c.query("SELECT * FROM runtime_state FOR SHARE"))
        .rows[0];
      if (runtime?.mode !== "open") conflict();
      await c.query(
        "INSERT INTO groups(channel_id,line_group_id) VALUES($1,$2) ON CONFLICT DO NOTHING",
        [this.store.channelId, groupId],
      );
      let group = (
        await c.query(
          "SELECT * FROM groups WHERE channel_id=$1 AND line_group_id=$2 FOR UPDATE",
          [this.store.channelId, groupId],
        )
      ).rows[0];
      await this.store.requireInteraction(c, fence);
      if (
        expectedGroupRevision !== undefined &&
        group.revision !== expectedGroupRevision
      )
        conflict();
      await c.query("UPDATE groups SET display_name=$2 WHERE id=$1", [
        group.id,
        displayName,
      ]);
      if (group.state === "deleting") conflict();
      if (group.state === "deleted") {
        if (
          previous?.state !== "deleted" ||
          previous.revision !== group.revision
        )
          conflict();
        await c.query("DELETE FROM collection_reservations WHERE group_id=$1", [
          group.id,
        ]);
        group = (
          await c.query(
            "UPDATE groups SET state='pending',revision=revision+1,active_from=NULL,sharing_enabled=false,collection_id=NULL,acl_revision=NULL,binding_generation=NULL WHERE id=$1 RETURNING *",
            [group.id],
          )
        ).rows[0];
      }
      // Returning from Admin must reopen this actor's saved choices, never another actor's.
      const existing = (
        await c.query(
          "SELECT id FROM setup_intents WHERE group_id=$1 AND line_actor_id=$2 AND (state='bootstrap' OR (state IN ('draft','preview') AND account_actor_id=$6 AND account_binding_generation=$7 AND admin_authorization_revision=$8)) AND expires_at>$3 AND group_revision=$4 AND runtime_generation=$5 ORDER BY expires_at DESC LIMIT 1",
          [
            group.id,
            lineId,
            this.store.now(),
            group.revision,
            runtime.generation,
            authority?.allowed && authority.bound
              ? authority.actorUserId
              : null,
            authority?.bindingGeneration ?? null,
            authority?.adminAuthorizationRevision ?? null,
          ],
        )
      ).rows[0];
      if (existing) return existing.id;
      return (
        await c.query(
          "INSERT INTO setup_intents(group_id,line_actor_id,runtime_generation,group_revision,expires_at) VALUES($1,$2,$3,$4,$5) RETURNING id",
          [
            group.id,
            lineId,
            runtime.generation,
            group.revision,
            new Date(this.store.now().getTime() + 30 * 60_000),
          ],
        )
      ).rows[0].id;
    });
  }
  async read(id: string, lineId: string): Promise<Intent> {
    if (!uuid(id)) conflict();
    const row = (
      await this.store.pool.query<Intent>(
        "SELECT i.*,g.line_group_id,g.booking_only,g.display_name AS group_name FROM setup_intents i JOIN groups g ON g.id=i.group_id WHERE i.id=$1 AND g.channel_id=$2",
        [id, this.store.channelId],
      )
    ).rows[0];
    if (
      !row ||
      row.line_actor_id !== lineId ||
      (row.add_reader !== null &&
        (!row.sharing_enabled ||
          row.booking_only ||
          !persistedReaders.safeParse(row.add_reader).success)) ||
      row.expires_at <= this.store.now()
    )
      conflict();
    return row;
  }
  async admin(lineId: string): Promise<Required<AdminAuthority>> {
    const a = await this.ports.authority(lineId);
    if (
      !a.allowed ||
      !a.bound ||
      !a.actorUserId ||
      !uuid(a.actorUserId) ||
      !positive(a.bindingGeneration) ||
      !positive(a.adminAuthorizationRevision)
    )
      throw new Error("admin_binding_required");
    return a as Required<AdminAuthority>;
  }
  async current(intent: Intent, lineId: string, groupId?: string) {
    const a = await this.admin(lineId);
    if (
      a.actorUserId !== intent.account_actor_id ||
      String(a.bindingGeneration) !== intent.account_binding_generation ||
      String(a.adminAuthorizationRevision) !==
        intent.admin_authorization_revision
    )
      conflict();
    if (
      groupId !== undefined &&
      (groupId !== intent.line_group_id ||
        !(await this.ports.member(groupId, lineId)))
    )
      conflict();
    if (intent.booking_only && (intent.sharing_enabled || intent.add_reader))
      conflict();
    await Promise.all(
      additions(intent).map(async (reader) => {
        if (!this.ports.subject) conflict();
        const subject = await this.ports.subject(
          a.actorUserId,
          reader.type,
          reader.id,
        );
        if (
          subject.id !== reader.id ||
          subject.type !== reader.type ||
          subject.label !== reader.label
        )
          conflict();
      }),
    );
    if (intent.sharing_enabled) {
      const collection = await this.approval(intent.collection_id!);
      if (
        String(collection.aclRevision) !== intent.acl_revision ||
        String(collection.bindingGeneration) !== intent.binding_generation ||
        JSON.stringify(collection.audience) !== JSON.stringify(intent.audience)
      )
        conflict();
    }
  }
  async approval(id: string): Promise<CollectionApproval> {
    if (!isAssetId(id)) conflict();
    const a = await this.ports.collection(id);
    if (
      a.id !== id ||
      !positive(a.aclRevision) ||
      !positive(a.bindingGeneration) ||
      !Array.isArray(a.audience) ||
      a.audience.length > 128 ||
      a.audience.some(
        (s) => typeof s !== "string" || s.length > 256 || /[\x00-\x1f]/.test(s),
      )
    )
      conflict();
    return { ...a, audience: [...a.audience].sort() };
  }
  async locked(
    c: PoolClient,
    original: Intent,
    fence?: InteractionFence,
  ): Promise<Intent> {
    const runtime = (await c.query("SELECT * FROM runtime_state FOR SHARE"))
      .rows[0];
    const group = (
      await c.query("SELECT * FROM groups WHERE id=$1 FOR UPDATE", [
        original.group_id,
      ])
    ).rows[0];
    await this.store.requireInteraction(c, fence);
    const row = (
      await c.query<Intent>(
        "SELECT * FROM setup_intents WHERE id=$1 FOR UPDATE",
        [original.id],
      )
    ).rows[0];
    if (
      !row ||
      row.revision !== original.revision ||
      row.state !== original.state ||
      row.expires_at <= this.store.now() ||
      runtime?.mode !== "open" ||
      runtime.generation !== row.runtime_generation ||
      group?.revision !== row.group_revision ||
      group.booking_only !== original.booking_only ||
      (group.booking_only &&
        (row.sharing_enabled ||
          row.add_reader ||
          (row.collection_id && row.collection_id !== group.collection_id))) ||
      ["deleting", "deleted"].includes(group.state)
    )
      conflict();
    return row;
  }
  async reservedByOtherGroups(groupId: string, ids: string[]) {
    const result = await this.store.pool.query<{ collection_id: string }>(
      `SELECT r.collection_id FROM collection_reservations r
       WHERE r.collection_id=ANY($1::text[]) AND r.group_id<>$3 AND NOT (${reservationIsUnused})`,
      [ids, this.store.now(), groupId],
    );
    return new Set(result.rows.map((row) => row.collection_id));
  }
  async reservationLock(c: PoolClient, collectionId: string) {
    // Serialize reclamation with draft changes and the start of external effects.
    await c.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
      collectionId,
    ]);
    await c.query(
      `DELETE FROM collection_reservations r WHERE r.collection_id=$1
      AND ${reservationIsUnused}`,
      [collectionId, this.store.now()],
    );
  }
  async configure(
    id: string,
    lineId: string,
    config: Omit<SetupRequest, "expectedRevision">,
    websiteActorId?: string,
    expectedRevision?: number,
  ): Promise<void> {
    const intent = await this.read(id, lineId);
    if (
      expectedRevision !== undefined &&
      String(expectedRevision) !== intent.revision
    )
      conflict();
    if (
      !["bootstrap", "draft", "preview"].includes(intent.state) ||
      !setupOptions.safeParse(config).success ||
      (Array.isArray(intent.add_reader) &&
        !config.addReaders &&
        config.maxUserReaders !== maxUserReaders) ||
      (intent.booking_only && (config.sharing || config.collectionId)) ||
      config.sharing !== Boolean(config.collectionId)
    )
      conflict();
    const a = await this.admin(lineId);
    if (websiteActorId !== undefined && websiteActorId !== a.actorUserId)
      conflict();
    const collection = config.sharing
      ? await this.approval(config.collectionId!)
      : undefined;
    const requested =
      config.addReaders ?? (config.addReader ? [config.addReader] : []);
    let reader: Intent["add_reader"] = null;
    if (requested.length) {
      const subject = this.ports.subject;
      if (
        !subject ||
        !collection ||
        !(config.addReaders ? this.ports.addReaders : this.ports.addReader) ||
        collection.audience.length + requested.length > 128 ||
        requested.some((r) => collection.audience.includes(`${r.type}:${r.id}`))
      )
        conflict();
      const resolved = await Promise.all(
        requested.map(async (r) => {
          const result = await subject(a.actorUserId, r.type, r.id);
          if (
            result.id !== r.id ||
            result.type !== r.type ||
            !label.safeParse(result.label).success
          )
            conflict();
          return { ...r, label: result.label };
        }),
      );
      reader = config.addReaders ? resolved : resolved[0]!;
    }
    await this.notice(
      {
        ...intent,
        account_actor_id: a.actorUserId,
        sharing_enabled: config.sharing,
        collection_id: collection?.id ?? null,
        audience: collection?.audience ?? [],
        add_reader: reader,
      },
      collection,
    );
    await this.store.transaction(async (c) => {
      await this.locked(c, intent);
      const group = (
        await c.query(
          "SELECT collection_id,acl_revision,binding_generation FROM groups WHERE id=$1",
          [intent.group_id],
        )
      ).rows[0];
      if (collection) {
        await this.reservationLock(c, collection.id);
        const reserved = await c.query(
          `INSERT INTO collection_reservations(collection_id,group_id,binding_generation,reserved_at) VALUES($1,$2,$3,$4)
      ON CONFLICT(collection_id) DO UPDATE SET reserved_at=collection_reservations.reserved_at
      WHERE collection_reservations.group_id=EXCLUDED.group_id AND collection_reservations.binding_generation=EXCLUDED.binding_generation RETURNING collection_id`,
          [
            collection.id,
            intent.group_id,
            collection.bindingGeneration,
            this.store.now(),
          ],
        );
        if (!reserved.rowCount) conflict();
      }
      await c.query(
        `UPDATE setup_intents SET account_actor_id=$2,account_binding_generation=$3,admin_authorization_revision=$4,
     sharing_enabled=$5,collection_id=$6,acl_revision=$7,binding_generation=$8,audience=$9,add_reader=$10,state='draft',revision=revision+1,confirmation_hash=NULL,confirmation_expires_at=NULL WHERE id=$1`,
        [
          id,
          a.actorUserId,
          a.bindingGeneration,
          a.adminAuthorizationRevision,
          config.sharing,
          collection?.id ?? group.collection_id,
          collection?.aclRevision ?? group.acl_revision,
          collection?.bindingGeneration ?? group.binding_generation,
          collection ? JSON.stringify(collection.audience) : null,
          reader ? JSON.stringify(reader) : null,
        ],
      );
      await c.query(
        "INSERT INTO audit_outbox(action,actor_user_id,target_id,target_revision,occurred_at) VALUES('line.group.configure',$1,$2,$3,$4)",
        [
          a.actorUserId,
          intent.group_id,
          intent.group_revision,
          this.store.now(),
        ],
      );
    });
  }
  async audienceLabels(actor: string | null, audience: string[]) {
    return Promise.all(
      audience.map(async (entry) => {
        const [type, id] = entry.split(":");
        if (
          !actor ||
          !this.ports.subject ||
          !["user", "role"].includes(type!) ||
          !uuid(id ?? "")
        )
          return entry;
        try {
          const subject = await this.ports.subject(
            actor,
            type as "user" | "role",
            id!,
          );
          return `${type === "role" ? "角色" : "使用者"}：${subject.label}`;
        } catch {
          return entry;
        }
      }),
    );
  }
  async notice(intent: Intent, approved?: CollectionApproval) {
    if (intent.booking_only)
      return "群組預約服務確認\n本群可查詢資源空檔、送出本人預約及查詢本人預約狀態。成員明確呼叫時，系統可透過模型理解本次預約問題。一般聊天與附件不收錄，資源審核由有權限的同工在 Admin Console 處理。";

    const audience = await this.audienceLabels(
      intent.account_actor_id,
      intent.audience ?? [],
    );
    const folder =
      intent.sharing_enabled && intent.collection_id
        ? (approved ?? (await this.approval(intent.collection_id)))
        : null;
    const added = additions(intent).map(
      (r) => `${r.type === "role" ? "角色" : "使用者"}：${r.label}`,
    );
    const names = [...audience, ...added];
    const duplicate =
      added.length && new Set(names).size < names.length
        ? "有同名讀者，請先回後台核對帳號。"
        : "";
    const sharing = folder
      ? `資料夾：${folder.name ?? folder.id}。
• Presenter 讀者：${audience.join("、") || "尚無讀者"}。${added.length ? `新增讀者：${added.join("、")}。${duplicate}` : ""}權限隨角色異動。新讀者也能看分享中的舊檔。
• 更換資料夾會停止原分享，不搬檔。重啟或切回可能恢復分享未到期且未撤銷的舊檔。`
      : "只收錄，不分享至 Presenter。生效後停止本群原有分享。";
    const text = `確認「${intent.group_name ?? "本群組"}」
${sharing}
• 全員新訊息及附件保存90天，現有及未來成員可查詢。
• 附件不掃描病毒、不轉檔、不辨識圖片影音，只讀PDF內嵌文字與試算表值。查詢可能由OpenAI／Azure處理。
• 成員可預覽確認刪除本人資料。管理員可暫停、恢復或刪除群組資料。暫停即停收停讀，期限照算，恢復不回補。不推播，離線副本無法即時收回。`;

    // Never truncate readers or disclosures to make room for navigation help.
    if (text.length > 4500) throw Error("audience_too_large");
    const help =
      "\n• 讀者登入 Presenter，在「多媒體 → 文件 → 首頁」選「＋ → LINE 群組資料夾」，選取後按「加入並同步」。";
    return folder && text.length + help.length <= 4500 ? text + help : text;
  }
  async preview(
    id: string,
    lineId: string,
    groupId: string,
    fence?: InteractionFence,
  ): Promise<{ token: string; text: string }> {
    const intent = await this.read(id, lineId);
    if (!["draft", "preview"].includes(intent.state)) conflict();
    await this.current(intent, lineId, groupId);
    const token = randomBytes(32).toString("base64url");
    await this.store.transaction(async (c) => {
      await this.locked(c, intent, fence);
      await c.query(
        "UPDATE setup_intents SET state='preview',revision=revision+1,confirmation_hash=$2,confirmation_expires_at=$3 WHERE id=$1",
        [
          id,
          digest(token),
          new Date(
            Math.min(
              intent.expires_at.getTime(),
              this.store.now().getTime() + 5 * 60_000,
            ),
          ),
        ],
      );
    });
    return { token, text: await this.notice(intent) };
  }
  async confirm(
    id: string,
    token: string,
    lineId: string,
    groupId: string,
    deliveryId: string,
    fence?: InteractionFence,
  ): Promise<void> {
    const intent = await this.read(id, lineId);
    if (
      intent.state !== "preview" ||
      !/^[A-Za-z0-9_-]{43}$/.test(token) ||
      intent.confirmation_hash !== digest(token) ||
      !intent.confirmation_expires_at ||
      intent.confirmation_expires_at <= this.store.now()
    )
      conflict();
    await this.current(intent, lineId, groupId);
    const notice = await this.notice(intent);
    await this.store.transaction(async (c) => {
      await this.locked(c, intent, fence);
      if (intent.sharing_enabled) {
        await this.reservationLock(c, intent.collection_id!);
        const reservation = await c.query(
          "SELECT 1 FROM collection_reservations WHERE collection_id=$1 AND group_id=$2 AND binding_generation=$3",
          [intent.collection_id, intent.group_id, intent.binding_generation],
        );
        if (!reservation.rowCount) conflict();
      }
      const d = (
        await c.query("SELECT * FROM deliveries WHERE id=$1 FOR UPDATE", [
          deliveryId,
        ])
      ).rows[0];
      if (
        !d ||
        d.channel_id !== this.store.channelId ||
        d.actor_id !== lineId ||
        d.scope_id !== groupId ||
        d.state !== "pending" ||
        d.body !== null ||
        d.expires_at <= this.store.now() ||
        d.runtime_generation !== intent.runtime_generation
      )
        conflict();
      await c.query(
        "UPDATE deliveries SET group_id=$2,group_revision=$3,body=$4 WHERE id=$1",
        [
          deliveryId,
          intent.group_id,
          intent.group_revision,
          notice +
            (intent.booking_only
              ? " 群組預約將依已設定的資源開放。"
              : " 公告送達並完成授權後，設定才會生效。"),
        ],
      );
      await c.query(
        "UPDATE jobs SET state='held',fence=fence+1,lease_until=NULL,attempts=GREATEST(0,attempts-CASE WHEN jobs.state='leased' THEN 1 ELSE 0 END) FROM sources s WHERE jobs.source_id=s.id AND s.group_id=$1 AND jobs.kind='publish' AND jobs.state IN ('queued','retry_wait','leased')",
        [intent.group_id],
      );
      await c.query(
        "UPDATE setup_intents SET state='announcing',revision=revision+1,confirmation_hash=NULL,delivery_id=$2 WHERE id=$1",
        [id, deliveryId],
      );
    });
    const result = await this.deliveries.deliver(deliveryId, this.ports.send);
    if (result !== "delivered") {
      await this.store.pool.query(
        "UPDATE setup_intents SET state='unknown',revision=revision+1 WHERE id=$1 AND state='announcing'",
        [id],
      );
      throw new Error("announcement_unconfirmed");
    }
    const pending = await this.read(id, lineId);
    await this.current(pending, lineId, groupId);
    let approved = pending;
    if (pending.add_reader) {
      // An announcement may have been in flight when the group was paused.
      await this.store.transaction(async (c) => {
        const row = await this.locked(c, pending, fence);
        if (row.state !== "announcing" || row.delivery_id !== deliveryId)
          conflict();
      });
      // The announced intent is the durable mutation key; an unknown result never replays Reply.
      const operation = digest(`${pending.id}:${pending.revision}:acl`);
      const readers = additions(pending);
      if (Array.isArray(pending.add_reader)) {
        if (!this.ports.addReaders) conflict();
        await this.ports.addReaders(
          pending.collection_id!,
          readers.map((r) => r.id),
          Number(pending.acl_revision),
          Number(pending.binding_generation),
          operation,
          pending.account_actor_id!,
        );
      } else {
        if (!this.ports.addReader) conflict();
        await this.ports.addReader(
          pending.collection_id!,
          pending.add_reader,
          Number(pending.acl_revision),
          operation,
          pending.account_actor_id!,
        );
      }
      const collection = await this.approval(pending.collection_id!);
      const audience = [
        ...pending.audience!,
        ...readers.map((r) => `${r.type}:${r.id}`),
      ].sort();
      if (
        collection.aclRevision !==
          Number(pending.acl_revision) + readers.length ||
        String(collection.bindingGeneration) !== pending.binding_generation ||
        JSON.stringify(collection.audience) !== JSON.stringify(audience)
      )
        conflict();
      approved = {
        ...pending,
        acl_revision: String(collection.aclRevision),
        audience,
      };
      await this.current(approved, lineId, groupId);
    }
    await this.store.transaction(async (c) => {
      await this.locked(c, pending, fence);
      if (pending.state !== "announcing") conflict();
      await c.query(
        `UPDATE groups SET active_from=CASE WHEN state='active' THEN active_from ELSE $2 END,state='active',revision=revision+1,sharing_enabled=$3,collection_id=$4,acl_revision=$5,binding_generation=$6 WHERE id=$1`,
        [
          pending.group_id,
          this.store.now(),
          pending.sharing_enabled,
          pending.collection_id,
          approved.acl_revision,
          pending.binding_generation,
        ],
      );
      if (pending.sharing_enabled) {
        await c.query(
          "UPDATE publications SET acl_revision=$3 WHERE source_id IN (SELECT id FROM sources WHERE group_id=$1 AND expires_at>$4 AND state NOT IN ('revoked','expired')) AND collection_id=$2 AND binding_generation=$5 AND state<>'revoked'",
          [
            pending.group_id,
            pending.collection_id,
            approved.acl_revision,
            this.store.now(),
            pending.binding_generation,
          ],
        );
        await c.query(
          "UPDATE sources SET publication_acl_revision=$3 WHERE group_id=$1 AND publication_collection_id=$2 AND publication_binding_generation=$4 AND expires_at>$5 AND state NOT IN ('revoked','expired')",
          [
            pending.group_id,
            pending.collection_id,
            approved.acl_revision,
            pending.binding_generation,
            this.store.now(),
          ],
        );
      }
      await c.query(
        "UPDATE jobs SET state='queued',available_at=$2,lease_until=NULL FROM sources s WHERE jobs.source_id=s.id AND s.group_id=$1 AND jobs.state='held' AND s.expires_at>$2 AND s.state NOT IN ('revoked','expired')",
        [pending.group_id, this.store.now()],
      );
      await c.query(
        "INSERT INTO job_wakes(job_id,created_at) SELECT j.id,$2 FROM jobs j JOIN sources s ON s.id=j.source_id WHERE s.group_id=$1 AND j.state='queued' ON CONFLICT(job_id) DO UPDATE SET delivered_at=NULL",
        [pending.group_id, this.store.now()],
      );
      await c.query(
        "UPDATE setup_intents SET state='active',revision=revision+1,acl_revision=$2,audience=$3 WHERE id=$1",
        [
          id,
          approved.acl_revision,
          approved.audience ? JSON.stringify(approved.audience) : null,
        ],
      );
      await c.query(
        "INSERT INTO audit_outbox(action,actor_user_id,target_id,target_revision,occurred_at) VALUES('line.group.activate',$1,$2,$3,$4)",
        [
          pending.account_actor_id,
          pending.group_id,
          String(BigInt(pending.group_revision) + 1n),
          this.store.now(),
        ],
      );
    });
  }
}
