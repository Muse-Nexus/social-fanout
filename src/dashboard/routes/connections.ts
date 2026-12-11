import { Router, type Request } from "express";
import type { RuntimeStore } from "../../lib/runtime-store.js";
import type { ApiKeyStore } from "../../lib/api-key-store.js";
import type {
  ConnectionsStore,
  PublicConnection,
} from "../../lib/connections-store.js";
import { LINKEDIN_REVIEW_READ_SCOPES } from "../../lib/linkedin-review-scope.js";
import { parseMetaConnectionCredentials } from "../../providers/meta.js";
import {
  assessConnectionGrant,
  grantNeedsReconnect,
  type GrantReason,
  type GrantStatus,
} from "../../lib/connection-lifecycle.js";
import {
  hasActiveInstagramCommentsGrant,
  hasInstagramCommentsOAuthReceipt,
  hasInstagramPublishingGrant,
  hasInstagramPublishingOAuthReceipt,
  hasPendingInstagramCommentsGrant,
  parseInstagramConnectionCredentials,
  reservesInstagramCommentsOwnership,
} from "../../providers/instagram.js";
import {
  hasActiveInstagramMessagesGrant,
  hasPendingInstagramMessagesGrant,
  parseInstagramMessagesConnectionCredentials,
  reservesInstagramMessagesOwnership,
} from "../../providers/instagram-messages.js";
import {
  hasActiveFacebookEngagementGrant,
  parseFacebookEngagementConnectionCredentials,
} from "../../providers/facebook-engagement.js";
import {
  hasActiveTikTokCommentsGrant,
  parseTikTokCommentsConnectionCredentials,
} from "../../providers/tiktok-comments.js";

