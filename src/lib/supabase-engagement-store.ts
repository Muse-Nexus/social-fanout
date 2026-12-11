// Supabase-backed engagement inbox store (engagement_events table).
//
// Same PostgREST-over-fetch approach as supabase-idempotency-store: zero SDK
// dependency, service-role only. Failure posture: ingest errors propagate so
// each webhook route can choose its delivery contract (standalone Instagram
// returns a retryable 5xx; the legacy shared Meta route catches and ACKs).
// Protected inbox operations propagate bounded storage failures; returning an
// empty list/404/success for a failed database request would be misleading.

import type {
  EngagementEvent,
  EngagementListFilter,
  EngagementStatus,
  EngagementStore,
  IngestEngagementInput,
} from "./engagement-store.js";
import { clampInboxLimit } from "./engagement-store.js";

export type SupabaseEngagementStoreOptions = {
  url: string;
  serviceRoleKey: string;
  fetchImpl?: typeof fetch;
};

type EngagementRow = {
  id: string;
  connection_id: string | null;
  api_key_fingerprint: string | null;
  provider: string;
  platform: string;
  event_type: EngagementEvent["eventType"];
  external_id: string;
  parent_external_id: string | null;
  page_id: string | null;
  author_id: string | null;
  author_name: string | null;
  text: string | null;
  raw: Record<string, unknown> | null;
  provider_occurred_at: string | null;
  received_at: string;
  status: EngagementStatus;
  reply_claimed_at: string | null;
  replied_post_id: string | null;
  reply_provider_id_fingerprint: string | null;
  reply_text: string | null;
  replied_at: string | null;
  provider_hidden: boolean | null;
  visibility_updated_at: string | null;
  reply_deleted_at: string | null;
};

