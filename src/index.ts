import {initializeOrdinaryTextComments} from './lib/ordinary-text-comment-startup.js';
import {initializeOrdinaryOwnedMediaV2} from './lib/ordinary-owned-v2-startup.js';
import {initializeOrdinaryOwnedMedia} from './lib/ordinary-owned-startup.js';
import {initializePublishQuota} from "./lib/publish-quota-startup.js";
import {initializeFacebookFirstCommentRuntime} from './lib/facebook-first-comment-startup.js';
import {initializeFacebookLifecycle} from './lib/facebook-lifecycle-startup.js';
import {writeOperationalLog} from "./lib/operational-log.js";
import {readMediaOperationsAdmission} from "./lib/media-operations-readiness.js";
import {createMediaUploadFeature} from "./lib/media-upload-feature.js";
import "dotenv/config";
import { parseStrictPublishAcceptance } from "./lib/strict-publish-acceptance.js";
import { parseStrictLinkedInWorkspaces } from "./lib/strict-linkedin-release.js";
import { createApp } from "./app.js";
import { createStripeBillingClient } from "./lib/billing.js";
import { createResendMailer } from "./lib/mailer.js";
import { createAnthropicClient } from "./lib/anthropic.js";
import { createAnalytics } from "./lib/analytics.js";
import { configuredAdminIds } from "./lib/admin-config.js";
import { createErrorLogger } from "./lib/error-log.js";
import { createFileApiKeyStore } from "./lib/api-key-store.js";
import { createApiKeyVault } from "./lib/api-key-vault.js";
import { createMemoryBillingEventStore } from "./lib/billing-event-store.js";
import { createMemoryOpenAiAdsConversionStore } from "./lib/openai-ads-conversion-store.js";
import { createOpenAiAdsConversions } from "./lib/openai-ads-conversions.js";
import { createSupabaseApiKeyStore } from "./lib/supabase-api-key-store.js";
import { createSupabaseBillingEventStore } from "./lib/supabase-billing-event-store.js";
import { createMemoryXUsageStore } from "./lib/x-usage-store.js";
import { createSupabaseXUsageStore } from "./lib/supabase-x-usage-store.js";
import { createSupabaseOpenAiAdsConversionStore } from "./lib/supabase-openai-ads-conversion-store.js";
import { createMemoryCommercialMoneyStore } from "./lib/commercial-money-store.js";
import { createSupabaseCommercialMoneyStore } from "./lib/supabase-commercial-money-store.js";
import { createMemoryConnectionsStore } from "./lib/connections-store.js";
import { createSupabaseConnectionsStore } from "./lib/supabase-connections-store.js";
import { createMemoryEngagementStore } from "./lib/engagement-store.js";
import { createSupabaseEngagementStore } from "./lib/supabase-engagement-store.js";
import { createMemoryInstagramCommentModerationStore } from "./lib/instagram-comment-moderation-store.js";
import { createSupabaseInstagramCommentModerationStore } from "./lib/supabase-instagram-comment-moderation-store.js";
import { createMemoryInstagramMessagesOperationStore } from "./lib/instagram-messages-operation-store.js";
import { createSupabaseInstagramMessagesOperationStore } from "./lib/supabase-instagram-messages-operation-store.js";
import { createMemoryInstagramMessagesSendStore } from "./lib/instagram-messages-send-store.js";
import { createSupabaseInstagramMessagesSendStore } from "./lib/supabase-instagram-messages-send-store.js";
import { loadEnv } from "./lib/env.js";
import {
  createTikTokPhotoRelay,
  tiktokPhotoRelayOrigin,
} from "./lib/tiktok-photo-relay.js";
import { createMemoryRuntimeStore } from "./lib/runtime-store.js";
import { createSupabaseRuntimeStore } from "./lib/supabase-runtime-store.js";
import { startScheduledPublishWorker } from "./lib/scheduled-publish.js";
import { startPublishReconciliationWorker } from "./lib/publish-reconciliation.js";
import {
  notifyConnectionNow,
  startConnectionMaintenance,
  type ReconnectNotifier,
} from "./lib/connection-maintenance.js";
import { createConnectionMaintainers } from "./lib/connection-maintainers.js";
import { createReconnectNotifier } from "./lib/connection-reconnect-notice.js";
import { withGrantFeedback } from "./providers/grant-feedback.js";
import {
  createMemoryLifecycleEmailStore,
  createSupabaseLifecycleEmailStore,
} from "./lib/lifecycle-email-store.js";
import {
  createSupabaseSubjectClassifier,
  createSupabaseUserDirectory,
  parseExclusionList,
  startTrialEndingEmailWorker,
} from "./lib/trial-ending-email.js";
import {
  createMemoryOutboundWebhookStore,
  createWebhookEmitter,
} from "./lib/outbound-webhooks.js";
import { createSupabaseOutboundWebhookStore } from "./lib/supabase-outbound-webhooks-store.js";
import {
  createBlueskyProvider,
  createLiveBlueskyPublishAdapter,
  createLiveBlueskyCredentialVerifier,
  createInstagramProvider,
  createInstagramCommentsProvider,
  createInstagramMessagesProvider,
  createFacebookCommentsProvider,
  createFacebookMessagesProvider,
  createMetaProvider,
  createTikTokProvider,
  createTikTokCommentsProvider,
  createLinkedInProvider,
  createPinterestProvider,
  createRedditProvider,
  createThreadsProvider,
  createTwitterProvider,
  createDiscordProvider,
  createResendProvider,
  createTwilioProvider,
  createYouTubeProvider,
  createLinkedInLoginRefresher,
  createPinterestLoginRefresher,
  createRedditLoginRefresher,
  createTikTokLoginRefresher,
  createTwitterLoginRefresher,
  createYouTubeLoginRefresher,
  createProviderRegistry,
  createRegistryAdapter,
  parseMetaConnectionCredentials,
  parseBlueskyCredentials,
} from "./providers/index.js";

