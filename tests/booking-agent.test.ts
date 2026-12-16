import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Usage, type Model } from "@openai/agents";
import { database, databaseEnabled } from "./database.ts";
import { Store } from "../src/persistence/store.ts";
import { ReplyTokenCipher } from "../src/reply/token.ts";
import { bookingInterpreter } from "../src/agent/booking.ts";

test(
  "budgeted SDK booking turn has no functions or hidden actor, group, or past-message context",
  { skip: !databaseEnabled },
  async (t) => {
    const pool = await database(t),
      now = new Date();
    await pool.query("UPDATE runtime_state SET mode='open'");
    const group = randomUUID(),
      actor = "U" + "a".repeat(32);
    await pool.query(
      "INSERT INTO groups(id,channel_id,line_group_id,state,active_from) VALUES ($1,'channel','test-group','active',$2)",
      [group, now],
    );
    const store = new Store(
      pool,
      new ReplyTokenCipher("a".repeat(64)),
      "channel",
    );
    const intent = {
      action: "availability",
      resource: "van",
      from: "2026-12-02T08:00:00+08:00",
      to: "2026-12-02T09:00:00+08:00",
      purpose: null,
    };
    let response: unknown = intent;
    let recordedInput = "";
    let calls = 0,
      guards = 0;
    const model: Model = {
      async getResponse(request) {
        calls++;
        assert.deepEqual(request.tools, []);
        assert.deepEqual(request.handoffs, []);
        assert.equal(request.modelSettings.store, false);
        const input = JSON.stringify(request.input);
        recordedInput = input;
        assert.ok(input.includes("查福音車"));
        assert.ok(!input.includes(group));
        assert.ok(!input.includes(actor));
        return {
          output: [
            {
              type: "message",
              role: "assistant",
              status: "completed",
              content: [
                { type: "output_text", text: JSON.stringify(response) },
              ],
            },
          ],
          usage: new Usage({ inputTokens: 10, outputTokens: 10 }),
          rawUsage: {
            input_tokens: 10,
            output_tokens: 10,
            input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
          },
        };
      },
      async *getStreamedResponse() {
        throw Error("unused");
      },
    };
    const provider = {
      model,
      name: "fixture",
      price: {
        inputMicrosPerMillion: 1000000,
        outputMicrosPerMillion: 5000000,
      },
    };
    const interpret = bookingInterpreter(store, {
      openai: provider,
      azure: provider,
    });
    const q = {
      id: randomUUID(),
      group,
      actor,
      question: "查福音車",
      resources: [{ key: "van", name: "福音車" }],
      now,
      authorize: async () => {
        guards++;
      },
    };
    assert.deepEqual(await interpret(q), intent);
    const large = Array.from({ length: 40 }, (_, i) => ({
      key: "v".repeat(118) + String(i).padStart(2, "0"),
      name: "🚗".repeat(198) + String(i).padStart(2, "0"),
    }));
    assert.deepEqual(
      await interpret({ ...q, id: randomUUID(), resources: large }),
      intent,
    );
    large[0] = { key: "first-key", name: "福音車" };
    large[1] = { key: "second-key", name: "第二福音車" };
    await interpret({
      ...q,
      id: randomUUID(),
      question: "查福音車；借用第二福音車",
      resources: large,
    });
    const recordedPair = recordedInput;
    [large[0]!.name, large[1]!.name] = [large[1]!.name, large[0]!.name];
    await interpret({
      ...q,
      id: randomUUID(),
      question: "查福音車；借用第二福音車",
      resources: large,
    });
    assert.notEqual(recordedPair, recordedInput);
    assert.equal(calls, 4);
    response = {
      ...intent,
      action: "reserve",
      from: null,
      to: null,
      partial: { day: "2026-12-05", start: null, end: null },
    };
    assert.deepEqual(
      await interpret({
        ...q,
        id: randomUUID(),
        singleVehicle: true,
        question: "查福音車，週六可否幫我預約",
      }),
      response,
    );
    assert.ok(guards > 0);
  },
);
