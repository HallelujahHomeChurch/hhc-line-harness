import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { database, databaseEnabled } from "./database.ts";
import { Store } from "../src/persistence/store.ts";
import { ReplyTokenCipher } from "../src/reply/token.ts";
import { ProjectorAccess, projectorCommand } from "../src/domain/projectors.ts";

const actor = "U" + "1".repeat(32),
  other = "U" + "2".repeat(32);
test("explicit projector requests accept only supported target and operation", () => {
  assert.deepEqual(projectorCommand("小哈，幫我關閉中央投影機", false), {
    tool: "projector_power_off",
    targets: ["center"],
  });
  assert.deepEqual(projectorCommand("小哈，查詢兩台投影機狀態", false), {
    tool: "projector_get_status",
    targets: ["left", "center"],
  });
  assert.deepEqual(projectorCommand("小哈，將左投影機切換到 HDMI2", false), {
    tool: "projector_set_input",
    targets: ["left"],
    input: "33",
  });
  assert.deepEqual(projectorCommand("小哈，解除中投影機的 mute", false), {
    tool: "projector_set_mute",
    targets: ["center"],
    mute: "off",
  });
  assert.deepEqual(projectorCommand("小哈，請幫我關掉中投影機", false), {
    tool: "projector_power_off",
    targets: ["center"],
  });
  assert.deepEqual(
    projectorCommand("小哈，幫我把中投影機切換到 HDMI1", false),
    { tool: "projector_set_input", targets: ["center"], input: "32" },
  );
  assert.equal(projectorCommand("關閉中央投影機", false), undefined);
  assert.equal(
    projectorCommand("小哈，關閉中央投影機後操作 192.0.2.1", false),
    undefined,
  );
});
test(
  "LINE grant is group-specific, revocation and foreign confirmation block execution",
  { skip: !databaseEnabled },
  async (t) => {
    const pool = await database(t);
    await pool.query("UPDATE runtime_state SET mode='open'");
    const group = randomUUID(),
      foreign = randomUUID();
    for (const [g, l] of [
      [group, "C" + "1".repeat(32)],
      [foreign, "C" + "2".repeat(32)],
    ])
      await pool.query(
        "INSERT INTO groups(id,channel_id,line_group_id,state,active_from) VALUES($1,'channel',$2,'active',now())",
        [g, l],
      );
    const store = new Store(
      pool,
      new ReplyTokenCipher("a".repeat(64)),
      "channel",
    );
    let calls = 0;
    const device = {
      status: async (target: any) =>
        ({
          target,
          power: "on",
          input: "32",
          inputs: ["32", "33"],
          mute: "30",
          outcome: "observed",
          observed_at: new Date().toISOString(),
        }) as const,
      execute: async (_tool: any, args: any) => {
        calls++;
        return {
          target: args.target,
          power: "standby",
          outcome: "applied",
          observed_at: new Date().toISOString(),
        } as const;
      },
    };
    const access = new ProjectorAccess(store, device as any, {
      member: async () => true,
      authority: async () => null,
      admin: async () => true,
    });
    await access.configure(randomUUID(), group, {
      revision: "0",
      enabled: true,
    });
    await access.request(group, actor, "同工 A");
    const view = await access.settings(randomUUID(), group);
    assert.equal(view.members.length, 1);
    await access.configure(randomUUID(), group, {
      revision: view.revision,
      actor,
      allowed: true,
    });
    const command = projectorCommand("小哈，關閉中投影機", false)!;
    await assert.rejects(access.prepare(foreign, actor, command));
    const prepared = await access.prepare(group, actor, command);
    assert.ok(prepared.id);
    await assert.rejects(access.confirm(group, other, prepared.id!));
    assert.equal(calls, 0);
    await access.confirm(group, actor, prepared.id!);
    assert.equal(calls, 1);
    await assert.rejects(access.confirm(group, actor, prepared.id!));
    assert.equal(calls, 1);
    const another = await access.prepare(group, actor, command);
    const now = await access.settings(randomUUID(), group);
    await access.configure(randomUUID(), group, {
      revision: now.revision,
      actor,
      allowed: false,
    });
    await assert.rejects(access.confirm(group, actor, another.id!));
    assert.equal(calls, 1);
    // Recovery into a new runtime generation must never replay the backup's grants.
    const fresh = await access.settings(randomUUID(), group);
    await access.configure(randomUUID(), group, {
      revision: fresh.revision,
      actor,
      allowed: true,
    });
    await pool.query("UPDATE runtime_state SET generation=generation+1");
    await assert.rejects(access.prepare(group, actor, command));
    const restored = await access.settings(randomUUID(), group);
    assert.equal(restored.enabled, false);
    await access.configure(randomUUID(), group, {
      revision: restored.revision,
      enabled: true,
    });
    await assert.rejects(access.prepare(group, actor, command));
    // Many candidates cannot hide or prevent revocation of an approved member.
    const enabled = await access.settings(randomUUID(), group);
    await access.configure(randomUUID(), group, {
      revision: enabled.revision,
      actor,
      allowed: true,
    });
    for (let n = 1; n <= 110; n++)
      await access.request(
        group,
        `U${n.toString(16).padStart(32, "0")}`,
        `candidate ${n}`,
      );
    const capped = await access.settings(randomUUID(), group);
    assert.equal(capped.members.length, 100);
    assert.ok(capped.members.some((m) => m.actor === actor && m.allowed));
    await access.configure(randomUUID(), group, {
      revision: capped.revision,
      actor,
      allowed: false,
    });
    await assert.rejects(access.prepare(group, actor, command));
  },
);

