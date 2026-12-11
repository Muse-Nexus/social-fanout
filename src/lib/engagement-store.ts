// Engagement inbox store — comments/mentions/messages captured from provider
// webhooks (slice 1: Meta Pages + Instagram), surfaced via GET /v1/inbox.
//
// Dedup contract: (connectionId, provider, externalId) is unique — webhook
// retries and overlapping subscriptions can deliver the same comment more than
// once, and `ingest` returns undefined for a duplicate so callers skip
// re-emitting outbound webhook events. Each API key is independent, so the
// same comment is stored once for every connection (key) that receives it.

import { randomUUID } from "node:crypto";
import type { ConnectionsStore } from "./connections-store.js";
import {
  hasActiveInstagramCommentsGrant,
  parseInstagramConnectionCredentials,
  reservesInstagramCommentsOwnership,
} from "../providers/instagram.js";
import { parseMetaConnectionCredentials } from "../providers/meta.js";
import {
  hasActiveInstagramMessagesGrant,
  parseInstagramMessagesConnectionCredentials,
  reservesInstagramMessagesOwnership,
} from "../providers/instagram-messages.js";
import {
  hasActiveFacebookEngagementGrant,
  parseFacebookEngagementConnectionCredentials,
} from "../providers/facebook-engagement.js";

export const ENGAGEMENT_EVENT_TYPES = [
  "comment",
  "mention",
  "message",
] as const;
export type EngagementEventType = (typeof ENGAGEMENT_EVENT_TYPES)[number];

export const ENGAGEMENT_STATUSES = [
  "new",
  "replying",
  "replied",
  "dismissed",
] as const;
export type EngagementStatus = (typeof ENGAGEMENT_STATUSES)[number];

export type EngagementEvent = {
  id: string;
  /** Connection the event was matched to (undefined when no match was found). */
  connectionId?: string;
  /** Owning API key fingerprint — the inbox visibility boundary. */
  apiKeyFingerprint?: string;
  provider: string;
  /** e.g. "facebook" | "instagram" */
  platform: string;
  eventType: EngagementEventType;
  /** Provider-side id of the comment/message — reply target + dedup key. */
  externalId: string;
  /** Provider-side id of the post/media the event belongs to. */
  parentExternalId?: string;
  /** Provider-side id of the owning Page / IG account (reply-token lookup). */
  pageId?: string;
  authorId?: string;
  authorName?: string;
  text?: string;
  raw: Record<string, unknown>;
  /** Provider-authored event time. DM reply-window logic must use this, not receipt time. */
  providerOccurredAt?: string;
  receivedAt: string;
  status: EngagementStatus;
  /** Set when one request atomically reserves the provider-side reply. */
  replyClaimedAt?: string;
  repliedPostId?: string;
  /** SHA-256 receipt retained after the raw provider reply id is redacted. */
  replyProviderIdFingerprint?: string;
  repliedText?: string;
  repliedAt?: string;
  /** Last provider-confirmed absolute visibility state. Independent of status. */
  providerHidden?: boolean;
  visibilityUpdatedAt?: string;
  /** Tombstone proving the app-created provider reply was deleted. */
  replyDeletedAt?: string;
};

export type IngestEngagementInput = Omit<
  EngagementEvent,
  "id" | "status" | "receivedAt"
> & { receivedAt?: string };

export type EngagementListFilter = {
  status?: EngagementStatus;
  provider?: string;
  limit?: number;
};

