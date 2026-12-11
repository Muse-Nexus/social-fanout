import type { LinkedInReviewBinding } from '../lib/linkedin-review-scope.js';
import type { LinkedInEngagement } from "../lib/linkedin-engagement.js";
import type {
  ProviderId,
  PublishRequest,
  PublishResult,
  SocialAccount,
  SocialPlatform
} from "../adapters/types.js";

/**
 * Provider kind.
 *
 * - "native"  — direct integration with a platform's own API. This is the
 *   long-term product surface for Social Publisher API.
 * - "bridge"  — a temporary upstream aggregator used only internally while
 *   native connectors are built. Bridges are NOT sold to end users as part of
 *   the API product. (No bridge is currently registered — all live providers
 *   are native.)
 */
export type ProviderKind = "native" | "bridge";

export type PublishingFormat = {
  id: "text" | "image" | "images" | "video" | "reel" | "video_direct" | "video_draft" | "link" | "image_embeds" | "carousel" | "photos";
  media: { min: number; max: number };
  maxBytesPerMedia?: number;
};

export type ProviderPublishingContract = {
  platform: SocialPlatform;
  formats: PublishingFormat[];
  mediaOverflow: "rejected" | "not_applicable";
  requiredFields: Array<{ field: "pageId" | "privacyLevel" | "accountId"; when: string; description: string }>;
  /** null means no local text limit declared; it never means unlimited. */
  textLimit: { max: number; unit: "utf16_code_units" | "twitter_weighted_characters" } | null;
  scheduling: { supported: boolean; mode: "server_queue" | "none" };
  receipt: { adapterStates: Array<"published" | "queued">; confirmation: "adapter_reported"; notes: string };
  limitations: string[];
};

export type ProviderCapabilities = {
  /** Read-only adapter contract. Omitted means unknown, not unsupported. */
  publishing?: ProviderPublishingContract[];
  /** Audited adapter performs at most one social creation dispatch per invocation. */
  strictPublish?: { version: "strict-v1"; maxMedia: number; minMedia: number; receipt: "provider_reported" };

  platforms: SocialPlatform[];
  supportsPublishText: boolean;
  supportsMedia: boolean;
  supportsSchedule: boolean;
  /** Provider can read current engagement metrics for authored posts. */
  supportsPostMetrics?: boolean;
  /** Transient comments/reactions for an owned native post; no durable ingestion. */
  supportsPostEngagement?: boolean;
};

export type ProviderDescriptor = {
  id: ProviderId;
  name: string;
  kind: ProviderKind;
  capabilities: ProviderCapabilities;
  /** True when the process has what it needs (keys/env) to use this provider. */
  configured: boolean;
};

/**
 * Result of a connect-time credential check. `ok:false` carries a stable
 * machine code plus a human message safe to surface to the connecting user.
 */
export type ConnectionCredentialValidation =
  | { ok: true }
  | { ok: false; code: string; message: string };

export type ProviderPublishingTarget = {
  id: string;
  name: string;
  /** Optional provider-owned label shown live for destination disambiguation. */
  ownerUsername?: string;
};

export type PinterestPinVerificationRequest = {
  connectionId: string;
  pinId: string;
  expectedBoardId: string;
  expectedOwnerUsername: string;
  expectedTitle: string;
  expectedDescription: string;
};

export type PinterestPinVerificationReceipt = {
  ok: boolean;
  provider: "pinterest";
  requestCount: 1;
  proofScope: "metadata_only";
  requiresNativeImageVerification: true;
  pin: {
    id: string | null;
    boardId: string | null;
    boardOwnerUsername: string | null;
    isOwner: boolean | null;
    title: string | null;
    description: string | null;
    link: string | null;
    mediaType: string | null;
    nativeUrl: string;
  };
  matches: {
    id: boolean;
    boardId: boolean;
    ownerUsername: boolean;
    isOwner: boolean;
    title: boolean;
    description: boolean;
    imageMedia: boolean;
  };
};

export type ProviderPostMetricValues = {
  impressions: number | null;
  likes: number | null;
  saves: number | null;
  comments: number | null;
  shares: number | null;
  clicks: number | null;
};

export type ProviderPostMetrics = {
  providerPostId: string;
  metrics: ProviderPostMetricValues;
  /** Provider field family used for the snapshot, e.g. x.public_metrics. */
  source: string;
};

export type ProviderPostMetricsRequest = {
  connectionId: string;
  providerPostIds: string[];
};

export type ProviderAccountMediaType =
  | "IMAGE"
  | "VIDEO"
  | "CAROUSEL_ALBUM";

export type ProviderAccountMediaAsset = {
  id: string;
  mediaType: ProviderAccountMediaType;
  mediaUrl?: string;
  thumbnailUrl?: string;
};

/**
 * Current media returned directly from a connected provider account. The
 * payload is deliberately transient: callers may render it, but SocialFanout
 * does not persist CDN asset URLs or copy a client's media library.
 */
export type ProviderAccountMedia = ProviderAccountMediaAsset & {
  caption?: string;
  permalink?: string;
  timestamp?: string;
  username?: string;
  altText?: string;
  children?: ProviderAccountMediaAsset[];
};

export type ProviderAccountMediaRequest = {
  connectionId: string;
  /** Bounded by the authenticated route; omitted for a single-media lookup. */
  limit?: number;
  /** Provider-owned media id for a fresh single-item lookup. */
  mediaId?: string;
};

export type ProviderPublishStatusRequest = {
  connectionId: string;
  providerPostId: string;
};