export function createConnectionsRouter(
  connectionsStore: ConnectionsStore,
  deps: {
    apiKeyStore?: ApiKeyStore;
    runtimeStore?: Pick<RuntimeStore, "listJobs">;
    resolveUserId?: (bearerToken: string) => Promise<string | undefined>;
  } = {},
): Router {
  const router = Router();
  const { apiKeyStore, resolveUserId } = deps;

  // Durable scoping: a connection is stored under the fingerprint of whatever
  // key was active when it was created. Listing/claiming by a single active key
  // makes connections "vanish" whenever that key changes (sign-out/in, key
  // switch, revoke/create). Instead, gather every fingerprint the signed-in user
  // owns so connected accounts show — and can be re-homed — on any clean login,
  // with no dependence on a fragile per-browser active key.
  async function collectUserFingerprints(req: Request): Promise<Set<string>> {
    const fingerprints = new Set<string>();
    if (req.apiKeyFingerprint) fingerprints.add(req.apiKeyFingerprint);
    if (apiKeyStore && resolveUserId) {
      const authHeader = req.header("authorization") ?? "";
      const bearer = authHeader.startsWith("Bearer ")
        ? authHeader.slice("Bearer ".length)
        : "";
      const userId = bearer ? await resolveUserId(bearer) : undefined;
      if (userId) {
        for (const fingerprint of await apiKeyStore.listFingerprints(userId)) {
          fingerprints.add(fingerprint);
        }
      }
    }
    return fingerprints;
  }

  // Moving access is a signed-in owner action; possession of a key alone
  // never authorizes inventory or moves across keys.
  async function ownedSelection(req: Request) {
    const header = req.header("authorization") ?? "";
    const userId = header.startsWith("Bearer ") && resolveUserId
      ? await resolveUserId(header.slice(7)) : undefined;
    const selected = userId && req.apiKeyRecordId && apiKeyStore
      ? await apiKeyStore.getOwnedRecord(userId, req.apiKeyRecordId) : undefined;
    if (!userId || !selected || selected.userId !== userId ||
        !selected.keyFingerprint || selected.keyFingerprint !== req.apiKeyFingerprint) return undefined;
    return { userId, selected };
  }
  // Every key connects its own inbox lanes, so they are never offered from,
  // or moved between, other keys.
  const INBOX_LANES = new Set(["instagram_comments", "instagram_messages", "facebook_comments", "facebook_messages", "tiktok_comments"]);
  function moveBlocker(provider: string): string | undefined {
    if (INBOX_LANES.has(provider)) {
      return "Each key connects its own Comments and Messages. Connect it on this key instead.";
    }
    if (provider === "youtube") return "YouTube connection moves await the existing migration review.";
    return undefined;
  }
  router.get("/available", async (req, res, next) => {
    try {
      const context = await ownedSelection(req);
      if (!context || !apiKeyStore) { res.status(401).json({ error: "owner_session_required" }); return; }
      const accounts = [];
      for (const key of await apiKeyStore.list(context.userId)) {
        if (key.id === context.selected.id) continue;
        const record = await apiKeyStore.getOwnedRecord(context.userId, key.id);
        if (!record?.keyFingerprint || record.userId !== context.userId) continue;
        for (const connection of await connectionsStore.list(record.keyFingerprint)) {
          if (connection.status !== "active" || INBOX_LANES.has(connection.provider)) continue;
          const blockedReason = moveBlocker(connection.provider);
          accounts.push({ id: connection.id, platform: connection.provider, handle: connection.handle,
            sourceKeyName: key.name, moveAllowed: !blockedReason, ...(blockedReason ? { blockedReason } : {}) });
        }
      }
      res.set("Cache-Control", "no-store").json({ ok: true, accounts });
    } catch (error) { next(error); }
  });
  router.post("/:id/move", async (req, res, next) => {
    try {
      const context = await ownedSelection(req);
      if (!context || !apiKeyStore) { res.status(401).json({ error: "owner_session_required" }); return; }
      if (!connectionsStore.moveOwned) { res.status(503).json({ error: "connection_moves_unavailable" }); return; }
      const activeKeys = await apiKeyStore.list(context.userId);
      const owned = (await Promise.all(activeKeys.map(key => apiKeyStore.getOwnedRecord(context.userId, key.id))))
        .filter(record => record?.userId === context.userId && record.keyFingerprint)
        .map(record => record!.keyFingerprint!);
      const connections = (await Promise.all(owned.map(fp => connectionsStore.list(fp)))).flat();
      const connection = connections.find(row => row.id === req.params.id && row.status === "active");
      if (!connection) { res.status(404).json({ error: "connection_not_found" }); return; }
      const blockedReason = moveBlocker(connection.provider);
      if (blockedReason) { res.status(409).json({ error: "connection_move_restricted", message: blockedReason }); return; }
      const target = context.selected.keyFingerprint!;
      if (connection.apiKeyId === target) { res.json({ ok: true, moved: false }); return; }
      if (connections.some(row => row.id !== connection.id && row.apiKeyId === target &&
          row.provider === connection.provider && row.handle === connection.handle)) {
        res.status(409).json({ error: "connection_already_present", message: "This account is already connected to the selected key. Nothing was replaced." }); return;
      }
      if (!deps.runtimeStore) { res.status(503).json({ error: "connection_move_jobs_unavailable" }); return; }
      const sourceKeyIds = activeKeys.map(key => key.id);
      const jobs = await deps.runtimeStore.listJobs(1000, sourceKeyIds);
      if (jobs.length >= 1000 || jobs.some(job =>
          (job.accountId === connection.id || job.originalRequest?.connectionId === connection.id) &&
          ["queued", "scheduled", "action_required"].includes(job.status))) {
        res.status(409).json({ error: "connection_has_pending_jobs", message: "Review pending posts on the original key before moving this account." }); return;
      }
      const moved = await connectionsStore.moveOwned(connection.id, connection.apiKeyId, target, connection.updatedAt);
      if (!moved) { res.status(409).json({ error: "connection_changed", message: "This connection changed. Refresh before moving it again." }); return; }
      res.set("Cache-Control", "no-store").json({ ok: true, moved: true, connectionId: moved.id });
    } catch (error) { next(error); }
  });

  router.get("/", async (req, res, next) => {
    try {
      const selectedOnly = req.query.scope === "selected";
      if (selectedOnly && !req.apiKeyFingerprint) {
        res.status(401).json({ error: "unauthorized" });
        return;
      }
      const fingerprints = selectedOnly
        ? new Set([req.apiKeyFingerprint!])
        : await collectUserFingerprints(req);

      if (fingerprints.size === 0) {
        res.status(401).json({ error: "unauthorized" });
        return;
      }

      const ownedFingerprints = [...fingerprints];
      const rows = connectionsStore.listManyWithCredentials
        ? await connectionsStore.listManyWithCredentials(ownedFingerprints)
        : (
            await Promise.all(
              ownedFingerprints.map(async (fingerprint) => {
                const connections = await connectionsStore.list(fingerprint);
                return Promise.all(
                  connections.map(async (connection) => ({
                    connection,
                    credentials: await connectionsStore.getCredentials(
                      connection.id,
                    ),
                  })),
                );
              }),
            )
          ).flat();
      const byId = new Map<
        string,
        {
          connection: PublicConnection;
          credentials: Record<string, unknown> | undefined;
        }
      >();
      for (const row of rows) {
        if ("connection" in row) {
          byId.set(row.connection.id, row);
          continue;
        }
        const { credentials, ...connection } = row;
        byId.set(connection.id, { connection, credentials });
      }
      const connectionRows = [...byId.values()];
      const connections = connectionRows.map((row) => row.connection);
      const accounts = await Promise.all(
        connectionRows.map((row) =>
          toDashboardAccount(row.connection, row.credentials),
        ),
      );
      res.json({
        ok: true,
        connections,
        accounts,
      });
    } catch (error) {
      next(error);
    }
  });

  router.post("/:id/claim", async (req, res, next) => {
    try {
      if (!req.apiKeyFingerprint) {
        res.status(401).json({ error: "unauthorized" });
        return;
      }
      // Authorize re-homing across the user's own keys: pass every fingerprint
      // the user owns so a connection created under a now-inactive key can still
      // be claimed onto the active key (instead of being silently stranded).
      const ownedFingerprints = await collectUserFingerprints(req);
      const selectedConnections = await connectionsStore.list(
        req.apiKeyFingerprint,
      );
      const alreadyOnSelectedKey = selectedConnections.some(
        (candidate) => candidate.id === req.params.id,
      );
      if (!alreadyOnSelectedKey) {
        const ownedConnections = (
          await Promise.all(
            [...ownedFingerprints].map((fingerprint) =>
              connectionsStore.list(fingerprint),
            ),
          )
        ).flat();
        const candidate = ownedConnections.find(
          (connection) => connection.id === req.params.id,
        );
        if (candidate?.provider === "instagram_comments") {
          const credentials = parseInstagramConnectionCredentials(
            await connectionsStore.getCredentials(candidate.id),
          );
          if (reservesInstagramCommentsOwnership(credentials)) {
            res.status(409).json({
              ok: false,
              error: {
                code: "comments_connection_key_locked",
                message:
                  "Instagram Comments history stays with its original API key. Select that key, or fully disconnect and reconnect under the desired key.",
              },
            });
            return;
          }
        }
        if (candidate?.provider === "instagram_messages") {
          const credentials = parseInstagramMessagesConnectionCredentials(
            await connectionsStore.getCredentials(candidate.id),
          );
          if (reservesInstagramMessagesOwnership(credentials)) {
            res.status(409).json({
              ok: false,
              error: {
                code: "messages_connection_key_locked",
                message:
                  "Instagram Messages history stays with its original API key. Select that key, or fully disconnect and reconnect under the desired key.",
              },
            });
            return;
          }
        }
      }
      const connection = await connectionsStore.claim(
        req.params.id,
        req.apiKeyFingerprint,
        [...ownedFingerprints],
      );
      if (!connection) {
        res.status(404).json({
          error: {
            code: "connection_not_found",
            message: "Connection not found",
          },
        });
        return;
      }
      res.json({
        ok: true,
        connection,
        account: toDashboardAccount(
          connection,
          await connectionsStore.getCredentials(connection.id),
        ),
      });
    } catch (error) {
      next(error);
    }
  });

  return router;
}

