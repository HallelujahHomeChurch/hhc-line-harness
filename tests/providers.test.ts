import assert from "node:assert/strict";
import { test } from "node:test";
import { ServiceClient } from "../src/providers/http.ts";
import { LineClient } from "../src/providers/line.ts";
import { AccountClient } from "../src/providers/account.ts";
test("LINE resource actions open the protected page without putting its URL in reply text", async () => {
  let body:
    | {
        messages: {
          text: string;
          quickReply: { items: { action: unknown }[] };
        }[];
      }
    | undefined;
  const client = new LineClient("fixture", async (_url, init) => {
    body = JSON.parse(String(init?.body));
    return Response.json({});
  });
  const uri =
    "https://liff.line.me/123456-test?group=11111111-1111-4111-8111-111111111111&result=22222222-2222-4222-8222-222222222222";
  await client.reply("token", "找到這份資料。", [{ label: "查看資料", uri }]);
  assert.equal(body!.messages[0]!.text, "找到這份資料。");
  assert.deepEqual(body!.messages[0]!.quickReply.items[0]!.action, {
    type: "uri",
    label: "查看資料",
    uri,
  });
  await assert.rejects(
    client.reply("token", "回答", [
      { label: "查看", uri: "https://evil.invalid/" },
    ]),
    /invalid_reply/,
  );
});
test("bounded service request refuses redirects, oversized metadata and non-HTTPS origins", async () => {
  assert.throws(() => new ServiceClient("http://localhost", {}));
  const client = new ServiceClient(
    "https://fixture.invalid",
    {},
    async (_url, init) => {
      assert.equal(init?.redirect, "error");
      assert.ok(init?.signal);
      return new Response("a".repeat(32769));
    },
  );
  await assert.rejects(
    client.json("/private", "GET"),
    /dependency_unavailable/,
  );
});
test("LINE Reply sends once without retry key; membership rejects wrong user", async () => {
  let calls = 0;
  const client = new LineClient("synthetic-token", async (url, init) => {
    calls++;
    assert.ok(String(url).startsWith("https://api.line.me/v2/bot/"));
    assert.equal(new Headers(init?.headers).get("X-Line-Retry-Key"), null);
    if (String(url).endsWith("/message/reply")) throw new Error("uncertain");
    return Response.json({ userId: `U${"b".repeat(32)}` });
  });
  await assert.rejects(client.reply("reply-token", "reply"));
  assert.equal(calls, 1);
  assert.equal(
    await client.member(`C${"c".repeat(32)}`, `U${"a".repeat(32)}`),
    false,
  );
});
test("Account uses dedicated exact caller and validates authority versions", async () => {
  const client = new AccountClient(
    "https://account.invalid",
    "a".repeat(64),
    "new-profile",
    "channel",
    async (url, init) => {
      assert.equal(
        String(url),
        "https://account.invalid/priv/account/v1/line-harness/admin-authority",
      );
      assert.equal(
        new Headers(init?.headers).get("X-HHC-Account-Service-Caller"),
        "hhc-line-harness",
      );
      return Response.json({
        version: 2,
        bound: true,
        allowed: true,
        actorUserId: "arbitrary",
      });
    },
  );
  await assert.rejects(
    client.authority(`U${"a".repeat(32)}`),
    /dependency_unavailable/,
  );
});

