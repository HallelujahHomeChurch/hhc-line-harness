import { DependencyError, ServiceClient } from "./http.ts";
export interface ReplyReceipt {
  messageIds: string[];
}
export type ReplyAction = (
  | { label: string; data: string; uri?: never }
  | { label: string; uri: string; data?: never }
) & { setupCard?: true };
// A setup card stays with the original group message after other participants post.
function setupMessage(actions: ReplyAction[], adminOrigin: string | undefined) {
  if (
    !adminOrigin ||
    !actions.every(
      (a) => a.setupCard && a.label.length > 0 && a.label.length <= 20,
    )
  )
    throw Error("invalid_reply");
  const launch = actions.length === 2;
  const postback = actions.at(-1)?.data;
  const match =
    postback &&
    (launch
      ? /^setup:preview:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/.exec(
          postback,
        )
      : /^setup:confirm:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):[A-Za-z0-9_-]{43}$/.exec(
          postback,
        ));
  if (
    !match ||
    actions.length > 2 ||
    actions.at(-1)?.uri !== undefined ||
    (launch &&
      (actions[0]?.uri !== adminOrigin + "/line-harness#intent=" + match[1] ||
        actions[0].data !== undefined))
  )
    throw Error("invalid_reply");
  const title = launch ? "設定群組收錄" : "確認群組收錄";
  return {
    type: "flex",
    altText: title,
    contents: {
      type: "bubble",
      body: {
        type: "box",
        layout: "vertical",
        contents: [
          { type: "text", text: title, weight: "bold" },
          {
            type: "text",
            wrap: true,
            text: launch
              ? "請發起設定的管理員先到後台儲存草稿，再回這裡點「查看最新設定」。"
              : "請核對收錄範圍與分享對象。確認按鈕最長有效 5 分鐘，逾時請重新查看最新設定。公告送達並完成授權後，設定才會生效。",
          },
        ],
      },
      footer: {
        type: "box",
        layout: "vertical",
        contents: actions.map((a) => ({
          type: "button",
          action: a.uri
            ? { type: "uri", label: a.label, uri: a.uri }
            : { type: "postback", label: a.label, data: a.data },
        })),
      },
    },
  };
}
export class LineClient {
  readonly http: ServiceClient;
  readonly adminOrigin?: string;
  constructor(
    token: string,
    fetcher: typeof fetch = fetch,
    adminOrigin?: string,
  ) {
    if (
      adminOrigin &&
      (new URL(adminOrigin).origin !== adminOrigin ||
        !adminOrigin.startsWith("https://"))
    )
      throw Error("invalid_admin_origin");
    this.adminOrigin = adminOrigin;
    if (!token || token.length > 4096 || /[\s\x00-\x1f]/.test(token))
      throw new Error("invalid_line_credential");
    this.http = new ServiceClient(
      "https://api.line.me",
      { Authorization: `Bearer ${token}` },
      fetcher,
    );
  }
  async reply(
    token: string,
    text: string,
    actions?: ReplyAction[],
    options?: { quoteToken?: string },
  ): Promise<ReplyReceipt> {
    const card = actions?.some((a) => a.setupCard)
      ? setupMessage(actions, this.adminOrigin)
      : undefined;
    if (
      !token ||
      token.length > 512 ||
      !text.trim() ||
      text.length > 5000 ||
      (actions &&
        !card &&
        (actions.length > 13 ||
          actions.some(
            (a) =>
              !a.label ||
              a.label.length > 20 ||
              (a.uri !== undefined
                ? a.data !== undefined ||
                  a.uri.length > 2048 ||
                  !/^https:\/\/liff\.line\.me\/[0-9]+-[A-Za-z0-9]+\?(?:group=[0-9a-f-]{36}&result=[0-9a-f-]{36}|context=[0-9a-f-]{36})$/.test(
                    a.uri,
                  )
                : !a.data || a.data.length > 300),
          )))
    )
      throw new Error("invalid_reply");
    const response = await this.http.json("/v2/bot/message/reply", "POST", {
      replyToken: token,
      messages: [
        {
          type: "text",
          text,
          ...(options?.quoteToken ? { quoteToken: options.quoteToken } : {}),
          ...(!card && actions?.length
            ? {
                quickReply: {
                  items: actions.map((a) => ({
                    type: "action",
                    action:
                      a.uri !== undefined
                        ? { type: "uri", label: a.label, uri: a.uri }
                        : { type: "postback", label: a.label, data: a.data },
                  })),
                },
              }
            : {}),
        },
        ...(card ? [card] : []),
      ],
    });
    const ids = Array.isArray(response.sentMessages)
      ? response.sentMessages.map((m: { id?: unknown }) => m.id)
      : [];
    return {
      messageIds: ids.every(
        (id: unknown) =>
          typeof id === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(id),
      )
        ? (ids as string[])
        : [],
    };
  }
  async groupName(group: string): Promise<string> {
    if (!/^C[0-9a-f]{32}$/.test(group)) throw Error("invalid_line_identity");
    const r = await this.http.json(`/v2/bot/group/${group}/summary`, "GET");
    if (
      r.groupId !== group ||
      typeof r.groupName !== "string" ||
      !r.groupName ||
      r.groupName.length > 200 ||
      /[\x00-\x1f]/.test(r.groupName)
    )
      throw Error("dependency_unavailable");
    return r.groupName;
  }
  async member(
    group: string,
    user: string,
    retryTransient = false,
  ): Promise<boolean> {
    if (!/^C[0-9a-f]{32}$/.test(group) || !/^U[0-9a-f]{32}$/.test(user))
      throw new Error("invalid_line_identity");
    const path = `/v2/bot/group/${group}/member/${user}`;
    const deadline = performance.now() + 2000;
    let result;
    try {
      result = await this.http.json(path, "GET");
    } catch (error) {
      const remaining = Math.floor(deadline - performance.now());
      if (
        !retryTransient ||
        !(error instanceof DependencyError) ||
        ![502, 503, 504].includes(error.status) ||
        remaining <= 0
      )
        throw error;
      result = await this.http.json(path, "GET", undefined, {
        timeoutMs: remaining,
      });
    }
    return result.userId === user;
  }
  async bindingDetails(user: string, expectedBotId: string) {
    if (!/^U[0-9a-f]{32}$/.test(user)) throw new Error("invalid_line_identity");
    const info = await this.http.json("/v2/bot/info", "GET");
    if (
      !/^U[0-9a-f]{32}$/.test(expectedBotId) ||
      info.userId !== expectedBotId ||
      typeof info.basicId !== "string" ||
      !/^@[A-Za-z0-9._-]{1,32}$/.test(info.basicId) ||
      typeof info.displayName !== "string" ||
      !info.displayName.trim() ||
      info.displayName.trim() !== info.displayName ||
      [...info.displayName].length > 80 ||
      /[\p{Cc}]/u.test(info.displayName)
    )
      throw Error("invalid_line_identity");
    const result = await this.http.json(
      `/v2/bot/user/${user}/linkToken`,
      "POST",
    );
    if (
      typeof result.linkToken !== "string" ||
      !/^[A-Za-z0-9_-]{16,512}$/.test(result.linkToken)
    )
      throw new Error("dependency_unavailable");
    return {
      linkToken: result.linkToken,
      name: info.displayName,
      basicId: info.basicId,
    };
  }
}