type DashboardProfileDetail = {
  label: string;
  value: string;
  url?: string;
};

type DashboardProfile = {
  title?: string;
  subtitle?: string;
  username?: string;
  accountId?: string;
  avatarUrl?: string;
  profileUrl?: string;
  details: DashboardProfileDetail[];
};

type LinkedInTokenLifecycle = {
  connectionType: "member" | "organization";
  accessState: "fresh" | "expiring_soon" | "expired" | "unknown";
  accessTokenExpiresAt?: string;
  refreshState: "available" | "expiring_soon" | "expired" | "unavailable";
  refreshTokenExpiresAt?: string;
  canAutoRefresh: boolean;
  reconnectRequired: boolean;
  reconnectRecommended: boolean;
  guidance: string;
};

const LINKEDIN_ACCESS_WARNING_MS = 10 * 24 * 60 * 60 * 1000;
const LINKEDIN_REFRESH_WARNING_MS = 30 * 24 * 60 * 60 * 1000;
const LINKEDIN_TOKEN_SKEW_MS = 2 * 60 * 1000;

function toDashboardAccount(
  connection: PublicConnection,
  credentials?: Record<string, unknown>,
) {
  const profile = dashboardProfile(connection, credentials ?? {});
  return {
    id: connection.id,
    platform: connection.provider,
    handle: connection.handle,
    displayName: profile.title ?? connection.handle,
    profile,
    status: connection.status,
    createdAt: connection.createdAt,
    updatedAt: connection.updatedAt,
    ...metaPageExtras(connection, credentials ?? {}),
    ...instagramCapabilityExtras(connection, credentials ?? {}),
    ...instagramMessagesCapabilityExtras(connection, credentials ?? {}),
    ...facebookEngagementCapabilityExtras(connection, credentials ?? {}),
    ...tiktokCommentsCapabilityExtras(connection, credentials ?? {}),
    ...linkedinTokenLifecycleExtras(connection, credentials ?? {}),
    ...linkedinPageReadPermissionExtras(connection, credentials ?? {}),
    ...connectionGrantExtras(connection, credentials ?? {}),
  };
}

// Saved scope metadata only, not a live provider/login or refresh assertion.
// Never project raw credentials or token values into the dashboard response.
function linkedinPageReadPermissionExtras(
  connection: PublicConnection,
  credentials: Record<string, unknown>,
): { linkedinPageReadPermissions?: "recorded" | "not_recorded" | "unknown" } {
  if (connection.provider !== "linkedin-pages") return {};
  if (typeof credentials.scope !== "string" || !credentials.scope.trim()) {
    return { linkedinPageReadPermissions: "unknown" };
  }
  const scopes = new Set(credentials.scope.split(/[\s,]+/));
  return { linkedinPageReadPermissions: LINKEDIN_REVIEW_READ_SCOPES.every(scope => scopes.has(scope)) ? "recorded" : "not_recorded" };
}

type DashboardGrant = {
  status: GrantStatus;
  reason?: GrantReason;
  expiresAt?: string;
  reconnectRequired: boolean;
  guidance: string;
};

/**
 * The shared lifecycle assessment for every connection, so the dashboard
 * shows "Reconnect required" for any network, not only LinkedIn. Never
 * includes token values.
 */
function connectionGrantExtras(
  connection: PublicConnection,
  credentials: Record<string, unknown>,
): { grant?: DashboardGrant } {
  if (!credentials || Object.keys(credentials).length === 0) return {};
  const assessment = assessConnectionGrant(connection.provider, credentials);
  const reconnectRequired = grantNeedsReconnect(assessment);
  return {
    grant: {
      status: assessment.status,
      ...(assessment.reason ? { reason: assessment.reason } : {}),
      ...(assessment.expiresAt !== undefined
        ? { expiresAt: new Date(assessment.expiresAt).toISOString() }
        : {}),
      reconnectRequired,
      guidance: grantGuidance(assessment.status, assessment.reason),
    },
  };
}

