import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { Store, InteractionFence } from "../persistence/store.ts";
import {
  projectorOperation,
  projectorTarget,
  validateProjectorArguments,
  type ProjectorArguments,
  type ProjectorClient,
  type ProjectorTarget,
  type ProjectorResult,
} from "../providers/projector.ts";
const lineUser = z.string().regex(/^U[0-9a-f]{32}$/);
const revision = z.string().regex(/^(0|[1-9][0-9]{0,18})$/);
const configuration = z.union([
  z.object({ revision, enabled: z.boolean() }).strict(),
  z.object({ revision, actor: lineUser, allowed: z.boolean() }).strict(),
]);
const commandSchema = z
  .object({
    tool: projectorOperation,
    targets: z.array(projectorTarget).min(1).max(2),
    input: z.string().optional(),
    mute: z.enum(["on", "off"]).optional(),
  })
  .strict();
export type ProjectorCommand = z.infer<typeof commandSchema>;

// An explicit, bounded device request is handled separately from group chat.
// Quoted text, inferred recipients and instructions appearing in past turns are not authority.
export function projectorCommand(
  message: string,
  mentionsBot: boolean,
): ProjectorCommand | undefined {
  if (message.length > 150) return;
  let text = message.trim();
  if (/^小哈[，,:：\s]*/u.test(text))
    text = text.replace(/^小哈[，,:：\s]*/u, "");
  else if (mentionsBot) text = text.replace(/^@\S+\s*/u, "");
  else return;
  text = text
    .replace(/^(?:(?:請幫我|幫我|幫忙|請)\s*)?(?:把|將)?\s*/u, "")
    .replace(/[。！!？?\s]+$/u, "");
  const target = "(左側?|中央|中間|中|兩台|兩部)投影機";
  const targets = (name: string): ProjectorTarget[] =>
    name.startsWith("左")
      ? ["left"]
      : name.startsWith("中")
        ? ["center"]
        : ["left", "center"];
  let match = new RegExp(
    `^(?:查詢|查一下|查看)${target}(?:的)?(?:電源)?狀態$`,
    "u",
  ).exec(text);
  if (match)
    return { tool: "projector_get_status", targets: targets(match[1]!) };
  match = new RegExp(`^${target}(?:現在)?(?:有開機嗎|開著嗎|狀態)$`, "u").exec(
    text,
  );
  if (match)
    return { tool: "projector_get_status", targets: targets(match[1]!) };
  match = new RegExp(`^(開啟|打開|開機|關閉|關掉|關機)${target}$`, "u").exec(
    text,
  );
  if (match)
    return {
      tool: match[1]!.startsWith("關")
        ? "projector_power_off"
        : "projector_power_on",
      targets: targets(match[2]!),
    };
  match = new RegExp(
    `^${target}(?:切換|切)(?:到|至|為)\\s*(HDMI1|HDMI2|Computer1|Computer2|Video|USB Display|USB|LAN|HDBaseT|Screen Mirroring1|Screen Mirroring2|[1-6][1-9A-Z])$`,
    "iu",
  ).exec(text);
  if (match) {
    const source = match[2]!.toUpperCase(),
      mapping: Record<string, string> = {
        HDMI1: "32",
        HDMI2: "33",
        COMPUTER1: "11",
        COMPUTER2: "12",
        USB: "41",
        LAN: "52",
        HDBASET: "56",
        VIDEO: "21",
        "USB DISPLAY": "53",
        "SCREEN MIRRORING1": "57",
        "SCREEN MIRRORING2": "58",
      };
    return {
      tool: "projector_set_input",
      targets: targets(match[1]!),
      input: mapping[source] ?? source,
    };
  }
  match = new RegExp(
    `^(解除|恢復|開啟|啟用)${target}(?:的)?\\s*(?:mute|影音遮蔽)$`,
    "iu",
  ).exec(text);
  if (match)
    return {
      tool: "projector_set_mute",
      targets: targets(match[2]!),
      mute: ["解除", "恢復"].includes(match[1]!) ? "off" : "on",
    };
  return;
}

function snapshot(result: ProjectorResult) {
  return [
    result.power,
    result.input ?? "",
    result.mute ?? "",
    (result.inputs ?? []).join(","),
  ].join("\n");
}

type LineProjectorResult =
  ProjectorResult | { target: ProjectorTarget; outcome: "not_executed" };
