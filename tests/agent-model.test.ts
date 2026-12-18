import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import {
  Usage,
  type Model,
  type ModelRequest,
  type ModelResponse,
} from "@openai/agents";
import { database, databaseEnabled } from "./database.ts";
import { ReplyTokenCipher } from "../src/reply/token.ts";
import { Store } from "../src/persistence/store.ts";
import { Budgets, taipeiMonth } from "../src/agent/budgets.ts";
import { BudgetModel } from "../src/agent/model.ts";
const request: ModelRequest = {
  input: "find file",
  tools: [],
  handoffs: [],
  outputType: "text",
  modelSettings: {},
  tracing: false,
};
const response = (): ModelResponse => ({
  usage: new Usage({ inputTokens: 10, outputTokens: 5 }),
  rawUsage: {
    input_tokens: 10,
    output_tokens: 5,
    input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
  },
  output: [
    {
      type: "message",
      role: "assistant",
      status: "completed",
      content: [{ type: "output_text", text: "done" }],
    },
  ],
  responseId: "private-response",
  providerData: { secret: "hidden" },
});
const model = (getResponse: Model["getResponse"]): Model => ({
  getResponse,
  async *getStreamedResponse() {
    throw new Error("unused");
  },
});
async function fixture(
  t: Parameters<typeof database>[0],
  primary: Model,
  secondary: Model,
) {
  const pool = await database(t);
  await pool.query("UPDATE runtime_state SET mode='open'");
  const store = new Store(
      pool,
      new ReplyTokenCipher("a".repeat(64)),
      "fixture",
    ),
    budgets = new Budgets(store),
    id = randomUUID();
  await budgets.createRun({ id, kind: "admin", actorId: "U" + "1".repeat(32) });
  const providers = {
    openai: {
      model: primary,
      name: "fixture",
      price: {
        inputMicrosPerMillion: 1000000,
        outputMicrosPerMillion: 5000000,
      },
    },
    azure: {
      model: secondary,
      name: "fixture-deployment",
      price: {
        inputMicrosPerMillion: 1000000,
        outputMicrosPerMillion: 5000000,
      },
    },
  };
  return {
    pool,
    store,
    id,
    make: () => new BudgetModel(budgets, id, providers, async () => {}),
  };
}
test(
  "safe fallback is sticky and strips provider state; restart replays completed steps without another call",
  { skip: !databaseEnabled },
  async (t) => {
    let p = 0,
      a = 0;
    const f = await fixture(
      t,
      model(async () => {
        p++;
        throw Object.assign(new Error("temporary"), { status: 503 });
      }),
      model(async (r) => {
        a++;
        assert.equal(r.previousResponseId, undefined);
        assert.equal(r.conversationId, undefined);
        assert.equal(r.modelSettings.store, false);
        assert.equal(r.modelSettings.retry?.maxRetries, 0);
        return response();
      }),
    );
    const runner = f.make();
    const first = await runner.getResponse({
      ...request,
      previousResponseId: "old",
      conversationId: "old",
    });
    assert.equal(first.responseId, undefined);
    assert.equal(first.providerData, undefined);
    await runner.getResponse({ ...request, input: "second step" });
    assert.equal(p, 1);
    assert.equal(a, 2);
    await f.make().getResponse(request);
    assert.equal(a, 2);
    assert.equal(
      (
        await f.pool.query(
          "SELECT count(*) n FROM model_calls WHERE state='unknown'",
        )
      ).rows[0].n,
      "1",
    );
  },
);
test(
  "bad arguments and authorization errors do not trigger provider fallback",
  { skip: !databaseEnabled },
  async (t) => {
    let a = 0;
    const f = await fixture(
      t,
      model(async () => {
        throw Object.assign(new Error("bad arguments"), { status: 400 });
      }),
      model(async () => {
        a++;
        return response();
      }),
    );
    await assert.rejects(f.make().getResponse(request));
    assert.equal(a, 0);
  },
);
test(
  "missing usage holds the reservation and cannot execute an unaccounted model response",
  { skip: !databaseEnabled },
  async (t) => {
    let a = 0;
    const f = await fixture(
      t,
      model(async () => {
        const r = response();
        delete r.rawUsage;
        return r;
      }),
      model(async () => {
        a++;
        return response();
      }),
    );
    await assert.rejects(f.make().getResponse(request), /model_usage_unknown/);
    assert.equal(a, 0);
    assert.equal(
      (await f.pool.query("SELECT state FROM model_calls")).rows[0].state,
      "unknown",
    );
    await assert.rejects(f.make().getResponse(request), /model_step_unknown/);
  },
);
test(
  "resumed model inputs must match their durable request and scope is rechecked",
  { skip: !databaseEnabled },
  async (t) => {
    const f = await fixture(
      t,
      model(async () => response()),
      model(async () => response()),
    );
    await f.make().getResponse(request);
    await assert.rejects(
      f.make().getResponse({ ...request, input: "changed" }),
      /model_step_conflict/,
    );
    await f.pool.query("UPDATE runtime_state SET generation=generation+1");
    await assert.rejects(f.make().getResponse(request), /run_fenced/);
  },
);
test(
  "official OpenAI connection exceptions trigger fallback even when Error.name is generic",
  { skip: !databaseEnabled },
  async (t) => {
    const { APIConnectionError } = await import("openai");
    let secondary = 0;
    const error = new APIConnectionError({
      message: "fixture connection failure",
    });
    assert.equal(error.name, "Error");
    const f = await fixture(
      t,
      model(async () => {
        throw error;
      }),
      model(async () => {
        secondary++;
        return response();
      }),
    );
    await f.make().getResponse(request);
    assert.equal(secondary, 1);
  },
);
test(
  "incomplete assistant output is never promoted to a completed safe model step",
  { skip: !databaseEnabled },
  async (t) => {
    let secondary = 0;
    const f = await fixture(
      t,
      model(async () => ({
        ...response(),
        output: [
          {
            type: "message",
            role: "assistant",
            status: "incomplete",
            content: [{ type: "output_text", text: "partial" }],
          },
        ],
      })),
      model(async () => {
        secondary++;
        return response();
      }),
    );
    await assert.rejects(
      f.make().getResponse(request),
      /incomplete_model_response/,
    );
    assert.equal(secondary, 0);
    assert.equal(
      (
        await f.pool.query(
          "SELECT count(*) n FROM model_steps WHERE state='completed'",
        )
      ).rows[0].n,
      "0",
    );
  },
);
test(
  "private calls correlate IDs, handle missing cache details and release only confirmed unbilled reservations",
  { skip: !databaseEnabled },
  async (t) => {
    const { UnbilledRejection } = await import("../src/agent/model.ts");
    const never = model(async () => {
      throw Error("second request");
    });
    const f = await fixture(t, never, never);
    const m = f.make();
    const calls: string[] = [];
    m.providers.shared = async (_, id, beforeAzure) => {
      calls.push(id);
      if (calls.length === 2) throw new UnbilledRejection();
      await beforeAzure();
      return {
        provider: "azure",
        response: {
          ...response(),
          rawUsage: { input_tokens: 10, output_tokens: 5 },
        },
      };
    };
    await m.getResponse(request);
    await assert.rejects(m.getResponse(request), UnbilledRejection);
    const rows = (
      await f.pool.query(
        "SELECT id,actual_micros FROM model_calls ORDER BY actual_micros DESC",
      )
    ).rows;
    assert.deepEqual(rows, [
      { id: calls[0], actual_micros: "35" },
      { id: calls[1], actual_micros: "0" },
    ]);
    assert.equal(
      (
        await f.pool.query(
          "SELECT sum(reserved_micros) AS held FROM model_months",
        )
      ).rows[0].held,
      "0",
    );
  },
);

