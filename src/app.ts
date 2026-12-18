import { publicHeatmapConfig } from "./lib/public-heatmaps.js";
import type {OrdinaryTextCommentFeature} from './lib/ordinary-text-comment.js';
import {createOrdinaryTextCommentRouter} from './routes/ordinary-text-comment.js';
import type {OrdinaryOwnedV2Feature} from './lib/ordinary-owned-v2-feature.js';
import {createOrdinaryOwnedV2Router} from './routes/ordinary-owned-media-v2.js';
import {createOrdinaryOwnedMediaRouter} from './routes/ordinary-owned-media.js';
import type {OrdinaryOwnedFeature} from './lib/ordinary-owned-feature.js';
import type {FacebookOAuthEnrollment} from './lib/facebook-oauth-enrollment.js';
import {createMediaAssetsRouter} from "./routes/media-assets.js";
import type {MediaUploadFeature} from "./lib/media-upload-feature.js";
import { createBillingReadinessRouter } from './routes/billing-readiness.js';
import { createFeedbackRouter } from "./routes/feedback.js";
import {createMusaInbox,MUSA_INBOX_REQUESTS} from "./lib/musa-inbox.js";
import { createMusaManagedRouter, musaManagedCallbackValidator } from "./routes/musa-managed.js";
import { createSupabaseMusaManagedStore, type MusaManagedStore } from "./lib/musa-managed-store.js";
import { internalRequest, isInternalRequest } from "./lib/internal-request.js";
import { createOAuthHandoffRouter } from "./routes/oauth-handoff.js";
import express from "express";
import helmet from "helmet";
import { rateLimit } from "express-rate-limit";
import { existsSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { IncomingMessage } from "node:http";
import type { SocialPublisherAdapter } from "./adapters/types.js";
import { createDashboardRouter } from "./dashboard/index.js";
import { dashboardHtml } from "./dashboard/ui.js";
import type { ApiKeyStore } from "./lib/api-key-store.js";
import { createMemoryApiKeyStore } from "./lib/api-key-store.js";
import type { BillingClient } from "./lib/billing.js";
import type { BillingEventStore } from "./lib/billing-event-store.js";
import type { XUsageStore } from "./lib/x-usage-store.js";
import { createMemoryBillingEventStore } from "./lib/billing-event-store.js";
import type { OpenAiAdsConversions } from "./lib/openai-ads-conversions.js";
import type { CommercialMoneyStore } from "./lib/commercial-money.js";
import { createMemoryCommercialMoneyStore } from "./lib/commercial-money-store.js";
import type { ConnectionsStore } from "./lib/connections-store.js";
import { createMemoryConnectionsStore } from "./lib/connections-store.js";
import { createMemoryRuntimeStore } from "./lib/runtime-store.js";
import type { RuntimeStore } from "./lib/runtime-store.js";
import {
  createMemoryMcpOAuthGrantStore,
  createSupabaseMcpOAuthGrantStore,
  type McpOAuthGrantStore,
  type McpOAuthSource,
} from "./lib/mcp-oauth-grant-store.js";
import {
  createMemoryMcpPublishClaimStore,
  createSupabaseMcpPublishClaimStore,
  type McpPublishClaimStore,
} from "./lib/mcp-publish-claim-store.js";
import { createMusaWorkspaceClientRouter } from "./routes/musa-workspace-client.js";
import {
  createSupabaseMusaOAuthClients,
  type MusaOAuthClients,
} from "./lib/musa-oauth-clients.js";
import {
  createMusaConnectRouter,
  MUSA_REQUESTS,
} from "./routes/musa-connect.js";
import { createApiKeyAuth } from "./middleware/auth.js";
import {
  createRemoteMcpRouter,
  type McpAccessTokenVerifier,
  type McpClientSource,
} from "./mcp/remote.js";
import { createMcpAccessTokenVerifier } from "./mcp/oauth-token.js";
import { createMcpInternalGrantBroker } from "./mcp/internal-grant.js";
import { createMcpPreflightReceiptManager } from "./mcp/preflight-receipt.js";
import { createCallLogger } from "./middleware/call-logger.js";
import { errorHandler } from "./middleware/error.js";
import type { ProviderRegistry } from "./providers/types.js";
import {
  parseInstagramConnectionCredentials,
  reservesInstagramCommentsOwnership,
  subscribeInstagramAccountToComments,
  unsubscribeInstagramAccountFromWebhooks,
} from "./providers/instagram.js";
import {
  parseInstagramMessagesConnectionCredentials,
  reservesInstagramMessagesOwnership,
  subscribeInstagramAccountToMessages,
  unsubscribeInstagramMessagesFromWebhooks,
} from "./providers/instagram-messages.js";
import { createAccountsRouter } from "./routes/accounts.js";
import {
  createInternalBillingProvisionRouter,
  createProtectedBillingRouter,
  createPublicCheckoutRouter,
  createAnnualAvailabilityRouter,
  createPublicBillingWebhookRouter,
} from "./routes/billing.js";
import { createPublishingCapabilitiesRouter } from "./routes/publishing-capabilities.js";
import { createConnectionsRouter } from "./routes/connections.js";
import { createConnectionsHealthRouter } from "./routes/connections-health.js";
import { createCallsRouter } from "./routes/calls.js";
import { createHealthRouter } from "./routes/health.js";
import { createMemoryCallLogStore, type CallLogStore } from "./lib/call-log.js";
import { createProvidersRouter } from "./routes/providers.js";
import { resolveProviderReadiness } from "./providers/readiness.js";
import {
  createMetaOAuthCallbackRouter,
  createMetaOAuthStartRouter,
} from "./routes/meta-oauth.js";
import {
  createOAuthCallbackRouter,
  createOAuthStartRouter,
} from "./routes/oauth.js";
import { createPublishRouter } from "./routes/publish.js";
import { createPostEngagementRouter } from "./routes/post-engagement.js";
import { createPostMetricsRouter } from "./routes/post-metrics.js";
import { createPublishJobsRouter } from "./routes/jobs.js";
import {
  createMemoryOAuthTransactionStore,
  createSupabaseOAuthTransactionStore,
  type OAuthTransactionStore,
} from "./lib/oauth-transaction-store.js";
import { createSupabaseIdempotencyStore } from "./lib/supabase-idempotency-store.js";
import { createLegalRouter } from "./routes/legal.js";
import { createLifecycleRouter, UNSUBSCRIBE_PATH } from "./routes/lifecycle.js";
import type { LifecycleEmailStore } from "./lib/lifecycle-email-store.js";
import {
  createMarketingRouter,
  type MarketingRouterOptions,
} from "./routes/marketing.js";
import { createEventsRouter } from "./routes/events.js";
import {
  HEADLINE_COOKIE,
  isHeadlineVariant,
  renderHeadlineVariant,
} from "./lib/headline-experiment.js";
import { createSocialWebhookRouter } from "./routes/social-webhooks.js";
import { createInboxRouter } from "./routes/inbox.js";
import {
  createFacebookEngagementTargetResolver,
  createInstagramMessagesTargetResolver,
  createInstagramEngagementTargetResolver,
  createMetaEngagementTargetResolver,
} from "./lib/engagement-store.js";
import {
  createMemoryInstagramCommentModerationStore,
  type InstagramCommentModerationStore,
} from "./lib/instagram-comment-moderation-store.js";
import {
  createMemoryInstagramMessagesOperationStore,
  type InstagramMessagesOperationStore,
} from "./lib/instagram-messages-operation-store.js";
import {
  createMemoryInstagramMessagesSendStore,
  type InstagramMessagesSendStore,
} from "./lib/instagram-messages-send-store.js";
import { createMetaDataDeletionRouter } from "./routes/meta-data-deletion.js";
import { createInboundEmailRouter } from "./routes/inbound-email.js";
import { createAdminRouter } from "./routes/admin.js";
import { createOutboundWebhooksRouter } from "./routes/outbound-webhooks.js";
import { createMcpOAuthConsentRouter } from "./routes/mcp-oauth-consent.js";
import { createMusaInventoryApprovalStore, musaAccountInventory } from "./lib/musa-account-inventory.js";
import { createMusaAccountInventoryRouter } from "./routes/musa-account-inventory.js";
import {
  createMemoryOutboundWebhookStore,
  createWebhookEmitter,
  type OutboundWebhookStore,
} from "./lib/outbound-webhooks.js";

export type CreateAppOptions = {
  publishQuota?: import("./lib/publish-quota.js").PublishQuota;
  firstCommentRuntime?: import("./lib/facebook-first-comment-runtime.js").FirstCommentRuntimeFeature;
  mediaUploadFeature?: MediaUploadFeature;
  ordinaryOwnedMedia?: OrdinaryOwnedFeature;
  ordinaryOwnedMediaV2?: OrdinaryOwnedV2Feature;
  ordinaryTextComments?: OrdinaryTextCommentFeature;
  strictPublishAcceptance?: import("./lib/strict-publish-acceptance.js").StrictPublishAcceptance;
  strictPublishLinkedInWorkspaces?: import("./lib/strict-linkedin-release.js").StrictLinkedInWorkspaceRelease;
  strictPublishEnabled?: boolean;
  apiKeys: string[];
  adapter: SocialPublisherAdapter;
  apiKeyStore?: ApiKeyStore;
  runtimeStore?: RuntimeStore;
  connectionsStore?: ConnectionsStore;
  providerRegistry?: ProviderRegistry;
  providerReadinessOverrides?: import("./providers/readiness.js").ProviderReadinessOverrides;
  providerReadinessNotes?: import("./providers/readiness.js").ProviderReadinessNoteOverrides;
  metaOAuth?: {
    appId?: string;
    appSecret?: string;
    redirectUri?: string;
    graphApiVersion?: string;
    stateSecret?: string;
    fetchImpl?: typeof fetch;
  };
  metaWebhookVerifyToken?: string;
  /** Facebook Comments app runtime; isolated from Facebook publishing. */
  facebookCommentsOAuth?: {
    appId?: string;
    appSecret?: string;
    graphApiVersion?: string;
    fetchImpl?: typeof fetch;
  };
  facebookCommentsWebhookVerifyToken?: string;
  /** Facebook Messenger app runtime; isolated from publishing and comments. */
  facebookMessagesOAuth?: {
    appId?: string;
    appSecret?: string;
    graphApiVersion?: string;
    fetchImpl?: typeof fetch;
  };
  facebookMessagesWebhookVerifyToken?: string;
  /** Standalone Instagram publishing app runtime. It has no webhook fields. */
  instagramOAuth?: {
    appSecret?: string;
    apiVersion?: string;
    fetchImpl?: typeof fetch;
  };
  /** Separate Instagram Comments app runtime; never falls back to publishing. */
  instagramCommentsOAuth?: {
    appSecret?: string;
    apiVersion?: string;
    fetchImpl?: typeof fetch;
  };
  instagramCommentsWebhookVerifyToken?: string;
  /** Separate Instagram Messages app runtime; never falls back to another app. */
  instagramMessagesOAuth?: {
    appSecret?: string;
    apiVersion?: string;
    fetchImpl?: typeof fetch;
  };
  instagramMessagesWebhookVerifyToken?: string;
  /** TikTok API for Business comments app; isolated from Content Posting. */
  tiktokCommentsOAuth?: {
    clientId?: string;
    clientSecret?: string;
    apiVersion?: string;
    fetchImpl?: typeof fetch;
  };
  /** Provider-scoped app secrets accepted by the shared data-deletion callback. */
  metaDataDeletionSecrets?: {
    instagram?: string;
    threads?: string;
  };
  billingClient?: BillingClient;
  billingEventStore?: BillingEventStore;
  commercialMoneyStore?: CommercialMoneyStore;
  xUsageStore?: XUsageStore;
  openAiAdsConversions?: OpenAiAdsConversions;
  billingInternalToken?: string;
  mailer?: import("./lib/mailer.js").Mailer;
  dashboardUrl?: string;
  anthropic?: import("./lib/anthropic.js").AnthropicClient;
  analytics?: import("./lib/analytics.js").Analytics;
  errorLogger?: import("./lib/error-log.js").ErrorLogger;
  inboundEmailSharedSecret?: string;
  adminToken?: string;
  adminOwnerUserIds?: ReadonlySet<string>;
  adminQaFeedbackIds?: ReadonlySet<string>;
  oauthStateSecret?: string;
  /** Public signed image relay that TikTok photo posts pull from. */
  tiktokPhotoRelayRouter?: import("express").Router;
  oauthTransactionStore?: OAuthTransactionStore;
  facebookOAuthEnrollment?: FacebookOAuthEnrollment;
  /** Inject a verified browser-session resolver for isolated tests. */
  oauthResolveUserId?: (token: string) => Promise<string | undefined>;
  /** Exact OAuth client-id overrides for Claude/OpenAI source attribution. */
  musaPublicKey?: string;
  musaManagedEnabled?: boolean;
  musaInboxEnabled?: boolean;
  musaManagedStore?: MusaManagedStore;
  musaOAuthClients?: MusaOAuthClients;
  mcpClientSourceMap?: Readonly<Record<string, McpClientSource>>;
  /** Inject remote OAuth/API fetches for isolated MCP transport tests. */
  mcpFetchImpl?: typeof fetch;
  /** Inject durable grants or a strict token verifier in isolated tests. */
  mcpOAuthGrantStore?: McpOAuthGrantStore;
  /** Inject durable, atomic one-dispatch claims for hosted connector publishes. */
  mcpPublishClaimStore?: McpPublishClaimStore;
  mcpTokenVerifier?: McpAccessTokenVerifier;
  /** Exact, temporary token issued by the OpenAI plugin submission portal. */
  openAiAppsChallengeToken?: string;
  publicConfig?: {
    supabaseUrl?: string;
    supabaseAnonKey?: string;
  };
  supabaseServiceRoleKey?: string;
  outboundWebhookStore?: OutboundWebhookStore;
  marketing?: MarketingRouterOptions;
  /** Opt-out and send ledger for lifecycle email (trial reminder). */
  lifecycleEmailStore?: LifecycleEmailStore;
  /** LIFECYCLE_EMAIL_SECRET, which signs unsubscribe links. */
  lifecycleEmailSecret?: string;
  enableRateLimiting?: boolean;
  /** Engagement inbox (slice 1). Omit to keep /v1/webhooks/social ACK-only and disable GET/POST /v1/inbox. */
  engagementStore?: import("./lib/engagement-store.js").EngagementStore;
  /** Durable claims/receipts for native Instagram Comments moderation. */
  instagramCommentModerationStore?: InstagramCommentModerationStore;
  /** Cross-worker activation/deletion fence for standalone Messages. */
  instagramMessagesOperationStore?: InstagramMessagesOperationStore;
  /** Durable, fingerprint-only outbound Messages send ledger. */
  instagramMessagesSendStore?: InstagramMessagesSendStore;
};

const DASHBOARD_SESSION_COOKIE = "pf_sb_token";

const LEGACY_PUBLIC_HTML_REDIRECTS = new Map([
  ["/index.html", "/"],
  ["/agents.html", "/agents"],
  ["/compare.html", "/compare"],
  ["/changelog.html", "/changelog"],
  ["/faq.html", "/faq"],
  ["/privacy.html", "/privacy"],
  ["/security.html", "/security"],
  ["/social-publishing-api.html", "/social-publishing-api"],
  ["/signup.html", "/signup"],
  ["/start.html", "/dashboard/setup"],
  ["/publishing.html", "/dashboard/setup"],
  ["/setup.html", "/dashboard/setup"],
  ["/status.html", "/status"],
  ["/terms.html", "/terms"],
]);

export function createApp(options: CreateAppOptions) {
  const app = express();
  app.disable("x-powered-by");
  app.use((req, res, next) => {
    const forwardedHost = req.get("x-forwarded-host") ?? req.get("host") ?? "";
    const hostname = forwardedHost
      .split(",")[0]
      .trim()
      .replace(/:\d+$/, "")
      .toLowerCase();
    const canonicalPath = LEGACY_PUBLIC_HTML_REDIRECTS.get(req.path);

    if (hostname !== "www.socialfanout.com" && !canonicalPath) {
      next();
      return;
    }

    const queryStart = req.originalUrl.indexOf("?");
    const search = queryStart >= 0 ? req.originalUrl.slice(queryStart) : "";
    const destinationPath = `${canonicalPath ?? req.path}${search}`;
    const destination =
      hostname === "www.socialfanout.com"
        ? `https://socialfanout.com${destinationPath}`
        : destinationPath;
    res.redirect(308, destination);
  });
  app.use(
    helmet({
      // The app serves first-party HTML with inline scripts (dashboard gate,
      // signup, landing), so a strict CSP would break it; keep the rest of the
      // hardening headers. Disable cross-origin resource policy so social
      // crawlers can still fetch /og-image.png.
      contentSecurityPolicy: false,
      crossOriginResourcePolicy: false,
      crossOriginEmbedderPolicy: false,
      // OAuth popups must keep window.opener across the cross-origin provider
      // hop so they can notify the dashboard and close themselves; helmet's
      // default COOP "same-origin" severs it.
      crossOriginOpenerPolicy: { policy: "same-origin-allow-popups" },
    }),
  );
  const apiKeyStore = options.apiKeyStore ?? createMemoryApiKeyStore({publishQuotaGuarded: options.publishQuota?.enabled === true});
  const mcpOAuthGrantStore =
    options.mcpOAuthGrantStore ??
    (options.publicConfig?.supabaseUrl && options.supabaseServiceRoleKey
      ? createSupabaseMcpOAuthGrantStore({
          url: options.publicConfig.supabaseUrl,
          serviceRoleKey: options.supabaseServiceRoleKey,
        })
      : createMemoryMcpOAuthGrantStore({
          isOwnedApiKeyActive: async (userId, apiKeyId) =>
            Boolean(
              (await apiKeyStore.getOwnedRecord(userId, apiKeyId))
                ?.keyFingerprint,
            ),
        }));
  const mcpPublishClaimStore =
    options.mcpPublishClaimStore ??
    (options.publicConfig?.supabaseUrl && options.supabaseServiceRoleKey
      ? createSupabaseMcpPublishClaimStore({
          url: options.publicConfig.supabaseUrl,
          serviceRoleKey: options.supabaseServiceRoleKey,
        })
      : createMemoryMcpPublishClaimStore());
  const runtimeStore = options.runtimeStore ?? createMemoryRuntimeStore();
  const billingEventStore =
    options.billingEventStore ?? createMemoryBillingEventStore();
  const commercialMoneyStore =
    options.commercialMoneyStore ?? createMemoryCommercialMoneyStore();
  const callLogStore = createMemoryCallLogStore();
  const connectionsStore =
    options.connectionsStore ?? createMemoryConnectionsStore();
  /**
   * Each API key is independent, but Meta subscribes an app to an account once
   * for all of them. Returns the credentials of another connection in the lane
   * that still holds the account, so disconnecting one key never cuts off the
   * others' webhooks. Unknown (no provider scan) finds none, keeping the old
   * unsubscribe.
   */
  const otherInstagramAccountHolder = async (
    provider: "instagram_comments" | "instagram_messages",
    connectionId: string,
    holdsAccount: (credentials: Record<string, unknown>) => boolean,
  ): Promise<Record<string, unknown> | undefined> => {
    if (!connectionsStore.listByProvider) return undefined;
    const rows = await connectionsStore.listByProvider(provider);
    return rows.find((row) => row.id !== connectionId && holdsAccount(row.credentials))
      ?.credentials;
  };
  const outboundWebhookStore =
    options.outboundWebhookStore ?? createMemoryOutboundWebhookStore();
  const instagramCommentModerationStore =
    options.instagramCommentModerationStore ??
    createMemoryInstagramCommentModerationStore();
  const instagramMessagesOperationStore =
    options.instagramMessagesOperationStore ??
    createMemoryInstagramMessagesOperationStore({ connectionsStore });
  const instagramMessagesSendStore =
    options.instagramMessagesSendStore ??
    (options.engagementStore
      ? createMemoryInstagramMessagesSendStore({
          engagementStore: options.engagementStore,
          connectionsStore,
          operationStore: instagramMessagesOperationStore,
        })
      : undefined);
  const emitWebhook = createWebhookEmitter(outboundWebhookStore);
  // Durable idempotency for POST /v1/publish when Supabase is configured; the
  // publish router falls back to its in-memory store otherwise (dev/test).
  const publishIdempotencyStore =
    options.publicConfig?.supabaseUrl && options.supabaseServiceRoleKey
      ? createSupabaseIdempotencyStore({
          url: options.publicConfig.supabaseUrl,
          serviceRoleKey: options.supabaseServiceRoleKey,
        })
      : undefined;
  if (
    process.env.NODE_ENV === "production" &&
    options.providerRegistry &&
    !options.oauthTransactionStore &&
    !(options.publicConfig?.supabaseUrl && options.supabaseServiceRoleKey)
  ) {
    throw new Error("Production OAuth requires durable transaction storage.");
  }
  const oauthTransactionStore =
    options.oauthTransactionStore ??
    (options.publicConfig?.supabaseUrl && options.supabaseServiceRoleKey
      ? createSupabaseOAuthTransactionStore({
          url: options.publicConfig.supabaseUrl,
          serviceRoleKey: options.supabaseServiceRoleKey,
        })
      : createMemoryOAuthTransactionStore({
          isOwnerActive: async (transaction) => {
            const key = await apiKeyStore.getOwnedRecord(
              transaction.ownerUserId,
              transaction.apiKeyRecordId,
            );
            return key?.keyFingerprint === transaction.apiKeyFingerprint;
          },
        }));
  const explicitOAuthStateSecret =
    options.oauthStateSecret ?? options.metaOAuth?.stateSecret;
  const oauthStateSecret =
    explicitOAuthStateSecret ?? "social-publisher-api-dev-oauth-state-secret";
  const oauthPublicOrigin = new URL(options.dashboardUrl ?? "http://localhost")
    .origin;
  if (
    process.env.NODE_ENV === "production" &&
    options.providerRegistry &&
    !oauthPublicOrigin.startsWith("https://")
  )
    throw new Error(
      "Production OAuth requires a configured HTTPS dashboard URL.",
    );
  const validateMusaCallback = musaManagedCallbackValidator(options.musaPublicKey, options.mcpFetchImpl);
  const metaOAuthOptions = {
    validateMusaTransaction: validateMusaCallback,
    publicOrigin: oauthPublicOrigin,
    transactions: oauthTransactionStore,
    ...(options.metaOAuth ?? {}),
    ...(explicitOAuthStateSecret
      ? { stateSecret: explicitOAuthStateSecret }
      : {}),
  };
  const supabaseAuthUserUrl =
    options.publicConfig?.supabaseUrl && options.supabaseServiceRoleKey
      ? `${options.publicConfig.supabaseUrl.replace(/\/$/, "")}/auth/v1/user`
      : undefined;
  const resolveSupabaseUserId = supabaseAuthUserUrl
    ? async (bearerToken: string): Promise<string | undefined> => {
        if (!bearerToken.startsWith("eyJ")) return undefined;
        // Browser dashboard sessions and third-party OAuth grants are
        // intentionally separate. An MCP token must never expand into the
        // dashboard's all-owned-keys view.
        if (jwtPayloadHasOAuthClient(bearerToken)) return undefined;
        try {
          const response = await fetch(supabaseAuthUserUrl, {
            headers: {
              apikey: options.supabaseServiceRoleKey!,
              Authorization: `Bearer ${bearerToken}`,
            },
          });
          if (!response.ok) return undefined;
          const body = (await response.json()) as { id?: string } | null;
          return typeof body?.id === "string" ? body.id : undefined;
        } catch {
          return undefined;
        }
      }
    : undefined;
  const mcpTokenVerifier =
    options.mcpTokenVerifier ??
    (options.publicConfig?.supabaseUrl
      ? createMcpAccessTokenVerifier({
          supabaseUrl: options.publicConfig.supabaseUrl,
          publicOrigin: oauthPublicOrigin,
          grantStore: mcpOAuthGrantStore,
          apiKeyStore,
          clientSourceMap: options.mcpClientSourceMap,
        })
      : undefined);
  if (
    process.env.NODE_ENV === "production" &&
    mcpTokenVerifier &&
    !options.mcpPublishClaimStore &&
    !(options.publicConfig?.supabaseUrl && options.supabaseServiceRoleKey)
  ) {
    throw new Error(
      "Production remote MCP publishing requires durable atomic claim storage.",
    );
  }
  const musaOAuthClients =
    options.musaOAuthClients ??
    (options.publicConfig?.supabaseUrl && options.supabaseServiceRoleKey
      ? createSupabaseMusaOAuthClients({
          url: options.publicConfig.supabaseUrl,
          serviceRoleKey: options.supabaseServiceRoleKey,
        })
      : undefined);
  const mcpInternalGrantBroker = createMcpInternalGrantBroker();
  const musaInventoryApprovals = options.publicConfig?.supabaseUrl && options.supabaseServiceRoleKey
    ? createMusaInventoryApprovalStore({ url: options.publicConfig.supabaseUrl, serviceRoleKey: options.supabaseServiceRoleKey,
      ...(options.mcpFetchImpl ? { fetchImpl: options.mcpFetchImpl } : {}) }) : undefined;
  const mcpPreflightReceipts = createMcpPreflightReceiptManager({
    // Derive a domain-specific root so OAuth state signatures and connector
    // preflight receipts never share interchangeable key material.
    secret: createHash("sha256")
      .update(oauthStateSecret)
      .update("\0socialfanout:mcp-preflight-root:v1")
      .digest("hex"),
  });
  const auth = createApiKeyAuth({
    staticApiKeys: options.apiKeys,
    apiKeyStore,
    ...(resolveSupabaseUserId ? { resolveUserId: resolveSupabaseUserId } : {}),
    ...(mcpTokenVerifier
      ? {
          resolveMcpGrant: async (bearerToken: string, apiKeyId: string) => {
            return mcpInternalGrantBroker.resolve(bearerToken, apiKeyId);
          },
          mcpAllowedRequests: [
            ...MUSA_REQUESTS,
            ...((options.musaInboxEnabled ?? process.env.MUSA_INBOX_ENABLED === "true") ? MUSA_INBOX_REQUESTS : []),
            { method: "POST", path: /^\/v1\/connections$/ },
            { method: "DELETE", path: /^\/v1\/connections\/[A-Za-z0-9_-]{1,120}$/ },
            { method: "GET", path: /^\/v1\/providers$/ },
            { method: "GET", path: /^\/v1\/connections$/ },
            { method: "GET", path: /^\/v1\/publishing\/capabilities$/ },
            { method: "GET", path: /^\/v1\/publish\/first-comment-capability$/ },
            { method: "GET", path: /^\/v1\/publish\/strict-comment\/capabilities$/ },
            { method: "GET", path: /^\/v1\/publish\/strict-comment\/requests\/by-key$/ },
            { method: "POST", path: /^\/v1\/publish\/strict-comment$/ },
            { method: "GET", path: /^\/v1\/owned-media\/(config|command-status)$/ },
            { method: "GET", path: /^\/v1\/owned-media\/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i },
            { method: "GET", path: /^\/v1\/publish\/first-comment-request-status$/ },
            { method: "GET", path: /^\/v1\/publish\/first-comment-status\/[A-Za-z0-9_-]{1,160}$/ },
            { method: "GET", path: /^\/dashboard\/api\/posts$/ },
            { method: "GET", path: /^\/v1\/jobs\/[^/]+$/ },
            { method: "DELETE", path: /^\/v1\/jobs\/[^/]+$/ },
            {
              method: "GET",
              path: /^\/v1\/connections\/[^/]+\/start$/,
            },
            { method: "POST", path: /^\/v1\/publish$/ },
          ],
        }
      : {}),
    // OAuth start/callback are public — no API key needed to initiate a connection
    optionalPaths: [
      /^\/v1\/connections\/[^/]+\/start/,
      /^\/v1\/connections\/[^/]+\/callback/,
      /^\/v1\/oauth\/callback$/,
      /^\/v1\/webhooks\/social$/,
      /^\/v1\/webhooks\/instagram-comments$/,
      /^\/v1\/webhooks\/instagram-messages$/,
      /^\/v1\/billing\/checkout$/,
      /^\/v1\/billing\/provision$/,
      /^\/dashboard\/api\/api-keys(?:\/|$)/,
      /^\/dashboard\/api\/connections(?:\/|$)/,
      /^\/privacy$/,
      /^\/terms$/,
      /^\/public\//,
      /^\/signup$/,
      /^\/start$/,
      /^\/$$/,
    ],
  });
  const generalJsonParser = express.json({
      verify(
        request: IncomingMessage & { rawBody?: Buffer },
        _response,
        buffer,
      ) {
        const requestUrl = request.url ?? "";
        if (
          requestUrl === "/v1/billing/webhook" ||
          requestUrl.startsWith("/v1/webhooks/social") ||
          requestUrl.startsWith("/v1/webhooks/facebook-comments") ||
          requestUrl.startsWith("/v1/webhooks/facebook-messages") ||
          requestUrl.startsWith("/v1/webhooks/instagram-comments") ||
          requestUrl.startsWith("/v1/webhooks/instagram-messages")
        ) {
          request.rawBody = Buffer.from(buffer);
        }
      },
    });
  // Owner login parses its small body only after origin/rate checks and headers.
  app.use((request, response, next) => {
    if (/^\/admin(?:\/|$)/i.test(request.path)) { next(); return; }
    generalJsonParser(request, response, next);
  });
  if (options.enableRateLimiting) {
    // OAuth consent and /mcp return before the general API limiter below, so
    // protect their browser-session and JWT verification work explicitly.
    app.set("trust proxy", 1);
    app.use(
      ["/mcp", "/oauth/consent", "/oauth/grants", "/integrations/musa/client", "/integrations/musa/accounts", "/integrations/musa/bridge", "/integrations/musa/authorize"],
      rateLimit({
        windowMs: 60_000,
        limit: 60,
        standardHeaders: true,
        legacyHeaders: false,
        message: {
          ok: false,
          error: {
            code: "rate_limited",
            message: "Too many connector requests. Retry shortly.",
          },
        },
      }),
    );
  }
  app.get("/.well-known/openai-apps-challenge", (_request, response) => {
    if (!options.openAiAppsChallengeToken) {
      response.status(404).end();
      return;
    }
    response.setHeader("Content-Type", "text/plain; charset=utf-8");
    response.setHeader("Cache-Control", "no-store");
    response.send(options.openAiAppsChallengeToken);
  });
  if (
    options.publicConfig?.supabaseUrl &&
    options.publicConfig.supabaseAnonKey &&
    resolveSupabaseUserId
  ) {
    app.use(
      createMcpOAuthConsentRouter({
        supabaseUrl: options.publicConfig.supabaseUrl,
        supabaseAnonKey: options.publicConfig.supabaseAnonKey,
        apiKeyStore,
        grantStore: mcpOAuthGrantStore,
        resolveBrowserUserId: resolveSupabaseUserId,
        resolveMusaTenant: (clientId) =>
          musaOAuthClients?.tenantForClient(clientId) ??
          Promise.resolve(undefined),
        resolveClientSource: (clientId) =>
          mcpOAuthSource(options.mcpClientSourceMap?.[clientId]),
        resolveClientSurface: (clientId) =>
          options.mcpClientSourceMap?.[clientId] ?? "unknown",
        ...(options.analytics ? { analytics: options.analytics } : {}),
        ...(options.mcpFetchImpl ? { fetchImpl: options.mcpFetchImpl } : {}),
      }),
    );
  }
  app.use(
    createMusaWorkspaceClientRouter({
      store: musaOAuthClients,
      musaPublicKey: options.musaPublicKey,
      supabaseUrl: options.publicConfig?.supabaseUrl,
      serviceRoleKey: options.supabaseServiceRoleKey,
      ...(options.mcpFetchImpl ? { fetchImpl: options.mcpFetchImpl } : {}),
    }),
  );
  app.use(createMusaManagedRouter({
    inboxEnabled:options.musaInboxEnabled ?? process.env.MUSA_INBOX_ENABLED === "true",
    inbox:options.engagementStore ? createMusaInbox({enabled:options.musaInboxEnabled ?? process.env.MUSA_INBOX_ENABLED === "true",events:options.engagementStore,connections:connectionsStore,registry:options.providerRegistry}) : undefined,
    enabled: options.musaManagedEnabled ?? process.env.MUSA_MANAGED_SOCIAL_ENABLED === "true",
    publicKey: options.musaPublicKey,
    store: options.musaManagedStore ?? (options.publicConfig?.supabaseUrl && options.supabaseServiceRoleKey
      ? createSupabaseMusaManagedStore({url: options.publicConfig.supabaseUrl,serviceRoleKey:options.supabaseServiceRoleKey}) : undefined),
    keys:apiKeyStore, connections:connectionsStore, transactions:oauthTransactionStore,
    registry:options.providerRegistry, broker:mcpInternalGrantBroker,
    resolveLegacy:async (b,t) => {
      if(await musaOAuthClients?.tenantForClient(b.clientId)!==t) return false;
      const grant=await mcpOAuthGrantStore.getActive(b.subject,b.clientId);
      return grant?.apiKeyId===b.keyId;
    },
    legacyInventory:async b=>{
      const grant=await mcpOAuthGrantStore.getActive(b.subject,b.clientId);
      if(!grant||grant.apiKeyId!==b.keyId)throw new Error("Authorization changed");
      const all=musaInventoryApprovals?await musaInventoryApprovals.allowed(b.subject,b.clientId,grant.id,grant.approvalAttemptId):false;
      return musaAccountInventory(b.subject,b.keyId,apiKeyStore,connectionsStore,all);
    },
    dispatch:(path,init,tenantId)=>internalRequest(app,path,init,tenantId),
    ...(options.mcpFetchImpl?{fetchImpl:options.mcpFetchImpl}:{}),
  }));
  if (resolveSupabaseUserId) app.use(createMusaAccountInventoryRouter({
    resolveBrowserUserId: resolveSupabaseUserId,
    resolveClientTenant: (id) => musaOAuthClients?.tenantForClient(id) ?? Promise.resolve(undefined),
    grants: mcpOAuthGrantStore, approvals: musaInventoryApprovals, keys: apiKeyStore,
    connections: connectionsStore, publicOrigin: oauthPublicOrigin,
  }));
  app.use(
    createMusaConnectRouter({
      providerRegistry: options.providerRegistry,
      readinessOverrides: options.providerReadinessOverrides,
      readinessNotes: options.providerReadinessNotes,
      resolveClientTenant: (clientId) =>
        musaOAuthClients?.tenantForClient(clientId) ??
        Promise.resolve(undefined),
      verifier: mcpTokenVerifier,
      broker: mcpInternalGrantBroker,
      publicOrigin: oauthPublicOrigin,
      accountInventory: async (principal) => {
        const grant = await mcpOAuthGrantStore.getActive(principal.userId,principal.clientId);
        if (!grant || grant.apiKeyId !== principal.apiKeyId) throw new Error("Grant changed");
        const all = musaInventoryApprovals
          ? await musaInventoryApprovals.allowed(principal.userId,principal.clientId,grant.id,grant.approvalAttemptId) : false;
        const connections = await musaAccountInventory(principal.userId,principal.apiKeyId,apiKeyStore,connectionsStore,all);
        const fresh = await mcpOAuthGrantStore.getActive(principal.userId,principal.clientId);
        if (fresh?.id !== grant.id || fresh?.approvalAttemptId !== grant.approvalAttemptId) throw new Error("Grant changed");
        return { ok: true, approvalRequired: !all, connections };
      },
      ...(options.mcpFetchImpl ? { fetchImpl: options.mcpFetchImpl } : {}),
    }),
  );
  app.use(
    createRemoteMcpRouter({
      publicOrigin: oauthPublicOrigin,
      supabaseUrl: options.publicConfig?.supabaseUrl,
      ...(options.analytics ? { analytics: options.analytics } : {}),
      ...(mcpTokenVerifier
        ? {
            tokenVerifier: {
              verifyAccessToken: async (token: string) => {
                const principal =
                  await mcpTokenVerifier.verifyAccessToken(token);
                if (await musaOAuthClients?.tenantForClient(principal.clientId))
                  throw new Error(
                    "Musa uses the dedicated native workspace bridge",
                  );
                return principal;
              },
            },
          }
        : {}),
      internalGrantBroker: mcpInternalGrantBroker,
      preflightReceipts: mcpPreflightReceipts,
      publishClaimStore: mcpPublishClaimStore,
      ...(options.mcpFetchImpl ? { fetchImpl: options.mcpFetchImpl } : {}),
    }),
  );
  app.use(
    createHealthRouter({
      readinessChecks: [
        ...(options.providerRegistry
          ? [
              {
                name: "oauthTransactionStore",
                check: () => oauthTransactionStore.checkReadiness(),
              },
            ]
          : []),
        {
          name: "apiKeyStore",
          check: async () => {
            await apiKeyStore.verify("__healthcheck__");
          },
        },
        ...(options.mcpOAuthGrantStore ||
        (options.publicConfig?.supabaseUrl && options.supabaseServiceRoleKey)
          ? [
              {
                name: "mcpOAuthGrantStore",
                check: () => mcpOAuthGrantStore.checkReadiness(),
              },
            ]
          : []),
        {
          name: "mcpPublishClaimStore",
          check: () => mcpPublishClaimStore.checkReadiness(),
        },
        {
          name: "runtimeStore",
          check: async () => {
            await runtimeStore.listJobs(1);
          },
        },
        {
          name: "connectionsStore",
          check: async () => {
            await connectionsStore.list("__healthcheck__");
          },
        },
        ...(options.engagementStore
          ? [
              {
                name: "engagementStore",
                check: async () => {
                  await options.engagementStore!.checkReadiness();
                },
              },
            ]
          : []),
        ...(options.xUsageStore
          ? [
              {
                name: "xUsageStore",
                check: async () => {
                  await options.xUsageStore!.checkReadiness();
                },
              },
            ]
          : []),
        ...(options.instagramMessagesOAuth?.appSecret
          ? [
              {
                name: "instagramMessagesOperationStore",
                check: async () => {
                  await instagramMessagesOperationStore.checkReadiness();
                },
              },
            ]
          : []),
        ...(options.instagramMessagesOAuth?.appSecret &&
        instagramMessagesSendStore
          ? [
              {
                name: "instagramMessagesSendStore",
                check: async () => {
                  await instagramMessagesSendStore.checkReadiness();
                },
              },
            ]
          : []),
        ...(options.engagementStore
          ? [
              {
                name: "instagramCommentModerationStore",
                check: async () => {
                  await instagramCommentModerationStore.checkReadiness();
                },
              },
            ]
          : []),
      ],
    }),
  );

  if (options.enableRateLimiting) {
    // Trust the first proxy hop (Railway/Fly) so req.ip reflects the client.
    app.use(
      rateLimit({
        windowMs: 60_000,
        limit: 300,
        // The public managed bridge already enforced its limiter. Only module-created requests skip this second pass.
        skip: (req) => isInternalRequest(req),
        standardHeaders: true,
        legacyHeaders: false,
        message: {
          ok: false,
          error: {
            code: "rate_limited",
            message: "Too many requests. Slow down and retry shortly.",
          },
        },
      }),
    );
  }

  app.use(createLegalRouter());
  // Unauthenticated by design: TikTok fetches these signed, expiring URLs.
  if (options.tiktokPhotoRelayRouter) app.use(options.tiktokPhotoRelayRouter);

  // Capture every request outcome for the GET /v1/calls debugging surface.
  app.use(createCallLogger({ store: callLogStore }));

  // Serve the canonical dashboard UI only after a browser Supabase session has
  // bootstrapped a same-site cookie. The first unauthenticated hit gets a tiny
  // handoff page, not the dashboard app.
  // Resolve static assets relative to repo root so this works in dev
  // (tsx, __dirname=src/) and built (node dist/src/, __dirname=dist/src/) layouts.
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const dashboardStaticDir = resolveStaticDir(__dirname, "dashboard");
  app.get("/config.js", (_req, res) => {
    res.setHeader("Content-Type", "application/javascript; charset=utf-8");
    res.setHeader("Cache-Control", "no-store");
    res.send(
      `window.__ENV__ = Object.freeze(${JSON.stringify({
        SUPABASE_URL: options.publicConfig?.supabaseUrl ?? "",
        SUPABASE_ANON_KEY: options.publicConfig?.supabaseAnonKey ?? "",
      })});\n`,
    );
  });

  const sendDashboard = async (
    req: express.Request,
    res: express.Response,
    next: express.NextFunction,
  ) => {
    try {
      const token = cookieValue(req, DASHBOARD_SESSION_COOKIE);
      const hasSession = await hasDashboardSession(token, options);
      if (!hasSession) {
        sendDashboardGate(req, res, Boolean(token));
        return;
      }

      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
      res.setHeader("Pragma", "no-cache");
      res.setHeader("Expires", "0");
      res.setHeader("Link", '</dashboard>; rel="canonical"');
      res.send(dashboardHtml());
    } catch (err) {
      next(err);
    }
  };
  function sendDashboardGate(
    req: express.Request,
    res: express.Response,
    clearStaleCookie: boolean,
  ) {
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
    res.setHeader("Pragma", "no-cache");
    res.setHeader("Expires", "0");
    if (clearStaleCookie) {
      res.setHeader("Set-Cookie", clearDashboardSessionCookie());
    }
    res.status(401).send(dashboardGateHtml(req.originalUrl || "/dashboard"));
  }
  // Existing Publishing links remain useful for signed-in users. New visitors
  // enter public network setup; private keys and connections remain authenticated.
  app.get("/dashboard/publishing", async (req, res, next) => {
    try {
      const token = cookieValue(req, DASHBOARD_SESSION_COOKIE);
      if (await hasDashboardSession(token, options)) {
        await sendDashboard(req, res, next);
        return;
      }
      if (token) res.setHeader("Set-Cookie", clearDashboardSessionCookie());
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("X-Robots-Tag", "noindex");
      res.redirect(302, "/dashboard/setup");
    } catch (err) { next(err); }
  });
  app.get("/start", (req, res) => {
    const campaign = new URLSearchParams();
    for (const field of ["utm_source", "utm_medium", "utm_campaign", "utm_content", "utm_term", "ref"]) {
      const value = req.query[field];
      if (typeof value === "string" && value.trim() && value.length <= 500) {
        campaign.set(field, value.trim());
      }
    }
    res.redirect(302, "/dashboard/setup" + (campaign.size ? "?" + campaign : ""));
  });
  app.get(["/dashboard/setup", "/dashboard/setup/"], async (req, res, next) => {
    try {
      const token = cookieValue(req, DASHBOARD_SESSION_COOKIE);
      if (await hasDashboardSession(token, options)) {
        await sendDashboard(req, res, next);
        return;
      }
      if (token) res.setHeader("Set-Cookie", clearDashboardSessionCookie());
      const ids = ["meta", "instagram", "twitter", "threads", "linkedin", "linkedin-pages", "youtube", "tiktok", "bluesky", "discord", "reddit", "pinterest"];
      const descriptors = options.providerRegistry?.list() || [];
      const availability = ids.map((id) => {
        const provider = descriptors.find((descriptor) => descriptor.id === id);
        const readiness = provider ? resolveProviderReadiness(provider, {
          overrides: options.providerReadinessOverrides,
          notes: options.providerReadinessNotes,
        }) : null;
        // Deliberately project only public availability, never configuration or account data.
        return { id, status: readiness?.status || "unconfigured", available: Boolean(provider?.configured && readiness?.sellableToday) };
      });
      const html = readFileSync(path.join(resolveStaticDir(__dirname, "public"), "setup.html"), "utf8");
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("X-Robots-Tag", "noindex");
      res.send(html.replace("__SETUP_AVAILABILITY__", JSON.stringify(availability).replace(/</g, "\\u003c")));
    } catch (err) { next(err); }
  });
  app.get(["/dashboard", "/dashboard/"], sendDashboard);
  app.get("/dashboard/ui", (_req, res) => {
    res.setHeader("Deprecation", "true");
    res.setHeader("Link", '</dashboard>; rel="canonical"');
    res.redirect(301, "/dashboard");
  });
  // SPA fallback: every non-API dashboard path serves the single-page ui.html.
  // The legacy multi-page dashboard/ static files are intentionally NOT served
  // here — they were shadowing the SPA at /dashboard/api-keys, /dashboard/connections, etc.
  app.get(/^\/dashboard\/(?!api\/).*/, sendDashboard);
  // Mark dashboardStaticDir as intentionally unused.
  void dashboardStaticDir;

  // Landing page + signup
  const publicDir = resolveStaticDir(__dirname, "public");
  // Old embeds keep working while using the same approved card as the homepage.
  // A short-lived redirect avoids another permanently cached legacy asset.
  app.get("/og-image.png", (_req, res) => {
    res.set("Cache-Control", "public, max-age=300, must-revalidate");
    res.redirect(302, "/og/social-publishing-api.png");
  });
  for (const discoveryFile of [
    "robots.txt",
    "sitemap.xml",
    "llms.txt",
    "llms-full.txt",
  ]) {
    app.get(`/${discoveryFile}`, (_req, res, next) => {
      res.sendFile(
        path.join(publicDir, discoveryFile),
        { dotfiles: "allow" },
        (err) => {
          if (err) next(err);
        },
      );
    });
  }
  // Public ingest token only. Signed-in visitors do not start public heatmaps.
  app.get("/analytics/heatmaps-config", (req, res) => {
    res.set("Cache-Control", "no-store");
    res.json(cookieValue(req, DASHBOARD_SESSION_COOKIE) ? { enabled: false } : publicHeatmapConfig(process.env));
  });
  // The fixed headline needs no experiment cookie. Keep query previews only,
  // and retire historical cohort cookies rather than setting one before consent.
  const indexHtmlPath = path.join(publicDir, "index.html");
  let cachedIndexHtml: string | null = null;
  const loadIndexHtml = (): string | null => {
    if (cachedIndexHtml !== null) return cachedIndexHtml;
    try {
      cachedIndexHtml = readFileSync(indexHtmlPath, "utf8");
    } catch {
      cachedIndexHtml = null;
    }
    return cachedIndexHtml;
  };
  app.get(["/", "/index.html"], (req, res, next) => {
    const html = loadIndexHtml();
    if (!html) {
      next();
      return;
    }
    const override = typeof req.query.v === "string" ? req.query.v : undefined;
    const variant = isHeadlineVariant(override) ? override : "a";
    if (cookieValue(req, HEADLINE_COOKIE)) {
      res.clearCookie(HEADLINE_COOKIE, { sameSite: "lax", path: "/", secure: req.secure });
    }
    res.set("Cache-Control", "private, no-cache, must-revalidate");
    res.set("Vary", "Cookie");
    res.type("html").send(renderHeadlineVariant(html, variant));
  });
  // Safari/iOS needs byte ranges for these named public homepage videos.
  // Keep the general static and all private-media policies unchanged.
  app.get(["/assets/social-fanout-workflow.mp4", "/assets/social-fanout-workflow.webm", "/assets/social-fanout-welcome.mp4"], (req, res, next) => {
    const asset = req.path === "/assets/social-fanout-welcome.mp4"
      ? "assets/social-fanout-welcome.mp4"
      : req.path.endsWith(".webm") ? "assets/social-fanout-workflow.webm" : "assets/social-fanout-workflow.mp4";
    res.sendFile(asset, {
      root: publicDir,
      acceptRanges: true,
      maxAge: "1h",
    }, (error) => {
      if (!error) return;
      const rangeError = error as Error & { status?: number; headers?: Record<string, string> };
      if (rangeError.status === 416 && !res.headersSent) {
        const contentRange = rangeError.headers?.["Content-Range"];
        if (contentRange) res.set("Content-Range", contentRange);
        res.status(416).end();
        return;
      }
      next(error);
    });
  });
  app.use(
    express.static(publicDir, {
      extensions: ["html"],
      acceptRanges: false,
      setHeaders(res, filePath) {
        const extension = path.extname(filePath).toLowerCase();
        // Equivalent Markdown is available to agents, while search signals
        // consolidate on the human-readable page. Unique API docs stay distinct.
        const markdownCanonicalPaths: Record<string, string> = {
          "index.md": "/",
          "faq.md": "/faq",
          "social-publishing-api.md": "/social-publishing-api",
        };
        const markdownCanonical = markdownCanonicalPaths[path.relative(publicDir, filePath)];
        if (markdownCanonical) {
          res.setHeader("Link", `<https://socialfanout.com${markdownCanonical}>; rel="canonical"`);
        }
        if (extension === ".mcpb") {
          // A Claude Desktop extension is a zip. Served as a zip, some
          // browsers rename or unpack it, and the saved file no longer opens
          // in Claude Desktop, so send opaque bytes as a named attachment.
          res.setHeader("Content-Type", "application/octet-stream");
          res.setHeader(
            "Content-Disposition",
            `attachment; filename="${path.basename(filePath)}"`,
          );
          return;
        }
        if (extension === ".css" || extension === ".js") {
          res.setHeader(
            "Cache-Control",
            "public, max-age=3600, stale-while-revalidate=86400",
          );
          return;
        }
        if (
          [
            ".ico",
            ".jpeg",
            ".jpg",
            ".png",
            ".svg",
            ".webp",
            ".woff",
            ".woff2",
          ].includes(extension)
        ) {
          res.setHeader(
            "Cache-Control",
            "public, max-age=604800, stale-while-revalidate=2592000",
          );
        }
      },
    }),
  );
  if (options.enableRateLimiting) {
    // The marketing opt-in is public and unauthenticated; cap it tightly to
    // blunt spam / contact-store flooding.
    app.use(
      "/v1/marketing/subscribe",
      rateLimit({
        windowMs: 60_000,
        limit: 10,
        standardHeaders: true,
        legacyHeaders: false,
        message: {
          ok: false,
          error: {
            code: "rate_limited",
            message: "Too many subscribe attempts. Try again in a minute.",
          },
        },
      }),
    );
  }
  app.use(createFeedbackRouter({
    publicOrigin: oauthPublicOrigin,
    ...(resolveSupabaseUserId ? { resolveUserId: resolveSupabaseUserId } : {}),
    ...(options.publicConfig?.supabaseUrl ? { supabaseUrl: options.publicConfig.supabaseUrl } : {}),
    ...(options.supabaseServiceRoleKey ? { serviceRoleKey: options.supabaseServiceRoleKey } : {}),
  }));
  app.use(createMarketingRouter(options.marketing));
  if (options.enableRateLimiting) {
    app.use(
      UNSUBSCRIBE_PATH,
      rateLimit({
        windowMs: 60_000,
        limit: 20,
        standardHeaders: true,
        legacyHeaders: false,
        message: "Too many requests. Try again in a minute.",
      }),
    );
  }
  app.use(
    createLifecycleRouter({
      ...(options.lifecycleEmailStore
        ? { lifecycleEmailStore: options.lifecycleEmailStore }
        : {}),
      ...(options.lifecycleEmailSecret
        ? { lifecycleSecret: options.lifecycleEmailSecret }
        : {}),
    }),
  );
  app.use(
    createEventsRouter(
      options.analytics ? { analytics: options.analytics } : {},
    ),
  );

  if (options.billingClient) {
    app.use(
      createPublicBillingWebhookRouter({
        billingClient: options.billingClient,
        apiKeyStore,
        billingEventStore,
        commercialMoneyStore,
        ...(options.analytics ? { analytics: options.analytics } : {}),
        ...(options.openAiAdsConversions
          ? { openAiAdsConversions: options.openAiAdsConversions }
          : {}),
        ...(options.xUsageStore ? { xUsageStore: options.xUsageStore } : {}),
      }),
    );
  }

  app.use(
    createSocialWebhookRouter({
      metaAppSecret: options.metaOAuth?.appSecret,
      metaVerifyToken: options.metaWebhookVerifyToken,
      instagramCommentsAppSecret: options.instagramCommentsOAuth?.appSecret,
      instagramCommentsVerifyToken: options.instagramCommentsWebhookVerifyToken,
      instagramMessagesAppSecret: options.instagramMessagesOAuth?.appSecret,
      instagramMessagesVerifyToken: options.instagramMessagesWebhookVerifyToken,
      instagramMessagesFetchImpl: options.instagramMessagesOAuth?.fetchImpl,
      instagramMessagesApiVersion: options.instagramMessagesOAuth?.apiVersion,
      facebookCommentsAppSecret: options.facebookCommentsOAuth?.appSecret,
      facebookCommentsVerifyToken: options.facebookCommentsWebhookVerifyToken,
      facebookMessagesAppSecret: options.facebookMessagesOAuth?.appSecret,
      facebookMessagesVerifyToken: options.facebookMessagesWebhookVerifyToken,
      ...(options.engagementStore
        ? {
            engagementStore: options.engagementStore,
            resolveEngagementTarget:
              createMetaEngagementTargetResolver(connectionsStore),
            resolveInstagramEngagementTarget:
              createInstagramEngagementTargetResolver(connectionsStore),
            resolveInstagramMessagesTarget:
              createInstagramMessagesTargetResolver(connectionsStore),
            resolveFacebookCommentsTarget:
              createFacebookEngagementTargetResolver(
                connectionsStore,
                "comments",
              ),
            resolveFacebookMessagesTarget:
              createFacebookEngagementTargetResolver(
                connectionsStore,
                "messages",
              ),
            emitWebhook,
          }
        : {}),
    }),
  );

  // Meta/Instagram/Threads data-deletion + deauthorize callbacks
  // (GDPR/console compliance)
  app.use(
    createMetaDataDeletionRouter({
      appBindings: [
        {
          secret: options.metaOAuth?.appSecret,
          appId: options.metaOAuth?.appId,
          providers: ["meta", "facebook"],
        },
        {
          secret:
            options.instagramOAuth?.appSecret ??
            options.metaDataDeletionSecrets?.instagram,
          providers: ["instagram"],
        },
        {
          secret: options.metaDataDeletionSecrets?.threads,
          providers: ["threads"],
        },
      ],
      connectionsStore,
      runtimeStore,
      ...(options.engagementStore
        ? { engagementStore: options.engagementStore }
        : {}),
    }),
  );
  app.use(
    createMetaDataDeletionRouter({
      routePrefix: "/v1/meta/facebook-comments",
      capabilityLabel: "Facebook Comments",
      appBindings: [
        {
          secret: options.facebookCommentsOAuth?.appSecret,
          appId: options.facebookCommentsOAuth?.appId,
          providers: ["facebook_comments"],
          includePlatformAccountIds: false,
        },
      ],
      connectionsStore,
      runtimeStore,
      ...(options.engagementStore
        ? { engagementStore: options.engagementStore }
        : {}),
    }),
  );
  app.use(
    createMetaDataDeletionRouter({
      routePrefix: "/v1/meta/facebook-messages",
      capabilityLabel: "Facebook Messenger",
      appBindings: [
        {
          secret: options.facebookMessagesOAuth?.appSecret,
          appId: options.facebookMessagesOAuth?.appId,
          providers: ["facebook_messages"],
          includePlatformAccountIds: false,
        },
      ],
      connectionsStore,
      runtimeStore,
      ...(options.engagementStore
        ? { engagementStore: options.engagementStore }
        : {}),
    }),
  );
  app.use(
    createMetaDataDeletionRouter({
      routePrefix: "/v1/meta/instagram-messages",
      capabilityLabel: "Instagram Messages",
      appBindings: [
        {
          secret: options.instagramMessagesOAuth?.appSecret,
          providers: ["instagram_messages"],
          includePlatformAccountIds: false,
        },
      ],
      connectionsStore,
      runtimeStore,
      instagramMessagesOperationStore,
      ...(instagramMessagesSendStore ? { instagramMessagesSendStore } : {}),
      unsubscribeInstagramMessages: async ({ credentials }) => {
        const parsed = parseInstagramMessagesConnectionCredentials(credentials);
        if (!parsed || !reservesInstagramMessagesOwnership(parsed)) return;
        await unsubscribeInstagramMessagesFromWebhooks({
          credentials,
          apiVersion: options.instagramMessagesOAuth?.apiVersion,
          fetchImpl: options.instagramMessagesOAuth?.fetchImpl,
        });
      },
      ...(options.engagementStore
        ? { engagementStore: options.engagementStore }
        : {}),
    }),
  );
  app.use(
    createMetaDataDeletionRouter({
      routePrefix: "/v1/meta/instagram-comments",
      capabilityLabel: "Instagram Comments",
      appBindings: [
        {
          secret: options.instagramCommentsOAuth?.appSecret,
          providers: ["instagram_comments"],
          includePlatformAccountIds: false,
        },
      ],
      connectionsStore,
      runtimeStore,
      ...(options.engagementStore
        ? { engagementStore: options.engagementStore }
        : {}),
      moderationActionStore: instagramCommentModerationStore,
    }),
  );

  // AI inbox — inbound email -> Claude reply via Resend
  app.use(
    createInboundEmailRouter({
      ...(options.inboundEmailSharedSecret
        ? { sharedSecret: options.inboundEmailSharedSecret }
        : {}),
      ...(options.anthropic ? { anthropic: options.anthropic } : {}),
      ...(options.mailer ? { mailer: options.mailer } : {}),
      ...(options.analytics ? { analytics: options.analytics } : {}),
      ...(options.errorLogger ? { errorLogger: options.errorLogger } : {}),
      ...(options.publicConfig?.supabaseUrl
        ? { supabaseUrl: options.publicConfig.supabaseUrl }
        : {}),
      ...(options.supabaseServiceRoleKey
        ? { supabaseServiceRoleKey: options.supabaseServiceRoleKey }
        : {}),
    }),
  );

  // Owner-only insights; grants come from explicit server configuration.
  const ownerInsightsRouter = createAdminRouter({
      ...(options.adminToken ? { adminToken: options.adminToken } : {}),
      publicOrigin: oauthPublicOrigin,
      ...(options.adminOwnerUserIds ? { ownerUserIds: options.adminOwnerUserIds } : {}),
      ...(options.adminQaFeedbackIds ? { qaFeedbackIds: options.adminQaFeedbackIds } : {}),
      ...(options.publicConfig?.supabaseUrl
        ? { supabaseUrl: options.publicConfig.supabaseUrl }
        : {}),
      ...(options.supabaseServiceRoleKey
        ? { supabaseServiceRoleKey: options.supabaseServiceRoleKey }
        : {}),
    });
  app.use((request, response, next) => {
    if (/^\/admin(?:\/|$)/i.test(request.path)) {
      ownerInsightsRouter(request, response, next);
      return;
    }
    next();
  });

  app.use(
    createOAuthHandoffRouter({
      transactions: oauthTransactionStore,
      apiKeyStore,
      publicOrigin: oauthPublicOrigin,
      providerRegistry: options.providerRegistry,
      resolveUserId:
        options.oauthResolveUserId ??
        resolveSupabaseUserId ??
        (async () => undefined),
    }),
  );
  app.use(
    createMetaOAuthCallbackRouter({ ...metaOAuthOptions, connectionsStore, facebookOAuthEnrollment: options.facebookOAuthEnrollment }),
  );

  if (options.providerRegistry) {
    // OAuth start/callback are PUBLIC — registered before any auth middleware.
    // The Meta start router still runs `auth` on its own path (optional there)
    // so the connection is filed under the key's backfilled, listable
    // fingerprint — matching the generic start router below.
    app.use(
      createMetaOAuthStartRouter({ ...metaOAuthOptions, authMiddleware: auth, facebookOAuthEnrollment: options.facebookOAuthEnrollment }),
    );
    app.use(
      createOAuthStartRouter({
        facebookOAuthEnrollment: options.facebookOAuthEnrollment,
        providerRegistry: options.providerRegistry,
        connectionsStore,
        stateSecret: oauthStateSecret,
        validateMusaTransaction: validateMusaCallback,
        transactions: oauthTransactionStore,
        publicOrigin: oauthPublicOrigin,
        // Resolve the API-key fingerprint the same way the dashboard's
        // connection list/claim do, so a connected account is owned by the
        // fingerprint the dashboard queries (not a hash of the Supabase JWT).
        authMiddleware: auth,
      }),
    );
    app.use(
      createOAuthCallbackRouter({
        facebookOAuthEnrollment: options.facebookOAuthEnrollment,
        providerRegistry: options.providerRegistry,
        connectionsStore,
        stateSecret: oauthStateSecret,
        validateMusaTransaction: validateMusaCallback,
        transactions: oauthTransactionStore,
        publicOrigin: oauthPublicOrigin,
        ...(options.analytics ? { analytics: options.analytics } : {}),
      }),
    );
  }

  app.use((req, res, next) => {
    if (!isPublicHtmlRequest(req)) {
      next();
      return;
    }

    res
      .status(404)
      .sendFile(
        path.join(publicDir, "404.html"),
        { dotfiles: "allow" },
        (err) => {
          if (err) next(err);
        },
      );
  });

  // Safe public offer discovery only; checkout and all other billing paths stay below auth.
  app.use(createAnnualAvailabilityRouter({billingClient:options.billingClient}));

  // This exact GET has its own internal-token guard; it must precede broad API-key middleware.
  app.use(createBillingReadinessRouter({internalToken:options.billingInternalToken,check:options.billingClient?.checkCatalogReadiness}));

  if (options.providerRegistry) {
    // Protected routes registered after public ones
    app.use(
      auth,
      createProvidersRouter(options.providerRegistry, {
        readinessOverrides: options.providerReadinessOverrides,
        readinessNotes: options.providerReadinessNotes,
      }),
    );
    app.use(
      auth,
      createConnectionsRouter({
        store: connectionsStore,
        registry: options.providerRegistry,
        ...(options.analytics ? { analytics: options.analytics } : {}),
        ...(options.engagementStore
          ? { engagementStore: options.engagementStore }
          : {}),
        moderationActionStore: instagramCommentModerationStore,
        instagramMessagesOperationStore,
        ...(instagramMessagesSendStore ? { instagramMessagesSendStore } : {}),
        unsubscribeInstagramComments: async ({ connectionId, credentials }) => {
          const parsed = parseInstagramConnectionCredentials(credentials);
          if (!parsed?.commentsAccessToken || !parsed.instagramUserId) {
            throw new Error(
              "Instagram comments connection has no dedicated unsubscribe credential",
            );
          }
          // Meta subscribes the app to the account once for every key; leave
          // it on while another key still receives this account's comments.
          const instagramUserId = parsed.instagramUserId;
          const otherHolder = () =>
            otherInstagramAccountHolder("instagram_comments", connectionId, (row) => {
              const other = parseInstagramConnectionCredentials(row);
              return other?.instagramUserId === instagramUserId &&
                reservesInstagramCommentsOwnership(other);
            });
          if (await otherHolder()) return;
          await unsubscribeInstagramAccountFromWebhooks({
            accessToken: parsed.commentsAccessToken,
            instagramUserId: parsed.instagramUserId,
            apiVersion: options.instagramCommentsOAuth?.apiVersion,
            fetchImpl: options.instagramCommentsOAuth?.fetchImpl,
          });
          // A key connecting at the same moment saves its grant before it
          // subscribes, so a holder found now may have subscribed before our
          // unsubscribe landed: restore it with that key's own token.
          const late = parseInstagramConnectionCredentials(await otherHolder());
          if (late?.commentsAccessToken) {
            await subscribeInstagramAccountToComments({
              accessToken: late.commentsAccessToken,
              instagramUserId,
              apiVersion: options.instagramCommentsOAuth?.apiVersion,
              fetchImpl: options.instagramCommentsOAuth?.fetchImpl,
            }).catch((error) => {
              console.warn(
                "[connections] Instagram Comments resubscribe for another key failed",
                error instanceof Error ? error.message : error,
              );
            });
          }
        },
        unsubscribeInstagramMessages: async ({ connectionId, credentials }) => {
          const instagramUserId =
            parseInstagramMessagesConnectionCredentials(credentials)?.instagramUserId;
          const otherHolder = () =>
            otherInstagramAccountHolder("instagram_messages", connectionId, (row) => {
              const other = parseInstagramMessagesConnectionCredentials(row);
              return other?.instagramUserId === instagramUserId &&
                reservesInstagramMessagesOwnership(other);
            });
          const restoreOtherHolder = async (holder: Record<string, unknown>) => {
            const other = parseInstagramMessagesConnectionCredentials(holder);
            if (!instagramUserId || !other?.messagesAccessToken ||
                other.instagramUserId !== instagramUserId) {
              throw new Error("Instagram Messages shared subscription recovery is unavailable");
            }
            const restored = await subscribeInstagramAccountToMessages({
              accessToken: other.messagesAccessToken,
              instagramUserId,
              apiVersion: options.instagramMessagesOAuth?.apiVersion,
              fetchImpl: options.instagramMessagesOAuth?.fetchImpl,
            });
            if (restored.status !== "confirmed") {
              // The caller retains its durable deletion fence and credentials.
              // Never finalize deletion on a rejected or ambiguous repair.
              throw new Error("Instagram Messages shared subscription recovery was not confirmed");
            }
          };
          const existing = instagramUserId ? await otherHolder() : undefined;
          if (existing) {
            // A previous attempt may have unsubscribed before failing or
            // crashing. Reconfirm the shared subscription even on this early
            // path, so retrying a retained deletion fence actually repairs it.
            await restoreOtherHolder(existing);
            return "unsubscribed";
          }
          const outcome = await unsubscribeInstagramMessagesFromWebhooks({
            credentials,
            apiVersion: options.instagramMessagesOAuth?.apiVersion,
            fetchImpl: options.instagramMessagesOAuth?.fetchImpl,
          });
          // A concurrent connect can subscribe before our DELETE lands.
          const late = instagramUserId ? await otherHolder() : undefined;
          if (late) await restoreOtherHolder(late);
          return outcome;
        },
      }),
    );
    app.use(
      "/v1/connections",
      auth,
      createConnectionsHealthRouter({
        store: connectionsStore,
        registry: options.providerRegistry,
      }),
    );
    app.use(
      auth,
      createPostEngagementRouter({ runtimeStore, connectionsStore, providerRegistry: options.providerRegistry }),
    );
    app.use(
      auth,
      createPostMetricsRouter({
        runtimeStore,
        connectionsStore,
        providerRegistry: options.providerRegistry,
      }),
    );
  }

  app.use("/v1/calls", auth, createCallsRouter(callLogStore));

  if (options.engagementStore) {
    if (!instagramMessagesSendStore) {
      throw new Error(
        "Instagram Messages inbox requires a durable send ledger",
      );
    }
    app.use(
      auth,
      createInboxRouter({
        engagementStore: options.engagementStore,
        moderationActionStore: instagramCommentModerationStore,
        connectionsStore,
        graphApiVersion: options.metaOAuth?.graphApiVersion,
        fetchImpl: options.metaOAuth?.fetchImpl,
        facebookCommentsAppId: options.facebookCommentsOAuth?.appId,
        facebookCommentsAppSecret: options.facebookCommentsOAuth?.appSecret,
        facebookCommentsGraphApiVersion:
          options.facebookCommentsOAuth?.graphApiVersion,
        facebookCommentsFetchImpl: options.facebookCommentsOAuth?.fetchImpl,
        facebookMessagesAppId: options.facebookMessagesOAuth?.appId,
        facebookMessagesAppSecret: options.facebookMessagesOAuth?.appSecret,
        facebookMessagesGraphApiVersion:
          options.facebookMessagesOAuth?.graphApiVersion,
        facebookMessagesFetchImpl: options.facebookMessagesOAuth?.fetchImpl,
        instagramApiVersion: options.instagramCommentsOAuth?.apiVersion,
        instagramFetchImpl: options.instagramCommentsOAuth?.fetchImpl,
        instagramMessagesApiVersion: options.instagramMessagesOAuth?.apiVersion,
        instagramMessagesFetchImpl: options.instagramMessagesOAuth?.fetchImpl,
        instagramMessagesOperationStore,
        instagramMessagesSendStore,
        tiktokCommentsClientId: options.tiktokCommentsOAuth?.clientId,
        tiktokCommentsClientSecret: options.tiktokCommentsOAuth?.clientSecret,
        tiktokCommentsApiVersion: options.tiktokCommentsOAuth?.apiVersion,
        tiktokCommentsFetchImpl: options.tiktokCommentsOAuth?.fetchImpl,
        emitWebhook,
      }),
    );
  }

  app.use(
    createInternalBillingProvisionRouter({
      apiKeyStore,
      internalToken: options.billingInternalToken,
      ...(options.mailer ? { mailer: options.mailer } : {}),
      ...(options.dashboardUrl ? { dashboardUrl: options.dashboardUrl } : {}),
      ...(options.lifecycleEmailStore
        ? { lifecycleEmailStore: options.lifecycleEmailStore }
        : {}),
    }),
  );

  // Public checkout — new users can sign up without an existing API key
  if (options.billingClient) {
    app.use(
      createPublicCheckoutRouter({
        billingClient: options.billingClient,
        apiKeyStore,
        supabaseUrl: options.publicConfig?.supabaseUrl,
        supabaseServiceRoleKey: options.supabaseServiceRoleKey,
        ...(options.mailer ? { mailer: options.mailer } : {}),
        ...(options.dashboardUrl ? { dashboardUrl: options.dashboardUrl } : {}),
        ...(options.analytics ? { analytics: options.analytics } : {}),
      }),
    );
  }

  // Protected billing (portal, etc.) — requires API key
  if (options.billingClient) {
    app.use(
      auth,
      createProtectedBillingRouter({
        billingClient: options.billingClient,
        ...(options.xUsageStore ? { xUsageStore: options.xUsageStore } : {}),
      }),
    );
  }

  app.use(
    auth,
    createPublishingCapabilitiesRouter({
      connectionsStore,
      runtimeStore,
      providerRegistry: options.providerRegistry,
      strictPublishEnabled: options.strictPublishEnabled,
      readinessOverrides: options.providerReadinessOverrides,
      readinessNotes: options.providerReadinessNotes,
    }),
  );
  app.use(auth, createAccountsRouter(options.adapter));
  app.use(auth, createOutboundWebhooksRouter({ store: outboundWebhookStore }));
  app.use(auth, createPublishJobsRouter({ runtimeStore, firstCommentRuntime: options.firstCommentRuntime, publishQuota: options.publishQuota }));
  app.use(auth,createOrdinaryTextCommentRouter(options.ordinaryTextComments));
  app.use(auth,options.ordinaryOwnedMediaV2 ? createOrdinaryOwnedV2Router(options.ordinaryOwnedMediaV2) : createOrdinaryOwnedMediaRouter(options.ordinaryOwnedMedia));
  app.use(auth,createMediaAssetsRouter(options.mediaUploadFeature?.route));
  app.use(
    auth,
    createPublishRouter({
      publishQuota: options.publishQuota,
      firstCommentRuntime: options.firstCommentRuntime,
      mediaPublishing:options.mediaUploadFeature?.publishing,
      ordinaryOwnedMedia:options.ordinaryOwnedMedia,
      ordinaryOwnedMediaV2:options.ordinaryOwnedMediaV2,
      strictPublishAcceptance: options.strictPublishAcceptance,
      strictPublishLinkedInWorkspaces: options.strictPublishLinkedInWorkspaces,
      strictPublishEnabled: options.strictPublishEnabled,
      adapter: options.adapter,
      runtimeStore,
      apiKeyStore,
      connectionsStore,
      providerRegistry: options.providerRegistry,
      emitWebhook,
      ...(publishIdempotencyStore
        ? { idempotencyStore: publishIdempotencyStore }
        : {}),
      ...(options.analytics ? { analytics: options.analytics } : {}),
      ...(options.xUsageStore ? { xUsageStore: options.xUsageStore } : {}),
    }),
  );
  app.use(
    "/dashboard/api",
    auth,
    createDashboardRouter(
      options.adapter,
      apiKeyStore,
      runtimeStore,
      connectionsStore,
      {
        ordinaryOwnedMediaV2: options.ordinaryOwnedMediaV2,
        ordinaryTextComments: options.ordinaryTextComments,
        supabaseUrl: options.publicConfig?.supabaseUrl,
        supabaseServiceRoleKey: options.supabaseServiceRoleKey,
        ...(resolveSupabaseUserId
          ? { resolveUserId: resolveSupabaseUserId }
          : {}),
        billingEventStore,
        ...(options.xUsageStore ? { xUsageStore: options.xUsageStore } : {}),
        ...(options.mailer ? { mailer: options.mailer } : {}),
        ...(options.analytics ? { analytics: options.analytics } : {}),
        ...(options.dashboardUrl ? { dashboardUrl: options.dashboardUrl } : {}),
      },
    ),
  );

  app.use((req, res, next) => {
    if (!isPublicHtmlRequest(req)) {
      next();
      return;
    }

    res
      .status(404)
      .sendFile(
        path.join(publicDir, "404.html"),
        { dotfiles: "allow" },
        (err) => {
          if (err) next(err);
        },
      );
  });

  app.use(errorHandler);

  return app;
}

function isPublicHtmlRequest(req: express.Request): boolean {
  if (
    req.path.startsWith("/v1/") ||
    req.path.startsWith("/internal/") ||
    req.path.startsWith("/dashboard")
  ) {
    return false;
  }

  return Boolean(req.accepts("html"));
}

function resolveStaticDir(currentDir: string, folderName: string): string {
  const candidates = [
    path.resolve(process.cwd(), folderName),
    path.resolve(currentDir, "../../", folderName),
    path.resolve(currentDir, "../", folderName),
  ];
  return candidates.find((candidate) => existsSync(candidate)) ?? candidates[0];
}

function cookieValue(
  request: express.Request,
  name: string,
): string | undefined {
  const header = request.header("cookie");
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const [rawKey, ...rawValue] = part.trim().split("=");
    if (rawKey === name) return decodeURIComponent(rawValue.join("="));
  }
  return undefined;
}

