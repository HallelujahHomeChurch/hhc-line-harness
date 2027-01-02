import { ProjectorAccess } from "../domain/projectors.ts";
import {
  ProjectorClient,
  type ProjectorConfig,
} from "../providers/projector.ts";
import { BookingLiff } from "./booking-liff.ts";
import {
  helperVehicle,
  vehicleDigest,
  type HelperVehicle,
} from "./helper-vehicle.ts";
import { bookingOrigins } from "../providers/booking-origins.ts";
import { bookingInterpreter } from "../agent/booking.ts";
import { BookingClient } from "../providers/booking.ts";
import { Bookings } from "../domain/booking.ts";
import type { BookingProfileConfig } from "./booking-profiles.ts";
import { createBookingChannel } from "./booking-channel.ts";
import { GroupTurns } from "../domain/group-turns.ts";
import type { AssetCredential } from "../providers/asset-auth.ts";
import { AuditClient, AuditDispatcher } from "../audit/outbox.ts";
import { EmbeddingIndex } from "../search/embeddings.ts";
import {
  createEmbeddingProvider,
  type EmbeddingConfig,
} from "../providers/embeddings.ts";
import { AdminQueries } from "../domain/admin-queries.ts";
import { HarnessAgent } from "../agent/agent.ts";
import { createModelProviders, type AgentConfig } from "../agent/providers.ts";
import { SourceEdits } from "../domain/source-edits.ts";
import { Search } from "../search/search.ts";
import { Conversations } from "../domain/conversations.ts";
import { Management } from "../domain/management.ts";
import { SourceAccess } from "../domain/source-access.ts";
import { RetainedAccess } from "../domain/retained-access.ts";
import { ProtectedContent } from "../domain/protected-content.ts";
import { LineIdentity } from "../providers/line-identity.ts";
import { AssetOriginalClient } from "../providers/asset-original.ts";
import type { Pool } from "pg";
import { Store, requireRuntimeGeneration } from "../persistence/store.ts";
import { ReplyTokenCipher } from "../reply/token.ts";
import { Registration } from "../domain/registration.ts";
import { Interactions } from "../domain/interactions.ts";
import { AccountClient } from "../providers/account.ts";
import { AssetClient } from "../providers/asset.ts";
import { LineClient } from "../providers/line.ts";
import type { LineEvent } from "../domain/events.ts";
export interface RuntimeConfig {
  projectors?: ProjectorConfig;
  booking?: {
    helperVehicle?: HelperVehicle;
    profiles: BookingProfileConfig[];
    origin: string;
    token: string;
  };
  groupTurnsGroups?: string[];
  runtimeGeneration?: string;
  audit?: { origin: string; token: string };
  agent?: AgentConfig;
  embeddings?: EmbeddingConfig;
  channelId: string;
  botId: string;
  lineProfile: string;
  lineAccessToken: string;
  replyEncryptionKey: string;
  accountOrigin: string;
  accountToken: string;
  assetOrigin: string;
  assetToken: AssetCredential;
  adminOrigin: string;
  sourceAccessToken: string;
  gatewayToken: string;
  lineLoginChannelId: string;
  liffId?: string;
  queueUrl: string;
  identityClientId: string;
}
export function createRuntime(
  pool: Pool,
  config: RuntimeConfig,
  fetcher: typeof fetch = fetch,
) {
  if (!/^U[0-9a-f]{32}$/.test(config.botId))
    throw new Error("invalid_bot_identity");
  const store = new Store(
    pool,
    new ReplyTokenCipher(config.replyEncryptionKey),
    config.channelId,
    undefined,
    [],
  );
  const account = new AccountClient(
    config.accountOrigin,
    config.accountToken,
    config.lineProfile,
    config.channelId,
    fetcher,
  );
  const asset = new AssetClient(config.assetOrigin, config.assetToken, fetcher);
  const line = new LineClient(
    config.lineAccessToken,
    fetcher,
    config.adminOrigin,
  );
  const registration = new Registration(store, {
    subject: (actor, type, id) => account.subject(actor, type, id),
    addReaders: (...args) => asset.addReaders(...args),
    addReader: (collection, subject, expected, operation, actor) =>
      asset.addReader(collection, subject, expected, operation, actor),
    groupName: (group) => line.groupName(group),
    authority: (id) => account.authority(id),
    member: (group, id, retryTransient) =>
      line.member(group, id, retryTransient),
    collection: (id) => asset.collection(id),
    send: async (token, text) => {
      await line.reply(token, text);
    },
  });
  const projectors = config.projectors
    ? new ProjectorAccess(store, new ProjectorClient(config.projectors), {
        member: (group, actor) => line.member(group, actor),
        authority: async (actor) => {
          const a = await account.authority(actor);
          return a.allowed &&
            a.bound &&
            a.lineUserId === actor &&
            a.actorUserId &&
            a.bindingGeneration &&
            a.adminAuthorizationRevision
            ? JSON.stringify([
                a.actorUserId,
                a.bindingGeneration,
                a.adminAuthorizationRevision,
              ])
            : null;
        },
        admin: async (actor) => {
          const a = await account.subjectAuthority(actor);
          return (
            a.allowed &&
            a.actorUserId === actor &&
            (a.adminAuthorizationRevision ?? 0) > 0
          );
        },
      })
    : undefined;
  const management = new Management(store, registration, {
    projectors,
    authority: (id) => account.subjectAuthority(id),
    revokeReader: (collection, acl, expected, operation, actor) =>
      asset.revokeReader(collection, acl, expected, operation, actor),
    subjects: (actor, type, query, page) =>
      account.subjects(actor, type, query, page),
    collections: (cursor) => asset.collections(cursor),
    createCollection: (id, name, actor) =>
      asset.createCollection(id, name, actor),
  });
  const search = new Search(store, (group, actor) => line.member(group, actor));
  const sourceEdits = new SourceEdits(store, search, (actor) =>
    account.authority(actor),
  );
  const embeddingProvider = config.embeddings
    ? createEmbeddingProvider(config.embeddings, fetcher)
    : undefined;
  const models = config.agent
    ? createModelProviders(config.agent, fetcher)
    : undefined;
  const embeddings = embeddingProvider
    ? new EmbeddingIndex(store, embeddingProvider)
    : undefined;
  const agent = models
    ? new HarnessAgent(store, search, sourceEdits, models, embeddings)
    : undefined;
  const conversations = new Conversations(
    store,
    search,
    agent,
    new GroupTurns(store, search, config.groupTurnsGroups),
  );
  const adminQueries = agent
    ? new AdminQueries(store, management, agent)
    : undefined;
  if (config.booking && !models) throw Error("booking_model_required");
  const bookingChannels =
    config.booking && models
      ? config.booking.profiles.map((profile) =>
          createBookingChannel(
            pool,
            config,
            profile,
            config.booking!,
            models,
            fetcher,
          ),
        )
      : [];
  const scope = config.booking?.helperVehicle;
  const groups: Record<string, string[]> = {};
  const identity = new LineIdentity(config.lineLoginChannelId, fetcher);
  const isBound = async (id: string) => (await account.authority(id)).bound;
  const binding = async (id: string, guard?: () => Promise<void>) => {
    const details = await line.bindingDetails(id, config.botId);
    await guard?.();
    return account.binding(id, details);
  };
  let helperBookingLiff: BookingLiff | undefined;
  let bookings: Bookings | undefined;
  if (scope && models && config.booking) {
    const origins = bookingOrigins(config.accountOrigin);
    if (origins.operations !== config.booking.origin)
      throw Error("invalid_booking_deployment");
    const client = new BookingClient(
      config.booking.origin,
      config.booking.token,
      "vehicle",
      fetcher,
      vehicleDigest(config.channelId, scope),
    );
    const member = (g: string, u: string) => line.member(g, u);
    if (scope.liffId)
      helperBookingLiff = new BookingLiff(
        store,
        groups,
        client,
        (t) => identity.verify(t),
        member,
        binding,
        origins.booking,
        { isBound },
      );
    bookings = new Bookings(store, groups, {
      helperVehicle: true,
      liffId: scope.liffId,
      isBound,
      vehicleHistoryUrl: origins.booking + "/reservations",
      client,
      member,
      interpret: bookingInterpreter(store, models),
    });
  }
  const interactions = new Interactions(store, registration, {
    projectors,
    projectorMemberLabel: (group, actor) => line.memberLabel(group, actor),
    bookings,
    management,
    adminQueries,
    conversations,
    groupTurns: conversations.groupTurns,
    sourceEdits,
    liffId: config.liffId,
    binding,
    finalize: (id, nonce, result, eventId) =>
      account.finalize(id, nonce, result, eventId),
    send: (token, text, actions, options) =>
      line.reply(token, text, actions, options),
    adminOrigin: config.adminOrigin,
  });
  const vehicle = scope
    ? helperVehicle(store, scope, groups, interactions)
    : undefined;
  const sourceAccess = new SourceAccess(store);
  const retainedAccess = new RetainedAccess(store);
  const assetContent = new AssetOriginalClient(
    config.assetOrigin,
    config.assetToken,
    [config.assetOrigin],
    fetcher,
  );
  const content = new ProtectedContent(store, {
    identity: (token) => identity.verify(token),
    member: (group, user) => line.member(group, user),
    open: (id, method, headers) => assetContent.content(id, method, headers),
  });
  const auditClient = config.audit
    ? new AuditClient(config.audit.origin, config.audit.token, fetcher)
    : undefined;
  const audit = auditClient
    ? new AuditDispatcher(store, (event) => auditClient.append(event))
    : undefined;
  return {
    bookingChannels,
    helperBookingLiff,
    checkDatabase: async () => {
      const row = (
        await pool.query("SELECT mode,generation FROM runtime_state")
      ).rows[0];
      if (
        !row ||
        !["open", "closed"].includes(row.mode) ||
        row.generation !== (config.runtimeGeneration ?? "1")
      )
        throw Error("runtime_unavailable");
    },
    close: async () => {
      await Promise.all([models?.close(), embeddingProvider?.close()]);
    },
    audit,
    management: {
      service: management,
      token: config.gatewayToken,
    },
    content,
    adminQueries,
    conversations,
    searchAccess: {
      service: conversations,
      edits: sourceEdits,
      liffId: config.liffId,
      identity: (token: string) => identity.verify(token),
    },
    sourceAccess: {
      token: config.sourceAccessToken,
      check: (input: unknown) => sourceAccess.check(input),
      checkBatch: (input: unknown, includeGroupName?: boolean) =>
        sourceAccess.checkBatch(input, includeGroupName),
      checkRetained: (input: unknown) => retainedAccess.checkBatch(input),
    },
    initialize: async () => {
      await requireRuntimeGeneration(pool, config.runtimeGeneration ?? "1");
      await asset.checkPolicy();
      await embeddings?.prepare();
      await vehicle?.initialize();
      for (const channel of bookingChannels)
        if (!channel.standby) await channel.initialize();
      await pool.query("SELECT generation FROM runtime_state");
    },
    store,
    registration,
    interactions,
    intake: {
      botId: config.botId,
      ingest: (event: LineEvent) =>
        event.scope === "group" && vehicle?.group === event.scopeId
          ? vehicle.ingest(event)
          : event.scope === "group" &&
              bookingChannels.some((channel) =>
                channel.groups.includes(event.scopeId),
              ) &&
              !["leave", "unsend", "memberLeft"].includes(event.type)
            ? Promise.resolve()
            : store.ingest(event, (client, accepted, group) =>
                interactions.record(client, accepted, group),
              ),
    },
  };
}
