import { randomUUID } from "node:crypto";
import OpenAI from "openai";
import { OpenAIResponsesModel, setTracingDisabled } from "@openai/agents";
import {
  ManagedIdentityCredential,
  getBearerTokenProvider,
} from "@azure/identity";
import { z } from "zod";
import type { Price } from "./budgets.ts";
import { UnbilledRejection, type ModelProviders } from "./model.ts";
import {
  createOpenAiTransport,
  readOpenAiProxyUrl,
} from "../providers/openai-proxy.ts";
setTracingDisabled(true);
const tariff = z
  .object({
    inputMicrosPerMillion: z.number().int().positive().safe(),
    outputMicrosPerMillion: z.number().int().positive().safe(),
    cachedInputMicrosPerMillion: z.number().int().nonnegative().safe(),
    cacheWriteMicrosPerMillion: z.number().int().positive().safe(),
    cacheWriteLongMicrosPerMillion: z.number().int().positive().safe(),
  })
  .strict();
interface SharedConfig {
  shared: { origin: string; token: string };
  openaiModel: string;
  azureDeployment: string;
  openaiPrice: Price;
  azurePrice: Price;
  openaiProxyUrl?: never;
}
export type AgentConfig = SharedConfig | DirectConfig;
interface DirectConfig {
  openaiKey: string;
  openaiModel: string;
  openaiProxyUrl?: string;
  azureEndpoint: string;
  azureDeployment: string;
  identityClientId: string;
  openaiPrice: Price;
  azurePrice: Price;
}
export function loadAgentConfig(
  env: NodeJS.ProcessEnv,
): AgentConfig | undefined {
  if (![undefined, "false", "true"].includes(env.AGENT_ENABLED))
    throw new Error("invalid_agent_config");
  if (env.AGENT_ENABLED !== "true") return;
  const value = (key: string) => {
    const v = env[key]?.trim();
    if (!v) throw new Error("invalid_agent_config");
    return v;
  };
  try {
    if (env.HHC_AI_URL !== undefined || env.HHC_AI_LINE_TOKEN !== undefined) {
      const config: SharedConfig = {
        shared: {
          origin: value("HHC_AI_URL"),
          token: value("HHC_AI_LINE_TOKEN"),
        },
        openaiModel: value("OPENAI_MODEL"),
        azureDeployment: value("AZURE_OPENAI_DEPLOYMENT"),
        openaiPrice: tariff.parse(JSON.parse(value("OPENAI_TARIFF_JSON"))),
        azurePrice: tariff.parse(JSON.parse(value("AZURE_OPENAI_TARIFF_JSON"))),
      };
      // Reject a misbound secret before any request leaves this process.
      const otherSecrets = [
        "REPLY_ENCRYPTION_KEY",
        "ASSET_SOURCE_GATE_TOKEN",
        "HARNESS_GATEWAY_PRIVATE_TOKEN",
        "ACCOUNT_HARNESS_PRIVATE_TOKEN",
        "AUDIT_HARNESS_TOKEN",
        "OPERATIONS_BOOKING_TOKEN",
        "OPENAI_API_KEY",
        "AZURE_OPENAI_API_KEY",
        "LINE_CHANNEL_SECRET",
        "LINE_API_ACCESS_TOKEN",
        "LINE_DOWNLOAD_ACCESS_TOKEN",
        "BOOKING_VEHICLE_CHANNEL_SECRET",
        "BOOKING_VEHICLE_ACCESS_TOKEN",
        "BOOKING_VENUE_CHANNEL_SECRET",
        "BOOKING_VENUE_ACCESS_TOKEN",
      ];
      if (
        otherSecrets.some((name) => env[name]?.trim() === config.shared.token)
      )
        throw Error("invalid_agent_config");
      validatePrivate(config);
      return config;
    }
    const config = {
      openaiKey: value("OPENAI_API_KEY"),
      openaiModel: value("OPENAI_MODEL"),
      openaiProxyUrl: readOpenAiProxyUrl(env.OPENAI_PROXY_URL),
      azureEndpoint: value("AZURE_OPENAI_ENDPOINT"),
      azureDeployment: value("AZURE_OPENAI_DEPLOYMENT"),
      identityClientId: value("AZURE_CLIENT_ID"),
      openaiPrice: tariff.parse(JSON.parse(value("OPENAI_TARIFF_JSON"))),
      azurePrice: tariff.parse(JSON.parse(value("AZURE_OPENAI_TARIFF_JSON"))),
    };
    validate(config);
    return config;
  } catch {
    throw new Error("invalid_agent_config");
  }
}
function validate(config: DirectConfig) {
  readOpenAiProxyUrl(config.openaiProxyUrl);
  const url = new URL(config.azureEndpoint);
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== "/openai/v1/" ||
    !/^[a-z0-9-]+\.(openai\.azure\.com|services\.ai\.azure\.com)$/.test(
      url.hostname,
    ) ||
    url.port
  )
    throw new Error("invalid_agent_endpoint");
  for (const model of [config.openaiModel, config.azureDeployment])
    if (!/^[A-Za-z0-9_.-]{1,128}$/.test(model))
      throw new Error("invalid_agent_model");
  tariff.parse(config.openaiPrice);
  tariff.parse(config.azurePrice);
}
export function createModelProviders(
  config: AgentConfig,
  fetcher: typeof fetch = fetch,
  azureToken?: () => Promise<string>,
): ModelProviders & { close(): Promise<void> } {
  if ("shared" in config) return sharedProviders(config, fetcher);
  validate(config);
  const token =
    azureToken ??
    getBearerTokenProvider(
      new ManagedIdentityCredential(config.identityClientId),
      "https://cognitiveservices.azure.com/.default",
    );
  const common = {
    maxRetries: 0,
    timeout: 40000,
    fetch: fetcher,
    logLevel: "off" as const,
  };
  const transport = createOpenAiTransport(config.openaiProxyUrl, fetcher);
  const primary = new OpenAI({
    ...common,
    apiKey: config.openaiKey,
    fetch: transport.fetch,
  });
  const secondary = new OpenAI({
    ...common,
    baseURL: config.azureEndpoint,
    apiKey: token,
  });
  return {
    close: transport.close,
    openai: {
      model: new OpenAIResponsesModel(primary, config.openaiModel),
      name: config.openaiModel,
      price: config.openaiPrice,
    },
    azure: {
      model: new OpenAIResponsesModel(secondary, config.azureDeployment),
      name: config.azureDeployment,
      price: config.azurePrice,
    },
  };
}