function grantGuidance(status: GrantStatus, reason?: GrantReason): string {
  if (reason === "provider_rejected_login") {
    return "The network stopped accepting this login (revoked or expired on its side, for example after a password change). Sign in again to resume.";
  }
  if (status === "expired" || status === "reconnect_required") {
    return "This login expired and could not be renewed. Sign in again to resume.";
  }
  if (status === "pending") return "Finish authorizing this connection.";
  if (reason === "reconnect_before_expiry") {
    return "Still working, but this login can't renew itself. Sign in again before it expires to keep posting.";
  }
  if (status === "renewal_due") return "Renews automatically before it expires.";
  return "Connected.";
}

/** A lane's own capability check plus the shared assessment must both pass. */
function laneUsable(
  provider: string,
  credentials: Record<string, unknown>,
  laneCheck: boolean,
): boolean {
  return laneCheck && !grantNeedsReconnect(assessConnectionGrant(provider, credentials));
}

/**
 * Expose only safe LinkedIn token clocks and actions to the dashboard. Access
 * and refresh token values remain server-only. A stale access token backed by a
 * live refresh token is deliberately refreshable, not dead: the publish path
 * rotates it and persists the new access token on demand.
 */
function linkedinTokenLifecycleExtras(
  connection: PublicConnection,
  credentials: Record<string, unknown>,
): { tokenLifecycle?: LinkedInTokenLifecycle } {
  if (
    connection.provider !== "linkedin" &&
    connection.provider !== "linkedin-pages"
  ) {
    return {};
  }

  const now = Date.now();
  const accessExpiresAt = credentialExpiryMs(credentials.expiresAt);
  const refreshExpiresAt = credentialExpiryMs(
    credentials.refreshTokenExpiresAt,
  );
  const hasRefreshToken = Boolean(stringField(credentials, "refreshToken"));
  const refreshUsable = Boolean(
    hasRefreshToken &&
      (refreshExpiresAt === undefined ||
        now + LINKEDIN_TOKEN_SKEW_MS < refreshExpiresAt),
  );
  const accessState: LinkedInTokenLifecycle["accessState"] =
    accessExpiresAt === undefined
      ? "unknown"
      : accessExpiresAt <= now + LINKEDIN_TOKEN_SKEW_MS
        ? "expired"
        : accessExpiresAt - now <= LINKEDIN_ACCESS_WARNING_MS
          ? "expiring_soon"
          : "fresh";
  const refreshState: LinkedInTokenLifecycle["refreshState"] = !hasRefreshToken
    ? "unavailable"
    : refreshExpiresAt === undefined
      ? "available"
      : refreshExpiresAt <= now + LINKEDIN_TOKEN_SKEW_MS
        ? "expired"
        : refreshExpiresAt - now <= LINKEDIN_REFRESH_WARNING_MS
          ? "expiring_soon"
          : "available";
  const reconnectRequired =
    accessState === "expired" && !refreshUsable;
  const reconnectRecommended = Boolean(
    !reconnectRequired &&
      ((accessState === "expiring_soon" && !refreshUsable) ||
        refreshState === "expiring_soon" ||
        refreshState === "expired"),
  );
  const connectionType =
    stringField(credentials, "accountType") === "organization" ||
    connection.provider === "linkedin-pages"
      ? "organization"
      : "member";

  let guidance = "LinkedIn token expiry is not available.";
  if (reconnectRequired) {
    guidance = "Reconnect LinkedIn now to resume publishing.";
  } else if (refreshUsable && accessState === "expired") {
    guidance = "Access will renew automatically on the next publish.";
  } else if (refreshState === "expired") {
    guidance =
      "LinkedIn refresh access expired; reconnect before access expires.";
  } else if (refreshState === "expiring_soon") {
    guidance = "Reconnect before LinkedIn refresh access expires.";
  } else if (refreshUsable) {
    guidance = "Access renews automatically on publish.";
  } else if (accessState === "expiring_soon") {
    guidance = "Reconnect LinkedIn before access expires.";
  } else if (accessState === "fresh") {
    guidance =
      "LinkedIn did not issue refresh access; reconnect before expiry.";
  }

  return {
    tokenLifecycle: {
      connectionType,
      accessState,
      ...(accessExpiresAt !== undefined
        ? { accessTokenExpiresAt: new Date(accessExpiresAt).toISOString() }
        : {}),
      refreshState,
      ...(refreshExpiresAt !== undefined
        ? { refreshTokenExpiresAt: new Date(refreshExpiresAt).toISOString() }
        : {}),
      canAutoRefresh: refreshUsable,
      reconnectRequired,
      reconnectRecommended,
      guidance,
    },
  };
}

function credentialExpiryMs(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value !== "string") return undefined;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? undefined : parsed;
}