export function createSupabaseEngagementStore(
  options: SupabaseEngagementStoreOptions,
): EngagementStore {
  const client = createRestClient(options);

  return {
    async checkReadiness() {
      await client.request<
        Array<{
          provider_occurred_at: string | null;
          reply_claimed_at: string | null;
          replied_at: string | null;
          reply_provider_id_fingerprint: string | null;
          provider_hidden: boolean | null;
          reply_deleted_at: string | null;
        }>
      >("engagement_events", {
        method: "GET",
        query:
          "select=provider_occurred_at,reply_claimed_at,replied_at,reply_provider_id_fingerprint,provider_hidden,reply_deleted_at&limit=0",
      });
    },

    async ingest(input: IngestEngagementInput) {
      try {
        // ignore-duplicates + return=representation: an insert that hits the
        // (connection_id, provider, external_id) unique constraint returns an
        // empty array — exactly the "undefined on duplicate" contract. Each
        // receiving connection (one per key) keeps its own copy.
        const rows = await client.request<EngagementRow[]>(
          "engagement_events",
          {
            method: "POST",
            query: "on_conflict=connection_id,provider,external_id&select=*",
            prefer: "resolution=ignore-duplicates,return=representation",
            body: [
              {
                connection_id: input.connectionId ?? null,
                api_key_fingerprint: input.apiKeyFingerprint ?? null,
                provider: input.provider,
                platform: input.platform,
                event_type: input.eventType,
                external_id: input.externalId,
                parent_external_id: input.parentExternalId ?? null,
                page_id: input.pageId ?? null,
                author_id: input.authorId ?? null,
                author_name: input.authorName ?? null,
                text: input.text ?? null,
                raw: input.raw ?? {},
                ...(input.providerOccurredAt
                  ? { provider_occurred_at: input.providerOccurredAt }
                  : {}),
                ...(input.receivedAt ? { received_at: input.receivedAt } : {}),
              },
            ],
          },
        );
        const row = rows[0];
        return row ? toEvent(row) : undefined;
      } catch (error) {
        // Do not log PostgREST response bodies; they can contain database
        // detail. The caller receives only the bounded method/table/status
        // error created below.
        console.warn("[engagement] supabase ingest failed");
        throw error;
      }
    },

    async list(apiKeyFingerprint: string, filter: EngagementListFilter = {}) {
      const limit = clampInboxLimit(filter.limit);
      const query =
        `select=*` +
        `&api_key_fingerprint=eq.${encodeURIComponent(apiKeyFingerprint)}` +
        (filter.status
          ? `&status=eq.${encodeURIComponent(filter.status)}`
          : "") +
        (filter.provider
          ? `&provider=eq.${encodeURIComponent(filter.provider)}`
          : "") +
        `&order=received_at.desc&limit=${limit}`;
      const rows = await client.request<EngagementRow[]>(
        "engagement_events",
        { method: "GET", query },
      );
      return rows.map(toEvent);
    },

    async get(id: string, apiKeyFingerprint: string) {
      const rows = await client.request<EngagementRow[]>(
        "engagement_events",
        {
          method: "GET",
          query:
            `select=*&id=eq.${encodeURIComponent(id)}` +
            `&api_key_fingerprint=eq.${encodeURIComponent(apiKeyFingerprint)}` +
            `&limit=1`,
        },
      );
      const row = rows[0];
      return row ? toEvent(row) : undefined;
    },

    async setStatus(
      id: string,
      apiKeyFingerprint: string,
      status: EngagementStatus,
      repliedPostId?: string,
    ) {
      const rows = await client.request<EngagementRow[]>(
        "engagement_events",
        {
          method: "PATCH",
          query:
            `id=eq.${encodeURIComponent(id)}` +
            `&api_key_fingerprint=eq.${encodeURIComponent(apiKeyFingerprint)}` +
            (status === "dismissed" ? "&status=eq.new" : "") +
            `&select=*`,
          prefer: "return=representation",
          body: {
            status,
            ...(repliedPostId !== undefined
              ? { replied_post_id: repliedPostId }
              : {}),
            ...(status === "replied"
              ? { replied_at: new Date().toISOString() }
              : {}),
          },
        },
      );
      const row = rows[0];
      return row ? toEvent(row) : undefined;
    },

    async claimReply(id: string, apiKeyFingerprint: string) {
      const rows = await client.request<EngagementRow[]>(
        "engagement_events",
        {
          method: "PATCH",
          query:
            `id=eq.${encodeURIComponent(id)}` +
            `&api_key_fingerprint=eq.${encodeURIComponent(apiKeyFingerprint)}` +
            `&status=eq.new&select=*`,
          prefer: "return=representation",
          body: {
            status: "replying",
            reply_claimed_at: new Date().toISOString(),
          },
        },
      );
      const row = rows[0];
      return row ? toEvent(row) : undefined;
    },

    async completeReply(
      id: string,
      apiKeyFingerprint: string,
      repliedPostId: string,
      repliedText?: string,
      replyProviderIdFingerprint?: string,
    ) {
      const rows = await client.request<EngagementRow[]>(
        "engagement_events",
        {
          method: "PATCH",
          query:
            `id=eq.${encodeURIComponent(id)}` +
            `&api_key_fingerprint=eq.${encodeURIComponent(apiKeyFingerprint)}` +
            `&status=eq.replying&select=*`,
          prefer: "return=representation",
          body: {
            status: "replied",
            replied_post_id: repliedPostId,
            ...(replyProviderIdFingerprint === undefined
              ? {}
              : {
                  reply_provider_id_fingerprint: replyProviderIdFingerprint,
                }),
            ...(repliedText === undefined ? {} : { reply_text: repliedText }),
            replied_at: new Date().toISOString(),
          },
        },
      );
      const row = rows[0];
      return row ? toEvent(row) : undefined;
    },

    async completeMessageReply(
      id: string,
      apiKeyFingerprint: string,
      replyProviderIdFingerprint: string,
      repliedText: string,
    ) {
      const rows = await client.request<EngagementRow[]>(
        "engagement_events",
        {
          method: "PATCH",
          query:
            `id=eq.${encodeURIComponent(id)}` +
            `&api_key_fingerprint=eq.${encodeURIComponent(apiKeyFingerprint)}` +
            "&provider=in.(instagram_messages,facebook_messages)" +
            "&event_type=eq.message&status=eq.replying&select=*",
          prefer: "return=representation",
          body: {
            status: "replied",
            replied_post_id: null,
            reply_claimed_at: null,
            reply_provider_id_fingerprint: replyProviderIdFingerprint,
            reply_text: repliedText,
            replied_at: new Date().toISOString(),
          },
        },
      );
      return rows[0] ? toEvent(rows[0]) : undefined;
    },

    async setProviderVisibility(
      id: string,
      apiKeyFingerprint: string,
      hidden: boolean,
    ) {
      const rows = await client.request<EngagementRow[]>(
        "engagement_events",
        {
          method: "PATCH",
          query:
            `id=eq.${encodeURIComponent(id)}` +
            `&api_key_fingerprint=eq.${encodeURIComponent(apiKeyFingerprint)}` +
            "&select=*",
          prefer: "return=representation",
          body: {
            provider_hidden: hidden,
            visibility_updated_at: new Date().toISOString(),
          },
        },
      );
      return rows[0] ? toEvent(rows[0]) : undefined;
    },

    async completeReplyDeletion(
      id: string,
      apiKeyFingerprint: string,
      expectedRepliedPostId: string,
    ) {
      const rows = await client.request<EngagementRow[]>(
        "engagement_events",
        {
          method: "PATCH",
          query:
            `id=eq.${encodeURIComponent(id)}` +
            `&api_key_fingerprint=eq.${encodeURIComponent(apiKeyFingerprint)}` +
            "&status=eq.replied" +
            `&replied_post_id=eq.${encodeURIComponent(expectedRepliedPostId)}` +
            "&reply_deleted_at=is.null&select=*",
          prefer: "return=representation",
          body: {
            replied_post_id: null,
            reply_text: null,
            reply_deleted_at: new Date().toISOString(),
          },
        },
      );
      return rows[0] ? toEvent(rows[0]) : undefined;
    },

    async releaseReplyClaim(id: string, apiKeyFingerprint: string) {
      const rows = await client.request<EngagementRow[]>(
        "engagement_events",
        {
          method: "PATCH",
          query:
            `id=eq.${encodeURIComponent(id)}` +
            `&api_key_fingerprint=eq.${encodeURIComponent(apiKeyFingerprint)}` +
            `&status=eq.replying&select=*`,
          prefer: "return=representation",
          body: { status: "new", reply_claimed_at: null },
        },
      );
      const row = rows[0];
      return row ? toEvent(row) : undefined;
    },

    async deleteByConnectionIds(
      connectionIds,
      platformAccountIds = [],
      providers = ["meta"],
    ) {
      let deleted = 0;
      if (connectionIds.length > 0) {
        const ids = connectionIds
          .map((id) => encodeURIComponent(id))
          .join(",");
        const rows = await client.request<Array<{ id: string }>>(
          "engagement_events",
          {
            method: "DELETE",
            query: `connection_id=in.(${ids})&select=id`,
            prefer: "return=representation",
          },
        );
        deleted += rows.length;
      }
      if (platformAccountIds.length > 0 && providers.length > 0) {
        const ids = platformAccountIds
          .map((id) => encodeURIComponent(id))
          .join(",");
        const providerIds = providers
          .map((provider) => encodeURIComponent(provider))
          .join(",");
        const rows = await client.request<Array<{ id: string }>>(
          "engagement_events",
          {
            method: "DELETE",
            query:
              `connection_id=is.null&provider=in.(${providerIds})` +
              `&page_id=in.(${ids})&select=id`,
            prefer: "return=representation",
          },
        );
        deleted += rows.length;
      }
      // Unlike inbox reads/ingest, privacy deletion must surface storage
      // errors so the callback never confirms a partial purge.
      return deleted;
    },
  };
}

