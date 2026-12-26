import assert from "node:assert/strict";
import { test } from "node:test";
import { readFile, access } from "node:fs/promises";
import { DownloadClient } from "../src/providers/download.ts";
import { PermanentSourceError, type Source } from "../src/worker/original.ts";
import type { Publication } from "../src/worker/publication.ts";
import { AssetOriginalClient } from "../src/providers/asset-original.ts";
import { AssetPublicationClient } from "../src/providers/asset-publication.ts";
import { inspectLineUploadPolicy } from "../src/providers/asset-policy.ts";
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

const formats: Record<string, string> = {
  ...JSON.parse(await readFile("tests/fixtures/presenter-media.json", "utf8")),
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
};
const wire = JSON.parse(
  await readFile("tests/fixtures/asset-wire.json", "utf8"),
);

function downloadAs(contentType: string, length?: number) {
  return new DownloadClient(
    "synthetic",
    async () =>
      new Response(new Uint8Array([1]), {
        headers: {
          "content-type": contentType,
          ...(length === undefined ? {} : { "content-length": String(length) }),
        },
      }),
  );
}

for (const [ext, mime] of Object.entries(formats)) {
  test(`LINE .${ext} uses canonical upload metadata and keeps the publication name`, async (t) => {
    const input = {
      ...source,
      file_name: `file.${ext.toUpperCase()}`,
      published_at: new Date(0),
    };
    const canonical = await downloadAs(mime).download(input);
    t.after(canonical.dispose);
    const file = await downloadAs("application/octet-stream").download(input);
    t.after(file.dispose);
    assert.equal(canonical.mime, mime);
    assert.equal(file.mime, mime);
    assert.equal(file.fileName, canonical.fileName);
    assert.ok(file.fileName.startsWith(source.id + "."));
    assert.equal(formats[file.fileName.split(".")[1]!], mime);
    const requests: Record<string, string>[] = [];
    const original = new AssetOriginalClient(
      "https://asset.invalid",
      "fixture",
      ["https://blob.invalid"],
      async (_, init) => {
        requests.push(JSON.parse(String(init?.body)));
        return Response.json(
          requests.length === 1 ? wire.created : wire.staged,
        );
      },
    );
    const upload = await original.create(input, file);
    await new AssetPublicationClient(original.http).stage(
      {
        id: "operation",
        collection_id: "collection",
        binding_generation: "1",
        acl_revision: "1",
      } as Publication,
      { ...input, asset_id: upload.asset.id, upload_file_name: file.fileName },
    );
    assert.equal(requests[0]?.expectedMimeType, mime);
    assert.equal(requests[0]?.originalFileName, file.fileName);
    assert.equal(requests[1]?.displayName, input.file_name);
  });
}

test("LINE MIME aliases resolve before validating the extension and kind", async (t) => {
  for (const [ext, alias] of Object.entries({
    jpg: "image/jpg",
    mp3: "audio/mp3",
    wav: "audio/x-wav",
    m4a: "audio/x-m4a",
    ogg: "application/ogg",
    avi: "video/avi",
    wmv: "video/x-ms-asf",
    m4v: "video/x-m4v",
    mkv: "video/matroska",
    pptx: "application/zip",
    lpdeck: "application/json",
    ogv: "application/ogg",
    svg: "application/xml",
  })) {
    const file = await downloadAs(
      alias.toUpperCase() + "; charset=binary",
    ).download({ ...source, file_name: "file." + ext });
    t.after(file.dispose);
    assert.equal(file.mime, formats[ext]);
  }
  for (const [kind, declared, ext] of [
    ["audio", "audio/wave", "wav"],
    ["video", "video/mp4", "mp4"],
    ["image", "image/jpeg", "jpg"],
  ] as const) {
    const file = await downloadAs(declared).download({
      ...source,
      kind,
      file_name: null,
    });
    t.after(file.dispose);
    assert.equal(file.mime, formats[ext]);
    assert.equal(file.fileName, source.id + "." + ext);
  }
});

test("LINE rejects conflicting or unsupported declarations and excessive lengths", async () => {
  for (const [kind, name, mime] of [
    ["file", "file.pptx", "application/pdf"],
    ["file", "file.pptx", "application/json"],
    ["file", "file.zip", "application/zip"],
    ["file", "file.xml", "application/xml"],
    ["file", "file.mp4", "application/zip"],
    ["file", "file.mkv", "video/mp4"],
    ["file", "file.mkv", "text/html"],
    ["file", "file.exe", "video/mp4"],
    ["file", "file.exe.", "video/mp4"],
    ["file", "file.mp4", "audio/mp4"],
    ["file", null, "application/octet-stream"],
    ["file", "file.exe", "application/octet-stream"],
    ["file", "file.pdf", "constructor"],
    ["image", null, "video/mp4"],
    ["video", "file.mp4", "application/octet-stream"],
  ] as const) {
    await assert.rejects(
      downloadAs(mime).download({ ...source, kind, file_name: name }),
      PermanentSourceError,
    );
  }
  for (const [ext, mb] of Object.entries({
    pptx: 25,
    lpdeck: 25,
    svg: 10,
    mpeg: 200,
  })) {
    await assert.rejects(
      downloadAs("application/octet-stream", mb * 1024 * 1024 + 1).download({
        ...source,
        file_name: "file." + ext,
      }),
      PermanentSourceError,
    );
  }
});

test("both LINE namespaces accept the expanded policy and reject unknown MIME types", () => {
  const mimeTypes = [...new Set(Object.values(formats))];
  const mimeMaxSizeBytes = Object.fromEntries(
    mimeTypes
      .filter((mime) => /^(image|application)\//.test(mime))
      .map((mime) => [
        mime,
        (mime.startsWith("image/") ? 10 : 25) * 1024 * 1024,
      ]),
  );
  for (const namespace of ["line.group.file", "line.group.media-sync"]) {
    const policy = {
      namespace,
      version: 2,
      readinessVersion: 2,
      sourceUploadRecoveryVersion: 1,
      securityProfile: "line-source-unscanned-v1",
      processingProfile: "no-processing-v1",
      scanRequired: false,
      visibilities: ["restricted"],
      maxSizeBytes: 200 * 1024 * 1024,
      mimeTypes,
      mimeMaxSizeBytes,
    };
    assert.equal(inspectLineUploadPolicy(policy).status, "source_ready");
    assert.equal(
      inspectLineUploadPolicy({
        ...policy,
        mimeTypes: [...mimeTypes, "text/html"],
      }).status,
      "unsupported_contract",
    );
  }
});

test("only upload creation gets a four-second budget and keeps its idempotency key", async (t) => {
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