async function hasDashboardSession(
  token: string | undefined,
  options: CreateAppOptions,
): Promise<boolean> {
  if (!token || !isUnexpiredJwt(token)) return false;
  const supabaseUrl = options.publicConfig?.supabaseUrl;
  const serviceRoleKey = options.supabaseServiceRoleKey;
  if (!supabaseUrl || !serviceRoleKey) return true;

  try {
    const response = await fetch(
      `${supabaseUrl.replace(/\/$/, "")}/auth/v1/user`,
      {
        headers: {
          apikey: serviceRoleKey,
          Authorization: `Bearer ${token}`,
        },
      },
    );
    return response.ok;
  } catch {
    return false;
  }
}

function isUnexpiredJwt(token: string): boolean {
  const parts = token.split(".");
  if (parts.length < 2) return false;
  try {
    const payload = JSON.parse(
      Buffer.from(parts[1], "base64url").toString("utf8"),
    ) as { exp?: unknown };
    return typeof payload.exp === "number" && payload.exp * 1000 > Date.now();
  } catch {
    return false;
  }
}

function clearDashboardSessionCookie(): string {
  return `${DASHBOARD_SESSION_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax`;
}

function dashboardGateHtml(returnTo: string): string {
  const safeReturnTo = safeDashboardReturnTo(returnTo);
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <meta name="robots" content="noindex,nofollow" />
    <title>Sign In Required - Social Fanout</title>
    <script>
      (function () {
        const cookieName = "${DASHBOARD_SESSION_COOKIE}";
        const returnTo = ${JSON.stringify(safeReturnTo)};

        function clearStaleSessionState() {
          try {
            localStorage.removeItem("spa_sb_token");
            localStorage.removeItem("spa_sb_exp");
            localStorage.removeItem("spa_sb_email");
            const selectedKey = localStorage.getItem("spa_key") || "";
            if (selectedKey && !selectedKey.startsWith("id:")) {
              localStorage.removeItem("spa_key");
            }
            localStorage.removeItem("pf_pending_key");
          } catch (e) {}
          document.cookie = cookieName + "=; Path=/; Max-Age=0; SameSite=Lax";
        }

        function clearAllState() {
          try {
            for (const key of Object.keys(localStorage)) {
              if (key.startsWith("spa_") || key.startsWith("sb-") || key.includes("supabase.auth")) {
                localStorage.removeItem(key);
              }
            }
          } catch (e) {}
          clearStaleSessionState();
        }

        function payload(token) {
          try {
            return JSON.parse(atob(token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/")));
          } catch (e) {
            return null;
          }
        }

        function tokenIsFresh(token) {
          const body = payload(token);
          return !!(body && typeof body.exp === "number" && body.exp * 1000 > Date.now());
        }

        function persist(token, expiresAt) {
          const body = payload(token);
          const maxAge = Math.max(60, Math.floor(((Number(expiresAt) || body?.exp || 0) * 1000 - Date.now()) / 1000));
          localStorage.setItem("spa_sb_token", token);
          if (body?.exp) localStorage.setItem("spa_sb_exp", String(body.exp));
          if (body?.email) localStorage.setItem("spa_sb_email", body.email);
          document.cookie = cookieName + "=" + encodeURIComponent(token) + "; Path=/; Max-Age=" + maxAge + "; SameSite=Lax" + (location.protocol === "https:" ? "; Secure" : "");
        }

        const params = new URLSearchParams(location.search);
        if (params.get("reset") === "1") {
          clearAllState();
          location.replace("/login?reset=1");
          return;
        }

        const hash = location.hash || "";
        if (hash.startsWith("#") && hash.includes("access_token=")) {
          const hashParams = new URLSearchParams(hash.slice(1));
          const token = hashParams.get("access_token");
          if (token && tokenIsFresh(token)) {
            persist(token, hashParams.get("expires_at"));
            location.replace(location.pathname + location.search);
            return;
          }
        }

        try {
          const stored = localStorage.getItem("spa_sb_token");
          if (stored && tokenIsFresh(stored)) {
            persist(stored, localStorage.getItem("spa_sb_exp"));
            location.replace(location.pathname + location.search);
            return;
          }
        } catch (e) {}

        // Keep the Supabase-managed refresh token and an ownership-checked id:
        // key selector. The login page can silently refresh the expired access
        // token and return to the exact dashboard/OAuth flow; plaintext keys do
        // not cross the interactive login boundary.
        clearStaleSessionState();
        location.replace("/login?next=" + encodeURIComponent(returnTo));
      })();
    </script>
    <style>
      body {
        margin: 0;
        min-height: 100vh;
        display: grid;
        place-items: center;
        gap: 4px;
        background: #000000;
        color: #DFDEDC;
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
        text-align: center;
      }
      a {
        color: #00ACAC;
        font-weight: 400;
      }
    </style>
  </head>
  <body>
    <p>Sign in to open the Social Fanout dashboard.</p>
    <p><a href="/login">Continue to sign in</a></p>
  </body>
</html>`;
}

function safeDashboardReturnTo(value: string): string {
  if (!value.startsWith("/dashboard")) return "/dashboard";
  if (value.startsWith("/dashboard/api")) return "/dashboard";
  return value;
}

function jwtPayloadHasOAuthClient(token: string): boolean {
  const parts = token.split(".");
  if (parts.length !== 3) return false;
  try {
    const payload = JSON.parse(
      Buffer.from(parts[1], "base64url").toString("utf8"),
    ) as { client_id?: unknown };
    return typeof payload.client_id === "string" && Boolean(payload.client_id);
  } catch {
    // The authoritative Supabase /user check below still decides validity.
    return false;
  }
}

function mcpOAuthSource(source: McpClientSource | undefined): McpOAuthSource {
  if (source === "claude") return "claude";
  if (source === "chatgpt" || source === "codex") return "openai";
  return "other";
}
