// Best-effort idempotency for POST /v1/publish.
//
// Opt-in legacy response cache: only engages when the client sends an `Idempotency-Key`
// header. A replay of the same key by the same API key returns the FIRST
// response verbatim instead of publishing again — closing the most common
// real-world double-post: a client whose HTTP request times out and re-sends it.
//
// Scope/limits, stated honestly:
//   - This in-memory + TTL impl is best-effort: it does NOT survive a process
//     restart and is not shared across instances, so it only collapses retries
//     that hit the same process within the TTL (the common rapid-retry case).
//     The Supabase-backed store persists responses across instances, but neither
//     cache serializes concurrent dispatch or binds the complete request body.
//     Strict-v1 is a separate default-off contract for durable single dispatch.
//   - Zero false positives: a request WITHOUT the header is never deduped, so
//     intentionally posting the same content twice still works.
//   - Only fully successful 2xx responses are cached; errors and partial fanout
//     are not cached. Absence is not evidence that a provider did not publish.
//   - Validation and live publishing require separate keys. The route rejects
//     changing validation/live mode when a cached response is already present.
//
// The store interface is async so both the in-memory and DB-backed impls share
// it; the in-memory impl simply resolves immediately.

export type IdempotentResponse = { status: number; body: unknown };

export type IdempotencyStore = {
  get(key: string): Promise<IdempotentResponse | undefined>;
  set(key: string, value: IdempotentResponse): Promise<void>;
};

export function createIdempotencyStore(opts?: {
  ttlMs?: number;
  maxEntries?: number;
  now?: () => number;
}): IdempotencyStore {
  const ttlMs = opts?.ttlMs ?? 10 * 60_000; // 10 minutes
  const maxEntries = opts?.maxEntries ?? 5_000;
  const now = opts?.now ?? (() => Date.now());
  const map = new Map<string, { value: IdempotentResponse; expiresAt: number }>();

  function evictIfNeeded(): void {
    if (map.size < maxEntries) return;
    const t = now();
    for (const [k, v] of map) {
      if (v.expiresAt <= t) map.delete(k);
    }
    // Still over the cap → drop oldest insertions (Map preserves insert order).
    while (map.size >= maxEntries) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  }

  return {
    async get(key) {
      const entry = map.get(key);
      if (!entry) return undefined;
      if (entry.expiresAt <= now()) {
        map.delete(key);
        return undefined;
      }
      return entry.value;
    },
    async set(key, value) {
      evictIfNeeded();
      map.set(key, { value, expiresAt: now() + ttlMs });
    },
  };
}