function tiktokCommentsCapabilityExtras(
  connection: PublicConnection,
  credentials: Record<string, unknown>,
): {
  capabilities?: {
    comments: boolean;
    reconnectRequired: boolean;
  };
} {
  if (connection.provider !== "tiktok_comments") return {};
  const parsed = parseTikTokCommentsConnectionCredentials(credentials);
  const comments = hasActiveTikTokCommentsGrant(parsed);
  return {
    capabilities: {
      comments,
      reconnectRequired: !comments,
    },
  };
}

function facebookEngagementCapabilityExtras(
  connection: PublicConnection,
  credentials: Record<string, unknown>,
): {
  capabilities?: {
    comments?: boolean;
    messages?: boolean;
    reconnectRequired: boolean;
  };
} {
  const lane =
    connection.provider === "facebook_comments"
      ? "comments"
      : connection.provider === "facebook_messages"
        ? "messages"
        : undefined;
  if (!lane) return {};
  const parsed = parseFacebookEngagementConnectionCredentials(credentials);
  const active = laneUsable(
    connection.provider,
    credentials,
    hasActiveFacebookEngagementGrant(parsed, lane),
  );
  return {
    capabilities: {
      ...(lane === "comments"
        ? { comments: active }
        : { messages: active }),
      reconnectRequired: !active,
    },
  };
}

function instagramMessagesCapabilityExtras(
  connection: PublicConnection,
  credentials: Record<string, unknown>,
): {
  capabilities?: {
    messages: boolean;
    pendingMessages: boolean;
    messagesReconnectRequired: boolean;
  };
} {
  if (connection.provider !== "instagram_messages") return {};
  const parsed = parseInstagramMessagesConnectionCredentials(credentials);
  const messages = laneUsable(
    connection.provider,
    credentials,
    hasActiveInstagramMessagesGrant(parsed),
  );
  return {
    capabilities: {
      messages,
      pendingMessages: hasPendingInstagramMessagesGrant(parsed),
      messagesReconnectRequired: Boolean(
        parsed?.messagesGrantState === "reconnect_required" ||
          (parsed?.messagesGrantState === "active" && !messages),
      ),
    },
  };
}

function instagramCapabilityExtras(
  connection: PublicConnection,
  credentials: Record<string, unknown>,
): {
  capabilities?: {
    comments: boolean;
    publish: boolean;
      pendingComments: boolean;
      reconnectRequired: boolean;
      publishReconnectRequired: boolean;
  };
} {
  if (
    connection.provider !== "instagram" &&
    connection.provider !== "instagram_comments"
  ) {
    return {};
  }
  const parsed = parseInstagramConnectionCredentials(credentials);
  const commentsTokenHealthy =
    connection.provider === "instagram_comments" &&
    laneUsable(
      connection.provider,
      credentials,
      hasActiveInstagramCommentsGrant(parsed),
    );
  const reconnectRequired = Boolean(
    connection.provider === "instagram_comments" &&
    (parsed?.commentsGrantState === "reconnect_required" ||
      (parsed?.commentsGrantState === "active" &&
        hasInstagramCommentsOAuthReceipt(parsed) &&
         !commentsTokenHealthy)),
  );
  const publishTokenHealthy =
    connection.provider === "instagram" &&
    laneUsable(connection.provider, credentials, hasInstagramPublishingGrant(parsed));
  const publishReconnectRequired = Boolean(
    connection.provider === "instagram" &&
    (parsed?.publishingGrantState === "reconnect_required" ||
      (parsed?.publishingGrantState === "active" &&
        hasInstagramPublishingOAuthReceipt(parsed) &&
        !publishTokenHealthy)),
  );
  return {
    capabilities: {
      comments: commentsTokenHealthy,
      publish: publishTokenHealthy,
       pendingComments:
         connection.provider === "instagram_comments" &&
         hasPendingInstagramCommentsGrant(parsed),
      reconnectRequired,
      publishReconnectRequired,
    },
  };
}

/**
 * For Meta connections, surface the safe Page list (id, name, default flag,
 * linked IG username) so the dashboard can render a per-Page publish selector.
 * Returns {} for non-Meta connections. Never includes Page access tokens.
 */
function metaPageExtras(
  connection: PublicConnection,
  credentials: Record<string, unknown>,
): {
  defaultPageId?: string | null;
  pages?: Array<{
    id: string;
    name: string;
    isDefault: boolean;
    hasInstagram: boolean;
    instagramUsername?: string;
  }>;
} {
  if (connection.provider !== "meta") return {};
  const meta = parseMetaConnectionCredentials(credentials);
  if (!meta) return {};
  const defaultPageId = meta.defaultPageId ?? null;
  return {
    defaultPageId,
    pages: meta.pages.map((page) => ({
      id: page.id,
      name: page.name,
      isDefault: defaultPageId !== null && page.id === defaultPageId,
      hasInstagram: Boolean(page.instagramBusinessAccount?.id),
      ...(page.instagramBusinessAccount?.username
        ? { instagramUsername: page.instagramBusinessAccount.username }
        : {}),
    })),
  };
}