const env = loadEnv();
const tiktokPhotoRelay = createTikTokPhotoRelay({
  secret: env.oauthStateSecret,
  origin: tiktokPhotoRelayOrigin(env.publicBaseUrl),
});
// Default OFF performs no lifecycle/schema request. No external restore attestation
// supplier is established, so explicitly requested guarded mode cannot activate yet.
// No production schema/restore supplier: absent OFF is inert; requested guarded mode fails closed.
const publishQuota=await initializePublishQuota({mode:process.env.PUBLISH_QUOTA_MODE,url:env.supabaseUrl,serviceRoleKey:env.supabaseServiceRoleKey,fetchImpl:fetch});

const facebookLifecycle=await initializeFacebookLifecycle({oauthApps:{meta:env.metaAppId,facebook_comments:env.facebookCommentsAppId,facebook_messages:env.facebookMessagesAppId},mode:process.env.FACEBOOK_LIFECYCLE_MODE,url:env.supabaseUrl,serviceRoleKey:env.supabaseServiceRoleKey});

// Durable storage (connections, API keys, runtime jobs, billing) requires
// Supabase. Without it the app silently falls back to in-memory/file stores
// that are wiped on every restart or redeploy — which looks like "all my
// connections and API keys disappeared." Fail loud at startup so this is never
// a silent surprise in production.
const persistenceConfigured = Boolean(
  env.supabaseUrl && env.supabaseServiceRoleKey,
);
if (!persistenceConfigured) {
  console.warn(
    "\n========================================================================\n" +
      "⚠️  PERSISTENCE NOT CONFIGURED — running with IN-MEMORY / file stores.\n" +
      "    SUPABASE_URL and/or SUPABASE_SERVICE_ROLE_KEY are not set, so\n" +
      "    connections, API keys, runtime jobs, and billing events will be LOST\n" +
      "    on every restart or redeploy. Set both env vars for durable storage.\n" +
      "========================================================================\n",
  );
}

const connectionsStore =
  env.supabaseUrl && env.supabaseServiceRoleKey
    ? createSupabaseConnectionsStore({
        ...(facebookLifecycle?{facebookLifecycle}:{}),
        url: env.supabaseUrl,
        serviceRoleKey: env.supabaseServiceRoleKey,
      })
    : createMemoryConnectionsStore();

const engagementStore =
  env.supabaseUrl && env.supabaseServiceRoleKey
    ? createSupabaseEngagementStore({
        url: env.supabaseUrl,
        serviceRoleKey: env.supabaseServiceRoleKey,
      })
    : createMemoryEngagementStore();

const instagramCommentModerationStore =
  env.supabaseUrl && env.supabaseServiceRoleKey
    ? createSupabaseInstagramCommentModerationStore({
        url: env.supabaseUrl,
        serviceRoleKey: env.supabaseServiceRoleKey,
      })
    : createMemoryInstagramCommentModerationStore();

const instagramMessagesOperationStore =
  env.supabaseUrl && env.supabaseServiceRoleKey
    ? createSupabaseInstagramMessagesOperationStore({
        url: env.supabaseUrl,
        serviceRoleKey: env.supabaseServiceRoleKey,
      })
    : createMemoryInstagramMessagesOperationStore({ connectionsStore });

const instagramMessagesSendStore =
  env.supabaseUrl && env.supabaseServiceRoleKey
    ? createSupabaseInstagramMessagesSendStore({
        url: env.supabaseUrl,
        serviceRoleKey: env.supabaseServiceRoleKey,
      })
    : createMemoryInstagramMessagesSendStore({
        engagementStore,
        connectionsStore,
        operationStore: instagramMessagesOperationStore,
      });

const instagramProviderOptions = {
  appId: env.instagramAppId,
  appSecret: env.instagramAppSecret,
  redirectUri: env.instagramRedirectUri,
  scopes: env.instagramOAuthScopes,
  apiVersion: env.instagramApiVersion,
  connectionsStore,
  resolveCredentials: async (connectionId: string) => {
    return connectionsStore.getCredentials(connectionId);
  },
};
const threadsProviderOptions = {
  appId: env.threadsAppId,
  appSecret: env.threadsAppSecret,
  redirectUri: env.threadsRedirectUri,
  connectionsStore,
  resolveCredentials: async (connectionId: string) => {
    return connectionsStore.getCredentials(connectionId);
  },
};

