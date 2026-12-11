// Durable, Supabase-backed idempotency store for POST /v1/publish.
//
// Unlike the in-memory store in `idempotency.ts`, this persists
// (api_key:idempotency_key) -> first response in the `publish_idempotency` table,
// so a replay is collapsed even across process restarts, Railway redeploys, and
// multiple instances, and for slow retries (e.g. a scheduled poster re-running
// hours later — well beyond the in-memory 10-minute TTL). Default TTL is 24h.
//
// Failure posture: every DB call degrades safely. A read error returns
// `undefined` (treated as "not cached" — worst case a missed dedupe, never a
// wrong cached body); a write error is swallowed. The caller already fires
// `set` and-forgets, so this can never break a successful publish.

import type { IdempotencyStore, IdempotentResponse } from "./idempotency.js";

export type SupabaseIdempotencyStoreOptions = {
  url: string;
  serviceRoleKey: string;
  /** Row lifetime. Default 24h — comfortably longer than any sane retry gap. */
  ttlMs?: number;
  fetchImpl?: typeof fetch;
  /** Injectable clock (tests). */
  now?: () => number;
};

type PublishIdempotencyRow = {
  status: number;
  body: unknown;
};

export function createSupabaseIdempotencyStore(
  options: SupabaseIdempotencyStoreOptions,
): IdempotencyStore {
  const ttlMs = options.ttlMs ?? 24 * 60 * 60_000;
  const now = options.now ?? (() => Date.now());
  const client = createRestClient(options);

  return {
    async get(key) {
      const nowIso = new Date(now()).toISOString();
      try {
        const rows = await client.request<PublishIdempotencyRow[]>(
          "publish_idempotency",
          {
            method: "GET",
            query:
              `select=status,body` +
              `&idempotency_key=eq.${encodeURIComponent(key)}` +
              `&expires_at=gt.${encodeURIComponent(nowIso)}` +
              `&limit=1`,
          },
        );
        const row = rows[0];
        if (!row) return undefined;
        return { status: row.status, body: row.body } satisfies IdempotentResponse;
      } catch {
        // Degrade to "not cached" — never let a lookup error block a publish.
        return undefined;
      }
    },

    async set(key, value) {
      const ts = now();
      const expiresAt = new Date(ts + ttlMs).toISOString();
      try {
        // First-write-wins: ignore-duplicates keeps the FIRST cached response
        // verbatim if a concurrent/later set races on the same key.
        await client.request("publish_idempotency", {
          method: "POST",
          query: "on_conflict=idempotency_key",
          body: [
            {
              idempotency_key: key,
              status: value.status,
              body: value.body,
              created_at: new Date(ts).toISOString(),
              expires_at: expiresAt,
            },
          ],
          prefer: "resolution=ignore-duplicates,return=minimal",
        });
      } catch {
        // Best-effort cache; swallow.
      }

      // Best-effort prune of expired rows so the table can't grow unbounded.
      // Volume is low (the publish poster caps a handful of specs per run), so
      // a prune-per-write is cheap. Fire-and-forget.
      const nowIso = new Date(ts).toISOString();
      void client
        .request("publish_idempotency", {
          method: "DELETE",
          query: `expires_at=lt.${encodeURIComponent(nowIso)}`,
          prefer: "return=minimal",
        })
        .catch(() => {});
    },
  };
}

function createRestClient(options: SupabaseIdempotencyStoreOptions) {
  const baseUrl = options.url.replace(/\/$/, "");
  const fetchImpl = options.fetchImpl ?? fetch;

  async function request<T>(
    table: string,
    requestOptions: {
      method: "GET" | "POST" | "DELETE";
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
      const errorText = await response.text().catch(() => "");
      const detail = errorText ? `: ${errorText}` : "";
      throw new Error(
        `Supabase ${requestOptions.method} ${table} failed: ${response.status}${detail}`,
      );
    }

    if (response.status === 204) {
      return [] as T;
    }

    return (await response.json()) as T;
  }

  return { request };
}
