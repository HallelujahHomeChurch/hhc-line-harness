import { DependencyError, ServiceClient } from "./http.ts";
export interface ReplyReceipt {
  messageIds: string[];
}
export type ReplyAction =
  | { label: string; data: string; uri?: never }
  | { label: string; uri: string; data?: never };
export class LineClient {
  readonly http: ServiceClient;
  constructor(token: string, fetcher: typeof fetch = fetch) {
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
    if (
      !token ||
      token.length > 512 ||
      !text.trim() ||
      text.length > 5000 ||
      (actions &&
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
          ...(actions?.length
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
  async linkToken(user: string): Promise<string> {
    if (!/^U[0-9a-f]{32}$/.test(user)) throw new Error("invalid_line_identity");
    const result = await this.http.json(
      `/v2/bot/user/${user}/linkToken`,
      "POST",
    );
    if (
      typeof result.linkToken !== "string" ||
      !/^[A-Za-z0-9_-]{16,512}$/.test(result.linkToken)
    )
      throw new Error("dependency_unavailable");
    return result.linkToken;
  }
}