// Assigned once the mailer and owner directory exist; a publish that reveals a
// rejected login notifies the owner immediately instead of at the next pass.
let reconnectNotifier: ReconnectNotifier | undefined;

const providers = [
  createFacebookCommentsProvider({
    appId: env.facebookCommentsAppId,
    appSecret: env.facebookCommentsAppSecret,
    redirectUri: env.facebookCommentsRedirectUri,
    graphApiVersion: env.metaGraphApiVersion,
    connectionsStore,
  }),
  createFacebookMessagesProvider({
    appId: env.facebookMessagesAppId,
    appSecret: env.facebookMessagesAppSecret,
    redirectUri: env.facebookMessagesRedirectUri,
    graphApiVersion: env.metaGraphApiVersion,
    connectionsStore,
  }),
  createInstagramProvider(instagramProviderOptions),
  createInstagramCommentsProvider({
    appId: env.instagramCommentsAppId,
    appSecret: env.instagramCommentsAppSecret,
    redirectUri: env.instagramCommentsRedirectUri,
    apiVersion: env.instagramCommentsApiVersion,
    connectionsStore,
  }),
  createInstagramMessagesProvider({
    appId: env.instagramMessagesAppId,
    appSecret: env.instagramMessagesAppSecret,
    redirectUri: env.instagramMessagesRedirectUri,
    apiVersion: env.instagramMessagesApiVersion,
    connectionsStore,
    operationStore: instagramMessagesOperationStore,
  }),
  createMetaProvider({
    appId: env.metaAppId,
    appSecret: env.metaAppSecret,
    redirectUri: env.metaRedirectUri,
    graphApiVersion: env.metaGraphApiVersion,
    connectionsStore,
    async resolveCredentials(connectionId) {
      const raw = await connectionsStore.getCredentials(connectionId);
      return parseMetaConnectionCredentials(raw);
    },
  }),
  createTikTokProvider({
    clientKey: env.tiktokClientKey,
    clientSecret: env.tiktokClientSecret,
    redirectUri: env.tiktokRedirectUri,
    connectionsStore,
    resolveCredentials: async (connectionId: string) => {
      return connectionsStore.getCredentials(connectionId);
    },
    photoUrlSigner: tiktokPhotoRelay.signUrl,
  }),
  createTikTokCommentsProvider({
    clientId: env.tiktokCommentsClientId,
    clientSecret: env.tiktokCommentsClientSecret,
    redirectUri: env.tiktokCommentsRedirectUri,
    apiVersion: env.tiktokCommentsApiVersion,
    connectionsStore,
  }),
  createLinkedInProvider({
    clientId: env.linkedinClientId,
    clientSecret: env.linkedinClientSecret,
    redirectUri: env.linkedinRedirectUri,
    scopes: env.linkedinOAuthScopes,
    apiVersion: env.linkedinApiVersion,
    connectionsStore,
    resolveCredentials: async (connectionId: string) => {
      return connectionsStore.getCredentials(connectionId);
    },
  }),
  createLinkedInProvider({
    id: "linkedin-pages",
    name: "LinkedIn Pages",
    clientId: env.linkedinPagesClientId,
    clientSecret: env.linkedinPagesClientSecret,
    redirectUri: env.linkedinPagesRedirectUri,
    scopes: env.linkedinPagesOAuthScopes,
    apiVersion: env.linkedinPagesApiVersion,
    connectionsStore,
    resolveCredentials: async (connectionId: string) => {
      return connectionsStore.getCredentials(connectionId);
    },
  }),
  createTwitterProvider({
    clientId: env.twitterClientId,
    clientSecret: env.twitterClientSecret,
    redirectUri: env.twitterRedirectUri,
    connectionsStore,
    resolveCredentials: async (connectionId: string) => {
      return connectionsStore.getCredentials(connectionId);
    },
  }),
  createPinterestProvider({
    appId: env.pinterestAppId,
    appSecret: env.pinterestAppSecret,
    redirectUri: env.pinterestRedirectUri,
    apiBaseUrl: env.pinterestApiBaseUrl,
    sandboxBoardIds: env.pinterestSandboxBoardIds,
    connectionsStore,
    resolveCredentials: async (connectionId: string) => {
      return connectionsStore.getCredentials(connectionId);
    },
  }),
  createRedditProvider({
    clientId: env.redditClientId,
    clientSecret: env.redditClientSecret,
    redirectUri: env.redditRedirectUri,
    userAgent: env.redditUserAgent,
    connectionsStore,
    resolveCredentials: async (connectionId: string) => {
      return connectionsStore.getCredentials(connectionId);
    },
  }),
  createThreadsProvider(threadsProviderOptions),
  createDiscordProvider({
    clientId: env.discordClientId,
    clientSecret: env.discordClientSecret,
    redirectUri: env.discordRedirectUri,
    connectionsStore,
    resolveWebhookUrl: async (connectionId: string) => {
      const raw = await connectionsStore.getCredentials(connectionId);
      if (!raw) return undefined;
      const url =
        typeof raw.webhookUrl === "string"
          ? raw.webhookUrl
          : typeof raw.webhook_url === "string"
            ? raw.webhook_url
            : undefined;
      if (url) return url;
      const webhookId =
        typeof raw.webhookId === "string"
          ? raw.webhookId
          : typeof raw.webhook_id === "string"
            ? raw.webhook_id
            : undefined;
      const webhookToken =
        typeof raw.webhookToken === "string"
          ? raw.webhookToken
          : typeof raw.webhook_token === "string"
            ? raw.webhook_token
            : undefined;
      return webhookId && webhookToken
        ? `https://discord.com/api/webhooks/${webhookId}/${webhookToken}`
        : undefined;
    },
  }),
  createYouTubeProvider({
    clientId: env.youtubeClientId,
    clientSecret: env.youtubeClientSecret,
    redirectUri: env.youtubeRedirectUri,
    connectionsStore,
    resolveCredentials: async (connectionId: string) => {
      return connectionsStore.getCredentials(connectionId);
    },
  }),
  createBlueskyProvider({
    publishAdapter: createLiveBlueskyPublishAdapter(),
    verifyCredentials: createLiveBlueskyCredentialVerifier(),
    async resolveCredentials(connectionId) {
      const raw = await connectionsStore.getCredentials(connectionId);
      return parseBlueskyCredentials(raw);
    },
  }),
  // Email and SMS publish from the platform's own sender to any recipient
  // the caller names, so they are registered only when explicitly enabled.
  // The transactional mailer below is separate and unaffected.
  ...(env.directSendPublishEnabled
    ? [
        createResendProvider({
          apiKey: env.resendApiKey,
          fromEmail: env.resendFromEmail,
        }),
        createTwilioProvider({
          accountSid: env.twilioAccountSid,
          authToken: env.twilioAuthToken,
          fromNumber: env.twilioFromNumber,
        }),
      ]
    : []),
];

