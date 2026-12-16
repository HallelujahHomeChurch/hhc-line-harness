import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import { z } from "zod";

const message = z.object({
  type: z.literal("message"),
  timestamp: z.number().int(),
  source: z.object({
    type: z.literal("group"),
    groupId: z.string().regex(/^C[a-f0-9]{32}$/),
  }),
  message: z.object({ type: z.literal("text"), text: z.string() }),
});

// Ephemeral pairing only. This never registers a group or enables intake.
export class VehicleProof {
  private current?: { since: number; code: string; group?: string };
  private expiry?: NodeJS.Timeout;
  private now: () => number;
  constructor(now: () => number = Date.now) {
    this.now = now;
  }
  private live() {
    if (this.current && this.now() - this.current.since >= 300000) this.clear();
    return this.current;
  }
  private clear() {
    this.current = undefined;
    clearTimeout(this.expiry);
  }
  control(verb: string) {
    const current = this.live();
    if (verb === "clear") {
      this.clear();
      return "idle";
    }
    if (verb === "read")
      return current?.group ?? (current ? "pending" : "idle");
    if (verb !== "start" || current) return "busy";
    const code = randomBytes(16).toString("hex");
    this.current = { since: this.now(), code };
    this.expiry = setTimeout(() => this.clear(), 300000).unref();
    return code;
  }
  // Caller has verified the raw signature and exact bot destination.
  accept(events: unknown[]) {
    const current = this.live();
    if (!current || current.group || events.length > 100) return false;
    const matches = new Set<string>();
    for (const raw of events) {
      const result = message.safeParse(raw);
      if (!result.success) continue;
      const e = result.data;
      if (
        e.timestamp >= current.since &&
        e.timestamp <= this.now() + 5000 &&
        e.message.text === "腓利連線驗證 " + current.code + "（無需回覆）"
      )
        matches.add(e.source.groupId);
    }
    if (matches.size !== 1) return false;
    current.group = [...matches][0]!;
    current.code = "";
    return true;
  }
}

// Only processes with access to the same container user's private directory.
export async function serveProof(proof: VehicleProof) {
  const dir = await mkdtemp("/tmp/hhc-vehicle-proof-");
  const path = dir + "/control";
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    socket.on("error", () => socket.destroy());
    socket.setTimeout(3000, () => socket.destroy());
    let request = "";
    socket.on("data", (data) => {
      if (request.length + data.length > 5) {
        socket.destroy();
        return;
      }
      request += data.toString("utf8");
    });
    socket.on("end", () => socket.end(proof.control(request)));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, () => resolve());
  });
  return {
    path,
    async close() {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      proof.control("clear");
      await rm(dir, { recursive: true, force: true });
    },
  };
}

export function controlProof(path: string, verb: string) {
  return new Promise<string>((resolve, reject) => {
    const client = createConnection(path);
    client.on("error", reject);
    client.setTimeout(3000, () => client.destroy(Error("timeout")));
    let result = "";
    client.on("data", (chunk) => {
      result += chunk.toString("utf8");
    });
    client.on("end", () => resolve(result));
    client.end(verb);
  });
}

// Operator support is optional even on a standby replica.
export async function openVehicleProof(listen = serveProof) {
  try {
    const proof = new VehicleProof();
    const local = await listen(proof);
    return { proof, close: local.close };
  } catch {
    process.stderr.write("vehicle_proof_unavailable\n");
    return undefined;
  }
}