test("Go zero timestamps do not mark live Asset collections or items deleted", async () => {
  const { AssetClient } = await import("../src/providers/asset.ts");
  const { AssetOriginalClient } =
    await import("../src/providers/asset-original.ts");
  const { AssetPublicationClient } =
    await import("../src/providers/asset-publication.ts");
  const id = "11111111-1111-4111-8111-111111111111",
    zero = "0001-01-01T00:00:00Z";
  const client = new AssetClient("https://asset.invalid", "token", async () =>
    Response.json({
      collection: {
        id,
        sourcePolicyVersion: 1,
        namespace: "line.group.media-sync",
        aclRevision: 1,
        bindingGeneration: 1,
        deletedAt: zero,
      },
      acls: [
        {
          id,
          collectionId: id,
          subjectType: "role",
          subjectId: id,
          permission: "read",
          revokedAt: zero,
        },
      ],
    }),
  );
  assert.equal((await client.collection(id)).audience.length, 1);
  const original = new AssetOriginalClient("https://asset.invalid", "token", [
    "https://blob.invalid",
  ]);
  assert.equal(
    original.record(
      {
        id,
        ownerService: "hhc-line-harness",
        namespace: "line.group.file",
        securityProfile: "line-source-unscanned-v1",
        processingProfile: "no-processing-v1",
        visibility: "restricted",
        sourcePolicy: {
          version: 1,
          ref: id,
          revision: id,
          publishedAt: "2026-01-01T00:00:00Z",
          expiresAt: "2026-04-01T00:00:00Z",
        },
        processingReadiness: { version: 2, state: "ready" },
        safetyEvidence: { kind: "not-scanned" },
        uploadStatus: "completed",
        scanStatus: "not_required",
        processingStatus: "not_required",
        deletedAt: zero,
      },
      true,
    ).ready,
    true,
  );
  assert.equal(
    new AssetPublicationClient(client.http).record({
      item: {
        id,
        collectionId: id,
        assetId: id,
        sourceRevision: id,
        publicationState: "active",
        deletedAt: zero,
      },
    }).state,
    "active",
  );
});

test("publication metadata recovery preserves terminal deletion for cleanup", async () => {
  const { AssetPublicationClient } =
    await import("../src/providers/asset-publication.ts");
  const client = new AssetPublicationClient(
    new ServiceClient("https://asset.invalid", {}),
  );
  const id = "11111111-1111-4111-8111-111111111111";
  assert.equal(
    client.record({
      item: {
        id,
        collectionId: id,
        assetId: "",
        sourceRevision: id,
        publicationState: "active",
        deletedAt: "2026-11-12T00:00:00Z",
      },
    }).state,
    "deleted",
  );
});

test("service requests carry Asset audit correlation using its canonical header", async () => {
  const client = new ServiceClient(
    "https://asset.invalid",
    {},
    async (_url, init) => {
      assert.match(
        new Headers(init?.headers).get("X-HHC-Request-ID") ?? "",
        /^[0-9a-f]{32}$/,
      );
      return Response.json({ ok: true });
    },
  );
  await client.json("/priv/assets/collections", "GET");
});

test("group labels validate the exact LINE group and never retain icon URLs", async () => {
  const group = `C${"c".repeat(32)}`;
  const client = new LineClient("token", async () =>
    Response.json({
      groupId: group,
      groupName: "週日小組",
      pictureUrl: "https://unused.invalid/icon",
    }),
  );
  assert.equal(await client.groupName(group), "週日小組");
  await assert.rejects(
    client.groupName(`C${"d".repeat(32)}`),
    /dependency_unavailable/,
  );
});

test("Account directory resolves exact IDs and rejects malformed or substituted subjects", async () => {
  const actor = "11111111-1111-4111-8111-111111111111";
  const id = "22222222-2222-4222-8222-222222222222";
  let substitute = false;
  const client = new AccountClient(
    "https://account.invalid",
    "a".repeat(64),
    "profile",
    "channel",
    async (url, init) => {
      assert.match(String(url), /\/line-harness\/acl-subjects\/search$/);
      const body = JSON.parse(String(init?.body));
      assert.equal(body.userId, actor);
      assert.equal(body.query, id);
      return Response.json({
        subjects: [
          {
            id: substitute ? actor : id,
            type: "role",
            displayName: "Readers",
            email: "",
          },
        ],
        page: 1,
        perPage: 20,
        hasMore: false,
      });
    },
  );
  assert.deepEqual(await client.subject(actor, "role", id), {
    id,
    type: "role",
    label: "Readers",
  });
  substitute = true;
  await assert.rejects(
    client.subject(actor, "role", id),
    /subject_unavailable/,
  );
});

