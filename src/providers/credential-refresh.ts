// Shared helpers for OAuth token auto-refresh across providers.
//
// Providers store credentials in camelCase ({ accessToken, refreshToken,
// expiresIn, expiresAt, ... }); provider token endpoints return snake_case
// ({ access_token, refresh_token, expires_in }). These helpers decide when a
// stored access token is still usable and merge a refresh response back into
// the stored shape so it can be persisted via ConnectionsStore.updateCredentials.

import type { ConnectionsStore } from "../lib/connections-store.js";

/** Shape of a provider token-endpoint response we care about (snake_case). */
export type RefreshedTokenResponse = {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  /** Pinterest: remaining lifetime of the refresh token, in seconds. */
  refresh_token_expires_in?: number;
  /** TikTok: remaining lifetime of the refresh token, in seconds. */
  refresh_expires_in?: number;
  [key: string]: unknown;
};

/**
 * Background keepalive for one provider app: exchange a stored refresh token
 * now and return the credential patch that provider's publish path persists
 * after a refresh. Throws the provider's own refresh error for the caller to
 * classify. Undefined when the provider app is not configured.
 */
export type LoginRefresher = (
  refreshToken: string,
  now: number,
) => Promise<Record<string, unknown>>;

/** A background refresh exchange gives up after this long. */
export const LOGIN_REFRESH_TIMEOUT_MS = 30_000;

/**
 * Bound every request a background refresh exchange makes, so one stalled
 * token endpoint cannot hold the maintenance pass (and every later lane's
 * renewals and notices) open. A timeout is an ordinary failure: it is never
 * read as the provider refusing the login, and the next pass retries.
 */
export function withRefreshTimeout(
  fetchImpl: typeof fetch,
  timeoutMs: number = LOGIN_REFRESH_TIMEOUT_MS,
): typeof fetch {
  return (input, init) =>
    fetchImpl(input, { ...init, signal: init?.signal ?? AbortSignal.timeout(timeoutMs) });
}

const DEFAULT_SKEW_MS = 120_000; // treat a token expiring within 2 min as stale

function numberValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function stringValue(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/**
 * True when the stored access token is present and not within `skewMs` of its
 * known expiry. Returns false when there is no token OR no expiry information —
 * so providers refresh by default (and stamp `expiresAt` on first refresh),
 * which keeps behaviour backward-compatible with credentials saved before this.
 */
export function accessTokenIsFresh(
  credentials: Record<string, unknown>,
  skewMs: number = DEFAULT_SKEW_MS,
): boolean {
  if (!stringValue(credentials.accessToken)) return false;
  const expiresAt = numberValue(credentials.expiresAt);
  if (expiresAt === undefined) return false;
  return Date.now() + skewMs < expiresAt;
}

/**
 * Pull a refresh-token lifetime (in seconds) out of a provider token response.
 * Pinterest reports it as `refresh_token_expires_in`, TikTok as
 * `refresh_expires_in`; both are documented in seconds. Returns undefined when
 * the provider doesn't report one (Reddit / X / YouTube refresh tokens have no
 * fixed expiry clock).
 */
export function refreshTokenLifetimeSeconds(
  response: RefreshedTokenResponse,
): number | undefined {
  return (
    numberValue(response.refresh_token_expires_in) ??
    numberValue(response.refresh_expires_in)
  );
}

/**
 * Convert a lifetime in seconds to an absolute `expiresAt` (epoch ms), or
 * undefined when the lifetime is missing/non-numeric. Used at OAuth-connect
 * time to stamp both the access token and the refresh token with a clock, so
 * freshness checks work from the very first publish — not only after the first
 * refresh.
 */
export function expiresAtFromSeconds(
  lifetimeSeconds: unknown,
  now: number = Date.now(),
): number | undefined {
  const seconds = numberValue(lifetimeSeconds);
  return seconds === undefined ? undefined : now + seconds * 1000;
}

/**
 * True when the credentials carry a refresh token that is not within `skewMs`
 * of a known expiry. Unknown expiry → true: we still attempt the refresh and
 * let the token endpoint be the source of truth, which keeps connections saved
 * before we stamped `refreshTokenExpiresAt` working. No refresh token at all →
 * false. Lets a provider fail fast with a clean "reconnect" error instead of
 * firing a doomed refresh that returns a cryptic 401.
 */
export function refreshTokenIsFresh(
  credentials: Record<string, unknown>,
  skewMs: number = DEFAULT_SKEW_MS,
): boolean {
  if (!stringValue(credentials.refreshToken)) return false;
  const expiresAt = numberValue(credentials.refreshTokenExpiresAt);
  if (expiresAt === undefined) return true;
  return Date.now() + skewMs < expiresAt;
}

/**
 * Build the *delta* a refresh response applies to stored credentials — only the
 * keys that actually changed, never a full copy of `existing`. Persist this
 * (not a whole merged blob) so the store can merge it onto the freshest record
 * and a refresh can't clobber a concurrently-updated field. Never includes the
 * refresh token unless the response actually rotates it (Reddit/Pinterest don't
 * echo it back; X/TikTok do). Stamps `expiresAt` (epoch ms) so future publishes
 * can skip refreshing, plus the refresh token's own expiry when reported.
 */
export function credentialRefreshPatch(
  refreshed: RefreshedTokenResponse,
  now: number = Date.now(),
): Record<string, unknown> {
  const patch: Record<string, unknown> = {};
  if (typeof refreshed.access_token === "string" && refreshed.access_token) {
    patch.accessToken = refreshed.access_token;
  }
  if (typeof refreshed.refresh_token === "string" && refreshed.refresh_token) {
    patch.refreshToken = refreshed.refresh_token;
  }
  const expiresIn = numberValue(refreshed.expires_in);
  if (expiresIn !== undefined) {
    patch.expiresIn = expiresIn;
    patch.expiresAt = now + expiresIn * 1000;
  }
  // Capture the refresh token's own expiry, reported by Pinterest
  // (refresh_token_expires_in) and TikTok (refresh_expires_in). Both count
  // down from the response, so restamping on every refresh keeps it accurate
  // whether or not the provider rotates the refresh token.
  const refreshLifetime = refreshTokenLifetimeSeconds(refreshed);
  if (refreshLifetime !== undefined) {
    patch.refreshExpiresIn = refreshLifetime;
    patch.refreshTokenExpiresAt = now + refreshLifetime * 1000;
  }
  patch.refreshedAt = now;
  return patch;
}

/**
 * Merge a refresh-token response into the stored credentials, returning the
 * full merged object. Thin wrapper over {@link credentialRefreshPatch} for
 * callers that want the whole blob (e.g. tests); the provider publish paths
 * persist the patch directly so concurrent writers don't clobber each other.
 */
export function mergeRefreshedCredentials(
  existing: Record<string, unknown>,
  refreshed: RefreshedTokenResponse,
  now: number = Date.now(),
): Record<string, unknown> {
  return { ...existing, ...credentialRefreshPatch(refreshed, now) };
}

/**
 * Persist a refreshed-credential *patch* back to the connections store, which
 * merges it onto the freshest stored record (see
 * ConnectionsStore.updateCredentials). Swallows errors — a persistence failure
 * must never block a publish that already has a fresh token in hand; the
 * provider still uses the new token for the current request either way. No-op
 * when the store can't update or there's no id.
 */
export async function persistRefreshedCredentials(
  store: ConnectionsStore | undefined,
  connectionId: string | undefined,
  credentialsPatch: Record<string, unknown>,
): Promise<void> {
  if (!store?.updateCredentials || !connectionId) return;
  try {
    await store.updateCredentials(connectionId, credentialsPatch);
  } catch (error) {
    console.error(
      "[credential-refresh] failed to persist refreshed token",
      error instanceof Error ? error.message : error,
    );
  }
}
