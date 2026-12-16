import { readHint } from "../domain/vehicle-dialog.ts";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { Store } from "../persistence/store.ts";
import {
  BookingClient,
  currentBookingReceipt,
  bookingPurpose,
  resourceKey,
  bookingInputTime,
  statusLookup,
  type BookingProfile,
} from "../providers/booking.ts";
import { DependencyError } from "../providers/http.ts";

const window = z
  .object({ resourceKey, from: bookingInputTime, to: bookingInputTime })
  .strict();
const range = {
  startsAt: bookingInputTime,
  endsAt: bookingInputTime,
  expectedApprovalMode: z.enum(["manual", "automatic"]),
};
const create = z
  .object({
    resourceKey,
    purpose: bookingPurpose,
    guestProof: z.string().min(1).max(1024).optional(),
    ...range,
  })
  .strict();
const change = z
  .object({
    resourceKey,
    reservationId: z.uuid(),
    version: z.number().int().positive().safe(),
  })
  .strict();
const inputs = {
  resources: z.object({}).strict(),
  availability: window,
  status: statusLookup.safeExtend({ resourceKey: resourceKey.optional() }),
  // Operations checks the owned idempotent receipt before applying its current
  // purpose limit. Previously committed requests accepted up to 1000 bytes.
  requests: create.extend({
    purpose: bookingPurpose.or(
      z
        .string()
        .trim()
        .min(1)
        .refine((value) => Buffer.byteLength(value) <= 1000),
    ),
  }),
  "email-challenges": create.omit({ guestProof: true }),
  "verify-email-challenge": create
    .omit({ guestProof: true })
    .extend({ challengeId: z.uuid(), code: z.string().regex(/^\d{6}$/) }),
  cancel: change,
  reschedule: change.extend(range),
  bind: z.object({}).strict(),
};
type Action = keyof typeof inputs;
type Identity = { actorUserId: string; bindingGeneration: number };
export class BookingLiff {
  readonly publicOrigin: string;
  readonly helperVehicle?: { isBound: (actor: string) => Promise<boolean> };
  readonly store: Store;
  readonly groups: Record<string, string[]>;
  readonly client: BookingClient;
  readonly identity: (token: string) => Promise<string>;
  readonly member: (group: string, actor: string) => Promise<boolean>;
  readonly binding: (
    actor: string,
    guard?: () => Promise<void>,
  ) => Promise<string>;
  constructor(
    store: Store,
    groups: Record<string, string[]>,
    client: BookingClient,
    identity: (token: string) => Promise<string>,
    member: (group: string, actor: string) => Promise<boolean>,
    binding: (actor: string, guard?: () => Promise<void>) => Promise<string>,
    publicOrigin: string,
    helperVehicle?: { isBound: (actor: string) => Promise<boolean> },
  ) {
    this.helperVehicle = helperVehicle;
    if (helperVehicle && client.profile !== "vehicle")
      throw Error("invalid_helper_profile");
    this.publicOrigin = publicOrigin;
    this.store = store;
    this.groups = groups;
    this.client = client;
    this.identity = identity;
    this.member = member;
    this.binding = binding;
  }
  async call(
    action: Action,
    token: string,
    context: string,
    body: unknown,
    key?: string,
  ) {
    const actor = await this.identity(token);
    const currentContext = async () =>
      (
        await this.store.pool.query(
          `SELECT b.actor_user_id,b.binding_generation,b.resume_ciphertext,g.id,g.line_group_id FROM booking_contexts b JOIN groups g ON g.id=b.group_id AND g.revision=b.group_revision JOIN runtime_state r ON r.mode='open' AND b.runtime_generation=r.generation
     WHERE b.id=$1 AND coalesce(b.resume_ciphertext,'') NOT LIKE 'question:%' AND b.actor_id=$2 AND b.expires_at>$3 AND g.channel_id=$4 AND g.state='active' AND g.booking_only AND NOT EXISTS (SELECT 1 FROM source_tombstones WHERE source_key=b.source_key)`,
          [context, actor, this.store.now(), this.store.channelId],
        )
      ).rows[0];
    const ctx = await currentContext();
    const keys = ctx && this.groups[ctx.id];
    if (!keys || !(await this.member(ctx.line_group_id, actor)))
      throw new DependencyError(403);
    const input = inputs[action].parse(body);
    if (
      "resourceKey" in input &&
      input.resourceKey &&
      !keys.includes(input.resourceKey)
    )
      throw new DependencyError(403);
    const helper = this.helperVehicle;
    const requireUnbound = async () => {
      if (!helper || ctx.actor_user_id || (await helper.isBound(actor)))
        throw new DependencyError(403);
      const current = await currentContext();
      if (!current || current.actor_user_id || current.id !== ctx.id)
        throw new DependencyError(403);
    };
    if (action === "bind") {
      if (!helper) return { bindingUrl: await this.binding(actor) };
      await requireUnbound();
      const bindingUrl = await this.binding(actor, requireUnbound);
      if (!(await this.member(ctx.line_group_id, actor)))
        throw new DependencyError(403);
      await requireUnbound();
      return { bindingUrl };
    }
    const hint = helper
      ? readHint(this.store, context, ctx.resume_ciphertext)
      : undefined;
    const fence = async (current: Identity) => {
      // A group lookup can outlive the entry. Check the local revision last.
      if (!(await this.member(ctx.line_group_id, actor)))
        throw new DependencyError(403);
      const row = await this.store.pool.query(
        `UPDATE booking_contexts b SET actor_user_id=$2,binding_generation=$3 FROM groups g,runtime_state r WHERE b.id=$1 AND g.id=b.group_id AND g.state='active' AND g.revision=b.group_revision AND r.mode='open' AND r.generation=b.runtime_generation AND (b.actor_user_id IS NULL OR (b.actor_user_id=$2 AND b.binding_generation=$3)) AND b.expires_at>$4 AND NOT EXISTS(SELECT 1 FROM source_tombstones WHERE source_key=b.source_key OR source_key=ANY($5::text[]))`,
        [
          context,
          current.actorUserId,
          current.bindingGeneration,
          this.store.now(),
          hint?.sources ?? [],
        ],
      );
      if (!row.rowCount) throw new DependencyError(403);
    };
    // Scope is independent of the ordinary public catalogue. Recheck it for
    // every helper request, even private history reads and changes.
    const scoped = this.helperVehicle
      ? await this.client.resources(actor, keys).catch(async (e: unknown) => {
          if (
            action === "resources" &&
            !ctx.actor_user_id &&
            e instanceof DependencyError &&
            e.status === 403
          ) {
            await requireUnbound();
            throw new DependencyError(403, "booking_link_required");
          }
          throw e;
        })
      : undefined;
    if (scoped) {
      if (
        keys.length !== 1 ||
        scoped.resources.length !== 1 ||
        scoped.resources[0]?.key !== keys[0] ||
        scoped.resources[0]?.vehicleGroupVisible !== true
      )
        throw new DependencyError(403);
      await fence(scoped);
    }
    if (action === "resources") {
      const result = scoped ?? (await this.client.resources(actor, keys));
      if (!scoped) await fence(result);
      return { resources: result.resources, maskedEmail: result.maskedEmail };
    }
    if (action === "availability") {
      const r = window.parse(input);
      const result = await this.client.availability(
        actor,
        r.resourceKey,
        r.from,
        r.to,
      );
      if (scoped && result.vehicleGroupVisible !== true)
        throw new DependencyError(403);
      await fence(result);
      return {
        busyIntervals: result.busyIntervals,
        temporaryUnavailable: result.temporaryUnavailable,
        maskedEmail: result.maskedEmail,
      };
    }
    if (action === "status") {
      const r = inputs.status.parse(input);
      const { resourceKey: key, ...lookup } = r;
      const result = await this.client.status(actor, key ?? keys, lookup);
      const vehicleWindow = hint?.vehicleWindow;
      await fence(result);
      return {
        resources: result.resources,
        reservations: result.reservations,
        ...(vehicleWindow ? { vehicleWindow } : {}),
        nextCursor: result.nextCursor,
      };
    }
    if (!ctx.actor_user_id) throw new DependencyError(412);
    const expected = {
      expectedActorUserId: ctx.actor_user_id as string,
      expectedBindingGeneration: Number(ctx.binding_generation),
    };
    if (action === "email-challenges")
      return this.client.emailChallenge(actor, {
        ...inputs[action].parse(input),
        ...expected,
      });
    if (action === "verify-email-challenge")
      return this.client.verifyEmailChallenge(actor, {
        ...inputs[action].parse(input),
        ...expected,
      });
    if (!key || !z.uuid().safeParse(key).success)
      throw new DependencyError(412);
    const write =
      action === "requests"
        ? this.client.request(
            actor,
            { ...inputs.requests.parse(input), ...expected },
            key,
          )
        : action === "reschedule"
          ? this.client.change(
              action,
              actor,
              { ...inputs.reschedule.parse(input), ...expected },
              key,
            )
          : this.client.change(
              "cancel",
              actor,
              { ...change.parse(input), ...expected },
              key,
            );
    // Input parsing above is synchronous. A malformed or mismatched reply
    // after dispatch cannot be attributed to the caller's input.
    const result = await write.catch((error: unknown) => {
      if (error instanceof DependencyError && error.status >= 400) throw error;
      throw new DependencyError(503, "booking_result_unknown");
    });
    // The write succeeded. Neither a failed lookup nor an expired context
    // can be reported as rejection of the original request.
    try {
      const { owner, row } = await currentBookingReceipt(
        this.client,
        actor,
        expected,
        result,
      );
      await fence(owner);
      return row;
    } catch {
      throw new DependencyError(503, "booking_result_unknown");
    }
  }
}
export function bookingLiffRoutes(
  app: FastifyInstance,
  profile: BookingProfile,
  service: BookingLiff,
) {
  for (const action of Object.keys(inputs) as Action[])
    app.post(
      "/api/line/booking/" + profile + "/liff/" + action,
      { bodyLimit: 8192 },
      async (request, reply) => {
        const origin = request.headers.origin;
        if (origin !== undefined && origin !== service.publicOrigin)
          return reply.code(403).send({ error: "booking_forbidden" });
        const auth = request.headers.authorization,
          ctx = request.headers["x-hhc-booking-context"],
          key = request.headers["idempotency-key"];
        if (
          typeof auth !== "string" ||
          !/^Bearer [^\s]{1,8192}$/.test(auth) ||
          typeof ctx !== "string" ||
          !z.uuid().safeParse(ctx).success
        )
          return reply.code(401).send({ error: "booking_unauthorized" });
        let body: unknown;
        try {
          body = JSON.parse((request.body as Buffer).toString("utf8"));
        } catch {
          return reply.code(400).send({ error: "invalid_request" });
        }
        try {
          return await service.call(
            action,
            auth.slice(7),
            ctx,
            body,
            typeof key === "string" ? key : undefined,
          );
        } catch (e) {
          const status =
            e instanceof z.ZodError
              ? 400
              : e instanceof DependencyError &&
                  [400, 401, 403, 404, 409, 412, 428, 429].includes(e.status)
                ? e.status
                : e instanceof Error && e.message === "content_forbidden"
                  ? 403
                  : 503;
          return reply.code(status).send({
            error:
              (e instanceof DependencyError ? e.publicCode : undefined) ??
              (status === 503
                ? "booking_unavailable"
                : status === 403
                  ? "booking_forbidden"
                  : "booking_request_failed"),
          });
        }
      },
    );
}