function validatePrivate(c: SharedConfig) {
  const u = new URL(c.shared.origin);
  if (
    u.protocol !== "https:" ||
    u.origin !== c.shared.origin ||
    !/^hhc-ai-api\.internal(?:\.[a-z0-9-]+\.[a-z0-9-]+\.azurecontainerapps\.io)?$/.test(
      u.host,
    ) ||
    !/^[a-zA-Z0-9_.~-]{32,256}$/.test(c.shared.token) ||
    ![c.openaiModel, c.azureDeployment].every((m) =>
      /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(m),
    )
  )
    throw Error("invalid_agent_config");
}

function sharedProviders(
  c: SharedConfig,
  fetcher: typeof fetch,
): ModelProviders & { close(): Promise<void> } {
  validatePrivate(c);
  const endpoint = c.shared.origin + "/priv/v1/line";
  // Per-call metadata stays local to the request, including concurrent group turns.
  function model(
    onResult: (provider: "openai" | "azure") => void,
    requestId?: string,
    onRejected?: () => void,
    beforeAzure?: () => Promise<void>,
  ) {
    const client = new OpenAI({
      baseURL: endpoint,
      apiKey: "private-service",
      timeout: 40000,
      maxRetries: 0,
      logLevel: "off",
      fetch: async (input, init) => {
        if (
          String(input) !== endpoint + "/responses" ||
          init?.method !== "POST" ||
          typeof init.body !== "string"
        )
          throw Error("invalid_private_request");
        const id = requestId ?? randomUUID();
        const send = (resume = false) =>
          fetcher(endpoint + "/responses", {
            method: "POST",
            redirect: "error",
            signal: init.signal,
            body: init.body,
            headers: {
              "content-type": "application/json",
              authorization: "Bearer " + c.shared.token,
              "x-request-id": id,
              ...(resume ? { "x-ai-continue": "azure" } : {}),
              "x-ai-expected-openai": c.openaiModel,
              "x-ai-expected-azure": c.azureDeployment,
            },
          });
        let response = await send();
        let resumed = false;
        if (
          response.status === 409 &&
          response.headers.get("x-ai-continue") === "azure" &&
          response.headers.get("x-ai-outcome") === "unbilled" &&
          beforeAzure
        ) {
          try {
            await response.body?.cancel();
            init.signal?.throwIfAborted();
            await beforeAzure();
            init.signal?.throwIfAborted();
          } catch {
            onRejected?.();
            throw Error("continuation_rejected");
          }
          resumed = true;
          response = await send(true);
        }
        if (!response.ok && response.headers.get("x-ai-outcome") === "unbilled")
          onRejected?.();
        if (response.ok) {
          const selected = response.headers.get("x-ai-provider");
          if (
            selected !== (resumed ? "azure" : "openai") ||
            response.headers.get("x-ai-model") !==
              (selected === "azure" ? c.azureDeployment : c.openaiModel)
          )
            throw Error("unexpected_private_route");
          onResult(selected);
        }
        return response;
      },
    });
    return new OpenAIResponsesModel(client, c.openaiModel);
  }
  const adapter = model(() => {});
  return {
    close: async () => {},
    openai: { model: adapter, name: c.openaiModel, price: c.openaiPrice },
    azure: { model: adapter, name: c.azureDeployment, price: c.azurePrice },
    shared: async (request, id, beforeAzure) => {
      let unbilled = false;
      let provider: "openai" | "azure" | undefined;
      const response = await model(
        (selected) => {
          provider = selected;
        },
        id,
        () => {
          unbilled = true;
        },
        beforeAzure,
      )
        .getResponse(request)
        .catch((err: unknown) => {
          if (unbilled) throw new UnbilledRejection("private_request_rejected");
          throw err;
        });
      if (!provider) throw Error("unknown_private_route");
      return { response, provider };
    },
  };
}
