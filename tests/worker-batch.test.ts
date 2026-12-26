import assert from "node:assert/strict";
import { test } from "node:test";
import { runWorkerBatch } from "../src/bootstrap/worker-runtime.ts";
const message = {
  messageText: JSON.stringify({ jobId: "a".repeat(36) }),
  messageId: "wake",
  popReceipt: "receipt",
};
test("one wake drains committed follow-up work before another queue message arrives", async () => {
  const events: string[] = [];
  const messages = [message];
  const work = ["download", "publish", "index"];
  const queue = {
    receive: async () => messages.shift(),
    acknowledge: async (id: string) => {
      events.push(id);
    },
  };
  await runWorkerBatch(
    queue,
    async () => {
      const job = work.shift();
      if (!job) return false;
      events.push(job);
      return true;
    },
    () => false,
  );
  assert.deepEqual(events, ["download", "wake", "publish", "index"]);
});
test("an empty or malformed first wake cannot start a drain", async () => {
  const queue = {
    receive: async () => undefined,
    acknowledge: async () => assert.fail(),
  };
  const process = async () => assert.fail();
  await runWorkerBatch(queue, process, () => false);
  await assert.rejects(
    runWorkerBatch(
      { ...queue, receive: async () => ({ ...message, messageText: "{}" }) },
      process,
      () => false,
    ),
    /invalid_wake/,
  );
});
test("workers stop draining at the existing batch limit", async () => {
  let count = 0;
  await runWorkerBatch(
    {
      receive: async () => (count ? undefined : message),
      acknowledge: async () => {},
    },
    async () => {
      count++;
      return true;
    },
    () => false,
  );
  assert.equal(count, 100);
});

test("a stop during receive never claims or acknowledges another job", async () => {
  let stopped = false;
  await runWorkerBatch(
    {
      receive: async () => {
        stopped = true;
        return message;
      },
      acknowledge: async () => assert.fail(),
    },
    async () => assert.fail(),
    () => stopped,
  );
});
