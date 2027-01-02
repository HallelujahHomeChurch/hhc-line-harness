import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { ProjectorClient } from "../src/providers/projector.ts";

const endpoint = "https://fixture.example:15446/mcp";
const read = "r".repeat(32),
  control = "c".repeat(32);
const config = { endpoint, read, control, ca: "fixture-ca" };
const result = {
  target: "center",
  power: "standby",
  inputs: ["32", "33"],
  outcome: "observed",
  observed_at: "2027-01-02T00:00:00Z",
};

test("scoped projector MCP client rejects model-supplied identities and uses read or control credential", async () => {
  const requests: { method: string; token: string; arguments?: unknown }[] = [];
  const fixture: typeof fetch = async (input, init) => {
    assert.equal(String(input), endpoint);
    assert.equal(init?.redirect, "error");
    const request = JSON.parse(String(init?.body));
    const token = new Headers(init?.headers).get("authorization")!;
    requests.push({
      method: request.method,
      token,
      arguments: request.params?.arguments,
    });
    if (request.method === "notifications/initialized")
      return new Response(null, { status: 202 });
    if (request.method === "initialize")
      return Response.json({
        jsonrpc: "2.0",
        id: request.id,
        result: {
          protocolVersion: "2025-11-25",
          capabilities: { tools: {} },
          serverInfo: { name: "hhc-projectors", version: "1" },
        },
      });
    if (request.method === "tools/call")
      return Response.json({
        jsonrpc: "2.0",
        id: request.id,
        result: { content: [{ type: "text", text: JSON.stringify(result) }] },
      });
    throw Error("extra request");
  };
  const client = new ProjectorClient(config, fixture);
  await client.status("center");
  assert.ok(requests.every((r) => r.token === `Bearer ${read}`));
  requests.length = 0;
  const id = randomUUID();
  const expected = "on\n32\n30\n32,33",
    deadline = new Date(Date.now() + 10000),
    guard = async () => {};
  await client.execute(
    "projector_power_off",
    { target: "center" },
    id,
    expected,
    deadline,
    guard,
  );
  assert.ok(requests.every((r) => r.token === `Bearer ${control}`));
  assert.deepEqual(requests.at(-1)?.arguments, {
    target: "center",
    request_id: id,
    expected_state: expected,
    expires_at: deadline.toISOString(),
  });
  const count = requests.length;
  await assert.rejects(
    client.execute(
      "projector_power_off",
      { target: "center", ip: "192.0.2.1" },
      id,
      expected,
      deadline,
      guard,
    ),
  );
  await assert.rejects(
    client.execute(
      "projector_set_mute",
      { target: "center", mute: "audio" },
      id,
      expected,
      deadline,
      guard,
    ),
  );
  assert.equal(requests.length, count);
  await assert.rejects(
    client.execute(
      "projector_power_off",
      { target: "center" },
      id,
      expected,
      deadline,
      async () => {
        throw Error("revoked");
      },
    ),
  );
  assert.equal(
    requests.slice(count).some((request) => request.method === "tools/call"),
    false,
  );
});
