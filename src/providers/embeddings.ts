import {
  privateMode,
  readBinding,
  validateBinding,
  type PrivateBinding,
} from "./private-ai.ts";
import { UnbilledRejection } from "../agent/model.ts";
import OpenAI from "openai";
import {
  ManagedIdentityCredential,
  getBearerTokenProvider,
} from "@azure/identity";
import type { EmbeddingProvider } from "../search/embeddings.ts";
import { createOpenAiTransport, readOpenAiProxyUrl } from "./openai-proxy.ts";
export interface EmbeddingConfig extends Omit<EmbeddingProvider, "embed"> {
  responseModel: string;
  shared?: PrivateBinding;
  openaiKey?: string;
  openaiProxyUrl?: string;
  azureEndpoint?: string;
  identityClientId?: string;
}
export function loadEmbeddingConfig(
  env: NodeJS.ProcessEnv,
): EmbeddingConfig | undefined {
  if (![undefined, "true", "false"].includes(env.EMBEDDING_ENABLED))
    throw new Error("invalid_embedding_config");
  if (env.EMBEDDING_ENABLED !== "true") return;
  const required = (key: string) => {
    const value = env[key]?.trim();
    if (!value) throw new Error("invalid_embedding_config");
    return value;
  };
  try {
    const provider = required("EMBEDDING_PROVIDER");
    if (provider !== "openai" && provider !== "azure") throw new Error();
    const config: EmbeddingConfig = {
      provider,
      model: required("EMBEDDING_MODEL"),
      responseModel: required("EMBEDDING_RESPONSE_MODEL"),
      version: required("EMBEDDING_VERSION"),
      dimensions: Number(required("EMBEDDING_DIMENSIONS")),
      inputMicrosPerMillion: Number(
        required("EMBEDDING_INPUT_MICROS_PER_MILLION"),
      ),
      ...(privateMode(env)
        ? { shared: readBinding(env, "EMBEDDING") }
        : provider === "openai"
          ? {
              openaiKey: required("OPENAI_API_KEY"),
              openaiProxyUrl: readOpenAiProxyUrl(env.OPENAI_PROXY_URL),
            }
          : {
              azureEndpoint: required("AZURE_OPENAI_ENDPOINT"),
              identityClientId: required("AZURE_CLIENT_ID"),
            }),
    };
    validate(config);
    return config;
  } catch {
    throw new Error("invalid_embedding_config");
  }
}
function validate(config: EmbeddingConfig) {
  for (const s of [config.model, config.responseModel, config.version])
    if (!/^[A-Za-z0-9_.-]{1,100}$/.test(s))
      throw new Error("invalid_embedding_config");
  if (
    !Number.isSafeInteger(config.dimensions) ||
    config.dimensions < 1 ||
    config.dimensions > 2000 ||
    !Number.isSafeInteger(config.inputMicrosPerMillion) ||
    config.inputMicrosPerMillion <= 0
  )
    throw new Error("invalid_embedding_config");
  if (config.shared) {
    validateBinding(config.shared);
    if (
      config.provider !== "openai" ||
      config.model !== "text-embedding-3-small" ||
      config.responseModel !== config.model ||
      config.version !== "shared-text-embedding-3-small-v1" ||
      config.dimensions !== 1536 ||
      config.inputMicrosPerMillion !== 20000 ||
      config.openaiKey ||
      config.openaiProxyUrl ||
      config.azureEndpoint ||
      config.identityClientId
    )
      throw Error("invalid_embedding_config");
    return;
  }
  if (config.version === "shared-text-embedding-3-small-v1")
    throw Error("invalid_embedding_config");
  if (config.provider === "openai") {
    readOpenAiProxyUrl(config.openaiProxyUrl);
    if (!config.openaiKey) throw new Error("invalid_embedding_config");
  } else if (config.provider === "azure") {
    const url = new URL(config.azureEndpoint ?? "");
    if (
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      url.port ||
      url.pathname !== "/openai/v1/" ||
      !/^[a-z0-9-]+\.(openai\.azure\.com|services\.ai\.azure\.com)$/.test(
        url.hostname,
      ) ||
      !config.identityClientId
    )
      throw new Error("invalid_embedding_config");
  } else throw new Error("invalid_embedding_config");
}
export function createEmbeddingProvider(
  config: EmbeddingConfig,
  fetcher: typeof fetch = fetch,
  azureToken?: () => Promise<string>,
): EmbeddingProvider & { close(): Promise<void> } {
  validate(config);
  if (config.shared) return sharedEmbedding(config, config.shared, fetcher);
  const transport = createOpenAiTransport(
    config.provider === "openai" ? config.openaiProxyUrl : undefined,
    fetcher,
  );
  const client = new OpenAI({
    apiKey:
      config.provider === "openai"
        ? config.openaiKey!
        : (azureToken ??
          getBearerTokenProvider(
            new ManagedIdentityCredential(config.identityClientId!),
            "https://cognitiveservices.azure.com/.default",
          )),
    ...(config.provider === "azure" ? { baseURL: config.azureEndpoint } : {}),
    maxRetries: 0,
    timeout: 40000,
    logLevel: "off",
    fetch: transport.fetch,
  });
  return {
    close: transport.close,
    version: config.version,
    provider: config.provider,
    model: config.model,
    responseModel: config.responseModel,
    dimensions: config.dimensions,
    inputMicrosPerMillion: config.inputMicrosPerMillion,
    embed: async (text, signal) => {
      const result = await client.embeddings.create(
        {
          model: config.model,
          input: text,
          dimensions: config.dimensions,
          encoding_format: "float",
        },
        { signal },
      );
      if (
        result.model !== config.responseModel ||
        !result.usage ||
        !Number.isSafeInteger(result.usage.prompt_tokens) ||
        result.usage.prompt_tokens < 0 ||
        result.usage.total_tokens !== result.usage.prompt_tokens
      )
        throw new Error("embedding_identity_or_usage_unknown");
      if (
        !Array.isArray(result.data) ||
        result.data.length !== text.length ||
        new Set(result.data.map((r) => r.index)).size !== text.length ||
        result.data.some(
          (r) =>
            !Number.isInteger(r.index) || r.index < 0 || r.index >= text.length,
        )
      )
        throw new Error("invalid_embedding_response");
      return {
        vectors: [...result.data]
          .sort((a, b) => a.index - b.index)
          .map((r) => r.embedding),
        inputTokens: result.usage.prompt_tokens,
      };
    },
  };
}

