import { randomUUID } from "node:crypto";
import { object } from "../domain/events.ts";
export class DependencyError extends Error {
  readonly status: number;
  readonly publicCode?: string;
  constructor(status = 0, publicCode?: string) {
    super("dependency_unavailable");
    this.status = status;
    this.publicCode = publicCode;
  }
}
export class ServiceClient {
  readonly origin: URL;
  readonly headers:
    | Record<string, string>
    | ((signal: AbortSignal) => Promise<Record<string, string>>);
  readonly fetcher: typeof fetch;
  constructor(
    origin: string,
    headers:
      | Record<string, string>
      | ((signal: AbortSignal) => Promise<Record<string, string>>),
    fetcher: typeof fetch = fetch,
  ) {
    this.origin = new URL(origin);
    if (
      this.origin.protocol !== "https:" ||
      this.origin.username ||
      this.origin.password ||
      this.origin.pathname !== "/" ||
      this.origin.search ||
      this.origin.hash
    )
      throw new Error("invalid_service_origin");
    this.headers = headers;
    this.fetcher = fetcher;
  }
  async requestHeaders(signal: AbortSignal): Promise<Record<string, string>> {
    try {
      return typeof this.headers === "function"
        ? await this.headers(signal)
        : this.headers;
    } catch {
      throw new DependencyError();
    }
  }
  async json(
    path: string,
    method: "GET" | "POST" | "PUT" | "DELETE",
    body?: unknown,
    options: {
      idempotencyKey?: string;
      timeoutMs?: number;
      actorUserId?: string;
      ifMatch?: number;
      maxBytes?: number;
      publicErrors?: ReadonlyMap<string, number>;
    } = {},
  ): Promise<Record<string, unknown>> {
    if (!path.startsWith("/") || path.startsWith("//") || path.includes("\\"))
      throw new Error("invalid_service_path");
    try {
      const signal = AbortSignal.timeout(options.timeoutMs ?? 2000);
      const headers = await this.requestHeaders(signal);
      const response = await this.fetcher(new URL(path, this.origin), {
        method,
        redirect: "error",
        signal,
        headers: {
          ...headers,
          ...(options.ifMatch === undefined
            ? {}
            : { "If-Match": `"${options.ifMatch}"` }),
          ...(options.actorUserId
            ? { "X-HHC-Actor-ID": options.actorUserId }
            : {}),
          ...(options.idempotencyKey
            ? { "Idempotency-Key": options.idempotencyKey }
            : {}),
          "content-type": "application/json",
          "X-HHC-Request-ID": randomUUID().replaceAll("-", ""),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return await readJson(response, options.maxBytes, options.publicErrors);
    } catch (error) {
      if (error instanceof DependencyError) throw error;
      throw new DependencyError();
    }
  }
}

export async function readJson(
  response: Response,
  maxBytes = 32768,
  publicErrors?: ReadonlyMap<string, number>,
): Promise<Record<string, unknown>> {
  if (response.status === 204) return {};
  if (!response.ok && publicErrors && response.body) {
    let code: unknown;
    try {
      const error = (await boundedJson(response.body, 1024)).error;
      code = typeof error === "string" ? error : object(error).code;
    } catch {
      /* An upstream body is optional. Only expose recognized status/code pairs. */
    }
    throw new DependencyError(
      response.status,
      typeof code === "string" && publicErrors.get(code) === response.status
        ? code
        : undefined,
    );
  }
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new DependencyError(response.status);
  }
  return boundedJson(response.body, maxBytes);
}
async function boundedJson(body: ReadableStream<Uint8Array>, maxBytes: number) {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) throw new Error();
      chunks.push(value);
    }
  } finally {
    await reader.cancel();
  }
  return object(JSON.parse(Buffer.concat(chunks).toString("utf8")));
}