import { Interactions } from "../src/domain/interactions.ts";
import type { ReplyAction } from "../src/providers/line.ts";
import type { LineEvent } from "../src/domain/events.ts";

test(
  "explicit group asks and only the originating member can confirm a device write",
  { skip: !databaseEnabled },
  async (t) => {
    const pool = await database(t);
    let now = new Date();
    await pool.query("UPDATE runtime_state SET mode='open',ingest_floor=$1", [
      now,
    ]);
    const group = randomUUID(),
      lineGroup = "C" + "3".repeat(32),
      admin = randomUUID();
    await pool.query(
      "INSERT INTO groups(id,channel_id,line_group_id,state,active_from) VALUES($1,'chat',$2,'active',$3)",
      [group, lineGroup, now],
    );
    const store = new Store(
      pool,
      new ReplyTokenCipher("a".repeat(64)),
      "chat",
      () => now,
    );
    let writes = 0;
    const access = new ProjectorAccess(
      store,
      {
        status: async (target) => ({
          target,
          power: "on",
          input: "32",
          inputs: ["32", "33"],
          mute: "30",
          outcome: "observed",
          observed_at: now.toISOString(),
        }),
        execute: async (_tool, args) => {
          writes++;
          return {
            target: (args as { target: "left" | "center" }).target,
            power: "standby",
            outcome: "applied",
            observed_at: now.toISOString(),
          };
        },
      },
      {
        member: async () => true,
        authority: async () => null,
        admin: async () => true,
      },
    );
    await access.configure(admin, group, { revision: "0", enabled: true });
    const sent: { text: string; actions?: ReplyAction[] }[] = [];
    const interactions = new Interactions(store, undefined, {
      projectors: access,
      projectorMemberLabel: async () => "Fixture",
      binding: async () => "",
      finalize: async () => {},
      adminOrigin: "https://admin.invalid",
      send: async (_token, text, actions) => {
        sent.push({ text, actions });
        return { messageIds: [`sent-${sent.length}`] };
      },
    });
    const event = async (
      user: string,
      type: "message" | "postback",
      text: string,
      delay = 0,
    ) => {
      now = new Date(now.getTime() + 1000);
      const e: LineEvent = {
        id: randomUUID(),
        type,
        scope: "group",
        scopeId: lineGroup,
        actorId: user,
        publishedAt: now,
        replyToken: randomUUID(),
        ...(type === "message"
          ? {
              message: {
                id: randomUUID(),
                type: "text",
                text,
                mentionsBot: false,
              },
            }
          : { postback: text }),
      };
      await store.ingest(e, (c, event, g) => interactions.record(c, event, g));
      now = new Date(now.getTime() + delay);
      while (await interactions.processOne()) {}
    };
    await event(actor, "message", "小哈，關閉中央投影機");
    assert.match(sent.at(-1)!.text, /沒有.*權限/);
    assert.equal(writes, 0);
    const view = await access.settings(admin, group);
    await access.configure(admin, group, {
      revision: view.revision,
      actor,
      allowed: true,
    });
    await event(actor, "message", "小哈，關閉中央投影機");
    const card = sent.at(-1)!.actions?.[0]?.data;
    assert.ok(card);
    assert.equal(writes, 0);
    await event(other, "postback", card);
    assert.equal(writes, 0);
    await event(actor, "postback", card);
    assert.equal(writes, 1);
    assert.match(sent.at(-1)!.text, /待機/);
    await event(actor, "postback", card);
    assert.equal(writes, 1);
    await event(actor, "message", "小哈，關閉中央投影機");
    const late = sent.at(-1)!.actions?.[0]?.data;
    assert.ok(late);
    await event(actor, "postback", late, 46000);
    assert.equal(writes, 1);
    await event(actor, "postback", "projector:confirm:" + "-".repeat(36));
    assert.equal(writes, 1);
    now = new Date(now.getTime() + 1000);
    await store.ingest(
      {
        id: randomUUID(),
        type: "memberLeft",
        scope: "group",
        scopeId: lineGroup,
        memberIds: [actor],
        publishedAt: now,
      },
      (c, e, g) => interactions.record(c, e, g),
    );
    await assert.rejects(
      access.prepare(
        group,
        actor,
        projectorCommand("小哈，關閉中央投影機", false)!,
      ),
    );
  },
);