function dashboardProfile(
  connection: PublicConnection,
  credentials: Record<string, unknown>,
): DashboardProfile {
  const base: DashboardProfile = {
    title: connection.handle,
    details: [],
  };

  switch (connection.provider) {
    case "meta":
      return metaProfile(base, credentials);
    case "instagram":
      return instagramProfile(base, credentials, "publishing");
    case "instagram_comments":
      return instagramProfile(base, credentials, "comments");
    case "facebook_comments":
      return facebookEngagementProfile(base, credentials, "comments");
    case "facebook_messages":
      return facebookEngagementProfile(base, credentials, "messages");
    case "pinterest":
      return pinterestProfile(base, credentials);
    case "discord":
      return discordProfile(base, credentials);
    case "threads":
      return threadsProfile(base, credentials);
    case "twitter":
    case "x":
      return xProfile(base, credentials);
    case "linkedin":
    case "linkedin-pages":
      return linkedinProfile(base, credentials);
    case "youtube":
      return youtubeProfile(base, credentials);
    case "tiktok":
      return tiktokProfile(base, credentials);
    case "tiktok_comments":
      return tiktokCommentsProfile(base, credentials);
    case "reddit":
      return redditProfile(base, credentials);
    case "bluesky":
      return blueskyProfile(base, credentials);
    default:
      return base;
  }
}

function facebookEngagementProfile(
  profile: DashboardProfile,
  credentials: Record<string, unknown>,
  lane: "comments" | "messages",
): DashboardProfile {
  const parsed = parseFacebookEngagementConnectionCredentials(credentials);
  if (!parsed) return profile;
  const pageNames = parsed.pages.map((page) => page.name);
  return {
    ...profile,
    title:
      parsed.userName ??
      (lane === "comments" ? "Facebook Comments" : "Facebook Messenger"),
    subtitle: `${pageNames.length} authorized Page${pageNames.length === 1 ? "" : "s"}`,
    accountId: parsed.userId,
    details: [
      {
        label: lane === "comments" ? "Comments Pages" : "Messenger Pages",
        value: pageNames.join(", "),
      },
      { label: "Grant", value: parsed.grantState },
    ],
  };
}

function instagramProfile(
  profile: DashboardProfile,
  credentials: Record<string, unknown>,
  capability: "publishing" | "comments",
): DashboardProfile {
  const username = stringField(credentials, "username");
  const userId =
    stringField(credentials, "instagramUserId") ??
    stringField(credentials, "userId");
  profile.title = username ? `@${username}` : profile.title;
  profile.username = username;
  profile.accountId = userId;
  profile.profileUrl = username
    ? `https://www.instagram.com/${username}/`
    : undefined;
  const parsed = parseInstagramConnectionCredentials(credentials);
  const comments =
    capability === "comments" && hasActiveInstagramCommentsGrant(parsed);
  const reconnectRequired = Boolean(
    capability === "comments" &&
    (parsed?.commentsGrantState === "reconnect_required" ||
      (parsed?.commentsGrantState === "active" &&
        hasInstagramCommentsOAuthReceipt(parsed) &&
         !comments)),
  );
  const publishing =
    capability === "publishing" && hasInstagramPublishingGrant(parsed);
  const publishingReconnectRequired = Boolean(
    capability === "publishing" &&
    (parsed?.publishingGrantState === "reconnect_required" ||
      (parsed?.publishingGrantState === "active" &&
        hasInstagramPublishingOAuthReceipt(parsed) &&
         !publishing)),
  );
  profile.details.push(
    ...compactDetails([
      detail(
        "Instagram",
        username ? `@${username}` : undefined,
        profile.profileUrl,
      ),
      detail("Profile ID", userId),
      ...(comments
        ? [detail("Comments", "Enabled")]
        : reconnectRequired
          ? [detail("Comments", "Reconnect required")]
          : capability === "comments" &&
              hasPendingInstagramCommentsGrant(parsed)
            ? [detail("Comments", "Activation pending")]
            : []),
      ...(comments
        ? [detail("Access", "Comments")]
        : publishing
          ? [detail("Access", "Publishing")]
          : []),
      ...(publishingReconnectRequired
        ? [detail("Publishing", "Reconnect required")]
        : []),
    ]),
  );
  return profile;
}