export type ProviderPublishStatus =
  | {
      status: "processing";
      providerStatus: string;
    }
  | {
      status: "published";
      providerStatus: string;
    }
  | {
      status: "failed" | "action_required";
      providerStatus: string;
      message: string;
    };

export type StrictPublishTarget = {
  platform: SocialPlatform;
  kind: "member" | "organization" | "account" | "page" | "board" | "profile" | "channel";
  label?: string;
  pageId?: string;
  id: string;
};

export type Provider = {
  descriptor: ProviderDescriptor;
  getPostEngagement?(input: { postUrn: string; credentials: Record<string, unknown> }): Promise<LinkedInEngagement>;
  /** Receipt-bound read of the public post URL when the receipt id does not encode one. Never creates a post. */
  getPostPermalink?(input: { postId: string; credentials: Record<string, unknown> }): Promise<string>;
  listAccounts(): Promise<SocialAccount[]>;
  publishPost(request: PublishRequest): Promise<PublishResult>;
  /** Uses an in-memory snapshot authorized by the atomic strict claim. Never re-resolve a retargetable connection. */
  publishStrictPost?(request: PublishRequest, credentials: Record<string, unknown>): Promise<PublishResult>;
  /** Frozen credential read; may read current provider-owned targets, never creates a post. */
  listStrictPublishTargets?(credentials: Record<string, unknown>, connectionId: string): Promise<StrictPublishTarget[]>;
  /** Pure projection of the exact native author resolver; no provider HTTP or profile data. */
  resolveStrictPublishTarget?(credentials: Record<string, unknown>): StrictPublishTarget | undefined;
  /**
   * Resolve a provider-accepted asynchronous publish receipt into a current
   * outcome. Providers that return only terminal publish results omit this.
   */
  getPublishStatus?(
    request: ProviderPublishStatusRequest,
  ): Promise<ProviderPublishStatus>;
  /**
   * Fetch a current, non-persisted metrics snapshot for authored posts.
   * Implementations must return null for unavailable metrics, never a
   * fabricated zero.
   */
  getPostMetrics?(
    request: ProviderPostMetricsRequest,
  ): Promise<ProviderPostMetrics[]>;
  /**
   * Fetch a current, non-persisted media snapshot for a connected account.
   * Implementations must never return provider access tokens.
   */
  getAccountMedia?(
    request: ProviderAccountMediaRequest,
  ): Promise<ProviderAccountMedia[]>;
  /**
   * Optional connect-time credential validation. When present, the
   * connections route runs it BEFORE persisting a new connection, so bad
   * credentials are rejected up front with a clear error instead of being
   * silently saved and then failing at publish. Implementations should do a
   * fast keyless/format check first and may additionally perform a live
   * authentication check.
   */
  validateConnectionCredentials?(
    credentials: Record<string, unknown>,
  ): Promise<ConnectionCredentialValidation>;
  /**
   * Optional live destination lookup for providers that publish beneath an
   * account-level connection (for example, Pinterest Boards). Results must be
   * safe display metadata only; never return provider credentials.
   */
  listPublishingTargets?(
    connectionId: string,
  ): Promise<ProviderPublishingTarget[]>;
  /** Pinterest-only, read-only proof for an immediately returned Pin id. */
  verifyPinterestPin?(
    request: PinterestPinVerificationRequest,
  ): Promise<PinterestPinVerificationReceipt>;
};


export type OAuthStartContext = {
  linkedInReview?: LinkedInReviewBinding;
  apiKeyFingerprint: string;
  returnTo?: string;
  /** Optional least-privilege OAuth lane selected by the connecting user. */
  useCase?: string;
};

export type OAuthCallbackContext = {
  /** Trusted durable callback capture; never derived from public query fields. */
  facebookOAuthEnrollment?: {capture:import('../lib/facebook-oauth-enrollment.js').FacebookOAuthEnrollmentCapture;enrollment:import('../lib/facebook-oauth-enrollment.js').FacebookOAuthEnrollment};
  linkedInReview?: LinkedInReviewBinding;
  code: string;
  state: string;
  apiKeyFingerprint: string;
  /**
   * Canonical username required by a delegated Instagram handoff. Providers
   * must verify this before persisting or rotating any connection.
   */
  expectedAccountHandle?: string;
  /** Signed OAuth lane copied from the start request. */
  useCase?: string;
  /** Exact owned connection whose provider credentials should be rotated. */
  replaceConnectionId?: string;
  /** PKCE code verifier — required for providers that use PKCE (e.g. Twitter/X). */
  pkceCodeVerifier?: string;
};

export type OAuthStartResult = {
  authorizationUrl: string;
  state: string;
};

export type OAuthCallbackResult = {
  ok: true;
  provider: ProviderId;
  user?: Record<string, unknown>;
  accounts?: Record<string, unknown>[];
  connection?: Record<string, unknown>;
  connections?: Record<string, unknown>[];
  token?: Record<string, unknown>;
};

export type OAuthProvider = Provider & {
  startOAuth(context: OAuthStartContext): Promise<OAuthStartResult>;
  handleOAuthCallback(context: OAuthCallbackContext): Promise<OAuthCallbackResult>;
};

export function supportsOAuth(provider: Provider): provider is OAuthProvider {
  return (
    typeof (provider as Partial<OAuthProvider>).startOAuth === "function" &&
    typeof (provider as Partial<OAuthProvider>).handleOAuthCallback === "function"
  );
}

export type ProviderRegistry = {
  list(): ProviderDescriptor[];
  get(id: ProviderId): Provider | undefined;
  /** Returns the best provider for a platform, preferring native > bridge. */
  resolve(platform: SocialPlatform, preferredId?: ProviderId): Provider | undefined;
};