function sharedEmbedding(
  config: EmbeddingConfig,
  binding: PrivateBinding,
  fetcher: typeof fetch,
): EmbeddingProvider & { close(): Promise<void> } {
  const {
    model,
    responseModel,
    provider,
    version,
    dimensions,
    inputMicrosPerMillion,
  } = config;
  const { origin, token } = binding;
  return {
    model,
    responseModel,
    provider,
    version,
    dimensions,
    inputMicrosPerMillion,
    close: async () => {},
    embed: async (text, signal, admission) => {
      if (
        !admission ||
        !text.length ||
        text.length > 4 ||
        text.some((x) => !x || Buffer.byteLength(x) > 2000)
      )
        throw new UnbilledRejection("invalid_embedding_input");
      const body = JSON.stringify({
        input: text,
        model,
        dimensions,
        encoding_format: "float",
      });
      const send = async (resume: boolean) => {
        try {
          return await fetcher(origin + "/priv/v1/embedding/embeddings", {
            method: "POST",
            signal,
            redirect: "error",
            body,
            headers: {
              "content-type": "application/json",
              authorization: "Bearer " + token,
              "x-request-id": admission.id,
              "x-ai-embedding-version": version,
              "x-ai-expected-openai": model,
              "x-ai-expected-azure": model,
              ...(resume ? { "x-ai-continue": "azure" } : {}),
            },
          });
        } catch {
          throw Error("embedding_outcome_unknown");
        }
      };
      let response = await send(false);
      let selected: "openai" | "azure" = "openai";
      if (
        response.status === 409 &&
        response.headers.get("x-ai-continue") === "azure" &&
        response.headers.get("x-ai-outcome") === "unbilled"
      ) {
        try {
          await response.body?.cancel();
          signal.throwIfAborted();
          await admission.beforeAzure();
          signal.throwIfAborted();
        } catch {
          throw new UnbilledRejection("embedding_continuation_denied");
        }
        selected = "azure";
        response = await send(true);
      }
      if (
        response.status !== 200 ||
        response.headers.get("x-ai-provider") !== selected ||
        response.headers.get("x-ai-model") !== model
      ) {
        await response.body?.cancel();
        if (!response.ok && response.headers.get("x-ai-outcome") === "unbilled")
          throw new UnbilledRejection("embedding_rejected");
        throw Error("embedding_outcome_unknown");
      }
      try {
        const result =
          (await response.json()) as OpenAI.CreateEmbeddingResponse;
        if (
          result.model !== model ||
          !Number.isSafeInteger(result.usage.prompt_tokens) ||
          result.usage.prompt_tokens <= 0 ||
          result.usage.total_tokens !== result.usage.prompt_tokens ||
          !Array.isArray(result.data) ||
          result.data.length !== text.length
        )
          throw Error();
        const vectors = result.data
          .sort((a, b) => a.index - b.index)
          .map(({ index, embedding: v }, i) => {
            if (
              index !== i ||
              !Array.isArray(v) ||
              v.length !== dimensions ||
              v.some(
                (n) => !Number.isFinite(n) || !Number.isFinite(Math.fround(n)),
              ) ||
              !v.some((n) => Math.fround(n) !== 0)
            )
              throw Error();
            return v;
          });
        return {
          vectors,
          inputTokens: result.usage.prompt_tokens,
          provider: selected,
        };
      } catch {
        throw Error("invalid_embedding_response");
      }
    },
  };
}