test("Asset reader addition carries CAS, immutable operation and trusted audit actor", async () => {
  const { AssetClient } = await import("../src/providers/asset.ts");
  const id = "11111111-1111-4111-8111-111111111111";
  const client = new AssetClient(
    "https://asset.invalid",
    "token",
    async (url, init) => {
      assert.equal(
        String(url),
        `https://asset.invalid/priv/assets/collections/${id}/acl`,
      );
      assert.deepEqual(JSON.parse(String(init?.body)), {
        subjectType: "role",
        subjectId: id,
        permission: "read",
        expectedAclRevision: 7,
      });
      assert.equal(new Headers(init?.headers).get("X-HHC-Actor-ID"), id);
      assert.equal(
        new Headers(init?.headers).get("Idempotency-Key"),
        "a".repeat(64),
      );
      return Response.json({});
    },
  );
  await client.addReader(
    id,
    { type: "role", id, label: "Readers" },
    7,
    "a".repeat(64),
    id,
  );
});

test("Asset reader revocation sends If-Match and a recoverable operation without expanding authority", async () => {
  const { AssetClient } = await import("../src/providers/asset.ts");
  const id = "11111111-1111-4111-8111-111111111111";
  const client = new AssetClient(
    "https://asset.invalid",
    "token",
    async (url, init) => {
      assert.equal(
        String(url),
        `https://asset.invalid/priv/assets/collections/${id}/acl/${id}`,
      );
      assert.equal(init?.method, "DELETE");
      assert.equal(new Headers(init?.headers).get("If-Match"), '"7"');
      assert.equal(new Headers(init?.headers).get("X-HHC-Actor-ID"), id);
      assert.equal(
        new Headers(init?.headers).get("Idempotency-Key"),
        "a".repeat(64),
      );
      return Response.json({});
    },
  );
  await client.revokeReader(id, id, 7, "a".repeat(64), id);
});

test("publication names match owner-validated Unicode fixtures without altering source metadata", async () => {
  const { readFile } = await import("node:fs/promises");
  const { AssetPublicationClient } =
    await import("../src/providers/asset-publication.ts");
  const rows = JSON.parse(
    await readFile("tests/fixtures/publication-names.json", "utf8"),
  ) as { input: string; output: string }[];
  for (const row of rows) {
    const client = new AssetPublicationClient(
      new ServiceClient("https://asset.example", {}, async (_url, init) => {
        const body = JSON.parse(String(init?.body));
        assert.equal(body.displayName, row.output);
        return Response.json({
          item: {
            id: "item",
            collectionId: "collection",
            assetId: "asset",
            sourceRevision: "operation",
            publicationState: "staged",
          },
        });
      }),
    );
    const source = {
      id: "source",
      asset_id: "asset",
      file_name: row.input,
    } as import("../src/worker/original.ts").Source;
    await client.stage(
      {
        id: "operation",
        collection_id: "collection",
        binding_generation: "1",
        acl_revision: "1",
      } as import("../src/worker/publication.ts").Publication,
      source,
    );
    assert.equal(source.file_name, row.input);
  }
});

test("Account subject authority preserves optional linked actor and rejects malformed linked identity", async () => {
  const actor = "11111111-1111-7111-8111-111111111111",
    line = "U" + "a".repeat(32);
  let response: Record<string, unknown> = {
    version: 1,
    allowed: true,
    bound: true,
    actorUserId: actor,
    bindingGeneration: 1,
    adminAuthorizationRevision: 2,
    lineUserId: line,
  };
  const client = new AccountClient(
    "https://account.invalid",
    "a".repeat(64),
    "helper",
    "channel",
    async (_url, init) => {
      assert.deepEqual(JSON.parse(String(init?.body)), { userId: actor });
      return Response.json(response);
    },
  );
  assert.equal((await client.subjectAuthority(actor)).lineUserId, line);
  for (const invalid of [
    null,
    123,
    "U" + "z".repeat(32),
    "C" + "a".repeat(32),
  ]) {
    response.lineUserId = invalid;
    await assert.rejects(
      client.subjectAuthority(actor),
      /dependency_unavailable/,
    );
  }
  delete response.lineUserId;
  assert.equal((await client.subjectAuthority(actor)).lineUserId, undefined);
  response.bound = false;
  delete response.bindingGeneration;
  assert.equal((await client.subjectAuthority(actor)).allowed, true);
  response.lineUserId = line;
  await assert.rejects(
    client.subjectAuthority(actor),
    /dependency_unavailable/,
  );
});
test("LINE reply retains only validated sent IDs and sends the incoming quote token", async () => {
  let sent: any;
  const client = new LineClient("fixture", async (_url, init) => {
    sent = JSON.parse(String(init?.body));
    return Response.json({
      sentMessages: [{ id: "123456", quoteToken: "do-not-store" }],
    });
  });
  assert.deepEqual(
    await client.reply("reply", "answer", undefined, {
      quoteToken: "incoming-quote",
    }),
    { messageIds: ["123456"] },
  );
  assert.equal(sent.messages[0].quoteToken, "incoming-quote");
});

