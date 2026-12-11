import type { ConnectionsStore } from "./connections-store.js";
import {
  assessConnectionGrant,
  currentGrantToken,
  expiryMs,
  grantNeedsReconnect,
  isProviderLoginRejection,
  publishingPageToken,
  recordProviderLoginRejection,
} from "./connection-lifecycle.js";
import type { LoginRefresher } from "../providers/credential-refresh.js";
import { runInstagramCommentsMaintenance } from "./instagram-comments-maintenance.js";
import {
  runInstagramMessagesMaintenance,
  type InstagramMessagesMaintenanceOptions,
} from "./instagram-messages-maintenance.js";
import {
  parseFacebookEngagementConnectionCredentials,
  resolveActiveFacebookEngagementCredentials,
} from "../providers/facebook-engagement.js";
import {
  DEFAULT_INSTAGRAM_API_VERSION,
  resolveInstagramAccessToken,
} from "../providers/instagram.js";
import { resolveThreadsAccessToken } from "../providers/threads.js";

export type LaneRenewalResult = {
  maintained: number;
  failed: number;
  reconnectRequired: number;
};

export type LoginCheck = "accepted" | "rejected" | "unknown";

export type ConnectionRow = {
  id: string;
  apiKeyId: string;
  credentials: Record<string, unknown>;
};

/**
 * How one provider lane stays usable without a human. `renew` keeps tokens
 * inside their window (lane-level, so fenced lanes keep their own locking);
 * `checkLogin` is a read-only call that learns whether the provider still
 * accepts the stored login, so a revocation surfaces before the next post.
 */
export type ConnectionMaintainer = {
  provider: string;
  /** shouldStop turns true at shutdown; long passes must stop starting work. */
  renew(now: number, shouldStop?: () => boolean): Promise<LaneRenewalResult>;
  checkLogin?(row: ConnectionRow): Promise<LoginCheck>;
};

type GraphAppOptions = {
  appId?: string;
  appSecret?: string;
  graphApiVersion?: string;
};

export type ConnectionMaintainerDeps = {
  connectionsStore: ConnectionsStore;
  instagram: Parameters<typeof resolveInstagramAccessToken>[2];
  threads: Parameters<typeof resolveThreadsAccessToken>[2];
  meta: { graphApiVersion?: string };
  facebookComments: GraphAppOptions;
  facebookMessages: GraphAppOptions;
  instagramComments: { apiVersion?: string };
  instagramMessages: Omit<
    InstagramMessagesMaintenanceOptions,
    "connectionsStore" | "offset"
  >;
  /** Each configured provider app's refresh exchange; missing means unconfigured. */
  loginRefreshers?: Partial<Record<RefreshKeepaliveLane, LoginRefresher | undefined>>;
  fetchImpl?: typeof fetch;
};

/**
 * Refresh-token lanes the weekly keepalive exercises. TikTok Comments is the
 * one refresh-token lane left out: it is not released, and its own refresh
 * path re-verifies account identity and scopes on every renewal.
 */
export const REFRESH_KEEPALIVE_LANES = [
  "twitter",
  "youtube",
  "reddit",
  "pinterest",
  "tiktok",
  "linkedin-pages",
] as const;
export type RefreshKeepaliveLane = (typeof REFRESH_KEEPALIVE_LANES)[number];

/**
 * An idle refresh-token login is exercised this often. Weekly proves the
 * provider still honors it and keeps providers that retire unused grants or
 * OAuth clients (Google: refresh tokens unused for six months) from doing so.
 */
export const LOGIN_KEEPALIVE_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000;
/** Field stamping a keepalive attempt, so only one instance tries at a time. */
export const LOGIN_KEEPALIVE_CLAIM_FIELD = "loginKeepaliveAt";
const LOGIN_KEEPALIVE_CLAIM_MS = 60 * 60 * 1000;

const LOGIN_CHECK_TIMEOUT_MS = 10_000;
const DEFAULT_GRAPH_API_VERSION = "v21.0";

/**
 * Every lane that can silently lose its login. The lifecycle contract test
 * requires an entry here for each sliding-window, page-token and released
 * refresh-token lane.
 */