const registry = createProviderRegistry({
  providers: providers.map((provider) =>
    withGrantFeedback(provider, {
      connectionsStore,
      onLoginRejected: ({ provider: providerId, connectionId }) => {
        void notifyConnectionNow(
          { connectionsStore, notifier: reconnectNotifier },
          providerId,
          connectionId,
        ).catch(() => undefined);
      },
    }),
  ),
  // Standalone Business Login for Instagram is the default whenever it is
  // configured. If it is absent, resolve() deliberately falls through to the
  // legacy Page-linked Meta provider so existing Instagram connections keep
  // working during migration.
  platformDefaults: { instagram: "instagram" },
});
const adapter = createRegistryAdapter(registry);
const apiKeyVault = createApiKeyVault(env.apiKeyRevealSecret);
const apiKeyStore =
  env.supabaseUrl && env.supabaseServiceRoleKey
    ? createSupabaseApiKeyStore({
        publishQuotaGuarded: publishQuota?.enabled === true,
        ...(facebookLifecycle?{facebookLifecycle}:{}),
        url: env.supabaseUrl,
        serviceRoleKey: env.supabaseServiceRoleKey,
        ...(apiKeyVault ? { vault: apiKeyVault } : {}),
      })
    : createFileApiKeyStore(env.apiKeyStorePath, {
        publishQuotaGuarded: publishQuota?.enabled === true,
        ...(apiKeyVault ? { vault: apiKeyVault } : {}),
      });
const runtimeStore =
  env.supabaseUrl && env.supabaseServiceRoleKey
    ? createSupabaseRuntimeStore({
        url: env.supabaseUrl,
        serviceRoleKey: env.supabaseServiceRoleKey,
      })
    : createMemoryRuntimeStore();
const billingEventStore =
  env.supabaseUrl && env.supabaseServiceRoleKey
    ? createSupabaseBillingEventStore({
        url: env.supabaseUrl,
        serviceRoleKey: env.supabaseServiceRoleKey,
      })
    : createMemoryBillingEventStore();
const commercialMoneyStore =
  env.supabaseUrl && env.supabaseServiceRoleKey
    ? createSupabaseCommercialMoneyStore({
        url: env.supabaseUrl,
        serviceRoleKey: env.supabaseServiceRoleKey,
      })
    : createMemoryCommercialMoneyStore();
const openAiAdsConversionStore =
  env.supabaseUrl && env.supabaseServiceRoleKey
    ? createSupabaseOpenAiAdsConversionStore({
        url: env.supabaseUrl,
        serviceRoleKey: env.supabaseServiceRoleKey,
      })
    : createMemoryOpenAiAdsConversionStore();
const openAiAdsConversions = createOpenAiAdsConversions({
  store: openAiAdsConversionStore,
  validateOnly: env.openAiAdsCapiValidateOnly,
  ...(env.openAiAdsPixelId ? { pixelId: env.openAiAdsPixelId } : {}),
  ...(env.openAiAdsCapiKey ? { apiKey: env.openAiAdsCapiKey } : {}),
  ...(env.openAiAdsCapiEndpoint ? { endpoint: env.openAiAdsCapiEndpoint } : {}),
  ...(env.openAiAdsConversionSourceUrl
    ? { sourceUrl: env.openAiAdsConversionSourceUrl }
    : {}),
});

const outboundWebhookStore =
  env.supabaseUrl && env.supabaseServiceRoleKey
    ? createSupabaseOutboundWebhookStore({
        url: env.supabaseUrl,
        serviceRoleKey: env.supabaseServiceRoleKey,
      })
    : createMemoryOutboundWebhookStore();

