import { createHash } from "node:crypto";
import { z } from "zod";
import { resourceKey } from "../providers/booking.ts";
import {
  followUp,
  vehicleFragment,
  vehicleAnswer,
  pendingEntry,
  parseVehicle,
} from "../domain/vehicle-dialog.ts";
import { bookingInteraction } from "../domain/booking.ts";
import type { Interactions } from "../domain/interactions.ts";
import type { LineEvent } from "../domain/events.ts";
import type { Store } from "../persistence/store.ts";
import type { BookingProfileConfig } from "./booking-profiles.ts";

const scope = z
  .object({
    group: z.string().regex(/^C[0-9a-f]{32}$/),
    resource: resourceKey,
    previousChannel: z.string().regex(/^\d{1,32}$/),
  })
  .strict();
export type HelperVehicle = z.infer<typeof scope> & { liffId?: string };
export function loadHelperVehicle(
  env: NodeJS.ProcessEnv,
  profiles: BookingProfileConfig[],
): HelperVehicle | undefined {
  const liffId = env.HELPER_VEHICLE_LIFF_ID;
  if (
    liffId !== undefined &&
    (!env.HELPER_VEHICLE_CONFIG ||
      !/^[0-9]{1,32}-[a-zA-Z0-9]{4,32}$/.test(liffId) ||
      liffId.split("-")[0] !== env.LINE_LOGIN_CHANNEL_ID ||
      liffId === env.LINE_LIFF_ID ||
      profiles.some((p) => p.liffId === liffId))
  )
    throw Error("invalid_helper_booking_liff");
  if (env.HELPER_VEHICLE_CONFIG === undefined) return;
  const setting = scope.parse(JSON.parse(env.HELPER_VEHICLE_CONFIG));
  if (
    env.BOOKING_VEHICLE_CONFIG !== undefined ||
    env.BOOKING_VEHICLE_CHANNEL_SECRET !== undefined ||
    env.BOOKING_VEHICLE_ACCESS_TOKEN !== undefined ||
    profiles.some(
      (p) =>
        p.profile === "vehicle" ||
        p.groups[setting.group] ||
        p.channelId === setting.previousChannel,
    )
  )
    throw Error("overlapping_vehicle_scope");
  return liffId ? { ...setting, liffId } : setting;
}
export function vehicleDigest(channel: string, setting: HelperVehicle) {
  return createHash("sha256")
    .update(
      ["helper-vehicle-v1", channel, setting.group, setting.resource].join(":"),
    )
    .digest("hex");
}

// A single helper intake and interaction consumer own this group. Never feed it
// to conversation, attachment, search or general controls. Preserve the existing paused-group admin recovery.
export function helperVehicle(
  store: Store,
  setting: HelperVehicle,
  groups: Record<string, string[]>,
  interactions: Interactions,
) {
  const { group, previousChannel, resource } = setting;
  const channel = store.channelId;
  if (channel === previousChannel) throw Error("overlapping_vehicle_scope");
  return {
    group,
    initialize: () =>
      store.transaction(async (c) => {
        await c.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
          group,
        ]);
        const conflict = await c.query(
          "SELECT 1 FROM groups WHERE line_group_id=$1 AND channel_id<>$2 AND state NOT IN ('left','deleted') AND NOT (channel_id=$3 AND booking_only AND state='active')",
          [group, channel, previousChannel],
        );
        if (conflict.rowCount) throw Error("booking_group_already_assigned");
        const row = (
          await c.query(
            "INSERT INTO groups(channel_id,line_group_id,state,booking_only) VALUES ($1,$2,'left',true) ON CONFLICT(channel_id,line_group_id) DO UPDATE SET booking_only=true WHERE groups.booking_only AND groups.state IN ('left','active','paused','pending','deleting','deleted') RETURNING id",
            [channel, group],
          )
        ).rows[0];
        if (!row) throw Error("booking_group_already_assigned");
        groups[row.id] = [resource];
      }),
    ingest: async (e: LineEvent) => {
      if (e.scope !== "group" || e.scopeId !== group) return;
      const lifecycle = ["join", "leave", "unsend", "memberLeft"].includes(
        e.type,
      );
      const recovery =
        !!e.actorId &&
        ((e.type === "message" &&
          e.message?.type === "text" &&
          e.message.mentionsBot &&
          /^(?:@\S+\s+)?(?:設定|恢復)[。！!]?\s*$/.test(
            e.message.text ?? "",
          )) ||
          (e.type === "postback" &&
            /^setup:(preview|confirm):[0-9a-f-]{36}(?::[A-Za-z0-9_-]{43})?$/.test(
              e.postback ?? "",
            )));
      const action = bookingInteraction(e);
      const candidate = vehicleFragment(e, action?.payload.query);
      if (!lifecycle && !recovery) {
        if (!action && !candidate) return;
        if (!candidate?.close && action && e.type === "message") {
          const text = e.message?.text ?? "";
          const fragment =
            action.kind === "booking-query" && followUp(action.payload.query!);
          if (
            (!fragment &&
              !parseVehicle(action.payload.query!, e.publishedAt) &&
              !/(預約|借車|還車|借用|福音車|用車|可借|有空|空檔|改期|歸還|停借|借單|改時間|改到|改成|改為|能借|可以借|查空檔|想借|要借|幫我借|借大白)/u.test(
                text,
              )) ||
            /^\s*場地預約/u.test(text) ||
            /(?:驗證(?:碼)?|OTP|verification code)|(?:^|\D)\d{6}(?:\D|$)/i.test(
              text,
            )
          )
            return;
        }
      }
      await store.ingest(e, async (c, event, g) => {
        if (!g?.booking_only || !groups[g.id])
          throw Error("vehicle_scope_missing");
        if (recovery) {
          if (g.state === "paused" && event.replyToken)
            await interactions.record(c, event, g);
          return;
        }
        if (event.type === "join") {
          if (!["left", "active", "paused"].includes(g.state)) return;
          const joined = await c.query(
            "UPDATE groups SET state=CASE WHEN state='paused' THEN state ELSE 'active' END,active_from=CASE WHEN state='paused' THEN active_from ELSE greatest(active_from,$2) END,revision=revision+1,booking_joined_at=$2 WHERE id=$1 AND (booking_left_at IS NULL OR booking_left_at<$2) AND (booking_joined_at IS NULL OR booking_joined_at<$2)",
            [g.id, event.publishedAt],
          );
          if (joined.rowCount)
            await c.query(
              "UPDATE groups SET state='left',revision=revision+1,booking_left_at=$3 WHERE channel_id=$1 AND line_group_id=$2 AND booking_only AND state='active'",
              [previousChannel, group, event.publishedAt],
            );
          return;
        }
        if (event.type === "message") {
          if (candidate?.close) {
            if (
              g.state === "active" &&
              g.active_from &&
              event.publishedAt >= g.active_from
            )
              await vehicleAnswer(store, c, event, g, candidate);
            return;
          }
          if (
            action?.payload.query &&
            followUp(action.payload.query) &&
            !(await pendingEntry(c, g, event.actorId!, store.now()))
          )
            return;
        }
        if (event.type === "postback") {
          const id = event.postback?.slice("booking:confirm:".length);
          if (
            !(
              await c.query(
                "SELECT 1 FROM booking_drafts WHERE id=$1 AND actor_id=$2 AND group_id=$3 AND NOT private_reply",
                [id, event.actorId, g.id],
              )
            ).rowCount
          )
            return;
        }
        await interactions.record(c, event, g);
      });
    },
  };
}
