import assert from "node:assert/strict";
import test from "node:test";
import {
  createModelProviders,
  loadAgentConfig,
} from "../src/agent/providers.ts";
import { Agent, Runner } from "@openai/agents";
const rates = {
  inputMicrosPerMillion: 1000000,
  outputMicrosPerMillion: 5000000,
  cachedInputMicrosPerMillion: 50000,
  cacheWriteMicrosPerMillion: 1250000,
  cacheWriteLongMicrosPerMillion: 2500000,
};
test("models are opt-in and require explicit deployments and tariff snapshots", () => {
  assert.equal(loadAgentConfig({}), undefined);
  assert.throws(() => loadAgentConfig({ AGENT_ENABLED: "yes" }));
  assert.throws(() => loadAgentConfig({ AGENT_ENABLED: "true" }));
});
test("official Responses adapters never retry, store responses or export sensitive traces", async () => {
  const seen: { url: string; body: Record<string, unknown> }[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    seen.push({ url: String(input), body: JSON.parse(String(init?.body)) });
    return new Response(
      JSON.stringify({
        error: { message: "unavailable", type: "server_error" },
      }),
      { status: 503, headers: { "content-type": "application/json" } },
    );
  };
  const providers = createModelProviders(
    {
      openaiKey: "synthetic",
      openaiModel: "gpt-6.1-terra",
      azureEndpoint: "https://fixture.openai.azure.com/openai/v1/",
      azureDeployment: "fixture-deployment",
      identityClientId: "fixture",
      openaiPrice: rates,
      azurePrice: rates,
    },
    fetcher,
    async () => "synthetic-entra-token",
  );
  const runner = new Runner({
    tracingDisabled: true,
    traceIncludeSensitiveData: false,
    modelSettings: {
      store: false,
      preserveRawUsage: true,
      retry: { maxRetries: 0 },
    },
  });
  await assert.rejects(
    runner.run(
      new Agent({ name: "fixture", model: providers.openai.model }),
      "private fixture",
    ),
    { status: 503 },
  );
  await assert.rejects(
    runner.run(
      new Agent({ name: "fixture", model: providers.azure.model }),
      "private fixture",
    ),
    { status: 503 },
  );
  assert.equal(seen.length, 2);
  assert.ok(seen[0]!.url.endsWith("/v1/responses"));
  assert.ok(seen[1]!.url.endsWith("/openai/v1/responses"));
  assert.equal(seen[0]!.body.store, false);
  assert.equal(seen[1]!.body.model, "fixture-deployment");
});
const privateEnv = {
  AGENT_ENABLED: "true",
  HHC_AI_URL: "https://hhc-ai-api.internal",
  HHC_AI_LINE_TOKEN: "x".repeat(40),
  OPENAI_MODEL: "gpt-6.1-terra",
  AZURE_OPENAI_DEPLOYMENT: "fixture",
  OPENAI_TARIFF_JSON: JSON.stringify(rates),
  AZURE_OPENAI_TARIFF_JSON: JSON.stringify(rates),
};
test("private agent uses a single authenticated, non-retrying request and no provider credentials", async () => {
  const config = loadAgentConfig(privateEnv)!;
  for (const url of [
    "",
    "http://fixture",
    "https://outside.invalid",
    "https://host/path",
    "https://host?query",
    "https://x@host",
  ])
    assert.throws(() => loadAgentConfig({ ...privateEnv, HHC_AI_URL: url }));
  assert.throws(() =>
    loadAgentConfig({ ...privateEnv, HHC_AI_LINE_TOKEN: "" }),
  );
  let attempts = 0;
  const p = createModelProviders(
    config,
    async (url, init) => {
      attempts++;
      assert.equal(
        String(url),
        "https://hhc-ai-api.internal/priv/v1/line/responses",
      );
      const headers = new Headers(init?.headers);
      assert.equal(
        headers.get("authorization"),
        "Bearer " + privateEnv.HHC_AI_LINE_TOKEN,
      );
      assert.equal(headers.get("api-key"), null);
      assert.ok(headers.get("x-request-id"));
      assert.equal(
        headers.get("x-ai-expected-openai"),
        privateEnv.OPENAI_MODEL,
      );
      assert.equal(
        headers.get("x-ai-expected-azure"),
        privateEnv.AZURE_OPENAI_DEPLOYMENT,
      );
      assert.equal(init?.redirect, "error");
      assert.equal(JSON.parse(String(init?.body)).store, false);
      return Response.json(
        { error: { message: "unavailable" } },
        { status: 429 },
      );
    },
    async () => {
      throw Error("unexpected Azure");
    },
  );
  const runner = new Runner({
    tracingDisabled: true,
    modelSettings: { store: false, retry: { maxRetries: 0 } },
  });
  await assert.rejects(
    runner.run(
      new Agent({ name: "fixture", model: p.openai.model }),
      "synthetic",
    ),
    { status: 429 },
  );
  assert.equal(attempts, 1);
  await p.close();
});
test("private chat preserves an independent embedding proxy when configured", async () => {
  const { loadEmbeddingConfig } =
    await import("../src/providers/embeddings.ts");
  const env = {
    ...privateEnv,
    EMBEDDING_ENABLED: "true",
    EMBEDDING_PROVIDER: "openai",
    EMBEDDING_MODEL: "fixture",
    EMBEDDING_RESPONSE_MODEL: "fixture",
    EMBEDDING_VERSION: "fixture-v1",
    EMBEDDING_DIMENSIONS: "3",
    EMBEDDING_INPUT_MICROS_PER_MILLION: "20",
    OPENAI_API_KEY: "synthetic",
    OPENAI_PROXY_URL: "https://fixture.invalid",
  };
  assert.ok(!("openaiKey" in loadAgentConfig(env)!));
  assert.equal(loadEmbeddingConfig(env)?.openaiProxyUrl, env.OPENAI_PROXY_URL);
});
test("only an unbilled challenge can resume the identical request after authorization", async () => {
  assert.throws(() =>
    loadAgentConfig({ ...privateEnv, OPENAI_MODEL: "-invalid" }),
  );
  for (const allowed of [true, false]) {
    let attempts = 0,
      checks = 0,
      body: unknown;
    const p = createModelProviders(
      loadAgentConfig(privateEnv)!,
      async (_, init) => {
        attempts++;
        const h = new Headers(init?.headers);
        assert.equal(h.get("x-request-id"), "fixture");
        if (attempts === 1) body = init?.body;
        else {
          assert.equal(h.get("x-ai-continue"), "azure");
          assert.equal(checks, 1);
          assert.equal(body, init?.body);
        }
        return Response.json(
          { error: { message: "quota" } },
          {
            status: 409,
            headers: { "x-ai-outcome": "unbilled", "x-ai-continue": "azure" },
          },
        );
      },
    );
    const runner = new Runner({
      tracingDisabled: true,
      modelSettings: { store: false, retry: { maxRetries: 0 } },
    });
    const agent = new Agent({
      name: "fixture",
      model: {
        getResponse: async (request) =>
          (
            await p.shared!(request, "fixture", async () => {
              checks++;
              if (!allowed) throw Error("revoked");
            })
          ).response,
        async *getStreamedResponse(): AsyncGenerator<never> {
          throw Error("streaming");
        },
      },
    });
    await assert.rejects(
      runner.run(agent, "synthetic"),
      /private_request_rejected/,
    );
    assert.equal(attempts, allowed ? 2 : 1);
    assert.equal(checks, 1);
    await p.close();
  }
});

test("private chat refuses credentials reused from unrelated workloads", () => {
  for (const field of [
    "REPLY_ENCRYPTION_KEY",
    "ACCOUNT_HARNESS_PRIVATE_TOKEN",
    "OPERATIONS_BOOKING_TOKEN",
    "OPENAI_API_KEY",
    "BOOKING_VENUE_ACCESS_TOKEN",
    "LINE_CHANNEL_SECRET",
  ]) {
    const repeated = "a".repeat(64);
    assert.throws(
      () =>
        loadAgentConfig({
          ...privateEnv,
          HHC_AI_LINE_TOKEN: repeated,
          [field]: " " + repeated + " ",
        }),
      /invalid_agent_config/,
    );
  }
});