test(
  "rechecks policy after asynchronous LINE membership during final dispatch guard",
  { skip: !databaseEnabled },
  async (t) => {
    const pool = await database(t);
    await pool.query("UPDATE runtime_state SET mode='open'");
    const group = randomUUID(),
      admin = randomUUID();
    await pool.query(
      "INSERT INTO groups(id,channel_id,line_group_id,state,active_from) VALUES($1,'chat',$2,'active',now())",
      [group, "C" + "5".repeat(32)],
    );
    const store = new Store(pool, new ReplyTokenCipher("a".repeat(64)), "chat");
    let armed = false,
      commands = 0;
    const access = new ProjectorAccess(
      store,
      {
        status: async (target) => ({
          target,
          power: "on",
          input: "32",
          inputs: ["32", "33"],
          mute: "30",
          outcome: "observed",
          observed_at: new Date().toISOString(),
        }),
        execute: async (_tool, _args, _id, _expected, _deadline, guard) => {
          armed = true;
          await guard();
          commands++;
          return {
            target: "center",
            power: "standby",
            outcome: "applied",
            observed_at: new Date().toISOString(),
          };
        },
      },
      {
        member: async () => {
          if (armed) {
            armed = false;
            await pool.query(
              "UPDATE projector_members SET allowed=false WHERE group_id=$1 AND line_user_id=$2",
              [group, actor],
            );
            await pool.query(
              "UPDATE projector_groups SET revision=revision+1 WHERE group_id=$1",
              [group],
            );
          }
          return true;
        },
        authority: async () => null,
        admin: async () => true,
      },
    );
    await access.configure(admin, group, { revision: "0", enabled: true });
    await access.request(group, actor, "Fixture");
    await access.configure(admin, group, {
      revision: (await access.settings(admin, group)).revision,
      actor,
      allowed: true,
    });
    const preview = await access.prepare(
      group,
      actor,
      projectorCommand("小哈，關閉中投影機", false)!,
    );
    const result = await access.confirm(group, actor, preview.id!);
    assert.equal(commands, 0);
    assert.equal(result[0]?.outcome, "unknown");
  },
);