export function createConnectionMaintainers(
  deps: ConnectionMaintainerDeps,
): ConnectionMaintainer[] {
  const store = deps.connectionsStore;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const facebookGraph = (version?: string) =>
    `https://graph.facebook.com/${version ?? DEFAULT_GRAPH_API_VERSION}`;
  const instagramGraph = (version?: string) =>
    `https://graph.instagram.com/${normalizeVersion(version ?? DEFAULT_INSTAGRAM_API_VERSION)}`;
  const tokenCheck = (provider: string, base: string) =>
    async (row: ConnectionRow): Promise<LoginCheck> => {
      const token = currentGrantToken(provider, row.credentials);
      return token
        ? checkGraphLogin(`${base}/me?fields=id`, token, fetchImpl)
        : "unknown";
    };

  let instagramMessagesOffset = 0;

  return [
    {
      provider: "instagram",
      renew: renewDueRows(store, "instagram", async (row) => {
        const before = currentGrantToken("instagram", row.credentials);
        const after = await resolveInstagramAccessToken(
          row.credentials,
          row.id,
          deps.instagram,
        );
        return Boolean(after && after !== before);
      }),
      checkLogin: tokenCheck(
        "instagram",
        instagramGraph(deps.instagram.apiVersion),
      ),
    },
    {
      provider: "instagram_comments",
      async renew() {
        const result = await runInstagramCommentsMaintenance({
          connectionsStore: store,
          fetchImpl: deps.fetchImpl,
        });
        return {
          maintained: result.maintained,
          failed: 0,
          reconnectRequired: result.reconnectRequired,
        };
      },
      checkLogin: tokenCheck(
        "instagram_comments",
        instagramGraph(deps.instagramComments.apiVersion),
      ),
    },
    {
      provider: "instagram_messages",
      async renew(_now, shouldStop) {
        const result = await runInstagramMessagesMaintenance({
          ...deps.instagramMessages,
          connectionsStore: store,
          offset: instagramMessagesOffset,
          ...(shouldStop ? { shouldStop } : {}),
        });
        instagramMessagesOffset = result.nextOffset;
        return {
          maintained: result.maintained,
          failed: result.unavailable,
          reconnectRequired: result.reconnectRequired,
        };
      },
      checkLogin: tokenCheck(
        "instagram_messages",
        instagramGraph(deps.instagramMessages.apiVersion),
      ),
    },
    {
      provider: "threads",
      renew: renewDueRows(store, "threads", async (row) => {
        const before = currentGrantToken("threads", row.credentials);
        const after = await resolveThreadsAccessToken(
          row.credentials,
          row.id,
          deps.threads,
        );
        return Boolean(after && after !== before);
      }),
      checkLogin: tokenCheck("threads", "https://graph.threads.net/v1.0"),
    },
    facebookEngagementMaintainer(
      store,
      "facebook_comments",
      "comments",
      deps.facebookComments,
      fetchImpl,
    ),
    facebookEngagementMaintainer(
      store,
      "facebook_messages",
      "messages",
      deps.facebookMessages,
      fetchImpl,
    ),
    {
      // Page publishing uses non-expiring Page tokens, so there is nothing to
      // renew on a clock; the Page token itself is what must stay accepted.
      provider: "meta",
      async renew() {
        return { maintained: 0, failed: 0, reconnectRequired: 0 };
      },
      async checkLogin(row) {
        const page = publishingPageToken(row.credentials);
        return page
          ? checkGraphLogin(
              `${facebookGraph(deps.meta.graphApiVersion)}/${encodeURIComponent(page.id)}?fields=id`,
              page.accessToken,
              fetchImpl,
            )
          : "unknown";
      },
    },
    ...REFRESH_KEEPALIVE_LANES.map((provider) =>
      refreshKeepaliveMaintainer(store, provider, deps.loginRefreshers?.[provider]),
    ),
  ];

  function facebookEngagementMaintainer(
    connectionsStore: ConnectionsStore,
    provider: "facebook_comments" | "facebook_messages",
    lane: "comments" | "messages",
    app: GraphAppOptions,
    fetcher: typeof fetch,
  ): ConnectionMaintainer {
    return {
      provider,
      renew: renewDueRows(connectionsStore, provider, async (row) => {
        const parsed = parseFacebookEngagementConnectionCredentials(row.credentials);
        if (!parsed) return false;
        const resolved = await resolveActiveFacebookEngagementCredentials({
          credentials: parsed,
          connectionId: row.id,
          lane,
          appId: app.appId,
          appSecret: app.appSecret,
          graphApiVersion: app.graphApiVersion,
          connectionsStore,
          fetchImpl: fetcher,
        });
        return Boolean(resolved && resolved.userAccessToken !== parsed.userAccessToken);
      }),
      checkLogin: tokenCheck(provider, facebookGraph(app.graphApiVersion)),
    };
  }
}

/**
 * Exercise each idle refresh-token login once a week through its provider's
 * own refresh exchange. A refusal is pinned to that login, so the maintenance
 * pass reports it and emails the owner before a post depends on it; network
 * and rate failures change nothing and retry on a later pass.
 */