export type EngagementStore = {
  /** Probe the schema/runtime contract needed by protected inbox operations. */
  checkReadiness(): Promise<void>;
  /** Insert if (connectionId, provider, externalId) is unseen; undefined on duplicate. */
  ingest(input: IngestEngagementInput): Promise<EngagementEvent | undefined>;
  /** Newest-first events visible to one API key fingerprint. */
  list(
    apiKeyFingerprint: string,
    filter?: EngagementListFilter,
  ): Promise<EngagementEvent[]>;
  get(
    id: string,
    apiKeyFingerprint: string,
  ): Promise<EngagementEvent | undefined>;
  setStatus(
    id: string,
    apiKeyFingerprint: string,
    status: EngagementStatus,
    repliedPostId?: string,
  ): Promise<EngagementEvent | undefined>;
  /** Atomically move a new event to replying. Undefined means no claim won. */
  claimReply(
    id: string,
    apiKeyFingerprint: string,
  ): Promise<EngagementEvent | undefined>;
  /** Atomically record a successful provider reply from the replying state. */
  completeReply(
    id: string,
    apiKeyFingerprint: string,
    repliedPostId: string,
    repliedText?: string,
    replyProviderIdFingerprint?: string,
  ): Promise<EngagementEvent | undefined>;
  /**
   * Complete a private-message reply without retaining the raw provider
   * message id. Only its SHA-256 receipt is stored.
   */
  completeMessageReply(
    id: string,
    apiKeyFingerprint: string,
    replyProviderIdFingerprint: string,
    repliedText: string,
  ): Promise<EngagementEvent | undefined>;
  /** Release a provider-failed reply claim so the operator can retry. */
  releaseReplyClaim(
    id: string,
    apiKeyFingerprint: string,
  ): Promise<EngagementEvent | undefined>;
  /** Record a provider-read-back absolute hidden state without changing status. */
  setProviderVisibility(
    id: string,
    apiKeyFingerprint: string,
    hidden: boolean,
  ): Promise<EngagementEvent | undefined>;
  /** Redact the stored app-created reply reference/text and retain a tombstone. */
  completeReplyDeletion(
    id: string,
    apiKeyFingerprint: string,
    expectedRepliedPostId: string,
  ): Promise<EngagementEvent | undefined>;
  /** Hard-delete raw/text engagement data linked to connection ids. */
  deleteByConnectionIds?(
    connectionIds: readonly string[],
    platformAccountIds?: readonly string[],
    providers?: readonly string[],
  ): Promise<number>;
};

export const DEFAULT_INBOX_LIMIT = 50;
export const MAX_INBOX_LIMIT = 200;

export function clampInboxLimit(limit: number | undefined): number {
  if (!limit || !Number.isFinite(limit) || limit < 1)
    return DEFAULT_INBOX_LIMIT;
  return Math.min(Math.floor(limit), MAX_INBOX_LIMIT);
}

