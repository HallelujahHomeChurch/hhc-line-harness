import assert from "node:assert/strict";
import { test } from "node:test";
import { readFile, access } from "node:fs/promises";
import { DownloadClient } from "../src/providers/download.ts";
import type { Source } from "../src/worker/original.ts";
const source = {
  id: "11111111-1111-4111-8111-111111111111",
  message_id: "12345",
  kind: "file",
  file_name: "../../private.pdf",
  byte_size: null,
} as Source;
test("LINE content is streamed to a private random path, bounded and disposed", async () => {
  const client = new DownloadClient("synthetic", async (url, init) => {
    assert.equal(
      String(url),
      "https://api-data.line.me/v2/bot/message/12345/content",
    );
    assert.equal(init?.redirect, "error");
    return new Response("%PDF-fixture", {
      headers: { "content-type": "application/pdf" },
    });
  });
  const file = await client.download(source);
  assert.equal((await readFile(file.path)).toString(), "%PDF-fixture");
  assert.match(file.fileName, /^11111111.*\.pdf$/);
  assert.doesNotMatch(file.path, /private\.pdf/);
  await file.dispose();
  await assert.rejects(access(file.path));
});
test("oversized metadata and unsupported content never create usable files", async () => {
  const cases: Record<string, string>[] = [
    {
      "content-type": "application/pdf",
      "content-length": String(26 * 1024 * 1024),
    },
    { "content-type": "text/html" },
  ];
  for (const headers of cases) {
    const client = new DownloadClient(
      "synthetic",
      async () => new Response("body", { headers }),
    );
    await assert.rejects(client.download(source));
  }
});

test("only upload creation gets a four-second budget and keeps its idempotency key", async (t) => {
  const { AssetOriginalClient } =
    await import("../src/providers/asset-original.ts");
  const wire = JSON.parse(
    await readFile(
      new URL("./fixtures/asset-wire.json", import.meta.url),
      "utf8",
    ),
  );
  const timeouts: number[] = [];
  t.mock.method(AbortSignal, "timeout", (ms: number) => {
    timeouts.push(ms);
    return new AbortController().signal;
  });
  const original = new AssetOriginalClient(
    "https://asset.invalid",
    "fixture",
    ["https://blob.invalid"],
    async (_, init) => {
      if (init?.method === "GET") return Response.json(wire.lookup);
      assert.equal(
        new Headers(init?.headers).get("Idempotency-Key"),
        source.id,
      );
      return Response.json(wire.created);
    },
  );
  await original.create(
    { ...source, asset_source_revision: "1", published_at: new Date(0) },
    {
      fileName: "fixture.pdf",
      mime: "application/pdf",
      size: 12,
      path: "",
      checksum: "",
      dispose: async () => {},
    },
  );
  await original.lookup(source.id);
  assert.deepEqual(timeouts, [4000, 2000]);
});