test("booking binding links remain on the public Account site of the configured tier", async () => {
  for (const tier of ["", "-test"]) {
    const origin = "https://account" + tier + ".alive.org.tw";
    const details = {
      linkToken: "synthetic-link-token",
      name: "Test",
      basicId: "@test",
    };
    let target = origin + "/line/bind#token=abc123";
    const client = new AccountClient(
      "https://account-api" +
        tier +
        ".internal.gentleriver-81abd7bc.eastasia.azurecontainerapps.io",
      "a".repeat(64),
      "booking-vehicle",
      "123",
      async () => Response.json({ binding_url: target }),
    );
    assert.equal(await client.binding("U" + "1".repeat(32), details), target);
    target = origin + "/line/bind#token=" + "a".repeat(43) + "%3D";
    assert.equal(await client.binding("U" + "1".repeat(32), details), target);

    for (const bad of [
      origin + "/line/bind?redirect=x#token=a",
      origin + "/line/bind#token=a&redirect=evil",
      origin + "/line/bind#token=a%26redirect=evil",
      origin + "/line/bind#token=" + "a".repeat(43) + "%3D%3D",
      origin + "/line/bind#token=abc%3D",
      origin + "/other#token=a",
      "https://account" +
        (tier ? "" : "-test") +
        ".alive.org.tw/line/bind#token=a",
      "https://external.invalid/line/bind#token=a",
    ]) {
      target = bad;
      await assert.rejects(
        client.binding("U" + "1".repeat(32), details),
        /dependency_unavailable/,
      );
    }
  }
});

test("setup actions are persistent Flex buttons scoped to the configured admin origin", async () => {
  const intent = "13b1e010-4123-4901-be2d-0181bcf02080";
  let sent:
    | {
        messages: {
          type: string;
          contents: { footer: { contents: { action: { uri: string } }[] } };
        }[];
      }
    | undefined;
  const client = new LineClient(
    "synthetic",
    async (_url, init) => {
      sent = JSON.parse(String(init?.body));
      return Response.json({ sentMessages: [{ id: "one" }, { id: "two" }] });
    },
    "https://admin.invalid",
  );
  const actions = [
    {
      label: "開啟後台設定",
      uri: "https://admin.invalid/line-harness#intent=" + intent,
      setupCard: true as const,
    },
    {
      label: "查看最新設定",
      data: "setup:preview:" + intent,
      setupCard: true as const,
    },
  ];
  await client.reply("token", "設定說明", actions);
  assert.equal(sent!.messages.at(-1)!.type, "flex");
  assert.match(JSON.stringify(sent!.messages.at(-1)), /發起設定的管理員/);
  assert.equal(
    sent!.messages.at(-1)!.contents.footer.contents[0]!.action.uri,
    actions[0]!.uri,
  );
  await assert.rejects(
    client.reply("token", "設定說明", [
      {
        label: "開啟後台設定",
        setupCard: true,
        uri: "https://other.invalid/line-harness#intent=" + intent,
      },
      actions[1]!,
    ]),
    /invalid_reply/,
  );
});

test("setup membership can recover one transient upstream status within its read budget", async () => {
  const group = "C" + "b".repeat(32);
  const user = "U" + "a".repeat(32);
  for (const status of [403, 404, 429, 502, 503, 504]) {
    let calls = 0;
    const client = new LineClient("fixture", async (_url, init) => {
      assert.equal(init?.method, "GET");
      if (++calls === 1) return new Response(null, { status });
      return Response.json({ userId: user });
    });
    if (status >= 500) {
      assert.equal(await client.member(group, user, true), true);
      assert.equal(calls, 2);
    } else {
      await assert.rejects(client.member(group, user, true));
      assert.equal(calls, 1);
    }
  }
});

