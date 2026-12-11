import { createHash } from "node:crypto";
import type { ConnectionsStore } from "./connections-store.js";

/**
 * One table describing how every provider lane's stored login ages and what
 * "usable" means for it. Connection health, the dashboard, background renewal,
 * reconnect notices and publish-failure feedback all read this table, so a
 * lane cannot report healthy while its own action path would refuse it.
 *
 * Adding a provider: give it an entry here. A `sliding-window`, `page-token`
 * or `refresh-token` lane must also register a maintainer in
 * connection-maintainers.ts — the lifecycle contract test fails until it does.
 */
export type GrantLifecycleKind =
  /** Long-lived token that can only be renewed while still valid (Meta, Instagram, Threads). */
  | "sliding-window"
  /** Short access token renewed on use, and weekly in the background, from a refresh token. */
  | "refresh-token"
  /** Publishes with non-expiring Page tokens; the user token is best-effort. */
  | "page-token"
  /** Member reconnects periodically when the provider issues no refresh access. */
  | "periodic-reconnect"
  /** API key, app password, or channel webhook with no expiry clock. */
  | "never-expires";

export type GrantLifecycleSpec = {
  kind: GrantLifecycleKind;
  /** Credential fields holding the lane's current token, in priority order. */
  tokenFields?: readonly string[];
  /** Credential field holding the token expiry (epoch ms or ISO string). */
  expiresAtField?: string;
  /** Credential field holding "active" | "pending" | "reconnect_required". */
  grantStateField?: string;
  /**
   * Where the token that actions actually use lives. "publishing-page" is the
   * default (else first) Page token in `pages`; tokenFields are the fallback.
   */
  tokenSource?: "publishing-page";
};

/** Sliding-window lanes renew inside this window before their token expires. */
export const GRANT_RENEWAL_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
/** Matches the publish path's freshness skew for refresh-token lanes. */
const ACCESS_TOKEN_SKEW_MS = 2 * 60 * 1000;

const oauthRefreshLane: GrantLifecycleSpec = {
  kind: "refresh-token",
  tokenFields: ["accessToken"],
  expiresAtField: "expiresAt",
};
const facebookEngagementLane: GrantLifecycleSpec = {
  kind: "sliding-window",
  tokenFields: ["userAccessToken"],
  expiresAtField: "expiresAt",
  grantStateField: "grantState",
};
const noExpiryLane: GrantLifecycleSpec = { kind: "never-expires" };

export const CONNECTION_LIFECYCLES: Readonly<Record<string, GrantLifecycleSpec>> = {
  instagram: {
    kind: "sliding-window",
    tokenFields: ["accessToken"],
    expiresAtField: "expiresAt",
    grantStateField: "publishingGrantState",
  },
  instagram_comments: {
    kind: "sliding-window",
    tokenFields: ["commentsAccessToken"],
    expiresAtField: "commentsExpiresAt",
    grantStateField: "commentsGrantState",
  },
  instagram_messages: {
    kind: "sliding-window",
    tokenFields: ["messagesAccessToken"],
    expiresAtField: "messagesExpiresAt",
    grantStateField: "messagesGrantState",
  },
  facebook_comments: facebookEngagementLane,
  facebook_messages: facebookEngagementLane,
  threads: {
    kind: "sliding-window",
    tokenFields: ["accessToken"],
    expiresAtField: "expiresAt",
  },
  meta: {
    kind: "page-token",
    tokenSource: "publishing-page",
    tokenFields: ["userAccessToken", "user_access_token", "accessToken"],
  },
  twitter: oauthRefreshLane,
  youtube: oauthRefreshLane,
  reddit: oauthRefreshLane,
  pinterest: oauthRefreshLane,
  tiktok: oauthRefreshLane,
  "linkedin-pages": oauthRefreshLane,
  tiktok_comments: { ...oauthRefreshLane, grantStateField: "grantState" },
  linkedin: {
    kind: "periodic-reconnect",
    tokenFields: ["accessToken"],
    expiresAtField: "expiresAt",
  },
  bluesky: noExpiryLane,
  discord: noExpiryLane,
  resend: noExpiryLane,
  email: noExpiryLane,
  twilio: noExpiryLane,
  sms: noExpiryLane,
};

