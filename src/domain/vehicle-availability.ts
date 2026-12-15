import { DependencyError } from "../providers/http.ts";
import type { BookingClient, BookingResource } from "../providers/booking.ts";

// Date.parse normalizes timezone offsets but truncates PostgreSQL microseconds.
export function compareInstants(
  left: string,
  right: string,
  rightOffsetMs = 0,
) {
  const milliseconds = Date.parse(left) - Date.parse(right) - rightOffsetMs;
  if (milliseconds) return milliseconds;
  const remainder = (value: string) =>
    (value.match(/\.(\d+)/)?.[1] ?? "").slice(3).replace(/0+$/, "");
  const a = remainder(left),
    b = remainder(right);
  return a < b ? -1 : a > b ? 1 : 0;
}

// Query only the caller's eligible vehicles from this booking group. One
// unavailable upstream response must never make an unknown vehicle look free.
export async function availableVehicles(
  client: Pick<BookingClient, "availability">,
  actor: string,
  identity: { actorUserId: string; bindingGeneration: number },
  vehicles: BookingResource[],
  from: string,
  to: string,
  mayStartBatch: () => boolean,
) {
  const free: BookingResource[] = [];
  let incomplete = false;
  const candidates = vehicles.filter((car) => !car.temporaryUnavailable);
  for (let index = 0; index < candidates.length; index += 4) {
    if (!mayStartBatch()) {
      incomplete = true;
      break;
    }
    const batch = candidates.slice(index, index + 4);
    const windows = await Promise.allSettled(
      batch.map((car) => client.availability(actor, car.key, from, to)),
    );
    for (const [i, result] of windows.entries()) {
      if (result.status === "rejected") {
        if (
          result.reason instanceof DependencyError &&
          result.reason.publicCode === "vehicle_unavailable"
        )
          continue;
        incomplete = true;
        continue;
      }
      const window = result.value;
      if (
        window.actorUserId !== identity.actorUserId ||
        window.bindingGeneration !== identity.bindingGeneration
      ) {
        throw Error("booking_binding_changed");
      }
      if (window.temporaryUnavailable) continue;
      if (
        window.busyIntervals.some(
          (slot) => compareInstants(slot.endsAt, slot.startsAt) <= 0,
        )
      ) {
        incomplete = true;
        continue;
      }
      if (
        !window.busyIntervals.some(
          (slot) =>
            compareInstants(slot.startsAt, to) < 0 &&
            compareInstants(slot.endsAt, from) > 0,
        )
      ) {
        free.push(batch[i]!);
      }
    }
  }
  return { free, incomplete };
}
