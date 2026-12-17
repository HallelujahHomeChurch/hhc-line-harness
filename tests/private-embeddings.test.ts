import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import {
  loadEmbeddingConfig,
  createEmbeddingProvider,
} from "../src/providers/embeddings.ts";
const model = "text-embedding-3-small";
const env = {
  HHC_AI_URL: "https://hhc-ai-api.internal",
  HHC_AI_EMBEDDING_TOKEN: "e".repeat(40),
  EMBEDDING_ENABLED: "true",
  EMBEDDING_PROVIDER: "openai",
  EMBEDDING_MODEL: model,
  EMBEDDING_RESPONSE_MODEL: model,
  EMBEDDING_VERSION: "shared-text-embedding-3-small-v1",
  EMBEDDING_DIMENSIONS: "1536",
  EMBEDDING_INPUT_MICROS_PER_MILLION: "20000",
};
test("private embedding rejects mixed/partial credentials and wrong index", () => {
  for (const bad of [
    { HHC_AI_URL: "https://other.invalid" },
    { HHC_AI_EMBEDDING_TOKEN: "" },
    { OPENAI_API_KEY: "x" },
    { HHC_AI_LINE_TOKEN: env.HHC_AI_EMBEDDING_TOKEN },
    { EMBEDDING_VERSION: "azure-text-embedding-3-small-v1" },
    { EMBEDDING_DIMENSIONS: "128" },
  ])
    assert.throws(() => loadEmbeddingConfig({ ...env, ...bad }));
});
test("only an approved and unbilled Azure continuation can retrieve vectors", async () => {
  for (const mode of ["ok", "denied", "limit", "model", "shape"]) {
    let calls = 0,
      checks = 0,
      body: unknown;
    const id = randomUUID();
    const provider = createEmbeddingProvider(
      loadEmbeddingConfig(env)!,
      async (url, init) => {
        assert.equal(url, env.HHC_AI_URL + "/priv/v1/embedding/embeddings");
        const h = new Headers(init?.headers);
        assert.equal(
          h.get("authorization"),
          "Bearer " + env.HHC_AI_EMBEDDING_TOKEN,
        );
        assert.equal(h.get("x-request-id"), id);
        assert.equal(init?.redirect, "error");
        if (++calls === 1) {
          body = init?.body;
          return new Response(null, {
            status: mode === "limit" ? 429 : 409,
            headers: { "x-ai-continue": "azure", "x-ai-outcome": "unbilled" },
          });
        }
        assert.equal(checks, 1);
        assert.equal(init?.body, body);
        assert.equal(h.get("x-ai-continue"), "azure");
        return Response.json(
          {
            model,
            usage: { prompt_tokens: 2, total_tokens: 2 },
            data: [
              {
                index: 0,
                embedding: Array(mode === "shape" ? 2 : 1536).fill(1),
              },
            ],
          },
          {
            headers: {
              "x-ai-provider": "azure",
              "x-ai-model": mode === "model" ? "other" : model,
            },
          },
        );
      },
    );
    const result = provider.embed(["test"], AbortSignal.timeout(5000), {
      id,
      beforeAzure: async () => {
        checks++;
        if (mode === "denied") throw Error();
      },
    });
    if (mode === "ok") assert.equal((await result).provider, "azure");
    else await assert.rejects(result);
    assert.equal(calls, ["denied", "limit"].includes(mode) ? 1 : 2);
  }
});

test("a direct provider cannot reopen the private index", () => {
  const { HHC_AI_URL, HHC_AI_EMBEDDING_TOKEN, ...direct } = env;
  assert.throws(() =>
    loadEmbeddingConfig({
      ...direct,
      OPENAI_API_KEY: "test",
      OPENAI_PROXY_URL: "http://fixture.invalid",
    }),
  );
});