const billingClient = createStripeBillingClient({
  enableCatalogGuard: true,
  annualBilling: env.annualBilling,
  stripeSecretKey: env.stripeSecretKey,
  stripeWebhookSecret: env.stripeWebhookSecret,
  stripePriceId: env.stripePriceId,
  stripeStarterPriceId: env.stripeStarterPriceId,
  stripeBuilderPriceId: env.stripeBuilderPriceId,
  stripeProPriceId: env.stripeProPriceId,
  stripeLegacyBuilderPriceIds: env.stripeLegacyBuilderPriceIds,
  stripeLegacyProPriceIds: env.stripeLegacyProPriceIds,
  stripeXLinkPackPriceId: env.stripeXLinkPackPriceId,
  billingSuccessUrl: env.billingSuccessUrl,
  billingCancelUrl: env.billingCancelUrl,
  billingPortalReturnUrl: env.billingPortalReturnUrl,
  billingPortalConfigurationId: env.billingPortalConfigurationId,
});

void billingClient.checkCatalogReadiness?.().then(result=>console.log(JSON.stringify({event:'billing_catalog_readiness',status:result.status,builder:result.checks.builder.status,pro:result.checks.pro.status,xLinkPack:result.checks.x_link_pack.status}))).catch(()=>console.warn(JSON.stringify({event:'billing_catalog_readiness',status:'degraded'})));

const xUsageStore =
  env.supabaseUrl && env.supabaseServiceRoleKey
    ? createSupabaseXUsageStore({
        url: env.supabaseUrl,
        serviceRoleKey: env.supabaseServiceRoleKey,
      })
    : createMemoryXUsageStore();

const mailer = createResendMailer({
  apiKey: env.resendApiKey,
  fromEmail: env.resendFromEmail,
});

const lifecycleEmailStore =
  env.supabaseUrl && env.supabaseServiceRoleKey
    ? createSupabaseLifecycleEmailStore({
        url: env.supabaseUrl,
        serviceRoleKey: env.supabaseServiceRoleKey,
      })
    : createMemoryLifecycleEmailStore();

const anthropic = createAnthropicClient({
  apiKey: env.anthropicApiKey,
  model: env.anthropicModel,
});

const analytics = createAnalytics({
  supabaseUrl: env.supabaseUrl,
  supabaseServiceRoleKey: env.supabaseServiceRoleKey,
});

const errorLogger = createErrorLogger({
  supabaseUrl: env.supabaseUrl,
  supabaseServiceRoleKey: env.supabaseServiceRoleKey,
});

// Media uploads are disabled by default and require explicit configuration.
let mediaUploadFeature:ReturnType<typeof createMediaUploadFeature>;
try {
  const mediaOperationsAdmission=await readMediaOperationsAdmission({enabled:process.env.MEDIA_UPLOADS_ENABLED==="true",lifecycleReady:!!facebookLifecycle,quotaReady:!!publishQuota,url:env.supabaseUrl,serviceRoleKey:env.supabaseServiceRoleKey,policyVersion:process.env.MEDIA_UPLOADS_RETENTION_POLICY_VERSION,readLifetimeSeconds:Number(process.env.MEDIA_UPLOADS_READ_SECONDS),bucket:process.env.MEDIA_UPLOADS_BUCKET});
  mediaUploadFeature=createMediaUploadFeature({operationsAdmission:mediaOperationsAdmission,graphApiVersion:env.metaGraphApiVersion,enabled:process.env.MEDIA_UPLOADS_ENABLED==="true",url:env.supabaseUrl,serviceRoleKey:env.supabaseServiceRoleKey,bucket:process.env.MEDIA_UPLOADS_BUCKET,
    ownerBytes:Number(process.env.MEDIA_UPLOADS_OWNER_BYTES),globalBytes:Number(process.env.MEDIA_UPLOADS_GLOBAL_BYTES),pendingPerOwner:Number(process.env.MEDIA_UPLOADS_PENDING_PER_OWNER),readLifetimeSeconds:Number(process.env.MEDIA_UPLOADS_READ_SECONDS),allowedOwnerKeyIds:(process.env.MEDIA_UPLOADS_ALLOWED_KEY_IDS??"").split(",").map(value=>value.trim()).filter(Boolean)});
} catch { writeOperationalLog("error","media_upload_configuration_unavailable"); }

// Separate ordinary protocol. Never inherits or weakens guarded activation.
let ordinaryOwned:Awaited<ReturnType<typeof initializeOrdinaryOwnedMedia>>={};
try{ordinaryOwned=await initializeOrdinaryOwnedMedia({mode:process.env.ORDINARY_OWNED_MEDIA_PROTOCOL==='v2'?'off':process.env.ORDINARY_OWNED_MEDIA_MODE,url:env.supabaseUrl,serviceRoleKey:env.supabaseServiceRoleKey,bucket:process.env.ORDINARY_OWNED_MEDIA_BUCKET,policyVersion:process.env.ORDINARY_OWNED_MEDIA_POLICY_VERSION,readLifetimeSeconds:Number(process.env.ORDINARY_OWNED_MEDIA_READ_SECONDS),graphApiVersion:env.metaGraphApiVersion,guardedEnabled:!!publishQuota});}catch{writeOperationalLog('error','ordinary_owned_media_held');}