export function projectorResults(results: LineProjectorResult[]): string {
  const power: Record<ProjectorResult["power"], string> = {
    standby: "待機",
    on: "開機",
    cooling: "冷卻中",
    warming: "暖機中",
    unknown: "無法確認",
  };
  const mute: Record<string, string> = {
    "11": "畫面遮蔽",
    "21": "聲音靜音",
    "30": "影音正常",
    "31": "影音遮蔽",
  };
  const inputNames: Record<string, string> = {
    "11": "Computer1",
    "12": "Computer2",
    "21": "Video",
    "32": "HDMI1",
    "33": "HDMI2",
    "41": "USB",
    "52": "LAN",
    "53": "USB Display",
    "56": "HDBaseT",
    "57": "Screen Mirroring1",
    "58": "Screen Mirroring2",
  };
  return results
    .map((r) => {
      const label = `${r.target === "left" ? "左" : "中"}投影機：`;
      if (r.outcome === "not_executed") return label + "未執行";
      return (
        label +
        (r.outcome === "unknown" ? "結果未知，請先查詢狀態" : power[r.power]) +
        (r.input ? ` · 訊源 ${inputNames[r.input] ?? r.input}` : "") +
        (r.mute ? ` · ${mute[r.mute]}` : "") +
        (r.inputs?.length
          ? `\n可用訊源：${r.inputs.map((input) => inputNames[input] ?? input).join("、")}`
          : "")
      );
    })
    .join("\n");
}
export function projectorDescription(command: ProjectorCommand): string {
  const titles: Record<ProjectorCommand["tool"], string> = {
    projector_get_status: "查詢狀態",
    projector_power_on: "開機",
    projector_power_off: "關機",
    projector_set_input: `切換訊源 ${command.input ?? ""}`,
    projector_set_mute: command.mute === "on" ? "影音一起遮蔽" : "恢復影音",
  };
  return `${command.targets.map((target) => (target === "left" ? "左投影機" : "中投影機")).join("、")}：${titles[command.tool]}`;
}

