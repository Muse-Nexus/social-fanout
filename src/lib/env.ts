import type { AnnualBillingConfig } from "./billing-annual.js";
import { join } from "node:path";
import type { ProviderId } from "../adapters/types.js";
import type { McpClientSource } from "../mcp/remote.js";
import {
  parseReadinessStatus,
  type ProviderReadinessNoteOverrides,
  type ProviderReadinessOverrides,
} from "../providers/readiness.js";
import {
  DEFAULT_INSTAGRAM_API_VERSION,
  INSTAGRAM_OAUTH_SCOPES,
} from "../providers/instagram.js";
import { parseTrialEndingEmailMode } from "./trial-ending-email.js";

const DEFAULT_OAUTH_STATE_SECRET =
  "social-publisher-api-dev-oauth-state-secret";

function assertProductionSecrets(
  apiKeys: string[],
  oauthStateSecret: string,
): void {
  if (apiKeys.includes("dev-api-key")) {
    throw new Error(
      'Refusing to start in production: API_KEYS contains the insecure default "dev-api-key". Remove it and rely on the hashed key store.',
    );
  }
  if (oauthStateSecret === DEFAULT_OAUTH_STATE_SECRET) {
    throw new Error(
      "Refusing to start in production: set OAUTH_STATE_SECRET (or META_APP_SECRET) to a strong random value; the built-in development default is insecure.",
    );
  }
  if (oauthStateSecret.length < 16) {
    throw new Error(
      "Refusing to start in production: OAUTH_STATE_SECRET (or META_APP_SECRET) must contain at least 16 characters of owner-managed secret material.",
    );
  }
}