const PROVIDER_ALIASES: Readonly<Record<string, string>> = { x: "twitter" };

export function lifecycleForProvider(
  provider: string,
): GrantLifecycleSpec | undefined {
  return CONNECTION_LIFECYCLES[PROVIDER_ALIASES[provider] ?? provider];
}

export type GrantStatus =
  | "active"
  | "renewal_due"
  | "pending"
  | "expired"
  | "reconnect_required"
  | "no_expiry";

export type GrantReason =
  | "grant_pending"
  | "grant_reconnect_required"
  | "provider_rejected_login"
  | "token_expired"
  | "refresh_access_expired"
  | "token_missing"
  /** Still working, but no renewal can move its deadline: sign in again first. */
  | "reconnect_before_expiry";

export type GrantAssessment = {
  status: GrantStatus;
  kind: GrantLifecycleKind;
  reason?: GrantReason;
  /** Epoch ms of the lane's token expiry, when stored. */
  expiresAt?: number;
};

/** True when only the account owner signing in again can restore the lane. */
export function grantNeedsReconnect(assessment: GrantAssessment): boolean {
  return (
    assessment.status === "expired" ||
    assessment.status === "reconnect_required"
  );
}

/**
 * Judge a stored grant exactly as its lane's own code path would. Never calls
 * a provider: a provider rejection is learned from publish feedback or a
 * background login check (see recordProviderLoginRejection) and pinned to the
 * token it rejected.
 */
export function assessConnectionGrant(
  provider: string,
  credentials: Record<string, unknown>,
  now: number = Date.now(),
): GrantAssessment {
  const spec = lifecycleForProvider(provider);
  // Unknown providers keep the conservative pre-table behavior: judge only a
  // stored OAuth token, and never call a token-less shape broken.
  const effective: GrantLifecycleSpec = spec ?? oauthRefreshLane;
  const kind = effective.kind;
  if (kind === "never-expires") return { status: "no_expiry", kind };

  const token = currentGrantToken(provider, credentials);
  const rejection = parseLoginRejection(credentials[LOGIN_REJECTION_FIELD]);
  if (token && rejection?.tokenFingerprint === grantTokenFingerprint(token)) {
    return { status: "reconnect_required", kind, reason: "provider_rejected_login" };
  }

  if (effective.grantStateField) {
    const state = credentials[effective.grantStateField];
    if (state === "reconnect_required") {
      return { status: "reconnect_required", kind, reason: "grant_reconnect_required" };
    }
    if (state === "pending") {
      return { status: "pending", kind, reason: "grant_pending" };
    }
  }

  if (!token) {
    return spec
      ? { status: "reconnect_required", kind, reason: "token_missing" }
      : { status: "no_expiry", kind };
  }

  // Page tokens issued from a long-lived user token do not expire with it.
  if (kind === "page-token") return { status: "active", kind };

  const expiresAt = effective.expiresAtField
    ? expiryMs(credentials[effective.expiresAtField])
    : undefined;
  const withExpiry = expiresAt === undefined ? {} : { expiresAt };

  if (kind === "sliding-window") {
    // No stored expiry: nothing proves staleness, and the renewer will stamp it.
    if (expiresAt === undefined) return { status: "active", kind };
    if (expiresAt <= now) {
      return { status: "expired", kind, reason: "token_expired", ...withExpiry };
    }
    if (expiresAt - now <= GRANT_RENEWAL_WINDOW_MS) {
      return { status: "renewal_due", kind, ...withExpiry };
    }
    return { status: "active", kind, ...withExpiry };
  }

  // refresh-token / periodic-reconnect: an expired access token is fine while
  // refresh access remains, because the publish path renews it first.
  const usable =
    expiresAt === undefined ||
    now + ACCESS_TOKEN_SKEW_MS < expiresAt ||
    refreshAccessUsable(credentials, now);
  if (!usable) {
    return {
      status: "expired",
      kind,
      reason: stringValue(credentials.refreshToken)
        ? "refresh_access_expired"
        : "token_expired",
      ...withExpiry,
    };
  }
  const deadline = hardDeadline(credentials, expiresAt);
  if (deadline !== undefined && deadline - now <= GRANT_RENEWAL_WINDOW_MS) {
    return { status: "renewal_due", kind, reason: "reconnect_before_expiry", expiresAt: deadline };
  }
  return { status: "active", kind, ...withExpiry };
}