export function createMemoryEngagementStore(): EngagementStore {
  const byId = new Map<string, EngagementEvent>();
  const byDedupKey = new Set<string>();

  return {
    async checkReadiness() {
      // Memory storage has no external schema to probe.
    },

    async ingest(input) {
      // One copy per receiving connection: each key keeps its own inbox.
      const dedupKey = `${input.connectionId ?? ""}:${input.provider}:${input.externalId}`;
      if (byDedupKey.has(dedupKey)) return undefined;
      byDedupKey.add(dedupKey);
      const event: EngagementEvent = {
        ...input,
        id: randomUUID(),
        status: "new",
        receivedAt: input.receivedAt ?? new Date().toISOString(),
      };
      byId.set(event.id, event);
      return { ...event };
    },

    async list(apiKeyFingerprint, filter = {}) {
      const limit = clampInboxLimit(filter.limit);
      const results: EngagementEvent[] = [];
      for (const event of byId.values()) {
        if (event.apiKeyFingerprint !== apiKeyFingerprint) continue;
        if (filter.status && event.status !== filter.status) continue;
        if (filter.provider && event.provider !== filter.provider) continue;
        results.push({ ...event });
      }
      results.sort((a, b) => (a.receivedAt < b.receivedAt ? 1 : -1));
      return results.slice(0, limit);
    },

    async get(id, apiKeyFingerprint) {
      const event = byId.get(id);
      if (!event || event.apiKeyFingerprint !== apiKeyFingerprint) {
        return undefined;
      }
      return { ...event };
    },

    async setStatus(id, apiKeyFingerprint, status, repliedPostId) {
      const event = byId.get(id);
      if (
        !event ||
        event.apiKeyFingerprint !== apiKeyFingerprint ||
        (status === "dismissed" && event.status !== "new")
      ) {
        return undefined;
      }
      event.status = status;
      if (repliedPostId !== undefined) event.repliedPostId = repliedPostId;
      if (status === "replied") event.repliedAt = new Date().toISOString();
      return { ...event };
    },

    async claimReply(id, apiKeyFingerprint) {
      const event = byId.get(id);
      if (
        !event ||
        event.apiKeyFingerprint !== apiKeyFingerprint ||
        event.status !== "new"
      ) {
        return undefined;
      }
      event.status = "replying";
      event.replyClaimedAt = new Date().toISOString();
      return { ...event };
    },

    async completeReply(
      id,
      apiKeyFingerprint,
      repliedPostId,
      repliedText,
      replyProviderIdFingerprint,
    ) {
      const event = byId.get(id);
      if (
        !event ||
        event.apiKeyFingerprint !== apiKeyFingerprint ||
        event.status !== "replying"
      ) {
        return undefined;
      }
      event.status = "replied";
      event.repliedPostId = repliedPostId;
      if (replyProviderIdFingerprint !== undefined) {
        event.replyProviderIdFingerprint = replyProviderIdFingerprint;
      }
      if (repliedText !== undefined) event.repliedText = repliedText;
      event.repliedAt = new Date().toISOString();
      return { ...event };
    },

    async completeMessageReply(
      id,
      apiKeyFingerprint,
      replyProviderIdFingerprint,
      repliedText,
    ) {
      const event = byId.get(id);
      if (
        !event ||
        event.apiKeyFingerprint !== apiKeyFingerprint ||
        (event.provider !== "instagram_messages" &&
          event.provider !== "facebook_messages") ||
        event.eventType !== "message" ||
        event.status !== "replying"
      ) {
        return undefined;
      }
      event.status = "replied";
      delete event.repliedPostId;
      delete event.replyClaimedAt;
      event.replyProviderIdFingerprint = replyProviderIdFingerprint;
      event.repliedText = repliedText;
      event.repliedAt = new Date().toISOString();
      return { ...event };
    },

    async releaseReplyClaim(id, apiKeyFingerprint) {
      const event = byId.get(id);
      if (
        !event ||
        event.apiKeyFingerprint !== apiKeyFingerprint ||
        event.status !== "replying"
      ) {
        return undefined;
      }
      event.status = "new";
      delete event.replyClaimedAt;
      return { ...event };
    },

    async setProviderVisibility(id, apiKeyFingerprint, hidden) {
      const event = byId.get(id);
      if (!event || event.apiKeyFingerprint !== apiKeyFingerprint) {
        return undefined;
      }
      event.providerHidden = hidden;
      event.visibilityUpdatedAt = new Date().toISOString();
      return { ...event };
    },

    async completeReplyDeletion(
      id,
      apiKeyFingerprint,
      expectedRepliedPostId,
    ) {
      const event = byId.get(id);
      if (
        !event ||
        event.apiKeyFingerprint !== apiKeyFingerprint ||
        event.status !== "replied" ||
        event.repliedPostId !== expectedRepliedPostId ||
        event.replyDeletedAt !== undefined
      ) {
        return undefined;
      }
      delete event.repliedPostId;
      delete event.repliedText;
      event.replyDeletedAt = new Date().toISOString();
      return { ...event };
    },

    async deleteByConnectionIds(
      connectionIds,
      platformAccountIds = [],
      providers = ["meta"],
    ) {
      const ids = new Set(connectionIds);
      const accountIds = new Set(platformAccountIds);
      const providerIds = new Set(providers);
      let deleted = 0;
      for (const [id, event] of byId) {
        const linkedByConnection = event.connectionId
          ? ids.has(event.connectionId)
          : false;
        const linkedByProviderAccount =
          event.connectionId === undefined &&
          providerIds.has(event.provider) &&
          event.pageId !== undefined &&
          accountIds.has(event.pageId);
        if (!linkedByConnection && !linkedByProviderAccount) continue;
        byId.delete(id);
        byDedupKey.delete(`${event.connectionId ?? ""}:${event.provider}:${event.externalId}`);
        deleted += 1;
      }
      return deleted;
    },
  };
}