let ordinaryOwnedV2:Awaited<ReturnType<typeof initializeOrdinaryOwnedMediaV2>>={};
try{ordinaryOwnedV2=await initializeOrdinaryOwnedMediaV2({firstCommentMode:process.env.ORDINARY_FIRST_COMMENT_MODE,connectionsStore,apiKeyStore,mode:process.env.ORDINARY_OWNED_MEDIA_PROTOCOL==='v2'?process.env.ORDINARY_OWNED_MEDIA_MODE:'off',url:env.supabaseUrl,serviceRoleKey:env.supabaseServiceRoleKey,bucket:process.env.ORDINARY_OWNED_MEDIA_BUCKET,policyVersion:process.env.ORDINARY_OWNED_MEDIA_POLICY_VERSION,readLifetimeSeconds:Number(process.env.ORDINARY_OWNED_MEDIA_READ_SECONDS),graphApiVersion:env.metaGraphApiVersion,guardedEnabled:!!publishQuota});}catch{writeOperationalLog('error','ordinary_owned_v2_held');}

let ordinaryTextComments:Awaited<ReturnType<typeof initializeOrdinaryTextComments>>;
try{ordinaryTextComments=await initializeOrdinaryTextComments({mode:process.env.ORDINARY_TEXT_COMMENT_MODE,url:env.supabaseUrl,serviceRoleKey:env.supabaseServiceRoleKey,apiKeyStore,graphApiVersion:env.metaGraphApiVersion,guardedEnabled:!!publishQuota});}catch{writeOperationalLog('error','ordinary_text_comment_held');}

// Composition is exposed only after both existing guarded readiness gates; no production restore supplier exists.
const firstCommentRuntime=await initializeFacebookFirstCommentRuntime({mode:process.env.FACEBOOK_FIRST_COMMENT_MODE,publishQuota,ownedImage:mediaUploadFeature?.ownedFirstComment,url:env.supabaseUrl,serviceRoleKey:env.supabaseServiceRoleKey,fetchImpl:fetch,graphApiVersion:env.metaGraphApiVersion});

const app = createApp({
  tiktokPhotoRelayRouter: tiktokPhotoRelay.router,
  facebookOAuthEnrollment: facebookLifecycle?.oauthEnrollment,
  publishQuota,
  firstCommentRuntime,
  ordinaryTextComments,
  mediaUploadFeature,
  ordinaryOwnedMedia:ordinaryOwned.feature,
  ordinaryOwnedMediaV2:ordinaryOwnedV2.feature,
  strictPublishAcceptance: parseStrictPublishAcceptance(process.env.STRICT_PUBLISH_ACCEPTANCE),
  strictPublishLinkedInWorkspaces: parseStrictLinkedInWorkspaces(process.env.STRICT_PUBLISH_LINKEDIN_WORKSPACES),
  strictPublishEnabled: process.env.STRICT_PUBLISH_ENABLED === "true",
  apiKeys: env.apiKeys,
  adapter,
  apiKeyStore,
  runtimeStore,
  billingEventStore,
  commercialMoneyStore,
  xUsageStore,
  connectionsStore,
  providerRegistry: registry,
  providerReadinessOverrides: env.providerReadinessOverrides,
  providerReadinessNotes: env.providerReadinessNotes,
  metaOAuth: {
    appId: env.metaAppId,
    appSecret: env.metaAppSecret,
    redirectUri: env.metaRedirectUri,
    graphApiVersion: env.metaGraphApiVersion,
  },
  metaWebhookVerifyToken: env.metaWebhookVerifyToken,
  facebookCommentsOAuth: {
    appId: env.facebookCommentsAppId,
    appSecret: env.facebookCommentsAppSecret,
    graphApiVersion: env.metaGraphApiVersion,
  },
  facebookCommentsWebhookVerifyToken: env.facebookCommentsWebhookVerifyToken,
  facebookMessagesOAuth: {
    appId: env.facebookMessagesAppId,
    appSecret: env.facebookMessagesAppSecret,
    graphApiVersion: env.metaGraphApiVersion,
  },
  facebookMessagesWebhookVerifyToken: env.facebookMessagesWebhookVerifyToken,
  instagramOAuth: {
    appSecret: env.instagramAppSecret,
    apiVersion: env.instagramApiVersion,
  },
  instagramCommentsOAuth: {
    appSecret: env.instagramCommentsAppSecret,
    apiVersion: env.instagramCommentsApiVersion,
  },
  instagramCommentsWebhookVerifyToken: env.instagramCommentsWebhookVerifyToken,
  instagramMessagesOAuth: {
    appSecret: env.instagramMessagesAppSecret,
    apiVersion: env.instagramMessagesApiVersion,
  },
  instagramMessagesWebhookVerifyToken: env.instagramMessagesWebhookVerifyToken,
  tiktokCommentsOAuth: {
    clientId: env.tiktokCommentsClientId,
    clientSecret: env.tiktokCommentsClientSecret,
    apiVersion: env.tiktokCommentsApiVersion,
  },
  metaDataDeletionSecrets: {
    instagram: env.instagramAppSecret,
    threads: env.threadsAppSecret,
  },
  billingClient,
  openAiAdsConversions,
  billingInternalToken: env.billingInternalToken,
  mailer,
  anthropic,
  analytics,
  errorLogger,
  ...(env.inboundEmailSharedSecret
    ? { inboundEmailSharedSecret: env.inboundEmailSharedSecret }
    : {}),
  ...(env.adminToken ? { adminToken: env.adminToken } : {}),
  adminOwnerUserIds: configuredAdminIds(process.env.ADMIN_OWNER_USER_IDS),
  adminQaFeedbackIds: configuredAdminIds(process.env.ADMIN_QA_FEEDBACK_IDS),
  ...(env.publicBaseUrl
    ? { dashboardUrl: `${env.publicBaseUrl.replace(/\/$/, "")}/dashboard` }
    : {}),
  oauthStateSecret: env.oauthStateSecret,
  musaPublicKey: env.musaPublicKey,
  mcpClientSourceMap: env.mcpClientSourceMap,
  openAiAppsChallengeToken: env.openAiAppsChallengeToken,
  publicConfig: {
    supabaseUrl: env.supabaseUrl,
    supabaseAnonKey: env.supabaseAnonKey,
  },
  supabaseServiceRoleKey: env.supabaseServiceRoleKey,
  outboundWebhookStore,
  engagementStore,
  instagramCommentModerationStore,
  instagramMessagesOperationStore,
  instagramMessagesSendStore,
  enableRateLimiting: true,
  lifecycleEmailStore,
  ...(env.lifecycleEmailSecret
    ? { lifecycleEmailSecret: env.lifecycleEmailSecret }
    : {}),
  marketing: {
    contactStorePath: env.marketingContactStorePath,
    klaviyoPrivateApiKey: env.klaviyoPrivateApiKey,
    klaviyoListId: env.klaviyoListId,
    analytics,
  },
});

