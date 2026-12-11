/**
 * Supported social platforms.
 *
 * This is the canonical list of platforms our API can target. Individual
 * providers (native adapters, or bridge aggregators) each declare which
 * of these they support via ProviderDescriptor.capabilities.platforms.
 */
export type SocialPlatform =
  | "facebook"
  | "instagram"
  | "threads"
  | "twitter"
  | "linkedin"
  | "tiktok"
  | "youtube"
  | "pinterest"
  | "reddit"
  | "discord"
  | "bluesky"
  | "email"
  | "sms";

export type ProviderId = string;

export type SocialAccount = {
  id: string;
  platform: string;
  displayName: string;
  status: "connected" | "disconnected";
  provider?: ProviderId;
};

export type PublishRequest = {
  /** Explicit automatic comment instruction; handled only by its durable runtime lane. */
  firstComment?: { text: string; commentsConnectionId: string };
  accountId: string;
  platform: SocialPlatform;
  text: string;
  mediaUrls?: string[];
  /** Owned private uploads: IDs only in durable state; never signed URLs. */
  mediaAssetIds?: string[];
  privacyLevel?: string;
  publishMode?: "direct" | "draft";
  /** Explicit URL-based TikTok photo mode, including a single extensionless URL. */
  tiktokMediaType?: "photo";
  allowComment?: boolean;
  allowDuet?: boolean;
  allowStitch?: boolean;
  brandContentToggle?: boolean;
  brandOrganicToggle?: boolean;
  isAiGenerated?: boolean;
  scheduledAt?: string | null;
  dryRun?: boolean;
  pageId?: string;
  /**
   * Optional title/subject. Used as the Pinterest Pin or TikTok photo post title and by
   * email-style providers such as Resend; ignored by platforms without a
   * separate title concept.
   */
  subject?: string;
  /**
   * Optional destination URL. Used as the Pinterest Pin's click-through link;
   * ignored by platforms without a separate link field (put URLs in text).
   */
  link?: string;
  /**
   * Optional explicit provider id. When omitted, the API uses the
   * provider registry's default for the given platform.
   */
  provider?: ProviderId;
  /**
   * Optional connection id. When present, the provider resolves
   * credentials from the stored connection rather than global env.
   */
  connectionId?: string;
  /**
   * Internal safety policy for hosted connectors and explicit single-attempt requests. It is persisted
   * with scheduled work but stripped before calling any social provider.
   */
  connectorRetryPolicy?: "single-attempt";
  /** Exact reviewed native author/board/channel, bound by the strict canonical body. */
  reviewedTarget?: { kind: string; id: string };
};

export type PublishResult = {
  ok: true;
  provider: ProviderId;
  providerPostId: string;
  status: "queued" | "published";
};

export type SocialPublisherAdapter = {
  listAccounts(): Promise<SocialAccount[]>;
  publishPost(request: PublishRequest): Promise<PublishResult>;
};
