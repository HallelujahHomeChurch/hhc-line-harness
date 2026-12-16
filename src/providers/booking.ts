import { z } from "zod";
import { DependencyError, ServiceClient } from "./http.ts";

const publicErrors = new Map<string, number>([
  ["nonmember_limit_reached", 409],
  ["policy_changed", 409],
  ["resource_time_conflict", 409],
  ["vehicle_unavailable", 409],
  ["reservation_start_elapsed", 409],
  ["version_mismatch", 412],
  ["verified_review_contact_required", 428],
  ["booking_email_verification_required", 428],
  ["policy_acceptance_required", 428],
  ["booking_verification_limited", 429],
]);
export const resourceKey = z
  .string()
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
  .max(120);
export const time = z.iso.datetime({ offset: true });
// PostgreSQL stores instants at microsecond precision. Do not accept a
// requested endpoint that would shift when Operations queries or persists it.
export const bookingInputTime = time.refine(
  (value) => !/[1-9]/.test((value.match(/\.(\d+)/)?.[1] ?? "").slice(6)),
);
export const bookingPurpose = z
  .string()
  .trim()
  .min(1)
  .refine((value) => [...value].length <= 600);
export const interval = z.object({ startsAt: time, endsAt: time });
export const statusLookup = z
  .object({
    cursor: z
      .string()
      .regex(/^[A-Za-z0-9_-]{1,120}$/)
      .optional(),
    reservationId: z.uuid().optional(),
  })
  .strict()
  .refine((v) => !(v.cursor && v.reservationId));
const identity = z.object({
  maskedEmail: z.string().min(1).max(254).optional(),
  actorUserId: z.uuid(),
  bindingGeneration: z.number().int().positive().safe(),
});
const groupVisible = z.boolean().optional();
const temporaryUnavailable = z.boolean().optional();
const resource = z.object({
  groupVisible,
  vehicleGroupVisible: groupVisible,
  temporaryUnavailable,
  key: resourceKey,
  name: z
    .string()
    .min(1)
    .refine((value) => [...value].length <= 200),
  timezone: z.string().min(1).max(100),
  kind: z.enum(["venue", "vehicle"]),
  requiresEmailVerification: z.boolean().optional(),
  approvalMode: z.enum(["manual", "automatic"]),
});
const result = interval.extend({
  groupVisible,
  version: z.number().int().positive().optional(),
  pendingReschedule: interval.nullish(),
  reviewDeadline: time.optional(),
  reviewOutcome: z.enum(["pending", "expired", "change_expired"]).optional(),
  availableActions: z
    .array(z.string())
    .transform((actions) =>
      actions.filter((a) => a === "cancel" || a === "reschedule"),
    )
    .optional(),
  canReturn: z.boolean().optional(),
  handoffState: z
    .enum([
      "not_due",
      "return_unconfirmed",
      "returned",
      "confirmed_by_staff",
      "issue",
      "resolved",
    ])
    .optional(),
  id: z.uuid(),
  resourceKey,
  status: z.enum(["requested", "approved", "rejected", "cancelled"]),
});
export type BookingResult = z.infer<typeof result>;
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
  private readonly scoped?: ServiceClient;
  readonly profile: BookingProfile;
  constructor(
    origin: string,
    token: string,
    profile: BookingProfile,
    fetcher: typeof fetch = fetch,
    vehicleScope?: string,
  ) {
    if (!/^[0-9a-f]{64}$/.test(token)) throw Error("invalid_operations_token");
    this.profile = profile;
    if (vehicleScope !== undefined) {
      if (profile !== "vehicle" || !/^[0-9a-f]{64}$/.test(vehicleScope))
        throw Error("invalid_vehicle_scope");
      this.scoped = new ServiceClient(
        origin,
        {
          "X-HHC-Operations-Token": token,
          "X-Booking-Group-Scope": vehicleScope,
        },
        fetcher,
      );
    }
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
    const client =
      this.scoped && (action === "resources" || action === "availability")
        ? this.scoped
        : this.http;
    return client.json(
      "/priv/operations/line-booking/" + action,
      "POST",
      { ...payload, lineUserId, profile: this.profile },
      { idempotencyKey: key, maxBytes: 131072, publicErrors },
    );
  }
  async resources(actor: string, resourceKeys: string[]) {
    const response = identity
      .extend({ resources: z.array(resource).max(500) })
      .parse(await this.call("resources", actor, { resourceKeys }));
    if (
      new Set(response.resources.map((r) => r.key)).size !==
        response.resources.length ||
      response.resources.some(
        (r) => r.kind !== this.profile || !resourceKeys.includes(r.key),
      )
    )
      throw Error("invalid_operations_response");
    return response;
  }
  async availability(actor: string, key: string, from: string, to: string) {
    return identity
      .extend({
        groupVisible,
        vehicleGroupVisible: groupVisible,
        temporaryUnavailable,
        busyIntervals: z.array(interval).max(2000),
      })
      .parse(
        await this.call("availability", actor, { resourceKey: key, from, to }),
      );
  }
  async request(actor: string, input: BookingRequest, key: string) {
    const r = result.parse(await this.call("requests", actor, input, key));
    // A replay may refer to a reservation that has since moved. Both channels
    // resolve the current owner projection by immutable ID before showing it.
    if (r.resourceKey !== input.resourceKey)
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
  async status(
    actor: string,
    scope: string | string[],
    lookup: z.infer<typeof statusLookup> = {},
  ) {
    const options = statusLookup.parse(lookup);
    const keys = typeof scope === "string" ? [scope] : scope;
    const projection = identity
      .extend({
        resources: z
          .array(resource.pick({ key: true, name: true, groupVisible: true }))
          .max(40),
        reservations: z.array(result).max(20),
        nextCursor: statusLookup.shape.cursor,
      })
      .parse(
        await this.call("status", actor, {
          ...(typeof scope === "string"
            ? { resourceKey: scope }
            : { resourceKeys: scope }),
          ...options,
        }),
      );
    if (
      projection.resources.some((r) => !keys.includes(r.key)) ||
      projection.reservations.some(
        (r) =>
          !keys.includes(r.resourceKey) ||
          (options.reservationId && r.id !== options.reservationId),
      ) ||
      (options.reservationId &&
        (projection.reservations.length > 1 || projection.nextCursor))
    )
      throw Error("invalid_operations_response");
    return projection;
  }
}

export async function currentBookingReceipt(
  client: Pick<BookingClient, "status">,
  actor: string,
  expected: Pick<
    BookingRequest,
    "expectedActorUserId" | "expectedBindingGeneration"
  >,
  receipt: BookingResult,
) {
  const owner = await client.status(actor, receipt.resourceKey, {
    reservationId: receipt.id,
  });
  if (
    owner.actorUserId !== expected.expectedActorUserId ||
    owner.bindingGeneration !== expected.expectedBindingGeneration
  )
    throw new DependencyError(403);
  const row = owner.reservations[0];
  if (
    owner.reservations.length !== 1 ||
    !row ||
    row.id !== receipt.id ||
    row.resourceKey !== receipt.resourceKey
  )
    throw new DependencyError(503);
  return { owner, row };
}