export type AppEnv = {
  port: number;
  apiKeys: string[];
  apiKeyStorePath: string;
  /** Enables owner key viewing in the dashboard (sealed key copies). */
  apiKeyRevealSecret?: string;
  supabaseUrl?: string;
  supabaseAnonKey?: string;
  supabaseServiceRoleKey?: string;
  annualBilling?: AnnualBillingConfig;
  stripeSecretKey?: string;
  stripeWebhookSecret?: string;
  stripePriceId?: string;
  stripeStarterPriceId?: string;
  stripeBuilderPriceId?: string;
  stripeProPriceId?: string;
  stripeLegacyBuilderPriceIds?: string[];
  stripeLegacyProPriceIds?: string[];
  stripeXLinkPackPriceId?: string;
  openAiAdsPixelId?: string;
  openAiAdsCapiKey?: string;
  openAiAdsCapiEndpoint?: string;
  openAiAdsConversionSourceUrl?: string;
  openAiAdsCapiValidateOnly: boolean;
  billingSuccessUrl?: string;
  billingCancelUrl?: string;
  billingPortalReturnUrl?: string;
  billingPortalConfigurationId?: string;
  billingInternalToken?: string;
  publicBaseUrl?: string;
  musaPublicKey?: string;
  mcpClientSourceMap: Record<string, McpClientSource>;
  openAiAppsChallengeToken?: string;
  oauthRedirectUri?: string;
  socialWebhookUri?: string;
  metaAppId?: string;
  metaAppSecret?: string;
  metaRedirectUri?: string;
  metaWebhookVerifyToken?: string;
  metaGraphApiVersion: string;
  facebookCommentsAppId?: string;
  facebookCommentsAppSecret?: string;
  facebookCommentsRedirectUri?: string;
  facebookCommentsWebhookVerifyToken?: string;
  facebookMessagesAppId?: string;
  facebookMessagesAppSecret?: string;
  facebookMessagesRedirectUri?: string;
  facebookMessagesWebhookVerifyToken?: string;
  instagramAppId?: string;
  instagramAppSecret?: string;
  instagramRedirectUri?: string;
  instagramOAuthScopes: string[];
  instagramApiVersion: string;
  instagramCommentsAppId?: string;
  instagramCommentsAppSecret?: string;
  instagramCommentsRedirectUri?: string;
  instagramCommentsWebhookVerifyToken?: string;
  instagramCommentsApiVersion: string;
  instagramMessagesAppId?: string;
  instagramMessagesAppSecret?: string;
  instagramMessagesRedirectUri?: string;
  instagramMessagesWebhookVerifyToken?: string;
  instagramMessagesApiVersion: string;
  tiktokClientKey?: string;
  tiktokClientSecret?: string;
  tiktokRedirectUri?: string;
  tiktokCommentsClientId?: string;
  tiktokCommentsClientSecret?: string;
  tiktokCommentsRedirectUri?: string;
  tiktokCommentsApiVersion: string;
  linkedinClientId?: string;
  linkedinClientSecret?: string;
  linkedinRedirectUri?: string;
  linkedinOAuthScopes: string[];
  linkedinApiVersion: string;
  linkedinPagesClientId?: string;
  linkedinPagesClientSecret?: string;
  linkedinPagesRedirectUri?: string;
  linkedinPagesOAuthScopes: string[];
  linkedinPagesApiVersion: string;
  pinterestAppId?: string;
  pinterestAppSecret?: string;
  pinterestApiBaseUrl?: string;
  pinterestSandboxBoardIds: string[];
  redditClientId?: string;
  redditClientSecret?: string;
  redditRedirectUri?: string;
  redditUserAgent?: string;
  discordClientId?: string;
  discordClientSecret?: string;
  discordRedirectUri?: string;
  twitterClientId?: string;
  twitterClientSecret?: string;
  twitterRedirectUri?: string;
  pinterestRedirectUri?: string;
  threadsAppId?: string;
  threadsAppSecret?: string;
  threadsRedirectUri?: string;
  youtubeClientId?: string;
  youtubeClientSecret?: string;
  youtubeRedirectUri?: string;
  marketingContactStorePath: string;
  klaviyoPrivateApiKey?: string;
  klaviyoListId?: string;
  resendApiKey?: string;
  resendFromEmail?: string;
  /**
   * ENABLE_DIRECT_SEND_PUBLISH: registers the `email` and `sms` publish
   * targets. Off by default: those targets send from the platform's own
   * Resend/Twilio identity to whatever recipient the caller names.
   */
  directSendPublishEnabled: boolean;
  /** TRIAL_ENDING_EMAIL_MODE: off (default) | dry_run | send. */
  trialEndingEmailMode: "off" | "dry_run" | "send";
  /** TRIAL_ENDING_EMAIL_EXCLUDE: owner/test emails, @domains or user ids. */
  trialEndingEmailExclude?: string;
  /** LIFECYCLE_EMAIL_SECRET: signs unsubscribe links (32+ chars). */
  lifecycleEmailSecret?: string;
  /** LIFECYCLE_EMAIL_POSTAL_ADDRESS: sender postal address for the footer. */
  lifecycleEmailPostalAddress?: string;
  anthropicApiKey?: string;
  anthropicModel?: string;
  inboundEmailSharedSecret?: string;
  adminToken?: string;
  twilioAccountSid?: string;
  twilioAuthToken?: string;
  twilioFromNumber?: string;
  oauthStateSecret: string;
  providerReadinessOverrides: ProviderReadinessOverrides;
  providerReadinessNotes: ProviderReadinessNoteOverrides;
};

