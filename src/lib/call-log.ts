import { randomUUID } from "node:crypto";

export type CallLogEntry = {
  id: string;
  ts: string;
  apiKeyFingerprint: string;
  method: string;
  path: string;
  status: number;
  durationMs: number;
  ok: boolean;
  errorCode?: string;
  errorMessage?: string;
  hint?: string;
};

export type CallLogStore = {
  record(entry: Omit<CallLogEntry, "id" | "ts">): void;
  list(opts?: {
    apiKeyFingerprint?: string;
    limit?: number;
    onlyFailures?: boolean;
  }): CallLogEntry[];
};

const MAX_ENTRIES = 1000;

export function createMemoryCallLogStore(): CallLogStore {
  const entries: CallLogEntry[] = [];

  return {
    record(input) {
      const entry: CallLogEntry = {
        id: `call_${randomUUID()}`,
        ts: new Date().toISOString(),
        ...input,
      };
      entries.unshift(entry);
      if (entries.length > MAX_ENTRIES) entries.pop();
    },
    list(opts = {}) {
      const { apiKeyFingerprint, limit = 50, onlyFailures = false } = opts;
      let out = entries;
      if (apiKeyFingerprint) {
        out = out.filter((e) => e.apiKeyFingerprint === apiKeyFingerprint);
      }
      if (onlyFailures) out = out.filter((e) => !e.ok);
      return out.slice(0, Math.min(limit, 200));
    },
  };
}

/**
 * Map common error signatures to a one-line fix hint.
 * Keep these short — the dashboard renders them inline.
 */
export function hintFor(opts: {
  status: number;
  path: string;
  errorCode?: string;
  errorMessage?: string;
}): string | undefined {
  const { status, path, errorCode, errorMessage } = opts;
  const msg = (errorMessage ?? "").toLowerCase();

  if (status === 401 || errorCode === "unauthorized") {
    return "Send your API key as `Authorization: Bearer <key>` or `x-api-key: <key>`.";
  }
  if (status === 402 || errorCode === "payment_required") {
    return "Subscription required. Visit /dashboard/billing to start checkout.";
  }
  if (status === 429 || errorCode === "rate_limited") {
    return "You hit the rate limit — back off and retry with exponential delay.";
  }
  if (status === 404 && path.includes("/connections/")) {
    return "Connection ID not found. Re-list with GET /v1/connections or reconnect via /v1/connections/{provider}/start.";
  }
  if (msg.includes("connection") && msg.includes("not found")) {
    return "Connection was removed or the in-memory store reset on deploy. Reconnect the provider.";
  }
  if (msg.includes("token") && (msg.includes("expired") || msg.includes("invalid"))) {
    return "OAuth token expired or revoked. Reconnect the provider from the dashboard.";
  }
  if (msg.includes("scope") || msg.includes("permission")) {
    return "Missing OAuth scope. Disconnect and reconnect to re-prompt for the required permissions.";
  }
  if (msg.includes("media") && msg.includes("url")) {
    return "Media URL must be publicly reachable HTTPS. Host on S3/CDN, not localhost.";
  }
  if (status >= 500) {
    return "Upstream provider error. Retry in a few minutes — if it persists, check /v1/connections/{id}/health.";
  }
  if (status === 400 && path.includes("/publish")) {
    return "Validate the publish body: accountId, platform, text are required; mediaUrls must be an array of strings.";
  }
  return undefined;
}