interface GroupPolicy {
  group_id: string;
  line_group_id: string;
  group_revision: string;
  revision: string;
  enabled: boolean;
  generation: string;
  allowed: boolean;
}
interface Ports {
  member: (group: string, actor: string) => Promise<boolean>;
  authority: (actor: string) => Promise<string | null>;
  admin: (actor: string) => Promise<boolean>;
}
export class ProjectorAccess {
  readonly store: Store;
  readonly client: Pick<ProjectorClient, "status" | "execute">;
  readonly ports: Ports;
  constructor(
    store: Store,
    client: Pick<ProjectorClient, "status" | "execute">,
    ports: Ports,
  ) {
    this.store = store;
    this.client = client;
    this.ports = ports;
  }
  private async policyRow(group: string, actor: string): Promise<GroupPolicy> {
    lineUser.parse(actor);
    z.uuid().parse(group);
    if (this.store.bookingOnlyGroups.has(group))
      throw Error("projector_forbidden");
    const result = await this.store.pool.query<GroupPolicy>(
      `SELECT g.id AS group_id,g.line_group_id,g.revision AS group_revision,p.revision,p.enabled,r.generation,COALESCE(m.allowed,false) AS allowed FROM groups g JOIN projector_groups p ON p.group_id=g.id CROSS JOIN runtime_state r LEFT JOIN projector_members m ON m.group_id=g.id AND m.line_user_id=$2 WHERE g.id=$1 AND g.channel_id=$3 AND g.state='active' AND NOT g.booking_only AND r.mode='open' AND p.runtime_generation=r.generation AND p.activation_at=g.active_from`,
      [group, actor, this.store.channelId],
    );
    const p = result.rows[0];
    if (!p?.enabled) throw Error("projector_forbidden");
    return p;
  }
  private samePolicy(a: GroupPolicy, b: GroupPolicy) {
    return (
      a.group_revision === b.group_revision &&
      a.revision === b.revision &&
      a.generation === b.generation &&
      a.allowed === b.allowed
    );
  }
  private async policy(group: string, actor: string) {
    const p = await this.policyRow(group, actor);
    if (
      !(await this.ports.member(p.line_group_id, actor)) ||
      !this.samePolicy(p, await this.policyRow(group, actor))
    )
      throw Error("projector_forbidden");
    return p;
  }
  private async authorize(group: string, actor: string) {
    const p = await this.policy(group, actor);
    const authority = p.allowed ? "member" : await this.ports.authority(actor);
    if (!authority || !this.samePolicy(p, await this.policyRow(group, actor)))
      throw Error("projector_forbidden");
    return { ...p, authority };
  }
  async request(group: string, actor: string, label: string) {
    const p = await this.policy(group, actor);
    const name = z
      .string()
      .min(1)
      .max(80)
      .regex(/^[^\p{Cc}]+$/u)
      .parse(label);
    await this.store.transaction(async (c) => {
      const current = (
        await c.query(
          "SELECT enabled,revision FROM projector_groups WHERE group_id=$1 FOR UPDATE",
          [group],
        )
      ).rows[0];
      if (!current?.enabled || String(current.revision) !== p.revision)
        throw Error("projector_forbidden");
      const existing = (
        await c.query(
          "SELECT 1 FROM projector_members WHERE group_id=$1 AND line_user_id=$2",
          [group, actor],
        )
      ).rowCount;
      if (!existing) {
        const count = Number(
          (
            await c.query(
              "SELECT count(*) FROM projector_members WHERE group_id=$1",
              [group],
            )
          ).rows[0].count,
        );
        if (count >= 100) {
          const removed = await c.query(
            "DELETE FROM projector_members WHERE group_id=$1 AND line_user_id=(SELECT line_user_id FROM projector_members WHERE group_id=$1 AND NOT allowed ORDER BY requested_at LIMIT 1)",
            [group],
          );
          if (!removed.rowCount) throw Error("projector_capacity");
        }
      }
      await c.query(
        "INSERT INTO projector_members(group_id,line_user_id,label) VALUES($1,$2,$3) ON CONFLICT(group_id,line_user_id) DO UPDATE SET label=EXCLUDED.label,requested_at=now()",
        [group, actor, name],
      );
    });
  }
  async settings(admin: string, group: string) {
    if (!(await this.ports.admin(admin))) throw Error("projector_forbidden");
    z.uuid().parse(group);
    const row = (
      await this.store.pool.query(
        `SELECT COALESCE(p.enabled AND p.runtime_generation=r.generation AND p.activation_at=g.active_from,false) AS enabled,COALESCE(p.revision,0)::text AS revision FROM groups g CROSS JOIN runtime_state r LEFT JOIN projector_groups p ON g.id=p.group_id WHERE g.id=$1 AND g.channel_id=$2 AND g.state='active' AND NOT g.booking_only`,
        [group, this.store.channelId],
      )
    ).rows[0];
    if (!row) throw Error("projector_forbidden");
    const members = (
      await this.store.pool.query(
        "SELECT line_user_id AS actor,label,allowed FROM projector_members WHERE group_id=$1 ORDER BY allowed DESC,label,line_user_id LIMIT 100",
        [group],
      )
    ).rows;
    if (!row.enabled) for (const member of members) member.allowed = false;
    return {
      enabled: Boolean(row.enabled),
      revision: String(row.revision),
      members,
    };
  }
  async configure(admin: string, group: string, raw: unknown) {
    const parsed = configuration.safeParse(raw);
    if (!parsed.success) throw Error("invalid_management_request");
    const args = parsed.data;
    if (!(await this.ports.admin(admin))) throw Error("projector_forbidden");
    z.uuid().parse(group);
    return this.store.transaction(async (c) => {
      const runtime = (
        await c.query(
          "SELECT generation FROM runtime_state WHERE mode='open' FOR SHARE",
        )
      ).rows[0];
      if (!runtime) throw Error("projector_forbidden");
      const g = (
        await c.query(
          "SELECT id,line_group_id,active_from FROM groups WHERE id=$1 AND channel_id=$2 AND state='active' AND NOT booking_only FOR UPDATE",
          [group, this.store.channelId],
        )
      ).rows[0];
      if (!g) throw Error("projector_forbidden");
      const p = (
        await c.query(
          "SELECT p.revision,p.runtime_generation,p.activation_at=g.active_from AS same_activation FROM projector_groups p JOIN groups g ON g.id=p.group_id WHERE p.group_id=$1 FOR UPDATE OF p",
          [group],
        )
      ).rows[0];
      if (String(p?.revision ?? 0) !== args.revision)
        throw Error("projector_conflict");
      if (!(await this.ports.admin(admin))) throw Error("projector_forbidden");
      const stale =
        p &&
        (String(p.runtime_generation) !== String(runtime.generation) ||
          !p.same_activation);
      if ("enabled" in args) {
        if (stale)
          await c.query(
            "UPDATE projector_members SET allowed=false WHERE group_id=$1",
            [group],
          );
        await c.query(
          "INSERT INTO projector_groups(group_id,enabled,updated_by,runtime_generation,activation_at) SELECT id,$2,$3,$4,active_from FROM groups WHERE id=$1 ON CONFLICT(group_id) DO UPDATE SET enabled=EXCLUDED.enabled,revision=projector_groups.revision+1,updated_by=EXCLUDED.updated_by,runtime_generation=EXCLUDED.runtime_generation,activation_at=EXCLUDED.activation_at,updated_at=now()",
          [group, args.enabled, admin, runtime.generation],
        );
      } else {
        if (stale || !p) throw Error("projector_forbidden");
        if (
          args.allowed &&
          !(await this.ports.member(g.line_group_id, args.actor))
        )
          throw Error("projector_forbidden");
        if (!(await this.ports.admin(admin)))
          throw Error("projector_forbidden");
        const changed = await c.query(
          "UPDATE projector_members SET allowed=$3,updated_by=$4,updated_at=now() WHERE group_id=$1 AND line_user_id=$2",
          [group, args.actor, args.allowed, admin],
        );
        if (changed.rowCount !== 1) throw Error("projector_forbidden");
        await c.query(
          "UPDATE projector_groups SET revision=revision+1,updated_by=$2,updated_at=now() WHERE group_id=$1",
          [group, admin],
        );
      }
      return true;
    });
  }
  private async liveDeadline(
    group: string,
    actor: string,
    expires: Date,
    fence?: InteractionFence,
  ) {
    if (!fence) return expires;
    const row = (
      await this.store.pool.query(
        `SELECT least(i.lease_until,d.expires_at,$6::timestamptz) AS deadline FROM interactions i JOIN deliveries d ON d.id=i.delivery_id JOIN groups g ON g.id=d.group_id JOIN runtime_state r ON r.mode='open' AND r.generation=i.runtime_generation AND r.generation=d.runtime_generation WHERE i.id=$1 AND i.fence=$2 AND i.state='running' AND i.lease_until>$3 AND d.state='pending' AND d.expires_at>$3 AND d.token_ciphertext IS NOT NULL AND i.channel_id=$4 AND d.channel_id=$4 AND g.channel_id=$4 AND i.actor_id=$5 AND d.actor_id=$5 AND i.event_id=d.event_id AND i.scope_id=g.line_group_id AND d.scope_id=g.line_group_id AND g.id=$7 AND g.state='active' AND g.revision=d.group_revision AND g.active_from<=i.published_at`,
        [
          fence.id,
          fence.fence,
          this.store.now(),
          this.store.channelId,
          actor,
          expires,
          group,
        ],
      )
    ).rows[0];
    if (!row?.deadline || row.deadline <= this.store.now())
      throw Error("projector_expired");
    return new Date(row.deadline);
  }
  private command(raw: unknown) {
    const c = commandSchema.parse(raw);
    if (new Set(c.targets).size !== c.targets.length)
      throw Error("invalid_projector_arguments");
    for (const target of c.targets)
      validateProjectorArguments(c.tool, {
        target,
        ...(c.input ? { input: c.input } : {}),
        ...(c.mute ? { mute: c.mute } : {}),
      });
    return c;
  }
  async prepare(
    group: string,
    actor: string,
    raw: unknown,
    fence?: InteractionFence,
  ) {
    const command = this.command(raw),
      p = await this.authorize(group, actor);
    await this.liveDeadline(
      group,
      actor,
      new Date(this.store.now().getTime() + 120000),
      fence,
    );
    const results: ProjectorResult[] = [];
    for (const target of command.targets)
      results.push(await this.client.status(target));
    if (command.tool === "projector_get_status") return { results };
    const id = randomUUID(),
      now = this.store.now();
    await this.store.transaction(async (c) => {
      await this.store.requireInteraction(c, fence);
      await c.query(
        "DELETE FROM projector_confirmations WHERE (expires_at<$1 AND state='pending') OR expires_at<$1::timestamptz-interval '7 days'",
        [now],
      );
      await c.query(
        "INSERT INTO projector_confirmations(id,group_id,line_user_id,group_revision,policy_revision,runtime_generation,command,expires_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8)",
        [
          id,
          group,
          actor,
          p.group_revision,
          p.revision,
          p.generation,
          JSON.stringify({
            command,
            snapshots: results.map(snapshot),
            authority: p.authority,
          }),
          new Date(now.getTime() + 120000),
        ],
      );
    });
    return { id, results };
  }
  async confirm(
    group: string,
    actor: string,
    id: string,
    fence?: InteractionFence,
  ) {
    z.uuid().parse(id);
    const p = await this.authorize(group, actor);
    await this.liveDeadline(
      group,
      actor,
      new Date(this.store.now().getTime() + 120000),
      fence,
    );
    const row = await this.store.transaction(async (c) => {
      await this.store.requireInteraction(c, fence);
      const current = (
        await c.query(
          "SELECT revision,enabled FROM projector_groups WHERE group_id=$1 FOR UPDATE",
          [group],
        )
      ).rows[0];
      if (!current?.enabled || String(current.revision) !== p.revision)
        throw Error("projector_forbidden");
      return (
        await c.query(
          `UPDATE projector_confirmations SET state='claimed' WHERE id=$1 AND group_id=$2 AND line_user_id=$3 AND state='pending' AND expires_at>$4 AND group_revision=$5 AND policy_revision=$6 AND runtime_generation=$7 RETURNING command,expires_at`,
          [
            id,
            group,
            actor,
            this.store.now(),
            p.group_revision,
            p.revision,
            p.generation,
          ],
        )
      ).rows[0];
    });
    if (!row) throw Error("projector_forbidden");
    const stored = z
      .object({
        command: commandSchema,
        snapshots: z.array(z.string()).min(1).max(2),
        authority: z.string(),
      })
      .strict()
      .parse(row.command);
    if (stored.authority !== p.authority) throw Error("projector_forbidden");
    const command = this.command(stored.command);
    const actual: string[] = [];
    for (const target of command.targets)
      actual.push(snapshot(await this.client.status(target)));
    if (JSON.stringify(actual) !== JSON.stringify(stored.snapshots)) {
      await this.store.pool.query(
        "UPDATE projector_confirmations SET state='rejected',finished_at=$2 WHERE id=$1 AND state='claimed'",
        [id, this.store.now()],
      );
      throw Error("projector_state_changed");
    }
    if (command.tool === "projector_get_status")
      throw Error("projector_forbidden");
    const results: LineProjectorResult[] = [];
    let stopped = false;
    for (const [index, target] of command.targets.entries()) {
      if (stopped) {
        results.push({ target, outcome: "not_executed" });
        continue;
      }
      const guard = async () => {
        const latest = await this.authorize(group, actor);
        if (
          latest.revision !== p.revision ||
          latest.group_revision !== p.group_revision ||
          latest.generation !== p.generation ||
          latest.authority !== p.authority
        )
          throw Error("projector_forbidden");
        await this.liveDeadline(group, actor, new Date(row.expires_at), fence);
        if (!this.samePolicy(p, await this.policyRow(group, actor)))
          throw Error("projector_forbidden");
      };
      let deadline: Date;
      try {
        await guard();
        deadline = await this.liveDeadline(
          group,
          actor,
          new Date(row.expires_at),
          fence,
        );
      } catch {
        results.push({ target, outcome: "not_executed" });
        stopped = true;
        continue;
      }
      const args: ProjectorArguments = {
        target,
        ...(command.input ? { input: command.input } : {}),
        ...(command.mute ? { mute: command.mute } : {}),
      };
      try {
        results.push(
          await this.client.execute(
            command.tool,
            args,
            randomUUID(),
            stored.snapshots[index]!,
            deadline,
            guard,
          ),
        );
      } catch {
        results.push({
          target,
          power: "unknown",
          outcome: "unknown",
          observed_at: this.store.now().toISOString(),
        });
        stopped = true;
      }
    }
    await this.store.pool.query(
      "UPDATE projector_confirmations SET state='finished',result=$2,finished_at=$3 WHERE id=$1 AND state='claimed'",
      [id, JSON.stringify(results), this.store.now()],
    );
    return results;
  }
}
