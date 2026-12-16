import { z } from "zod";
import { resourceKey } from "../providers/booking.ts";

export const bookingProfile = z.enum(["vehicle", "venue"]);
export type BookingProfile = z.infer<typeof bookingProfile>;
const groupScope = z.record(
  z.string().regex(/^C[0-9a-f]{32}$/),
  z.array(resourceKey).min(1).max(40),
);
const definition = z
  .object({
    channelId: z.string().regex(/^\d{1,32}$/),
    botId: z.string().regex(/^U[0-9a-f]{32}$/),
    loginChannelId: z.string().regex(/^\d{1,32}$/),
    liffId: z
      .string()
      .regex(/^\d+-[A-Za-z0-9]+$/)
      .optional(),
    groups: groupScope,
    standby: z.literal(true).optional(),
    privateOnly: z.literal(true).optional(),
    secret: z.string().regex(/^[0-9a-f]{32}$/i),
    accessToken: z.string().min(1).max(4096),
  })
  .strict();
export type BookingProfileConfig = z.infer<typeof definition> & {
  profile: BookingProfile;
};
export function loadBookingProfiles(
  env: NodeJS.ProcessEnv,
): BookingProfileConfig[] {
  const profiles: BookingProfileConfig[] = [];
  const used = new Set([
    env.LINE_CHANNEL_ID,
    env.LINE_BOT_ID,
    env.LINE_CHANNEL_SECRET,
    env.LINE_API_ACCESS_TOKEN,
    env.LINE_LOGIN_CHANNEL_ID,
  ]);
  const groups = new Set<string>();
  for (const profile of bookingProfile.options) {
    const prefix = "BOOKING_" + profile.toUpperCase() + "_";
    if (!env[prefix + "CONFIG"]) continue;
    const spec = definition.parse({
      ...JSON.parse(env[prefix + "CONFIG"]!),
      secret: env[prefix + "CHANNEL_SECRET"],
      accessToken: env[prefix + "ACCESS_TOKEN"],
    });
    const ids = Object.keys(spec.groups);
    if (
      (spec.standby
        ? profile !== "vehicle" ||
          !spec.liffId ||
          !/^[0-9]+-[A-Za-z0-9]{4,32}$/.test(spec.liffId) ||
          ids.length !== 0
        : !ids.length) ||
      (spec.privateOnly &&
        (profile !== "vehicle" || spec.standby || !spec.liffId)) ||
      ids.length > 20 ||
      ids.some(
        (id) =>
          groups.has(id) ||
          new Set(spec.groups[id]).size !== spec.groups[id]!.length,
      )
    )
      throw Error("invalid_booking_group_scope");
    for (const value of [
      spec.channelId,
      spec.botId,
      spec.secret,
      spec.accessToken,
      spec.loginChannelId,
    ]) {
      if (used.has(value)) throw Error("booking_identity_reused");
      used.add(value);
    }
    if (spec.liffId && !spec.liffId.startsWith(spec.loginChannelId + "-"))
      throw Error("booking_liff_audience_mismatch");
    ids.forEach((id) => groups.add(id));
    profiles.push({ ...spec, profile });
  }
  return profiles;
}