/**
 * When a refresh-token or periodic-reconnect lane stops working no matter how
 * often it renews: the refresh token's own expiry when one is stored (an access
 * token outliving it still counts), else the access token's expiry. Undefined
 * when nothing stored sets a deadline.
 */
function hardDeadline(
  credentials: Record<string, unknown>,
  accessExpiresAt: number | undefined,
): number | undefined {
  if (!stringValue(credentials.refreshToken)) return accessExpiresAt;
  const refreshExpiresAt = expiryMs(credentials.refreshTokenExpiresAt);
  if (refreshExpiresAt === undefined) return undefined;
  return Math.max(refreshExpiresAt, accessExpiresAt ?? refreshExpiresAt);
}

/** The lane's current token value, or undefined when none is stored. */
export function currentGrantToken(
  provider: string,
  credentials: Record<string, unknown>,
): string | undefined {
  return grantTokenIdentity(provider, credentials)?.token;
}

type GrantTokenIdentity = {
  token: string;
  /** Top-level credential values that pin this exact token for a CAS write. */
  expectation: Record<string, unknown>;
};

/** The token a lane's actions use, plus the stored values that identify it. */
function grantTokenIdentity(
  provider: string,
  credentials: Record<string, unknown>,
): GrantTokenIdentity | undefined {
  const spec = lifecycleForProvider(provider) ?? oauthRefreshLane;
  if (spec.tokenSource === "publishing-page") {
    const page = publishingPageToken(credentials);
    if (page) return { token: page.accessToken, expectation: { pages: credentials.pages } };
  }
  for (const field of spec.tokenFields ?? []) {
    const value = stringValue(credentials[field]);
    if (value) return { token: value, expectation: { [field]: value } };
  }
  return undefined;
}

/** The Page a Meta publish defaults to: the stored default Page, else the first. */
export function publishingPageToken(
  credentials: Record<string, unknown>,
): { id: string; accessToken: string } | undefined {
  const pages = (Array.isArray(credentials.pages) ? credentials.pages : [])
    .filter(isRecord)
    .map((page) => ({
      id: stringValue(page.id) ?? "",
      accessToken: stringValue(page.accessToken) ?? stringValue(page.access_token) ?? "",
    }))
    .filter((page) => page.id && page.accessToken);
  const defaultPageId =
    stringValue(credentials.defaultPageId) ?? stringValue(credentials.default_page_id);
  return pages.find((page) => page.id === defaultPageId) ?? pages[0];
}

/**
 * A short, one-way identity for a token. Stored next to a rejection or a sent
 * notice so either clears itself the moment the token is renewed or replaced.
 */
export function grantTokenFingerprint(token: string): string {
  return createHash("sha256").update(token).digest("hex").slice(0, 32);
}

/**
 * Provider phrases that mean the stored login itself was refused — revoked,
 * invalidated, or expired at the provider — as opposed to a scope, content,
 * rate, or transient failure. Kept narrow on purpose: a match tells the owner
 * to sign in again.
 */
const LOGIN_REJECTION_PATTERNS = [
  "error validating access token",
  "session has been invalidated",
  "invalid oauth access token",
  "invalid oauth 2.0 access token",
  "access token could not be decrypted",
  "token has been expired or revoked",
  "has been revoked by the user",
  "access token has been revoked",
  "the user has not authorized application",
  "invalid access token",
  "access token is invalid",
  "access_token_invalid",
  "invalid_token",
  // A refresh-token exchange the provider refused: the stored refresh access
  // itself is dead (OAuth invalid_grant, X's rotated/revoked token message).
  "invalid_grant",
  "refresh token is invalid",
  "invalid refresh token",
  "value passed for the token was invalid",
  // Pinterest's wording for an expired or revoked refresh token.
  "refresh token is expired",
  "authorization grant is invalid",
] as const;

export function isProviderLoginRejection(message: string): boolean {
  const text = String(message ?? "").toLowerCase();
  return LOGIN_REJECTION_PATTERNS.some((pattern) => text.includes(pattern));
}

export const LOGIN_REJECTION_FIELD = "loginRejection";