const server = app.listen(env.port, () => {
  console.log(`social-publisher-api listening on port ${env.port}`);
});

const emitWorkerWebhook = createWebhookEmitter(outboundWebhookStore);
// Cleanup never publishes, including HOLD and unknown native outcomes.
const ordinaryOwnedCleanupTimer=ordinaryOwned.cleanup?setInterval(()=>{void ordinaryOwned.cleanup!.runOnce().catch(()=>writeOperationalLog('error','ordinary_owned_cleanup_pending'));},60000):undefined;
ordinaryOwnedCleanupTimer?.unref();
const ordinaryOwnedV2CleanupTimer=ordinaryOwnedV2.cleanup?setInterval(()=>{void ordinaryOwnedV2.cleanup!.runOnce().catch(()=>writeOperationalLog('error','ordinary_owned_v2_cleanup_pending'));},60000):undefined;
ordinaryOwnedV2CleanupTimer?.unref();
const ordinaryOwnedV2DispatchTimer=ordinaryOwnedV2.feature||ordinaryTextComments?setInterval(()=>{void ordinaryOwnedV2.feature?.runOnce().catch(()=>writeOperationalLog('error','ordinary_owned_v2_dispatch_pending'));void ordinaryTextComments?.runOnce().catch(()=>writeOperationalLog('error','ordinary_text_comment_pending'));},1000):undefined;
ordinaryOwnedV2DispatchTimer?.unref();

// Scheduled-publish tick worker — promotes due jobs once a minute and
// fans publish.accepted / publish.succeeded / publish.failed to outbound
// webhook subscribers
// under the API key that originally created the scheduled job.
const stopScheduledWorker = startScheduledPublishWorker({
  connectionsStore,
  publishQuota,
  firstCommentRuntime,
  mediaPublishing:mediaUploadFeature?.publishing,
  runtimeStore,
  adapter,
  providerRegistry: registry,
  apiKeyStore,
  xUsageStore,
  emitWebhook: emitWorkerWebhook,
});
const stopPublishReconciliationWorker = startPublishReconciliationWorker({
  mediaReceipts:mediaUploadFeature?.receipts,
  mediaCleanup:mediaUploadFeature?.cleanup,
  runtimeStore,
  providerRegistry: registry,
  emitWebhook: emitWorkerWebhook,
  analytics,
});
// One worker keeps every lane's login usable: renews before expiry even when a
// lane is idle, checks that Meta still accepts each login, marks unrenewable
// grants reconnect_required, and emails the owner once per broken login.
reconnectNotifier =
  env.supabaseUrl && env.supabaseServiceRoleKey
    ? createReconnectNotifier({
        connectionsStore,
        apiKeyStore,
        resolveUser: createSupabaseUserDirectory({
          url: env.supabaseUrl,
          serviceRoleKey: env.supabaseServiceRoleKey,
        }),
        mailer,
        dashboardUrl: `${
          env.publicBaseUrl
            ? new URL(env.publicBaseUrl).origin
            : "https://socialfanout.com"
        }/dashboard`,
        providerName: (id) => registry.get(id)?.descriptor.name ?? id,
      })
    : undefined;
