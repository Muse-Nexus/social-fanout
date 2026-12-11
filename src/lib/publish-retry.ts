import { FacebookVideoOutcomeUnknown } from './facebook-video-outcome.js';
import { PublishOutcomeUnknown } from "./publish-outcome-unknown.js";
import { writeOperationalLog } from './operational-log.js';
// Bounded retry-with-backoff for provider publish calls.
//
// Retries only TRANSIENT failures (5xx, 429 rate-limit, 408 timeout, and
// network/timeout errors) with exponential backoff. Terminal failures —
// 4xx including 401 — return immediately: providers refresh their tokens
// proactively before publishing (see credential-refresh.ts), so a 401 at
// publish time means the connection needs re-authorization, not a retry.

export type PublishRetryOptions = {
  /** Total attempts including the first. Default 3. */
  maxAttempts?: number;
  /** Base backoff in ms (doubles each retry). Default 500. */
  baseDelayMs?: number;
  /** Backoff cap in ms. Default 30_000. */
  maxDelayMs?: number;
  /** Injectable sleep (tests pass a no-op). */
  sleep?: (ms: number) => Promise<void>;
};

const NETWORK_ERROR_PATTERN =
  /(econnrefused|econnreset|enotfound|etimedout|econnaborted|timeout|network|socket hang up|fetch failed)/i;

// Transient HTTP statuses recovered from a provider error message. Only Meta
// attaches a numeric `error.status`; every other provider throws a plain Error
// with the status embedded in the text (e.g. "Reddit post submit failed: 500",
// "Twitter tweet post failed: 429"), so without this they would never retry.
// Word-boundaried so it won't match a status digit inside a larger number
// (e.g. "5000"); a stray match on a terminal error only costs a bounded retry.
const TRANSIENT_STATUS_IN_MESSAGE = /\b(?:408|429|5\d{2})\b/;

function isTransientStatus(status: number): boolean {
  return status >= 500 || status === 429 || status === 408;
}

/** A failure worth retrying: transient server/network conditions only. */
export function isTransientPublishError(error: unknown): boolean {
  if (error instanceof FacebookVideoOutcomeUnknown || error instanceof PublishOutcomeUnknown) return false;
  if (!(error instanceof Error)) return false;
  const status = (error as { status?: unknown }).status;
  if (typeof status === "number") {
    return isTransientStatus(status);
  }
  // Fall back to the message text for providers that don't attach .status.
  if (TRANSIENT_STATUS_IN_MESSAGE.test(error.message)) return true;
  return NETWORK_ERROR_PATTERN.test(error.message);
}

function backoffMs(attempt: number, base: number, max: number): number {
  return Math.min(max, base * 2 ** attempt);
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Run `publishFn`, retrying transient failures with exponential backoff.
 * Re-throws the last error once attempts are exhausted, and throws terminal
 * errors immediately without retrying.
 *
 * IDEMPOTENCY CAVEAT: no social provider accepts an idempotency key/nonce, so if
 * a post is created server-side but the response is lost (a connection drop after
 * the write), an automatic retry here can double-post. 429s are safe (rejected,
 * nothing created); 5xx and network drops are the ambiguous cases. The
 * client-facing guard against this is the opt-in `Idempotency-Key` header on
 * POST /v1/publish (see src/lib/idempotency.ts), which collapses a client retry
 * onto the first response. Persisting those keys across restarts/instances (a DB
 * column) remains the follow-up for a hard cross-process guarantee.
 */
export async function publishWithRetry<T>(
  publishFn: () => Promise<T>,
  options: PublishRetryOptions = {},
): Promise<T> {
  const maxAttempts = Math.max(1, options.maxAttempts ?? 3);
  const base = options.baseDelayMs ?? 500;
  const max = options.maxDelayMs ?? 30_000;
  const sleep = options.sleep ?? defaultSleep;

  let lastError: unknown;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      return await publishFn();
    } catch (error) {
      lastError = error;
      const canRetry =
        attempt < maxAttempts - 1 && isTransientPublishError(error);
      if (!canRetry) throw error;
      writeOperationalLog('warn', 'publish_retry_transient_publish_failure_attempt', { attempt: attempt + 1 });
      await sleep(backoffMs(attempt, base, max));
    }
  }
  throw lastError;
}