export type EngagementTarget = {
  connectionId: string;
  apiKeyFingerprint: string;
  /** The FB Page id that owns the event (token-resolution anchor). */
  pageId: string;
};

/**
 * Every API key is independent, so one provider account can feed several
 * keys' inboxes. Resolvers return one target per key that has an active
 * connection for the account (empty when none does).
 */
export type EngagementTargetResolver = (
  platformAccountId: string,
) => Promise<EngagementTarget[]>;

export type InstagramMessagesEngagementTarget = EngagementTarget & {
  /** Dedicated Messages-app token; never sourced from publishing/comments. */
  instagramMessagesAccessToken: string;
};

export type InstagramMessagesTargetResolver = (
  platformAccountId: string,
) => Promise<InstagramMessagesEngagementTarget[]>;

/** One target per key: the lowest connection id when a key holds duplicates. */
function onePerKey<T extends EngagementTarget>(matches: readonly T[]): T[] {
  const byKey = new Map<string, T>();
  for (const match of [...matches].sort((a, b) => a.connectionId.localeCompare(b.connectionId))) {
    if (!byKey.has(match.apiKeyFingerprint)) byKey.set(match.apiKeyFingerprint, match);
  }
  return [...byKey.values()];
}

/**
 * Map a Meta webhook entry id (a FB Page id or an IG Business Account id) to
 * every key's connection for it — scanning the stored Meta connections' Page
 * lists. Returns no targets when no connection matches; webhook ingestion then
 * discards the unowned payload instead of retaining content without a tenant.
 *
 * Requires the store to implement the optional listByProvider; resolves to no
 * targets otherwise (older store implementations keep working, ACK-only).
 */
export function createMetaEngagementTargetResolver(
  connectionsStore: ConnectionsStore | undefined,
): EngagementTargetResolver {
  return async (platformAccountId) => {
    if (!connectionsStore?.listByProvider || !platformAccountId) {
      return [];
    }
    let rows;
    try {
      rows = await connectionsStore.listByProvider("meta");
    } catch (error) {
      console.warn(
        "[engagement] meta connection scan failed",
        error instanceof Error ? error.message : error,
      );
      return [];
    }
    const matches: EngagementTarget[] = [];
    for (const row of rows) {
      const credentials = parseMetaConnectionCredentials(row.credentials);
      if (!credentials) continue;
      const page = credentials.pages.find(
        (p) =>
          p.id === platformAccountId ||
          p.instagramBusinessAccount?.id === platformAccountId,
      );
      if (page) {
        matches.push({
          connectionId: row.id,
          apiKeyFingerprint: row.apiKeyId,
          pageId: page.id,
        });
        continue;
      }
      if (credentials.igAccountId === platformAccountId) {
        matches.push({
          connectionId: row.id,
          apiKeyFingerprint: row.apiKeyId,
          pageId: credentials.defaultPageId ?? platformAccountId,
        });
      }
    }
    return onePerKey(matches);
  };
}

/**
 * Resolve an Instagram Login webhook entry to the standalone Instagram
 * connection that explicitly granted comment management. Publishing-only
 * connections are deliberately ignored: receiving comments is a separate,
 * least-privilege OAuth lane.
 */
