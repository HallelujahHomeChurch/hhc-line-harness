import { z } from "zod";
import { ServiceClient } from "./http.ts";

export const resourceKey = z
  .string()
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
  .max(120);
export const time = z.iso.datetime({ offset: true });
export const interval = z.object({ startsAt: time, endsAt: time });
const identity = z.object({
  maskedEmail: z.string().min(1).max(254).optional(),
  actorUserId: z.uuid(),
  bindingGeneration: z.number().int().positive().safe(),
});
const resource = z.object({
  key: resourceKey,
  name: z.string().min(1).max(200),
  timezone: z.string().min(1).max(100),
  kind: z.enum(["venue", "vehicle"]),
  requiresEmailVerification: z.boolean().optional(),
  approvalMode: z.enum(["manual", "automatic"]),
});
const result = interval.extend({
  version: z.number().int().positive().optional(),
  pendingReschedule: interval.nullish(),
  id: z.uuid(),
  resourceKey,
  status: z.enum(["requested", "approved", "rejected", "cancelled"]),
});
export type BookingProfile = "vehicle" | "venue";
export type BookingChange = {
  resourceKey: string;
  reservationId: string;
  version: number;
  expectedActorUserId: string;
  expectedBindingGeneration: number;
};
export type Reschedule = BookingChange &
  z.infer<typeof interval> & { expectedApprovalMode: "manual" | "automatic" };
export type BookingResource = z.infer<typeof resource>;
export type BookingRequest = z.infer<typeof interval> & {
  resourceKey: string;
  purpose: string;
  guestProof?: string;
  expectedActorUserId: string;
  expectedBindingGeneration: number;
  expectedApprovalMode: "manual" | "automatic";
};

export class BookingClient {
  readonly http: ServiceClient;
  readonly profile: BookingProfile;
  constructor(
    origin: string,
    token: string,
    profile: BookingProfile,
    fetcher: typeof fetch = fetch,
  ) {
    if (!/^[0-9a-f]{64}$/.test(token)) throw Error("invalid_operations_token");
    this.profile = profile;
    this.http = new ServiceClient(
      origin,
      { "X-HHC-Operations-Token": token },
      fetcher,
    );
  }
  private call(
    action:
      | "resources"
      | "availability"
      | "requests"
      | "status"
      | "cancel"
      | "reschedule"
      | "email-challenges"
      | "verify-email-challenge",
    lineUserId: string,
    payload: object = {},
    key?: string,
  ) {
    if (!/^U[0-9a-f]{32}$/.test(lineUserId))
      throw Error("invalid_line_identity");
    return this.http.json(
      "/priv/operations/line-booking/" + action,
      "POST",
      { ...payload, lineUserId, profile: this.profile },
      { idempotencyKey: key, maxBytes: 131072 },
    );
  }
  async resources(actor: string, resourceKeys: string[]) {
    const response = identity
      .extend({ resources: z.array(resource).max(500) })
      .parse(await this.call("resources", actor, { resourceKeys }));
    if (
      response.resources.some(
        (r) => r.kind !== this.profile || !resourceKeys.includes(r.key),
      )
    )
      throw Error("invalid_operations_response");
    return response;
  }
  async availability(actor: string, key: string, from: string, to: string) {
    return identity
      .extend({ busyIntervals: z.array(interval).max(2000) })
      .parse(
        await this.call("availability", actor, { resourceKey: key, from, to }),
      );
  }
  async request(actor: string, input: BookingRequest, key: string) {
    const r = result.parse(await this.call("requests", actor, input, key));
    if (
      r.resourceKey !== input.resourceKey ||
      Date.parse(r.startsAt) !== Date.parse(input.startsAt) ||
      Date.parse(r.endsAt) !== Date.parse(input.endsAt)
    )
      throw Error("invalid_operations_response");
    return r;
  }
  async emailChallenge(actor: string, input: BookingRequest) {
    return z
      .object({ challengeId: z.uuid(), expiresAt: time })
      .parse(await this.call("email-challenges", actor, input));
  }
  async verifyEmailChallenge(
    actor: string,
    input: BookingRequest & { challengeId: string; code: string },
  ) {
    return z
      .object({ proof: z.string().min(1).max(1024), expiresAt: time })
      .parse(await this.call("verify-email-challenge", actor, input));
  }
  async change(
    action: "cancel" | "reschedule",
    actor: string,
    input: BookingChange | Reschedule,
    id: string,
  ) {
    const {
      resourceKey,
      reservationId,
      version,
      expectedActorUserId,
      expectedBindingGeneration,
    } = input;
    const update =
      "startsAt" in input
        ? {
            startsAt: input.startsAt,
            endsAt: input.endsAt,
            expectedApprovalMode: input.expectedApprovalMode,
          }
        : {};
    const receipt = result.parse(
      await this.call(
        action,
        actor,
        {
          resourceKey,
          reservationId,
          version,
          expectedActorUserId,
          expectedBindingGeneration,
          ...update,
        },
        id,
      ),
    );
    if (
      receipt.id !== input.reservationId ||
      receipt.resourceKey !== input.resourceKey
    )
      throw Error("invalid_operations_response");
    return receipt;
  }
  async status(actor: string, scope: string | string[]) {
    const keys = typeof scope === "string" ? [scope] : scope;
    const projection = identity
      .extend({
        resources: z.array(resource.pick({ key: true, name: true })).max(40),
        reservations: z.array(result).max(20),
      })
      .parse(
        await this.call(
          "status",
          actor,
          typeof scope === "string"
            ? { resourceKey: scope }
            : { resourceKeys: scope },
        ),
      );
    if (
      projection.resources.some((r) => !keys.includes(r.key)) ||
      projection.reservations.some((r) => !keys.includes(r.resourceKey))
    )
      throw Error("invalid_operations_response");
    return projection;
  }
}