export function loadEnv(source: NodeJS.ProcessEnv = process.env): AppEnv {
  const rawPort = source.PORT ?? "3000";
  const port = Number.parseInt(rawPort, 10);

  if (Number.isNaN(port) || port <= 0) {
    throw new Error("PORT must be a positive integer");
  }

  const apiKeys = commaList(source.API_KEYS);

  const publicBaseUrl =
    source.PUBLIC_BASE_URL ?? source.APP_BASE_URL ?? source.BASE_URL;
  const oauthRedirectUri =
    source.OAUTH_REDIRECT_URI ??
    buildPublicUrl(publicBaseUrl, "/v1/oauth/callback");
  const socialWebhookUri =
    source.SOCIAL_WEBHOOK_URI ??
    buildPublicUrl(publicBaseUrl, "/v1/webhooks/social");

  const oauthStateSecret =
    source.OAUTH_STATE_SECRET ??
    source.META_APP_SECRET ??
    DEFAULT_OAUTH_STATE_SECRET;

  if ((source.NODE_ENV ?? "").toLowerCase() === "production") {
    assertProductionSecrets(apiKeys, oauthStateSecret);
  }

  return {
    port,
    apiKeys,
    apiKeyStorePath:
      source.API_KEY_STORE_PATH ??
      join(source.DATA_DIR ?? "data", "api-keys.json"),
    apiKeyRevealSecret: source.API_KEY_REVEAL_SECRET,
    supabaseUrl: source.SUPABASE_URL,
    supabaseAnonKey:
      source.SUPABASE_ANON_KEY ?? source.SUPABASE_PUBLISHABLE_KEY,
    supabaseServiceRoleKey: source.SUPABASE_SERVICE_ROLE_KEY,
    stripeSecretKey: source.STRIPE_SECRET_KEY,
    stripeWebhookSecret: source.STRIPE_WEBHOOK_SECRET,
    annualBilling: {
      enabled: source.ENABLE_ANNUAL_BILLING === "true",
      policyApproved: source.ANNUAL_BILLING_POLICY_APPROVED === "true",
      portalVerified: source.ANNUAL_BILLING_PORTAL_VERIFIED === "true",
      yearlyRenewalApproved: source.ANNUAL_BILLING_YEARLY_RENEWAL_APPROVED === "true",
      cancellationText: source.ANNUAL_BILLING_CANCELLATION_TEXT,
      refundText: source.ANNUAL_BILLING_REFUND_TEXT,
      termsVersion: source.ANNUAL_BILLING_TERMS_VERSION,
      builderPriceId: source.STRIPE_BUILDER_ANNUAL_PRICE_ID,
      proPriceId: source.STRIPE_PRO_ANNUAL_PRICE_ID,
      legacyBuilderPriceIds: commaList(source.STRIPE_LEGACY_BUILDER_ANNUAL_PRICE_IDS),
      legacyProPriceIds: commaList(source.STRIPE_LEGACY_PRO_ANNUAL_PRICE_IDS),
      builderAmount: annualAmount(source.STRIPE_BUILDER_ANNUAL_AMOUNT_CENTS),
      proAmount: annualAmount(source.STRIPE_PRO_ANNUAL_AMOUNT_CENTS),
      builderProductId: source.STRIPE_BUILDER_ANNUAL_PRODUCT_ID,
      proProductId: source.STRIPE_PRO_ANNUAL_PRODUCT_ID,
    },
    stripePriceId: source.STRIPE_PRICE_ID,
    stripeStarterPriceId: source.STRIPE_STARTER_PRICE_ID,
    stripeBuilderPriceId: source.STRIPE_BUILDER_PRICE_ID,
    stripeProPriceId: source.STRIPE_PRO_PRICE_ID,
    stripeLegacyBuilderPriceIds: commaList(source.STRIPE_LEGACY_BUILDER_PRICE_IDS),
    stripeLegacyProPriceIds: commaList(source.STRIPE_LEGACY_PRO_PRICE_IDS),
    stripeXLinkPackPriceId: source.STRIPE_X_LINK_PACK_PRICE_ID,
    openAiAdsPixelId: source.OPENAI_ADS_PIXEL_ID,
    openAiAdsCapiKey: source.OPENAI_ADS_CAPI_KEY,
    openAiAdsCapiEndpoint: source.OPENAI_ADS_CAPI_ENDPOINT,
    openAiAdsConversionSourceUrl:
      source.OPENAI_ADS_CONVERSION_SOURCE_URL ??
      buildOpenAiAdsConversionSourceUrl(publicBaseUrl),
    openAiAdsCapiValidateOnly:
      (source.OPENAI_ADS_CAPI_VALIDATE_ONLY ?? "true").toLowerCase() !==
      "false",
    billingSuccessUrl: source.BILLING_SUCCESS_URL,
    billingCancelUrl: source.BILLING_CANCEL_URL,
    billingPortalReturnUrl: source.BILLING_PORTAL_RETURN_URL,
    billingPortalConfigurationId: source.STRIPE_BILLING_PORTAL_CONFIGURATION_ID,
    billingInternalToken: source.BILLING_INTERNAL_TOKEN,
    publicBaseUrl,
    musaPublicKey: source.MUSA_SUPABASE_PUBLIC_KEY?.trim() || undefined,
    mcpClientSourceMap: parseMcpClientSourceMap(source.MCP_CLIENT_SOURCE_MAP),
    openAiAppsChallengeToken: parseOpenAiAppsChallengeToken(
      source.OPENAI_APPS_CHALLENGE_TOKEN,
    ),
    oauthRedirectUri,
    socialWebhookUri,
    metaAppId: source.META_APP_ID,
    metaAppSecret: source.META_APP_SECRET,
    metaRedirectUri: source.META_REDIRECT_URI ?? oauthRedirectUri,
    metaWebhookVerifyToken: source.META_WEBHOOK_VERIFY_TOKEN,
    metaGraphApiVersion: source.META_GRAPH_API_VERSION ?? "v21.0",
    facebookCommentsAppId: source.FACEBOOK_COMMENTS_APP_ID,
    facebookCommentsAppSecret: source.FACEBOOK_COMMENTS_APP_SECRET,
    facebookCommentsRedirectUri:
      source.FACEBOOK_COMMENTS_REDIRECT_URI ??
      buildPublicUrl(
        publicBaseUrl,
        "/v1/connections/facebook_comments/callback",
      ),
    facebookCommentsWebhookVerifyToken:
      source.FACEBOOK_COMMENTS_WEBHOOK_VERIFY_TOKEN,
    facebookMessagesAppId: source.FACEBOOK_MESSAGES_APP_ID,
    facebookMessagesAppSecret: source.FACEBOOK_MESSAGES_APP_SECRET,
    facebookMessagesRedirectUri:
      source.FACEBOOK_MESSAGES_REDIRECT_URI ??
      buildPublicUrl(
        publicBaseUrl,
        "/v1/connections/facebook_messages/callback",
      ),
    facebookMessagesWebhookVerifyToken:
      source.FACEBOOK_MESSAGES_WEBHOOK_VERIFY_TOKEN,
    instagramAppId: source.INSTAGRAM_APP_ID,
    instagramAppSecret: source.INSTAGRAM_APP_SECRET,
    instagramRedirectUri: source.INSTAGRAM_REDIRECT_URI ?? oauthRedirectUri,
    // Keep the approved Publishing lane fixed to the two permissions granted
    // through App Review; deployment input cannot broaden that request.
    instagramOAuthScopes: [...INSTAGRAM_OAUTH_SCOPES],
    instagramApiVersion:
      source.INSTAGRAM_API_VERSION ?? DEFAULT_INSTAGRAM_API_VERSION,
    instagramCommentsAppId: source.INSTAGRAM_COMMENTS_APP_ID,
    instagramCommentsAppSecret: source.INSTAGRAM_COMMENTS_APP_SECRET,
    instagramCommentsRedirectUri:
      source.INSTAGRAM_COMMENTS_REDIRECT_URI ??
      buildPublicUrl(
        publicBaseUrl,
        "/v1/connections/instagram_comments/callback",
      ),
    instagramCommentsWebhookVerifyToken:
      source.INSTAGRAM_COMMENTS_WEBHOOK_VERIFY_TOKEN,
    instagramCommentsApiVersion:
      source.INSTAGRAM_COMMENTS_API_VERSION ?? DEFAULT_INSTAGRAM_API_VERSION,
    instagramMessagesAppId: source.INSTAGRAM_MESSAGES_APP_ID,
    instagramMessagesAppSecret: source.INSTAGRAM_MESSAGES_APP_SECRET,
    instagramMessagesRedirectUri:
      source.INSTAGRAM_MESSAGES_REDIRECT_URI ??
      buildPublicUrl(
        publicBaseUrl,
        "/v1/connections/instagram_messages/callback",
      ),
    instagramMessagesWebhookVerifyToken:
      source.INSTAGRAM_MESSAGES_WEBHOOK_VERIFY_TOKEN,
    instagramMessagesApiVersion:
      source.INSTAGRAM_MESSAGES_API_VERSION ?? DEFAULT_INSTAGRAM_API_VERSION,
    tiktokClientKey: source.TIKTOK_CLIENT_KEY,
    tiktokClientSecret: source.TIKTOK_CLIENT_SECRET,
    tiktokRedirectUri: source.TIKTOK_REDIRECT_URI ?? oauthRedirectUri,
    tiktokCommentsClientId: source.TIKTOK_COMMENTS_CLIENT_ID,
    tiktokCommentsClientSecret: source.TIKTOK_COMMENTS_CLIENT_SECRET,
    tiktokCommentsRedirectUri:
      source.TIKTOK_COMMENTS_REDIRECT_URI ??
      buildPublicUrl(publicBaseUrl, "/v1/connections/tiktok_comments/callback"),
    tiktokCommentsApiVersion: source.TIKTOK_COMMENTS_API_VERSION ?? "v1.3",
    linkedinClientId: source.LINKEDIN_CLIENT_ID,
    linkedinClientSecret: source.LINKEDIN_CLIENT_SECRET,
    linkedinRedirectUri: source.LINKEDIN_REDIRECT_URI ?? oauthRedirectUri,
    linkedinOAuthScopes: parseScopeList(source.LINKEDIN_OAUTH_SCOPES) ?? [
      "openid",
      "profile",
      "w_member_social",
    ],
    linkedinApiVersion: source.LINKEDIN_API_VERSION ?? "202610",
    linkedinPagesClientId: source.LINKEDIN_PAGES_CLIENT_ID,
    linkedinPagesClientSecret: source.LINKEDIN_PAGES_CLIENT_SECRET,
    linkedinPagesRedirectUri:
      source.LINKEDIN_PAGES_REDIRECT_URI ?? oauthRedirectUri,
    linkedinPagesOAuthScopes: parseScopeList(
      source.LINKEDIN_PAGES_OAUTH_SCOPES,
    ) ?? ["rw_organization_admin", "w_organization_social"],
    linkedinPagesApiVersion:
      source.LINKEDIN_PAGES_API_VERSION ??
      source.LINKEDIN_API_VERSION ??
      "202610",
    pinterestAppId: source.PINTEREST_APP_ID,
    pinterestAppSecret: source.PINTEREST_APP_SECRET,
    pinterestApiBaseUrl: source.PINTEREST_API_BASE_URL,
    pinterestSandboxBoardIds: parseNumericIdList(
      source.PINTEREST_SANDBOX_BOARD_IDS,
      "PINTEREST_SANDBOX_BOARD_IDS",
    ),
    redditClientId: source.REDDIT_CLIENT_ID,
    redditClientSecret: source.REDDIT_CLIENT_SECRET,
    redditRedirectUri: source.REDDIT_REDIRECT_URI ?? oauthRedirectUri,
    redditUserAgent: source.REDDIT_USER_AGENT,
    discordClientId: source.DISCORD_CLIENT_ID,
    discordClientSecret: source.DISCORD_CLIENT_SECRET,
    discordRedirectUri: source.DISCORD_REDIRECT_URI ?? oauthRedirectUri,
    twitterClientId: source.TWITTER_CLIENT_ID,
    twitterClientSecret: source.TWITTER_CLIENT_SECRET,
    twitterRedirectUri: source.TWITTER_REDIRECT_URI ?? oauthRedirectUri,
    pinterestRedirectUri: source.PINTEREST_REDIRECT_URI ?? oauthRedirectUri,
    threadsAppId: source.THREADS_APP_ID,
    threadsAppSecret: source.THREADS_APP_SECRET,
    threadsRedirectUri: source.THREADS_REDIRECT_URI ?? oauthRedirectUri,
    youtubeClientId: source.YOUTUBE_CLIENT_ID,
    youtubeClientSecret: source.YOUTUBE_CLIENT_SECRET,
    youtubeRedirectUri: source.YOUTUBE_REDIRECT_URI ?? oauthRedirectUri,
    marketingContactStorePath:
      source.MARKETING_CONTACT_STORE_PATH ??
      join(source.DATA_DIR ?? "data", "marketing-contacts.jsonl"),
    klaviyoPrivateApiKey: source.KLAVIYO_PRIVATE_API_KEY,
    klaviyoListId: source.KLAVIYO_LIST_ID,
    resendApiKey: source.RESEND_API_KEY,
    directSendPublishEnabled: source.ENABLE_DIRECT_SEND_PUBLISH === "true",
    resendFromEmail:
      source.RESEND_FROM_EMAIL ?? "Social Fanout <noreply@socialfanout.com>",
    trialEndingEmailMode: parseTrialEndingEmailMode(
      source.TRIAL_ENDING_EMAIL_MODE,
    ),
    trialEndingEmailExclude: source.TRIAL_ENDING_EMAIL_EXCLUDE,
    lifecycleEmailSecret: source.LIFECYCLE_EMAIL_SECRET?.trim() || undefined,
    lifecycleEmailPostalAddress:
      source.LIFECYCLE_EMAIL_POSTAL_ADDRESS?.trim() || undefined,
    anthropicApiKey: source.ANTHROPIC_API_KEY,
    anthropicModel: source.ANTHROPIC_MODEL,
    inboundEmailSharedSecret: source.INBOUND_EMAIL_SHARED_SECRET,
    adminToken: source.ADMIN_TOKEN,
    twilioAccountSid: source.TWILIO_ACCOUNT_SID,
    twilioAuthToken: source.TWILIO_AUTH_TOKEN,
    twilioFromNumber: source.TWILIO_FROM_NUMBER,
    oauthStateSecret,
    providerReadinessOverrides: parseProviderReadinessOverrides(source),
    providerReadinessNotes: parseProviderReadinessNotes(source),
  };
}