const stopConnectionMaintenance = startConnectionMaintenance({
  connectionsStore,
  notifier: reconnectNotifier,
  maintainers: createConnectionMaintainers({
    connectionsStore,
    instagram: instagramProviderOptions,
    threads: threadsProviderOptions,
    meta: { graphApiVersion: env.metaGraphApiVersion },
    facebookComments: {
      appId: env.facebookCommentsAppId,
      appSecret: env.facebookCommentsAppSecret,
      graphApiVersion: env.metaGraphApiVersion,
    },
    facebookMessages: {
      appId: env.facebookMessagesAppId,
      appSecret: env.facebookMessagesAppSecret,
      graphApiVersion: env.metaGraphApiVersion,
    },
    instagramComments: { apiVersion: env.instagramCommentsApiVersion },
    instagramMessages: {
      operationStore: instagramMessagesOperationStore,
      apiKeyStore,
      apiVersion: env.instagramMessagesApiVersion,
    },
    loginRefreshers: {
      twitter: createTwitterLoginRefresher({
        clientId: env.twitterClientId,
        clientSecret: env.twitterClientSecret,
      }),
      youtube: createYouTubeLoginRefresher({
        clientId: env.youtubeClientId,
        clientSecret: env.youtubeClientSecret,
      }),
      reddit: createRedditLoginRefresher({
        clientId: env.redditClientId,
        clientSecret: env.redditClientSecret,
        userAgent: env.redditUserAgent,
      }),
      pinterest: createPinterestLoginRefresher({
        appId: env.pinterestAppId,
        appSecret: env.pinterestAppSecret,
        apiBaseUrl: env.pinterestApiBaseUrl,
      }),
      tiktok: createTikTokLoginRefresher({
        clientKey: env.tiktokClientKey,
        clientSecret: env.tiktokClientSecret,
      }),
      "linkedin-pages": createLinkedInLoginRefresher({
        clientId: env.linkedinPagesClientId,
        clientSecret: env.linkedinPagesClientSecret,
      }),
    },
  }),
});

// Day-5-of-7 trial reminder. OFF unless TRIAL_ENDING_EMAIL_MODE is dry_run or
// send, and never without Supabase: the send ledger must survive restarts and
// be shared by every instance so a key is never emailed twice.
if (env.trialEndingEmailMode !== "off" && !persistenceConfigured) {
  console.warn(
    "[trial-ending-email] TRIAL_ENDING_EMAIL_MODE is set but Supabase persistence is not; the worker stays off.",
  );
}
const stopTrialEndingEmailWorker =
  env.trialEndingEmailMode !== "off" &&
  env.supabaseUrl &&
  env.supabaseServiceRoleKey
    ? startTrialEndingEmailWorker({
        mode: env.trialEndingEmailMode,
        apiKeyStore,
        connectionsStore,
        lifecycleEmailStore,
        classifySubjects: createSupabaseSubjectClassifier({
          url: env.supabaseUrl,
          serviceRoleKey: env.supabaseServiceRoleKey,
        }),
        resolveUser: createSupabaseUserDirectory({
          url: env.supabaseUrl,
          serviceRoleKey: env.supabaseServiceRoleKey,
        }),
        mailer,
        exclusions: parseExclusionList(env.trialEndingEmailExclude),
        ...(env.lifecycleEmailSecret
          ? { lifecycleSecret: env.lifecycleEmailSecret }
          : {}),
        ...(env.lifecycleEmailPostalAddress
          ? { postalAddress: env.lifecycleEmailPostalAddress }
          : {}),
        publicBaseUrl: env.publicBaseUrl
          ? new URL(env.publicBaseUrl).origin
          : "https://socialfanout.com",
      })
    : () => undefined;

let shuttingDown = false;

function logProcessEvent(
  level: "info" | "fatal",
  event: string,
  detail?: unknown,
): void {
  const error = detail instanceof Error ? detail : undefined;
  console[level === "fatal" ? "error" : "log"](
    JSON.stringify({
      level,
      event,
      message: error ? error.message : String(detail ?? event),
      errorName: error?.name,
      stack: error?.stack,
    }),
  );
}

function shutdown(exitCode: number, reason: string): void {
  if (shuttingDown) return;
  shuttingDown = true;
  logProcessEvent(exitCode === 0 ? "info" : "fatal", "shutdown", reason);

  stopScheduledWorker();
  stopPublishReconciliationWorker();
  stopConnectionMaintenance();
  stopTrialEndingEmailWorker();

  const forceExit = setTimeout(() => process.exit(exitCode), 10_000);
  forceExit.unref();

  server.close((error) => {
    if (error) {
      logProcessEvent("fatal", "shutdown_error", error);
      process.exit(1);
    }
    process.exit(exitCode);
  });
}

process.on("unhandledRejection", (reason) => {
  logProcessEvent("fatal", "unhandled_rejection", reason);
  shutdown(1, "unhandled_rejection");
});

process.on("uncaughtException", (error) => {
  logProcessEvent("fatal", "uncaught_exception", error);
  shutdown(1, "uncaught_exception");
});

process.on("SIGTERM", () => {
  shutdown(0, "SIGTERM");
});

process.on("SIGINT", () => {
  shutdown(0, "SIGINT");
});
// build-bust 1778321799