function refreshKeepaliveMaintainer(
  store: ConnectionsStore,
  provider: RefreshKeepaliveLane,
  refresher: LoginRefresher | undefined,
): ConnectionMaintainer {
  return {
    provider,
    async renew(now, shouldStop) {
      const result: LaneRenewalResult = { maintained: 0, failed: 0, reconnectRequired: 0 };
      // Never refresh without a guarded place to save the result: X and TikTok
      // rotate refresh tokens, so an unsaved refresh would break the login.
      if (!refresher || !store.listByProvider || !store.compareAndUpdateCredentials) {
        return result;
      }
      for (const row of await store.listByProvider(provider)) {
        if (shouldStop?.()) break;
        const refreshToken = row.credentials.refreshToken;
        if (typeof refreshToken !== "string" || !keepaliveDue(provider, row.credentials, now)) {
          continue;
        }
        // One attempt per login across instances (deploys briefly overlap).
        const claimed = await store
          .compareAndUpdateCredentials(
            row.id,
            {
              refreshToken,
              [LOGIN_KEEPALIVE_CLAIM_FIELD]: row.credentials[LOGIN_KEEPALIVE_CLAIM_FIELD],
            },
            { [LOGIN_KEEPALIVE_CLAIM_FIELD]: now },
          )
          .catch(() => false);
        if (!claimed) continue;

        let patch: Record<string, unknown>;
        try {
          patch = await refresher(refreshToken, now);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          const refused = isProviderLoginRejection(message);
          // The provider's own error text (token endpoints never echo tokens)
          // is what tells a dead login from a misconfigured app or an outage.
          console.warn(
            `[connection-maintenance] ${provider} keepalive ${refused ? "refused" : "failed"} for connection ${row.id}: ${keepaliveFailureReason(message)}`,
          );
          if (refused) {
            // Pinned to the login this pass read: a writer that rotated or
            // replaced it in the meantime wins, and nothing is marked.
            const recorded = await recordProviderLoginRejection(
              store,
              row.id,
              provider,
              row.credentials,
              now,
            ).catch(() => false);
            if (recorded) result.reconnectRequired += 1;
          } else {
            result.failed += 1;
          }
          continue;
        }
        const saved = await store
          .compareAndUpdateCredentials(row.id, { refreshToken }, patch)
          .catch(() => false);
        if (saved) {
          result.maintained += 1;
        } else {
          console.error(
            `[connection-maintenance] ${provider} refreshed login was not saved for connection ${row.id}`,
          );
          result.failed += 1;
        }
      }
      return result;
    },
  };
}

const KEEPALIVE_REASON_MAX_CHARS = 200;

/** One log-safe line: whitespace collapsed and bounded in length. */
function keepaliveFailureReason(message: string): string {
  const line = message.replace(/\s+/g, " ").trim() || "unknown error";
  return line.length > KEEPALIVE_REASON_MAX_CHARS
    ? `${line.slice(0, KEEPALIVE_REASON_MAX_CHARS)}…`
    : line;
}

function keepaliveDue(
  provider: string,
  credentials: Record<string, unknown>,
  now: number,
): boolean {
  // A login already reported as broken waits for its owner, not for retries.
  if (grantNeedsReconnect(assessConnectionGrant(provider, credentials, now))) return false;
  // A refresh token past its own stored expiry would only be refused, and an
  // access token that outlives it keeps working until its own deadline.
  const refreshExpiresAt = expiryMs(credentials.refreshTokenExpiresAt);
  if (refreshExpiresAt !== undefined && refreshExpiresAt <= now) return false;
  const claimedAt = expiryMs(credentials[LOGIN_KEEPALIVE_CLAIM_FIELD]);
  if (claimedAt !== undefined && now - claimedAt < LOGIN_KEEPALIVE_CLAIM_MS) return false;
  const refreshedAt = expiryMs(credentials.refreshedAt);
  return refreshedAt === undefined || now - refreshedAt >= LOGIN_KEEPALIVE_INTERVAL_MS;
}

/** Renew each row of a lane whose grant has entered its renewal window. */
function renewDueRows(
  store: ConnectionsStore,
  provider: string,
  renewRow: (row: ConnectionRow) => Promise<boolean>,
): (now: number, shouldStop?: () => boolean) => Promise<LaneRenewalResult> {
  return async (now, shouldStop) => {
    const result: LaneRenewalResult = { maintained: 0, failed: 0, reconnectRequired: 0 };
    if (!store.listByProvider) return result;
    for (const row of await store.listByProvider(provider)) {
      if (shouldStop?.()) break;
      if (assessConnectionGrant(provider, row.credentials, now).status !== "renewal_due") {
        continue;
      }
      try {
        if (await renewRow(row)) result.maintained += 1;
        else result.failed += 1;
      } catch {
        result.failed += 1;
      }
    }
    return result;
  };
}

/**
 * Read-only Graph call answering one question: does the provider still accept
 * this token? Only an explicit OAuth rejection counts; network errors, rate
 * limits and other failures are "unknown" and change nothing.
 */
export async function checkGraphLogin(
  url: string,
  token: string,
  fetchImpl: typeof fetch,
): Promise<LoginCheck> {
  try {
    const target = new URL(url);
    target.searchParams.set("access_token", token);
    const response = await fetchImpl(target.toString(), {
      redirect: "error",
      signal: AbortSignal.timeout(LOGIN_CHECK_TIMEOUT_MS),
    });
    const body = (await response.json().catch(() => ({}))) as {
      error?: { message?: unknown; code?: unknown; type?: unknown };
    };
    if (response.ok && !body?.error) return "accepted";
    const error = body?.error;
    if (error?.code === 190 || error?.code === 102) return "rejected";
    const message = `${String(error?.message ?? "")} ${String(error?.type ?? "")}`;
    return isProviderLoginRejection(message) ? "rejected" : "unknown";
  } catch {
    return "unknown";
  }
}

function normalizeVersion(value: string): string {
  const trimmed = value.trim();
  return trimmed.startsWith("v") ? trimmed : `v${trimmed}`;
}