test("setup membership retries at most once using only the remaining budget", async (t) => {
  const group = "C" + "b".repeat(32);
  const user = "U" + "a".repeat(32);
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const timeouts: number[] = [];
  t.mock.method(AbortSignal, "timeout", (ms: number) => {
    timeouts.push(ms);
    return new AbortController().signal;
  });
  for (const [retry, elapsed, expected] of [
    [true, 750, [2000, 1250]],
    [true, 2000, [2000]],
    [false, 750, [2000]],
  ] as const) {
    timeouts.length = 0;
    const client = new LineClient("fixture", async () => {
      now += elapsed;
      return new Response(null, { status: 503 });
    });
    await assert.rejects(client.member(group, user, retry));
    assert.deepEqual(timeouts, expected);
  }
});

test("invalid official identity cannot issue a binding token", async () => {
  const bot = "U" + "a".repeat(32);
  for (const invalid of [
    { basicId: undefined },
    { basicId: "missing-prefix" },
    { displayName: "" },
    { displayName: "a\nb" },
    { userId: "U" + "d".repeat(32) },
  ]) {
    const paths: string[] = [];
    const client = new LineClient("fixture", async (url) => {
      paths.push(new URL(String(url)).pathname);
      return Response.json({
        displayName: "Bot",
        basicId: "@synthetic",
        userId: bot,
        ...invalid,
      });
    });
    await assert.rejects(
      client.bindingDetails("U" + "b".repeat(32), bot),
      /invalid_line_identity/,
    );
    assert.deepEqual(paths, ["/v2/bot/info"]);
  }
});

test("vehicle card cannot redirect to another official account or embed borrower content", async () => {
  const bot = "U" + "1".repeat(32);
  const client = new LineClient("fixture", async (url) => {
    if (String(url).endsWith("/v2/bot/info"))
      return Response.json({
        userId: bot,
        basicId: "@vehicle",
        displayName: "Van",
      });
    return Response.json({ sentMessages: [] });
  });
  const action = await client.vehicleAction(
    bot,
    "11111111-1111-4111-8111-111111111111",
    true,
  );
  await client.reply("token", "continue", [action]);
  for (const uri of [
    action.uri!.replace("%40vehicle", "%40other"),
    action.uri! + "&extra=1",
    action.uri!.replace("line.me", "external.invalid"),
    action.uri!.replace("%20", "%2520"),
    action.uri! + "%20private",
  ])
    await assert.rejects(
      client.reply("token", "continue", [
        { label: action.label, vehicleCard: true, uri },
      ]),
      /invalid_reply/,
    );
  await assert.rejects(
    client.reply("token", "continue", [action, action]),
    /invalid_reply/,
  );
});

test("Asset user ACL batch uses one fenced operation without forwarding reader labels", async () => {
  const { AssetClient } = await import("../src/providers/asset.ts");
  const ids = [
    "11111111-1111-4111-8111-111111111111",
    "22222222-2222-4222-8222-222222222222",
  ];
  let revision = 9,
    calls = 0;
  const client = new AssetClient(
    "https://asset.invalid",
    "token",
    async (url, init) => {
      calls++;
      assert.equal(
        String(url),
        "https://asset.invalid/priv/assets/collections/folder/acl/batch",
      );
      assert.equal(new Headers(init?.headers).get("X-HHC-Actor-ID"), ids[0]);
      assert.equal(
        new Headers(init?.headers).get("Idempotency-Key"),
        "a".repeat(64),
      );
      assert.deepEqual(JSON.parse(String(init?.body)), {
        userIds: ids,
        expectedAclRevision: 7,
        bindingGeneration: 3,
      });
      return Response.json({ aclRevision: revision });
    },
  );
  const apply = (users: string[]) =>
    client.addReaders("folder", users, 7, 3, "a".repeat(64), ids[0]!);
  await apply(ids);
  revision = 8;
  await assert.rejects(apply(ids));
  await assert.rejects(apply([ids[0]!, ids[0]!]));
  assert.equal(calls, 2);
});