const READINESS_ENV_KEYS: Array<[ProviderId, string, string]> = [
  ["meta", "META_READINESS", "META_READINESS_NOTE"],
  ["instagram", "INSTAGRAM_READINESS", "INSTAGRAM_READINESS_NOTE"],
  [
    "instagram_comments",
    "INSTAGRAM_COMMENTS_READINESS",
    "INSTAGRAM_COMMENTS_READINESS_NOTE",
  ],
  [
    "instagram_messages",
    "INSTAGRAM_MESSAGES_READINESS",
    "INSTAGRAM_MESSAGES_READINESS_NOTE",
  ],
  [
    "facebook_comments",
    "FACEBOOK_COMMENTS_READINESS",
    "FACEBOOK_COMMENTS_READINESS_NOTE",
  ],
  [
    "facebook_messages",
    "FACEBOOK_MESSAGES_READINESS",
    "FACEBOOK_MESSAGES_READINESS_NOTE",
  ],
  ["tiktok", "TIKTOK_READINESS", "TIKTOK_READINESS_NOTE"],
  [
    "tiktok_comments",
    "TIKTOK_COMMENTS_READINESS",
    "TIKTOK_COMMENTS_READINESS_NOTE",
  ],
  ["linkedin", "LINKEDIN_READINESS", "LINKEDIN_READINESS_NOTE"],
  [
    "linkedin-pages",
    "LINKEDIN_PAGES_READINESS",
    "LINKEDIN_PAGES_READINESS_NOTE",
  ],
  ["twitter", "TWITTER_READINESS", "TWITTER_READINESS_NOTE"],
  ["pinterest", "PINTEREST_READINESS", "PINTEREST_READINESS_NOTE"],
  ["reddit", "REDDIT_READINESS", "REDDIT_READINESS_NOTE"],
  ["threads", "THREADS_READINESS", "THREADS_READINESS_NOTE"],
  ["discord", "DISCORD_READINESS", "DISCORD_READINESS_NOTE"],
  ["youtube", "YOUTUBE_READINESS", "YOUTUBE_READINESS_NOTE"],
  ["bluesky", "BLUESKY_READINESS", "BLUESKY_READINESS_NOTE"],
];