for (const previous of [0, 2, 3])
  test(
    "private continuation rechecks membership and call limit after " +
      previous +
      " calls",
    { skip: !databaseEnabled },
    async (t) => {
      const never = model(async () => {
        throw Error("direct");
      });
      const f = await fixture(t, never, never);
      const m = f.make();
      m.providers.shared = async () => ({
        response: response(),
        provider: "openai",
      });
      for (let i = 0; i < previous; i++) await m.getResponse(request);
      let checks = 0,
        sent = false;
      const guarded = new BudgetModel(
        m.budgets,
        m.runId,
        m.providers,
        async () => {
          if (++checks === 4 && previous === 0) throw Error("revoked");
        },
      );
      guarded.ordinal = previous;
      m.providers.shared = async (_, __, beforeAzure) => {
        await beforeAzure();
        sent = true;
        return {
          provider: "azure",
          response: {
            ...response(),
            rawUsage: {
              input_tokens: 10,
              output_tokens: 5,
              input_tokens_details: {
                cache_write_tokens: 3,
                cache_write_tokens_details: { ttl_30m_tokens: 3 },
              },
            },
          },
        };
      };
      if (previous === 2) await guarded.getResponse(request);
      else
        await assert.rejects(
          guarded.getResponse(request),
          previous === 0 ? /revoked/ : /run_budget_exhausted/,
        );
      assert.equal(sent, previous === 2);
      assert.equal(
        (await f.pool.query("select calls from model_runs")).rows[0].calls,
        previous === 0 ? 1 : 4,
      );
    },
  );

