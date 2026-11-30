import { z } from "zod";
import { ServiceClient } from "./http.ts";

export const resourceKey = z
  .string()
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
  .max(120);
export const time = z.iso.datetime({ offset: true });
const interval = z.object({ startsAt: time, endsAt: time });
const identity = z.object({
  actorUserId: z.uuid(),
  bindingGeneration: z.number().int().positive().safe(),
});
const resource = z.object({
  key: resourceKey,
  name: z.string().min(1).max(200),
  timezone: z.string().min(1).max(100),
  kind: z.enum(["venue", "vehicle"]),
  approvalMode: z.enum(["manual", "automatic"]),
});
const result = interval.extend({
  id: z.uuid(),
  resourceKey,
  status: z.enum(["requested", "approved", "rejected", "cancelled"]),
});
export type BookingResource = z.infer<typeof resource>;
export type BookingRequest = z.infer<typeof interval> & {
  resourceKey: string;
  purpose: string;
  expectedActorUserId: string;
  expectedBindingGeneration: number;
  expectedApprovalMode: "manual" | "automatic";
};

export class BookingClient {
  readonly http: ServiceClient;
  constructor(origin: string, token: string, fetcher: typeof fetch = fetch) {
    if (!/^[0-9a-f]{64}$/.test(token)) throw Error("invalid_operations_token");
    this.http = new ServiceClient(
      origin,
      { "X-HHC-Operations-Token": token },
      fetcher,
    );
  }
  private call(
    action: "resources" | "availability" | "requests" | "status",
    lineUserId: string,
    payload: object = {},
    key?: string,
  ) {
    if (!/^U[0-9a-f]{32}$/.test(lineUserId))
      throw Error("invalid_line_identity");
    return this.http.json(
      "/priv/operations/line-booking/" + action,
      "POST",
      { lineUserId, ...payload },
      { idempotencyKey: key, maxBytes: 131072 },
    );
  }
  async resources(actor: string) {
    return identity
      .extend({ resources: z.array(resource).max(500) })
      .parse(await this.call("resources", actor));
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