function toEvent(row: EngagementRow): EngagementEvent {
  return {
    id: row.id,
    connectionId: row.connection_id ?? undefined,
    apiKeyFingerprint: row.api_key_fingerprint ?? undefined,
    provider: row.provider,
    platform: row.platform,
    eventType: row.event_type,
    externalId: row.external_id,
    parentExternalId: row.parent_external_id ?? undefined,
    pageId: row.page_id ?? undefined,
    authorId: row.author_id ?? undefined,
    authorName: row.author_name ?? undefined,
    text: row.text ?? undefined,
    raw: row.raw ?? {},
    providerOccurredAt: row.provider_occurred_at ?? undefined,
    receivedAt: row.received_at,
    status: row.status,
    replyClaimedAt: row.reply_claimed_at ?? undefined,
    repliedPostId: row.replied_post_id ?? undefined,
    replyProviderIdFingerprint:
      row.reply_provider_id_fingerprint ?? undefined,
    repliedText: row.reply_text ?? undefined,
    repliedAt: row.replied_at ?? undefined,
    providerHidden: row.provider_hidden ?? undefined,
    visibilityUpdatedAt: row.visibility_updated_at ?? undefined,
    replyDeletedAt: row.reply_deleted_at ?? undefined,
  };
}

function createRestClient(options: SupabaseEngagementStoreOptions) {
  const baseUrl = options.url.replace(/\/$/, "");
  const fetchImpl = options.fetchImpl ?? fetch;

  async function request<T>(
    table: string,
    requestOptions: {
      method: "GET" | "POST" | "PATCH" | "DELETE";
      query?: string;
      body?: unknown;
      prefer?: string;
    },
  ): Promise<T> {
    const query = requestOptions.query ? `?${requestOptions.query}` : "";
    const response = await fetchImpl(`${baseUrl}/rest/v1/${table}${query}`, {
      method: requestOptions.method,
      headers: {
        apikey: options.serviceRoleKey,
        Authorization: `Bearer ${options.serviceRoleKey}`,
        "Content-Type": "application/json",
        ...(requestOptions.prefer ? { Prefer: requestOptions.prefer } : {}),
      },
      body:
        requestOptions.body === undefined
          ? undefined
          : JSON.stringify(requestOptions.body),
    });

    if (!response.ok) {
      throw new Error(
        `Supabase ${requestOptions.method} ${table} failed (${response.status})`,
      );
    }

    if (response.status === 204) {
      return [] as T;
    }

    return (await response.json()) as T;
  }

  return { request };
}