type LoginRejection = { tokenFingerprint: string; at: number };

function parseLoginRejection(value: unknown): LoginRejection | undefined {
  if (!isRecord(value)) return undefined;
  const tokenFingerprint = stringValue(value.tokenFingerprint);
  const at = typeof value.at === "number" ? value.at : undefined;
  return tokenFingerprint && at !== undefined ? { tokenFingerprint, at } : undefined;
}

/**
 * Pin a provider's login rejection to the exact token it refused. `observed`
 * is the credential snapshot the failed operation used; the write is guarded
 * on that token, so a renewal or reconnect that replaced it mid-flight wins and
 * is never marked. Stores no provider text (which may contain authored
 * content). Returns true only when this call recorded a new rejection.
 */
export async function recordProviderLoginRejection(
  store: ConnectionsStore,
  connectionId: string,
  provider: string,
  observed: Record<string, unknown>,
  now: number = Date.now(),
): Promise<boolean> {
  const identity = grantTokenIdentity(provider, observed);
  if (!identity) return false;
  const tokenFingerprint = grantTokenFingerprint(identity.token);
  if (parseLoginRejection(observed[LOGIN_REJECTION_FIELD])?.tokenFingerprint === tokenFingerprint) {
    return false;
  }
  return writeIfTokenUnchanged(store, connectionId, provider, identity, {
    [LOGIN_REJECTION_FIELD]: { tokenFingerprint, at: now },
  });
}

/**
 * Clear a rejection after the provider accepted the same login again (a
 * successful publish or login check on the `observed` snapshot).
 */
export async function clearProviderLoginRejection(
  store: ConnectionsStore,
  connectionId: string,
  provider: string,
  observed: Record<string, unknown>,
): Promise<void> {
  if (!parseLoginRejection(observed[LOGIN_REJECTION_FIELD])) return;
  const identity = grantTokenIdentity(provider, observed);
  if (!identity) return;
  await writeIfTokenUnchanged(store, connectionId, provider, identity, {
    [LOGIN_REJECTION_FIELD]: null,
  });
}

async function writeIfTokenUnchanged(
  store: ConnectionsStore,
  connectionId: string,
  provider: string,
  identity: GrantTokenIdentity,
  patch: Record<string, unknown>,
): Promise<boolean> {
  if (store.compareAndUpdateCredentials) {
    return store.compareAndUpdateCredentials(connectionId, identity.expectation, patch);
  }
  if (!store.updateCredentials) return false;
  const current = await store.getCredentials(connectionId);
  if (!current || grantTokenIdentity(provider, current)?.token !== identity.token) {
    return false;
  }
  await store.updateCredentials(connectionId, patch);
  return true;
}

/**
 * Persist reconnect_required on an expired sliding-window grant that still
 * claims to be active, so every action path fails closed with reconnect
 * guidance. Guarded on the exact token and state that were judged expired.
 */
export async function markExpiredGrantReconnectRequired(
  store: ConnectionsStore,
  row: { id: string; credentials: Record<string, unknown> },
  provider: string,
): Promise<boolean> {
  const spec = lifecycleForProvider(provider);
  const stateField = spec?.grantStateField;
  if (!spec || !stateField || !store.compareAndUpdateCredentials) return false;
  if (row.credentials[stateField] !== "active") return false;
  const identity = grantTokenIdentity(provider, row.credentials);
  if (!identity) return false;
  return store.compareAndUpdateCredentials(
    row.id,
    { ...identity.expectation, [stateField]: "active" },
    { [stateField]: "reconnect_required" },
  );
}

function refreshAccessUsable(
  credentials: Record<string, unknown>,
  now: number,
): boolean {
  if (!stringValue(credentials.refreshToken)) return false;
  const refreshExpiresAt = expiryMs(credentials.refreshTokenExpiresAt);
  return refreshExpiresAt === undefined || now + ACCESS_TOKEN_SKEW_MS < refreshExpiresAt;
}

/** Normalize a stored expiry (epoch ms, numeric string, or ISO string). */
export function expiryMs(value: unknown): number | undefined {
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value !== "string" || !value.trim()) return undefined;
  if (/^\d+$/.test(value.trim())) return Number(value.trim());
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? undefined : parsed;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