function parseProviderReadinessOverrides(
  source: NodeJS.ProcessEnv,
): ProviderReadinessOverrides {
  const overrides: ProviderReadinessOverrides = {};
  for (const [providerId, envKey] of READINESS_ENV_KEYS) {
    const status = parseReadinessStatus(source[envKey]);
    if (status) overrides[providerId] = status;
  }
  return overrides;
}

function parseProviderReadinessNotes(
  source: NodeJS.ProcessEnv,
): ProviderReadinessNoteOverrides {
  const notes: ProviderReadinessNoteOverrides = {};
  for (const [providerId, , noteKey] of READINESS_ENV_KEYS) {
    const value = source[noteKey]?.trim();
    if (value) notes[providerId] = value;
  }
  return notes;
}

function parseScopeList(value: string | undefined): string[] | undefined {
  if (!value) return undefined;
  const scopes = value
    .split(/[\s,]+/)
    .map((scope) => scope.trim())
    .filter(Boolean);
  return scopes.length > 0 ? scopes : undefined;
}

export function parseMcpClientSourceMap(
  value: string | undefined,
): Record<string, McpClientSource> {
  if (!value?.trim()) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new Error("MCP_CLIENT_SOURCE_MAP must be valid JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("MCP_CLIENT_SOURCE_MAP must be a JSON object");
  }
  const result: Record<string, McpClientSource> = {};
  for (const [clientId, source] of Object.entries(parsed)) {
    if (
      !clientId.trim() ||
      clientId !== clientId.trim() ||
      clientId.length > 512 ||
      /[\u0000-\u001f\u007f]/.test(clientId)
    ) {
      throw new Error(
        "MCP_CLIENT_SOURCE_MAP client ids must be exact, non-blank identifiers",
      );
    }
    if (
      source !== "claude" &&
      source !== "chatgpt" &&
      source !== "codex" &&
      source !== "unknown"
    ) {
      throw new Error(
        "MCP_CLIENT_SOURCE_MAP values must be claude, chatgpt, codex, or unknown",
      );
    }
    result[clientId] = source;
  }
  return result;
}