function metaProfile(
  profile: DashboardProfile,
  credentials: Record<string, unknown>,
): DashboardProfile {
  const pages = arrayField(credentials, "pages").filter(isRecord);
  const firstPage = pages[0];
  const userName = stringField(credentials, "userName");
  const userId = stringField(credentials, "userId");
  const pageName = firstPage ? stringField(firstPage, "name") : undefined;
  const pageId =
    (firstPage ? stringField(firstPage, "id") : undefined) ??
    stringField(credentials, "defaultPageId");
  const igUsername =
    stringField(credentials, "igUsername") ??
    pages
      .map(
        (page) =>
          recordField(page, "instagramBusinessAccount") ??
          recordField(page, "instagram_business_account"),
      )
      .map((instagram) =>
        instagram ? stringField(instagram, "username") : undefined,
      )
      .find(Boolean);
  const igAccountId = stringField(credentials, "igAccountId");

  profile.title = pageName ?? userName ?? profile.title;
  profile.subtitle = userName ? `Meta user ${userName}` : undefined;
  profile.accountId = pageId ?? userId;

  // Surface EVERY granted Page (and its linked IG account), not just the
  // first — a Meta grant can carry 1..N Pages, and the user needs to see
  // exactly which ones this connection (and therefore this API key) can
  // publish to. One "Facebook Page" chip per Page, its Instagram right after.
  if (pages.length > 1) {
    profile.details.push({
      label: "Pages",
      value: `${pages.length} connected`,
    });
  }
  let renderedAnyInstagram = false;
  for (const page of pages) {
    const eachPageId = stringField(page, "id");
    const eachPageName = stringField(page, "name");
    if (!eachPageName && !eachPageId) continue;
    profile.details.push({
      label: "Facebook Page",
      value: eachPageId
        ? `${eachPageName ?? eachPageId} (${eachPageId})`
        : (eachPageName as string),
      ...(eachPageId ? { url: `https://facebook.com/${eachPageId}` } : {}),
    });
    const instagram =
      recordField(page, "instagramBusinessAccount") ??
      recordField(page, "instagram_business_account");
    const pageIgUsername = instagram
      ? stringField(instagram, "username")
      : undefined;
    if (pageIgUsername) {
      renderedAnyInstagram = true;
      profile.details.push({
        label: "Instagram",
        value: `@${pageIgUsername}`,
        url: `https://instagram.com/${pageIgUsername}`,
      });
    }
  }
  if (!renderedAnyInstagram && igUsername) {
    profile.details.push({
      label: "Instagram",
      value: `@${igUsername}`,
      url: `https://instagram.com/${igUsername}`,
    });
  } else if (!renderedAnyInstagram && !igUsername && igAccountId) {
    profile.details.push({ label: "Instagram ID", value: igAccountId });
  }
  if (igUsername) {
    profile.username = igUsername;
  }
  if (userName && userName !== pageName) {
    profile.details.push({ label: "Authorized user", value: userName });
  }
  return profile;
}

function pinterestProfile(
  profile: DashboardProfile,
  _credentials: Record<string, unknown>,
): DashboardProfile {
  // Pinterest API-derived profile metadata is intentionally neither persisted
  // nor rendered. Board names are fetched only while the user is choosing a
  // publishing destination. Keep the locally generated opaque connection
  // label so multiple Pinterest grants remain distinguishable.
  return profile;
}

function discordProfile(
  profile: DashboardProfile,
  credentials: Record<string, unknown>,
): DashboardProfile {
  const webhook = recordField(credentials, "webhook");
  const user = recordField(credentials, "user");
  const channelName = webhook ? stringField(webhook, "name") : undefined;
  const channelId = webhook ? stringField(webhook, "channel_id") : undefined;
  const guildId = webhook ? stringField(webhook, "guild_id") : undefined;
  const username = user
    ? (stringField(user, "global_name") ?? stringField(user, "username"))
    : undefined;
  profile.title = channelName ?? profile.title;
  profile.username = username;
  profile.accountId = channelId;
  profile.details.push(
    ...compactDetails([
      detail("Channel", channelName),
      detail("Channel ID", channelId),
      detail("Server ID", guildId),
      detail("Authorized user", username),
    ]),
  );
  return profile;
}

function threadsProfile(
  profile: DashboardProfile,
  credentials: Record<string, unknown>,
): DashboardProfile {
  const user = recordField(credentials, "user");
  const username = user ? stringField(user, "username") : undefined;
  const name = user ? stringField(user, "name") : undefined;
  const id = user
    ? stringField(user, "id")
    : stringField(credentials, "userId");
  profile.title = username ? `@${username}` : (name ?? profile.title);
  profile.username = username;
  profile.accountId = id;
  profile.avatarUrl = user
    ? stringField(user, "threads_profile_picture_url")
    : undefined;
  profile.profileUrl = username
    ? `https://www.threads.net/@${username}`
    : undefined;
  profile.details.push(
    ...compactDetails([
      detail(
        "Threads",
        username ? `@${username}` : undefined,
        profile.profileUrl,
      ),
      detail("Name", name),
      detail("Profile ID", id),
    ]),
  );
  return profile;
}

function xProfile(
  profile: DashboardProfile,
  credentials: Record<string, unknown>,
): DashboardProfile {
  const user = recordField(credentials, "user");
  const username = user ? stringField(user, "username") : undefined;
  const name = user ? stringField(user, "name") : undefined;
  const id = user ? stringField(user, "id") : undefined;
  profile.title = username ? `@${username}` : (name ?? profile.title);
  profile.username = username;
  profile.accountId = id;
  profile.avatarUrl = user ? stringField(user, "profile_image_url") : undefined;
  profile.profileUrl = username ? `https://x.com/${username}` : undefined;
  profile.details.push(
    ...compactDetails([
      detail(
        "X profile",
        username ? `@${username}` : undefined,
        profile.profileUrl,
      ),
      detail("Name", name),
      detail("User ID", id),
    ]),
  );
  return profile;
}

function linkedinProfile(
  profile: DashboardProfile,
  credentials: Record<string, unknown>,
): DashboardProfile {
  const user = recordField(credentials, "user");
  const organization = recordField(credentials, "organization");
  const organizationName = organization
    ? stringField(organization, "name")
    : undefined;
  const organizationId =
    stringField(credentials, "organizationId") ??
    (organization ? stringField(organization, "id") : undefined);
  const memberName = user ? stringField(user, "name") : undefined;
  const memberId =
    stringField(credentials, "memberId") ??
    (user ? stringField(user, "sub") : undefined);
  profile.title = organizationName ?? memberName ?? profile.title;
  profile.accountId = organizationId ?? memberId;
  profile.details.push(
    ...compactDetails([
      detail("LinkedIn Page", organizationName),
      detail("Organization ID", organizationId),
      detail("Member", memberName),
      detail("Member ID", memberId),
    ]),
  );
  return profile;
}