export function createInstagramEngagementTargetResolver(
  connectionsStore: ConnectionsStore | undefined,
): EngagementTargetResolver {
  return async (platformAccountId) => {
    if (!connectionsStore?.listByProvider || !platformAccountId) {
      return [];
    }
    // Let storage failures propagate to the dedicated webhook route so it can
    // return a retryable 5xx. An empty successful scan still means unmatched.
    const rows = await connectionsStore.listByProvider("instagram_comments");
    const matches: EngagementTarget[] = [];
    let hasUnavailableReservedMatch = false;
    for (const row of rows) {
      const credentials = parseInstagramConnectionCredentials(row.credentials);
      if (!credentials || credentials.instagramUserId !== platformAccountId) {
        continue;
      }
      if (!hasActiveInstagramCommentsGrant(credentials)) {
        if (reservesInstagramCommentsOwnership(credentials)) {
          hasUnavailableReservedMatch = true;
        }
        continue;
      }
      matches.push({
        connectionId: row.id,
        apiKeyFingerprint: row.apiKeyId,
        pageId: credentials.instagramUserId,
      });
    }
    const targets = onePerKey(matches);
    // Nobody can receive it yet but a grant is mid-activation: let Meta retry.
    if (targets.length === 0 && hasUnavailableReservedMatch) {
      throw new Error(
        "Instagram comments grant is pending activation or requires reconnect",
      );
    }
    return targets;
  };
}

/** Resolve only the independently authorized Instagram Messages app namespace. */
export function createInstagramMessagesTargetResolver(
  connectionsStore: ConnectionsStore | undefined,
): InstagramMessagesTargetResolver {
  return async (platformAccountId) => {
    if (!connectionsStore?.listByProvider || !platformAccountId) {
      return [];
    }
    const rows = await connectionsStore.listByProvider("instagram_messages");
    const matches: InstagramMessagesEngagementTarget[] = [];
    let hasUnavailableReservedMatch = false;
    for (const row of rows) {
      const credentials = parseInstagramMessagesConnectionCredentials(
        row.credentials,
      );
      if (!credentials || credentials.instagramUserId !== platformAccountId) {
        continue;
      }
      if (!hasActiveInstagramMessagesGrant(credentials)) {
        if (reservesInstagramMessagesOwnership(credentials)) {
          hasUnavailableReservedMatch = true;
        }
        continue;
      }
      matches.push({
        connectionId: row.id,
        apiKeyFingerprint: row.apiKeyId,
        pageId: credentials.instagramUserId,
        instagramMessagesAccessToken: credentials.messagesAccessToken,
      });
    }
    const targets = onePerKey(matches);
    if (targets.length === 0 && hasUnavailableReservedMatch) {
      throw new Error(
        "Instagram messages grant is pending activation or requires reconnect",
      );
    }
    return targets;
  };
}

/**
 * Resolve a Page entry only inside the dedicated Facebook engagement app
 * namespace. Publishing (`meta`) connections are deliberately ignored.
 */
export function createFacebookEngagementTargetResolver(
  connectionsStore: ConnectionsStore | undefined,
  lane: "comments" | "messages",
): EngagementTargetResolver {
  const provider =
    lane === "comments" ? "facebook_comments" : "facebook_messages";
  return async (platformAccountId) => {
    if (!connectionsStore?.listByProvider || !platformAccountId) {
      return [];
    }
    const rows = await connectionsStore.listByProvider(provider);
    const matches: EngagementTarget[] = [];
    for (const row of rows) {
      const credentials = parseFacebookEngagementConnectionCredentials(
        row.credentials,
      );
      const page = credentials?.pages.find(
        (candidate) => candidate.id === platformAccountId,
      );
      if (!credentials || !page) continue;
      if (!hasActiveFacebookEngagementGrant(credentials, lane)) continue;
      matches.push({
        connectionId: row.id,
        apiKeyFingerprint: row.apiKeyId,
        pageId: page.id,
      });
    }
    return onePerKey(matches);
  };
}
