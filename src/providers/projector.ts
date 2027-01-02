import { randomUUID } from "node:crypto";
import { Agent, fetch as undiciFetch } from "undici";
import { z } from "zod";
import { readJson, DependencyError } from "./http.ts";

export const projectorTarget = z.enum(["left", "center"]);
export type ProjectorTarget = z.infer<typeof projectorTarget>;
export const projectorOperation = z.enum([
  "projector_get_status",
  "projector_power_on",
  "projector_power_off",
  "projector_set_input",
  "projector_set_mute",
]);
export type ProjectorOperation = z.infer<typeof projectorOperation>;
export const projectorArguments = z
  .object({
    target: projectorTarget,
    input: z
      .string()
      .regex(/^[1-6][1-9A-Z]$/)
      .optional(),
    mute: z.enum(["on", "off"]).optional(),
  })
  .strict();
export type ProjectorArguments = z.infer<typeof projectorArguments>;
const credential = z.string().regex(/^[A-Za-z0-9_-]{32,256}$/);
export const projectorConfig = z
  .object({
    endpoint: z.string().max(512),
    read: credential,
    control: credential,
    ca: z.string().min(1).max(32768),
  })
  .strict();
export type ProjectorConfig = z.infer<typeof projectorConfig>;
const id = z.uuid({ version: "v4" });
const resultSchema = z
  .object({
    target: projectorTarget,
    power: z.enum(["standby", "on", "cooling", "warming", "unknown"]),
    input: z
      .string()
      .regex(/^[1-6][1-9A-Z]$/)
      .optional(),
    inputs: z
      .array(z.string().regex(/^[1-6][1-9A-Z]$/))
      .max(32)
      .optional(),
    mute: z.enum(["11", "21", "30", "31"]).optional(),
    observed_at: z.string().datetime({ offset: true }),
    outcome: z.enum(["observed", "applied", "unknown"]),
  })
  .strict();
export type ProjectorResult = z.infer<typeof resultSchema>;

export function validateProjectorArguments(
  tool: ProjectorOperation,
  args: unknown,
): ProjectorArguments {
  const a = projectorArguments.parse(args);
  if (
    tool === "projector_set_input"
      ? !a.input || a.mute !== undefined
      : tool === "projector_set_mute"
        ? !a.mute || a.input !== undefined
        : a.input !== undefined || a.mute !== undefined
  )
    throw Error("invalid_projector_arguments");
  return a;
}

// The destination and credentials come from the deployment only. The MCP service
// accepts a single authenticated tool call; no redirects, retries or model URLs.
export class ProjectorClient {
  readonly endpoint: string;
  private readonly credentials: ProjectorConfig;
  private readonly fetcher: typeof fetch;
  constructor(raw: ProjectorConfig, fixture?: typeof fetch) {
    const config = projectorConfig.parse(raw),
      url = new URL(config.endpoint);
    if (
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      url.pathname !== "/mcp" ||
      url.search ||
      url.hash ||
      config.read === config.control
    )
      throw Error("invalid_projector_config");
    this.credentials = config;
    this.endpoint = url.toString();
    if (fixture) this.fetcher = fixture;
    else {
      const dispatcher = new Agent({
        connections: 2,
        connect: {
          ca: config.ca,
          rejectUnauthorized: true,
          minVersion: "TLSv1.3",
        },
        connectTimeout: 5000,
        headersTimeout: 12000,
        bodyTimeout: 12000,
      });
      this.fetcher = ((input, init) =>
        undiciFetch(
          input as Parameters<typeof undiciFetch>[0],
          { ...init, dispatcher, redirect: "error" } as Parameters<
            typeof undiciFetch
          >[1],
        ) as unknown as Promise<Response>) as typeof fetch;
    }
  }
  status(target: ProjectorTarget) {
    return this.call("projector_get_status", { target });
  }
  execute(
    tool: Exclude<ProjectorOperation, "projector_get_status">,
    args: unknown,
    requestId: string,
    expected: string,
    deadline: Date,
    guard: () => Promise<void>,
  ) {
    return this.call(tool, args, { requestId, expected, deadline, guard });
  }
  private async call(
    tool: ProjectorOperation,
    args: unknown,
    confirmation?: {
      requestId: string;
      expected: string;
      deadline: Date;
      guard: () => Promise<void>;
    },
  ): Promise<ProjectorResult> {
    projectorOperation.parse(tool);
    const a = validateProjectorArguments(tool, args),
      write = tool !== "projector_get_status";
    const requestId = confirmation?.requestId;
    if (
      write !== Boolean(confirmation) ||
      (confirmation &&
        (!id.safeParse(requestId).success ||
          !confirmation.expected ||
          confirmation.expected.length > 256 ||
          confirmation.deadline.getTime() <= Date.now()))
    )
      throw Error("invalid_projector_request");
    const token = write ? this.credentials.control : this.credentials.read,
      signal = AbortSignal.timeout(
        Math.min(
          18000,
          confirmation
            ? Math.max(1, confirmation.deadline.getTime() - Date.now())
            : 18000,
        ),
      );
    let protocol = "2025-11-25";
    const send = async (
      method: string,
      params: object,
      notification = false,
    ) => {
      const rpcId = randomUUID(),
        response = await this.fetcher(this.endpoint, {
          method: "POST",
          redirect: "error",
          signal,
          headers: {
            authorization: `Bearer ${token}`,
            accept: "application/json, text/event-stream",
            "content-type": "application/json",
            "MCP-Protocol-Version": protocol,
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            ...(notification ? {} : { id: rpcId }),
            method,
            params,
          }),
        });
      if (notification) {
        if (response.status !== 202) {
          await response.body?.cancel();
          throw new DependencyError();
        }
        await response.body?.cancel();
        return {};
      }
      const body = await readJson(response, 16384);
      if (
        body.jsonrpc !== "2.0" ||
        body.id !== rpcId ||
        body.error !== undefined ||
        typeof body.result !== "object" ||
        body.result === null ||
        Array.isArray(body.result)
      )
        throw new DependencyError();
      return body.result as Record<string, unknown>;
    };
    try {
      const initialized = await send("initialize", {
        protocolVersion: protocol,
        capabilities: {},
        clientInfo: { name: "hhc-line-harness", version: "1" },
      });
      if (
        !["2025-11-25", "2025-06-18", "2025-03-26"].includes(
          String(initialized.protocolVersion),
        )
      )
        throw new DependencyError();
      protocol = String(initialized.protocolVersion);
      await send("notifications/initialized", {}, true);
      if (confirmation) {
        await confirmation.guard();
        signal.throwIfAborted();
      }
      const expiration = confirmation
        ? new Date(
            Math.min(confirmation.deadline.getTime(), Date.now() + 15000),
          ).toISOString()
        : undefined;
      const result = await send("tools/call", {
        name: tool,
        arguments: {
          ...a,
          ...(confirmation
            ? {
                request_id: requestId,
                expected_state: confirmation.expected,
                expires_at: expiration,
              }
            : {}),
        },
      });
      if (
        result.isError === true ||
        !Array.isArray(result.content) ||
        result.content.length !== 1 ||
        result.content[0]?.type !== "text" ||
        typeof result.content[0]?.text !== "string"
      )
        throw new DependencyError();
      const parsed = resultSchema.parse(JSON.parse(result.content[0].text));
      if (parsed.target !== a.target || parsed.outcome === "unknown")
        throw new DependencyError();
      return parsed;
    } catch {
      throw new DependencyError();
    }
  }
}