function youtubeProfile(
  profile: DashboardProfile,
  credentials: Record<string, unknown>,
): DashboardProfile {
  const channel = recordField(credentials, "channel");
  const snippet = channel ? recordField(channel, "snippet") : undefined;
  const channelId =
    stringField(credentials, "channelId") ??
    (channel ? stringField(channel, "id") : undefined);
  const title = snippet ? stringField(snippet, "title") : undefined;
  const thumbnails = snippet ? recordField(snippet, "thumbnails") : undefined;
  const thumbnail =
    recordField(thumbnails, "default") ??
    recordField(thumbnails, "medium") ??
    recordField(thumbnails, "high");
  profile.title = title ?? profile.title;
  profile.accountId = channelId;
  profile.avatarUrl = thumbnail ? stringField(thumbnail, "url") : undefined;
  profile.profileUrl = channelId
    ? `https://www.youtube.com/channel/${channelId}`
    : undefined;
  profile.details.push(
    ...compactDetails([
      detail("YouTube channel", title, profile.profileUrl),
      detail("Channel ID", channelId),
    ]),
  );
  return profile;
}

function tiktokProfile(
  profile: DashboardProfile,
  credentials: Record<string, unknown>,
): DashboardProfile {
  const user = recordField(credentials, "user");
  const displayName = user ? stringField(user, "display_name") : undefined;
  const openId =
    stringField(credentials, "openId") ??
    (user ? stringField(user, "open_id") : undefined);
  profile.title = displayName ?? profile.title;
  profile.accountId = openId;
  profile.avatarUrl = user ? stringField(user, "avatar_url") : undefined;
  profile.details.push(
    ...compactDetails([
      detail("TikTok display", displayName),
      detail("Open ID", openId),
    ]),
  );
  return profile;
}

function tiktokCommentsProfile(
  profile: DashboardProfile,
  credentials: Record<string, unknown>,
): DashboardProfile {
  const parsed = parseTikTokCommentsConnectionCredentials(credentials);
  if (!parsed) return profile;
  profile.title = parsed.displayName ?? parsed.username ?? profile.title;
  profile.username = parsed.username;
  profile.accountId = parsed.businessId;
  profile.profileUrl = parsed.username
    ? `https://www.tiktok.com/@${encodeURIComponent(parsed.username)}`
    : undefined;
  profile.details.push(
    ...compactDetails([
      detail("TikTok Business Account", parsed.displayName, profile.profileUrl),
      detail("Username", parsed.username ? `@${parsed.username}` : undefined),
      detail("Business ID", parsed.businessId),
    ]),
  );
  return profile;
}

function redditProfile(
  profile: DashboardProfile,
  credentials: Record<string, unknown>,
): DashboardProfile {
  const user = recordField(credentials, "user");
  const username = user ? stringField(user, "name") : undefined;
  const id = user ? stringField(user, "id") : undefined;
  profile.title = username ?? profile.title;
  profile.username = username;
  profile.accountId = id;
  profile.avatarUrl = user ? stringField(user, "icon_img") : undefined;
  profile.profileUrl = username
    ? `https://www.reddit.com/user/${username}/`
    : undefined;
  profile.details.push(
    ...compactDetails([
      detail(
        "Reddit",
        username ? `u/${username}` : undefined,
        profile.profileUrl,
      ),
      detail("User ID", id),
    ]),
  );
  return profile;
}

function blueskyProfile(
  profile: DashboardProfile,
  credentials: Record<string, unknown>,
): DashboardProfile {
  const identifier = stringField(credentials, "identifier") ?? profile.title;
  profile.username = identifier;
  profile.profileUrl = identifier
    ? `https://bsky.app/profile/${identifier}`
    : undefined;
  profile.details.push(
    ...compactDetails([detail("Bluesky", identifier, profile.profileUrl)]),
  );
  return profile;
}

function detail(
  label: string,
  value?: string,
  url?: string,
): DashboardProfileDetail | undefined {
  const cleanValue = value?.trim();
  if (!cleanValue) return undefined;
  return { label, value: cleanValue, ...(url ? { url } : {}) };
}

function compactDetails(
  details: Array<DashboardProfileDetail | undefined>,
): DashboardProfileDetail[] {
  const seen = new Set<string>();
  const compact: DashboardProfileDetail[] = [];
  for (const item of details) {
    if (!item) continue;
    const key = `${item.label}:${item.value}`;
    if (seen.has(key)) continue;
    seen.add(key);
    compact.push(item);
  }
  return compact;
}

function recordField(
  value: Record<string, unknown> | undefined,
  field: string,
): Record<string, unknown> | undefined {
  const nested = value?.[field];
  return isRecord(nested) ? nested : undefined;
}

function arrayField(value: Record<string, unknown>, field: string): unknown[] {
  const nested = value[field];
  return Array.isArray(nested) ? nested : [];
}

function stringField(
  value: Record<string, unknown> | undefined,
  field: string,
): string | undefined {
  const nested = value?.[field];
  return typeof nested === "string" && nested.trim() ? nested : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