export function parseOpenAiAppsChallengeToken(
  value: string | undefined,
): string | undefined {
  if (value === undefined || value === "") return undefined;
  if (/\s/.test(value)) {
    throw new Error(
      "OPENAI_APPS_CHALLENGE_TOKEN must be the exact portal token without whitespace",
    );
  }
  return value;
}

function parseNumericIdList(value: string | undefined, name: string): string[] {
  if (!value) return [];
  const ids = value
    .split(/[\s,]+/)
    .map((id) => id.trim())
    .filter(Boolean);
  for (const id of ids) {
    if (!/^\d+$/.test(id)) {
      throw new Error(`${name} must contain only numeric IDs`);
    }
  }
  return [...new Set(ids)];
}

function buildPublicUrl(
  baseUrl: string | undefined,
  pathname: string,
): string | undefined {
  if (!baseUrl) return undefined;
  const url = new URL(baseUrl);
  url.pathname = pathname;
  url.search = "";
  url.hash = "";
  return url.toString();
}

function buildOpenAiAdsConversionSourceUrl(
  baseUrl: string | undefined,
): string | undefined {
  const value = buildPublicUrl(baseUrl, "/signup");
  if (!value) return undefined;
  const url = new URL(value);
  url.searchParams.set("checkout", "success");
  return url.toString();
}

function commaList(value: string | undefined): string[] {
  return (value ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

/** Absent or malformed unapproved amounts cannot make annual checkout ready. */
function annualAmount(value: string | undefined): number | undefined {
  if (!value || !/^[1-9][0-9]*$/.test(value)) return undefined;
  const amount = Number(value);
  return Number.isSafeInteger(amount) ? amount : undefined;
}