for (const phase of ["initial", "continuation"])
  test(
    "admission expires during " + phase + " budget lock",
    { skip: !databaseEnabled },
    async (t) => {
      const never = model(async () => {
        throw Error("direct");
      });
      const f = await fixture(t, never, never);
      const m = f.make();
      let revoked = false,
        sent = false;
      const guarded = new BudgetModel(
        m.budgets,
        m.runId,
        m.providers,
        async () => {
          if (revoked) throw Error("revoked");
        },
      );
      const reserve = m.budgets.reserve.bind(m.budgets);
      m.budgets.reserve = async (...args) => {
        const result = await reserve(...args);
        revoked = phase === "initial";
        return result;
      };
      const transfer = m.budgets.continueAzure.bind(m.budgets);
      m.budgets.continueAzure = async (...args) => {
        await transfer(...args);
        revoked = true;
      };
      m.providers.shared = async (_, __, beforeAzure) => {
        if (phase === "continuation") await beforeAzure();
        sent = true;
        throw Error("unexpected dispatch");
      };
      await assert.rejects(guarded.getResponse(request));
      assert.equal(sent, false);
    },
  );

test(
  "only legacy direct routing can continue after its local OpenAI monthly reservation is denied",
  { skip: !databaseEnabled },
  async (t) => {
    let azureCalls = 0;
    const unexpected = model(async () => {
      throw new Error("unexpected_openai");
    });
    for (const shared of [false, true]) {
      const f = await fixture(
        t,
        unexpected,
        model(async () => {
          azureCalls++;
          return response();
        }),
      );
      const m = f.make();
      if (shared)
        m.providers.shared = async () => {
          throw new Error("unexpected_shared");
        };
      await f.pool.query(
        "INSERT INTO model_months(provider,month,charged_micros,reserved_micros) VALUES('openai',$1,500000000,0)",
        [taipeiMonth(f.store.now())],
      );
      if (shared)
        await assert.rejects(
          m.getResponse(request),
          /provider_budget_exhausted/,
        );
      else await m.getResponse(request);
      assert.equal(azureCalls, 1);
    }
  },
);

test(
  "a transient authorization failure after receiving a response never resends it",
  { skip: !databaseEnabled },
  async (t) => {
    let received = false;
    let azure = 0;
    const f = await fixture(
      t,
      model(async () => {
        received = true;
        return response();
      }),
      model(async () => {
        azure++;
        return response();
      }),
    );
    const m = f.make();
    const guarded = new BudgetModel(
      m.budgets,
      m.runId,
      m.providers,
      async () => {
        if (received) {
          received = false;
          throw Object.assign(new Error("admission_unavailable"), {
            status: 503,
          });
        }
      },
    );
    await assert.rejects(guarded.getResponse(request), /admission_unavailable/);
    assert.equal(azure, 0);
  },
);
