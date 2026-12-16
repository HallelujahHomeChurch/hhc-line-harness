import { bookingOrigins } from "../providers/booking-origins.ts";
import { DependencyError } from "../providers/http.ts";
import type { BookingRequest } from "../providers/booking.ts";
import type { Pool } from "pg";
import type { RuntimeConfig } from "./runtime.ts";
import type { ModelProviders } from "../agent/model.ts";
import type { BookingProfileConfig } from "./booking-profiles.ts";
import { BookingLiff } from "./booking-liff.ts";
import { bookingInterpreter } from "../agent/booking.ts";
import { BookingClient } from "../providers/booking.ts";
import { AccountClient } from "../providers/account.ts";
import { LineIdentity } from "../providers/line-identity.ts";
import { LineClient } from "../providers/line.ts";
import { Bookings, bookingInteraction } from "../domain/booking.ts";
import type { LineEvent } from "../domain/events.ts";
import { Interactions } from "../domain/interactions.ts";
import { Store, type IntakeGroup } from "../persistence/store.ts";
import { ReplyTokenCipher } from "../reply/token.ts";
function privateShortcut(input: string) {
  const resume = input.match(/^繼續預約(?:\s+R-([a-f0-9]{8}))?$/i);
  if (resume) return { ref: resume[1]?.toLowerCase(), question: undefined };
  const scoped = input.match(
    /^(我要預約|預約)\s+R-([a-f0-9]{8})\s+([\s\S]+)$/i,
  );
  if (scoped)
    return {
      ref: scoped[2]!.toLowerCase(),
      question: scoped[1] === "我要預約" ? "我要預約 " + scoped[3] : scoped[3]!,
    };
  if (/^(?:繼續預約|我要預約|預約)\s*R-/i.test(input))
    return { invalid: true as const };
  if (input.startsWith("我要預約") && input.length > 4)
    return { ref: undefined, question: input };
}
export function createBookingChannel(
  pool: Pool,
  config: Pick<
    RuntimeConfig,
    "replyEncryptionKey" | "accountOrigin" | "accountToken" | "adminOrigin"
  >,
  profile: BookingProfileConfig,
  operations: { origin: string; token: string },
  models: ModelProviders,
  fetcher: typeof fetch,
) {
  const origins = bookingOrigins(config.accountOrigin);
  if (origins.operations !== operations.origin)
    throw Error("invalid_booking_deployment");
  const store = new Store(
    pool,
    new ReplyTokenCipher(config.replyEncryptionKey),
    profile.channelId,
  );
  const groups: Record<string, string[]> = {};
  const client = new BookingClient(
    operations.origin,
    operations.token,
    profile.profile,
    fetcher,
  );
  const line = new LineClient(profile.accessToken, fetcher);
  const account = new AccountClient(
    config.accountOrigin,
    config.accountToken,
    "booking-" + profile.profile,
    profile.channelId,
    fetcher,
  );
  const member = (group: string, actor: string) => line.member(group, actor);
  const binding = async (actor: string) =>
    account.binding(actor, await line.bindingDetails(actor, profile.botId));
  const bookings = new Bookings(store, groups, {
    client,
    member,
    interpret: bookingInterpreter(store, models),
    vehicleAction: profile.privateOnly
      ? (context, resume) => line.vehicleAction(profile.botId, context, resume)
      : undefined,
    liffId: profile.privateOnly ? undefined : profile.liffId,
    vehicleHistoryUrl:
      profile.profile === "vehicle"
        ? origins.booking + "/reservations"
        : undefined,
  });
  const interactions = new Interactions(store, undefined, {
    bookings,
    bookingProfile: profile.profile,
    binding,
    finalize: (id, nonce, result, event) =>
      account.finalize(id, nonce, result, event),
    send: (token, text, actions) => line.reply(token, text, actions),
    adminOrigin: config.adminOrigin,
  });
  const identity = new LineIdentity(profile.loginChannelId, fetcher);
  return {
    profile: profile.profile,
    standby: profile.standby === true,
    secret: profile.secret,
    groups: Object.keys(profile.groups),
    interactions,
    liff:
      !profile.standby && !profile.privateOnly && profile.liffId
        ? new BookingLiff(
            store,
            groups,
            client,
            (t) => identity.verify(t),
            member,
            binding,
            origins.booking,
          )
        : undefined,
    initialize: () =>
      store.transaction(async (c) => {
        for (const [lineGroup, keys] of Object.entries(profile.groups)) {
          await c.query(
            "SELECT pg_advisory_xact_lock(hashtextextended($1,0))",
            [lineGroup],
          );
          if (
            (
              await c.query(
                "SELECT 1 FROM groups WHERE line_group_id=$1 AND channel_id<>$2 AND state IN ('pending','active')",
                [lineGroup, profile.channelId],
              )
            ).rowCount
          )
            throw Error("booking_group_already_assigned");
          const row = (
            await c.query(
              `INSERT INTO groups(channel_id,line_group_id,state,active_from,booking_only) VALUES($1,$2,'active',$3,true) ON CONFLICT(channel_id,line_group_id) DO UPDATE SET booking_only=true WHERE groups.booking_only RETURNING id`,
              [profile.channelId, lineGroup, store.now()],
            )
          ).rows[0];
          if (!row) throw Error("booking_group_already_assigned");
          groups[row.id] = keys;
        }
      }),
    intake: {
      botId: profile.botId,
      ingest: async (event: LineEvent) => {
        if (profile.standby) throw Error("booking_not_enabled");
        const code =
          event.scope === "user" && event.message?.type === "text"
            ? event.message.text
                ?.trim()
                .match(
                  /^驗證 ([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}) ([0-9]{6})$/,
                )
            : undefined;
        if (
          event.message?.type === "text" &&
          !code &&
          /(?:驗證(?:碼)?|OTP|verification code)[^\n]{0,80}\d{6}|(?:^|\s)\d{6}(?:\s|$)/i.test(
            event.message.text ?? "",
          )
        )
          return;
        const shortcut =
          profile.privateOnly &&
          event.scope === "user" &&
          event.message?.type === "text"
            ? privateShortcut(event.message.text?.trim() ?? "")
            : undefined;
        const match =
          event.scope === "user" && event.message?.type === "text"
            ? event.message.text
                ?.trim()
                .match(
                  /^預約 ([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\s+([\s\S]+)$/u,
                )
            : undefined;
        const page =
          event.scope === "user" && event.type === "postback"
            ? event.postback?.match(
                /^booking:page:([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}):([a-z0-9-]{0,120}):([A-Za-z0-9_-]{1,120})$/,
              )
            : undefined;
        const confirm =
          event.scope === "user" && event.type === "postback"
            ? event.postback?.match(
                /^booking:confirm:([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/,
              )
            : undefined;
        if (event.scope === "group") {
          if (
            !profile.groups[event.scopeId] ||
            (!bookingInteraction(event, profile.profile) &&
              !["unsend", "leave", "memberLeft", "join"].includes(event.type))
          )
            return;
        } else if (
          event.scope !== "user" ||
          !(
            code ||
            match ||
            shortcut ||
            confirm ||
            page ||
            event.type === "accountLink" ||
            (event.message?.type === "text" &&
              /^(?:(?:登入|綁定)(?: HHC 帳戶)?|說明|help)$/.test(
                event.message.text?.trim() ?? "",
              ))
          )
        )
          return;
        await store.ingest(event, async (c, e, group) => {
          if (e.type === "join" && group?.booking_only) {
            await c.query(
              `UPDATE groups SET booking_joined_at=$2, state=CASE WHEN state='left' THEN 'active' ELSE state END,
                 active_from=CASE WHEN state='left' THEN $2 ELSE active_from END,
                 revision=CASE WHEN state='left' THEN revision+1 ELSE revision END
               WHERE id=$1 AND state IN ('active','left','paused','pending') AND (booking_joined_at IS NULL OR booking_joined_at<$2)
                 AND (booking_left_at IS NULL OR booking_left_at<$2)`,
              [group.id, e.publishedAt],
            );
            return;
          }
          if (code) {
            const id = code[1]!,
              actor = e.actorId!;
            const row = (
              await c.query<
                IntakeGroup & {
                  line_group_id: string;
                  draft_ciphertext: string;
                  challenge_id: string | null;
                }
              >(
                `SELECT g.*,b.ciphertext AS draft_ciphertext,b.challenge_id FROM booking_drafts b JOIN groups g ON g.id=b.group_id AND g.revision=b.group_revision JOIN booking_contexts x ON x.id=b.context_id AND x.expires_at>$4 JOIN runtime_state r ON r.mode='open' AND r.generation=b.runtime_generation WHERE b.id=$1 AND b.actor_id=$2 AND g.channel_id=$3 AND b.expires_at>$4 AND b.private_reply AND g.booking_only AND g.state='active' AND NOT EXISTS(SELECT 1 FROM source_tombstones WHERE source_key IN (b.source_key,x.source_key)) FOR UPDATE OF b`,
                [id, actor, store.channelId, store.now()],
              )
            ).rows[0];
            if (!row || !row.challenge_id || !groups[row.id]) return;
            const input = JSON.parse(
              store.cipher.openPayload(row.draft_ciphertext, "booking:" + id),
            ) as BookingRequest;
            const lineGroup = row.line_group_id;
            if (
              !lineGroup ||
              !groups[row.id]!.includes(input.resourceKey) ||
              !(await member(lineGroup, actor))
            )
              return;
            let verified = false;
            try {
              const result = await client.verifyEmailChallenge(actor, {
                ...input,
                challengeId: row.challenge_id,
                code: code[2]!,
              });
              await c.query(
                "UPDATE booking_drafts SET ciphertext=$2,challenge_id=NULL,expires_at=least(expires_at,$3) WHERE id=$1",
                [
                  id,
                  store.cipher.sealPayload(
                    JSON.stringify({ ...input, guestProof: result.proof }),
                    "booking:" + id,
                  ),
                  result.expiresAt,
                ],
              );
              verified = true;
            } catch (error) {
              if (
                !(error instanceof DependencyError) ||
                ![400, 401, 403, 404, 409, 412, 428, 429].includes(error.status)
              )
                throw error;
            }
            await interactions.record(c, { ...e, message: undefined }, row, {
              kind: verified ? "booking-otp-ready" : "booking-otp-failed",
              payload: { id },
            });
            return;
          }
          let request = match ? { id: match[1]!, query: match[2]! } : undefined;
          if (shortcut) {
            if (shortcut.invalid) {
              await interactions.record(c, e, undefined, {
                kind: "booking-help",
                payload: { shortcut: "invalid" },
              });
              return;
            }
            // A short reference is a selector only. Never guess which of
            // several requests the sender intended. Reuse all checks below.
            const rows = (
              await c.query<{ id: string; resume: boolean }>(
                `SELECT b.id,b.resume_ciphertext IS NOT NULL AS resume
              FROM booking_contexts b JOIN groups g ON g.id=b.group_id AND g.revision=b.group_revision
              JOIN runtime_state r ON r.mode='open' AND r.generation=b.runtime_generation
              WHERE b.actor_id=$1 AND g.channel_id=$2 AND b.expires_at>$3
              AND g.booking_only AND g.state='active'
              AND ($4::text IS NULL OR left(b.id::text,8)=$4)
              AND NOT EXISTS (SELECT 1 FROM source_tombstones WHERE source_key=b.source_key)
              AND (b.query_published_at IS NULL OR b.query_published_at <= $5) LIMIT 2`,
                [
                  e.actorId,
                  store.channelId,
                  store.now(),
                  shortcut.ref,
                  e.publishedAt,
                ],
              )
            ).rows;
            const selected = rows[0];
            if (!selected || rows.length !== 1) {
              await interactions.record(c, e, undefined, {
                kind: "booking-help",
                payload: { shortcut: rows.length ? "multiple" : "missing" },
              });
              return;
            }
            request = {
              id: selected.id,
              query: shortcut.question ?? (selected.resume ? "繼續" : "查詢"),
            };
          }
          if (request || page || confirm) {
            const table =
              request || page ? "booking_contexts" : "booking_drafts";
            const result = (
              await c.query<
                IntakeGroup & {
                  resume_ciphertext?: string;
                  query_published_at?: Date;
                }
              >(
                `SELECT g.*,${request ? "b.resume_ciphertext,b.query_published_at" : "NULL AS resume_ciphertext"} FROM ${table} b JOIN groups g ON g.id=b.group_id AND g.revision=b.group_revision JOIN runtime_state r ON r.mode='open' AND r.generation=b.runtime_generation WHERE b.id=$1 AND b.actor_id=$2 AND g.channel_id=$3 AND b.expires_at>$4 AND g.booking_only AND g.state='active' AND NOT EXISTS(SELECT 1 FROM source_tombstones WHERE source_key=b.source_key) ${confirm ? "AND b.private_reply" : ""}`,
                [
                  request?.id ?? page?.[1] ?? confirm?.[1],
                  e.actorId,
                  store.channelId,
                  store.now(),
                ],
              )
            ).rows[0];
            if (result && groups[result.id])
              await interactions.record(
                c,
                e,
                result,
                page
                  ? {
                      kind: "booking-query",
                      payload: {
                        query: "我的預約",
                        contextId: page[1],
                        pageResource: page[2],
                        pageCursor: page[3],
                      },
                    }
                  : request
                    ? {
                        kind: "booking-query",
                        payload: {
                          queryPublishedAt:
                            request.query === "繼續" && result.resume_ciphertext
                              ? result.query_published_at?.toISOString()
                              : e.publishedAt.toISOString(),
                          query:
                            request.query === "繼續" && result.resume_ciphertext
                              ? store.cipher.openPayload(
                                  result.resume_ciphertext,
                                  "booking-context:" + request.id,
                                )
                              : request.query === "查詢"
                                ? "我的預約"
                                : [...request.query].length <= 1000
                                  ? request.query
                                  : undefined,
                          messageId: e.message!.id,
                          contextId: request.id,
                        },
                      }
                    : { kind: "booking-confirm", payload: { id: confirm![1] } },
              );
            return;
          }
          if (
            e.scope === "group" &&
            (!group?.booking_only || !groups[group.id])
          )
            return;
          await interactions.record(c, e, group);
        });
      },
    },
  };
}
