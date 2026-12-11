import { DISCORD_IMAGE_EMBED_LIMIT, PUBLISHING_CONTRACTS } from "./publishing-capabilities.js";
import { fetchSafePublicUrl } from "../lib/ssrf.js";
import { randomBytes } from "node:crypto";
import type {
  PublishRequest,
  PublishResult,
  SocialAccount,
} from "../adapters/types.js";
import type { ConnectionsStore } from "../lib/connections-store.js";
import type {
  OAuthCallbackContext,
  OAuthCallbackResult,
  OAuthProvider,
  OAuthStartContext,
  OAuthStartResult,
  ProviderDescriptor,
} from "./types.js";

export type DiscordProviderOptions = {
  clientId?: string;
  clientSecret?: string;
  redirectUri?: string;
  connectionsStore?: ConnectionsStore;
  fetchImpl?: typeof fetch;
  /**
   * Resolves the webhook URL to post to. Receives the request's
   * connectionId (used to look up a stored webhook URL) and falls back to
   * a webhook URL passed inline via request.accountId when present.
   */
  resolveWebhookUrl?: (connectionId: string) => Promise<string | undefined>;
};

type DiscordTokenResponse = {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  scope?: string;
  token_type?: string;
  webhook?: DiscordWebhook;
  error?: string;
  error_description?: string;
  message?: string;
};

type DiscordWebhook = {
  id?: string;
  token?: string;
  url?: string;
  channel_id?: string;
  guild_id?: string;
  application_id?: string;
  name?: string | null;
  avatar?: string | null;
  type?: number;
};

type DiscordUser = {
  id?: string;
  username?: string;
  global_name?: string | null;
  discriminator?: string;
};

const descriptorBase: Omit<ProviderDescriptor, "configured"> = {
  id: "discord",
  name: "Discord",
  kind: "native",
  capabilities: {
    publishing: PUBLISHING_CONTRACTS.discord,
    strictPublish: { version: "strict-v1", minMedia: 0, maxMedia: 4, receipt: "provider_reported" },
    platforms: ["discord"],
    supportsPublishText: true,
    supportsMedia: true,
    supportsSchedule: false,
  },
};

const DISCORD_WEBHOOK_PATTERN =
  /^https:\/\/(?:discord\.com|discordapp\.com)\/api\/webhooks\/[\w-]+\/[\w-]+/i;

export function createDiscordProvider(
  options: DiscordProviderOptions = {},
): OAuthProvider {
  const fetchImpl = options.fetchImpl ?? fetch;

  return {
    descriptor: { ...descriptorBase, configured: true },

    async listAccounts(): Promise<SocialAccount[]> {
      return [];
    },

    async listStrictPublishTargets(credentials) {
      const { channelId } = await strictDiscordWebhook(credentials, fetchImpl);
      return [{ platform: "discord", kind: "channel", id: channelId }];
    },
    async publishStrictPost(request, credentials) {
      if (request.platform !== "discord" || !request.connectionId || request.text.length > 2000 || (request.mediaUrls?.length ?? 0) > 4) throw new Error("Invalid reviewed Discord post");
      const { url, channelId } = await strictDiscordWebhook(credentials, fetchImpl);
      if (request.reviewedTarget?.kind !== "channel" || request.reviewedTarget.id !== channelId) throw new Error("Discord channel changed");
      url.search = "?wait=true";
      const form = new FormData();
      const attachments = [];
      for (const [i, mediaUrl] of (request.mediaUrls ?? []).entries()) {
        const image = await fetchSafePublicUrl(mediaUrl, { fetchImpl: options.fetchImpl, maxBytes: 5 * 1024 * 1024 });
        if (!image.ok) throw new Error("Reviewed image unavailable");
        const blob = await image.blob();
        const ext = ({ "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp" } as Record<string,string>)[blob.type];
        if (!ext || blob.size > 5 * 1024 * 1024) throw new Error("Reviewed image format unavailable");
        const filename = `artwork-${i + 1}.${ext}`;
        form.set(`files[${i}]`, blob, filename);
        attachments.push({ id: i, filename });
      }
      form.set("payload_json", JSON.stringify({ content: request.text, allowed_mentions: { parse: [] }, attachments }));
      // One native message creation; never replace a missing/ambiguous receipt with a placeholder.
      const reply = await fetchImpl(url, { method: "POST", body: form, redirect: "error" });
      const payload = await reply.json() as { id?: string };
      if (!reply.ok || typeof payload.id !== "string" || !/^\d+$/.test(payload.id)) throw new Error("Discord message receipt unavailable");
      return { ok: true, provider: "discord", providerPostId: payload.id, status: "published" };
    },

    async publishPost(request: PublishRequest): Promise<PublishResult> {
      if ((request.mediaUrls?.length ?? 0) > DISCORD_IMAGE_EMBED_LIMIT) {
        throw new Error(`Discord publish supports at most ${DISCORD_IMAGE_EMBED_LIMIT} media URLs`);
      }
      if (request.platform !== "discord") {
        throw new Error(
          `Discord provider cannot publish to platform "${request.platform}"`,
        );
      }

      const webhookUrl = await resolveDiscordWebhook(request, options);
      if (!webhookUrl) {
        throw new Error(
          "Discord publish requires a webhook URL — pass it as accountId or store it on the connection",
        );
      }
      if (!DISCORD_WEBHOOK_PATTERN.test(webhookUrl)) {
        throw new Error(
          "Discord webhook URL must start with https://discord.com/api/webhooks/",
        );
      }

      const text = typeof request.text === "string" ? request.text.trim() : "";
      const mediaUrls = (request.mediaUrls ?? []).filter(
        (url) => typeof url === "string" && url.length > 0,
      );

      if (!text && mediaUrls.length === 0) {
        throw new Error(
          "Discord publish requires either text or at least one mediaUrl",
        );
      }

      const body: Record<string, unknown> = {};
      if (text) body.content = text;
      if (mediaUrls.length > 0) {
        body.embeds = mediaUrls.map((url) => ({ image: { url } }));
      }

      // Append ?wait=true so Discord returns the created message JSON
      const url = appendWaitParam(webhookUrl);

      const response = await fetchImpl(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const payload = (await response.json().catch(() => ({}))) as {
        id?: string;
        message?: string;
        code?: number;
      };

      if (!response.ok) {
        throw new Error(
          `Discord webhook post failed: ${response.status}${
            payload.message ? ` (${payload.message})` : ""
          }`,
        );
      }

      return {
        ok: true,
        provider: "discord",
        providerPostId: payload.id ?? "discord-webhook-message",
        status: "published",
      };
    },

    async startOAuth(context: OAuthStartContext): Promise<OAuthStartResult> {
      if (!options.clientId || !options.redirectUri) {
        throw new Error(
          "DISCORD_CLIENT_ID and DISCORD_REDIRECT_URI are required to start Discord OAuth",
        );
      }

      const state = Buffer.from(
        JSON.stringify({
          apiKeyFingerprint: context.apiKeyFingerprint,
          nonce: randomBytes(16).toString("hex"),
          returnTo: context.returnTo,
        }),
        "utf8",
      ).toString("base64url");

      const url = new URL("https://discord.com/oauth2/authorize");
      url.searchParams.set("client_id", options.clientId);
      url.searchParams.set("redirect_uri", options.redirectUri);
      url.searchParams.set("response_type", "code");
      url.searchParams.set("scope", "identify webhook.incoming");
      url.searchParams.set("state", state);
      url.searchParams.set("prompt", "consent");
      return { authorizationUrl: url.toString(), state };
    },

    async handleOAuthCallback(
      context: OAuthCallbackContext,
    ): Promise<OAuthCallbackResult> {
      if (!options.clientId || !options.clientSecret || !options.redirectUri) {
        throw new Error("Discord OAuth is not configured");
      }
      if (!options.connectionsStore) {
        throw new Error("Discord OAuth requires a connections store");
      }

      const token = await exchangeDiscordToken({
        code: context.code,
        clientId: options.clientId,
        clientSecret: options.clientSecret,
        redirectUri: options.redirectUri,
        fetchImpl,
      });
      const webhookUrl = discordWebhookUrl(token.webhook);
      if (!webhookUrl) {
        throw new Error("Discord OAuth response missing incoming webhook");
      }
      const user = token.access_token
        ? await fetchDiscordUser(token.access_token, fetchImpl)
        : undefined;
      const handle =
        stringValue(token.webhook?.name) ??
        stringValue(user?.global_name) ??
        stringValue(user?.username) ??
        (token.webhook?.channel_id
          ? `Discord channel ${token.webhook.channel_id}`
          : "Discord channel");

      const connection = await options.connectionsStore.create({
        apiKeyId: context.apiKeyFingerprint,
        provider: "discord",
        handle,
        credentials: {
          webhookUrl,
          webhookId: token.webhook?.id,
          webhookToken: token.webhook?.token,
          webhook: token.webhook,
          accessToken: token.access_token,
          refreshToken: token.refresh_token,
          expiresIn: token.expires_in,
          scope: token.scope,
          tokenType: token.token_type,
          user,
        },
      });

      return {
        ok: true,
        provider: "discord",
        user,
        connection,
        token: redactToken(token),
      };
    },
  };
}

async function exchangeDiscordToken(input: {
  code: string;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  fetchImpl: typeof fetch;
}): Promise<
  Required<Pick<DiscordTokenResponse, "access_token">> & DiscordTokenResponse
> {
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code: input.code,
    redirect_uri: input.redirectUri,
  });
  const response = await input.fetchImpl(
    "https://discord.com/api/oauth2/token",
    {
      method: "POST",
      headers: {
        Authorization: `Basic ${Buffer.from(
          `${input.clientId}:${input.clientSecret}`,
          "utf8",
        ).toString("base64")}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body,
    },
  );
  const payload = (await response
    .json()
    .catch(() => ({}))) as DiscordTokenResponse;
  if (!response.ok || !payload.access_token) {
    throw new Error(
      `Discord token exchange failed: ${response.status}${formatProviderError(
        payload.error_description ?? payload.error ?? payload.message,
      )}`,
    );
  }
  return payload as Required<Pick<DiscordTokenResponse, "access_token">> &
    DiscordTokenResponse;
}

async function fetchDiscordUser(
  accessToken: string,
  fetchImpl: typeof fetch,
): Promise<DiscordUser | undefined> {
  const response = await fetchImpl("https://discord.com/api/users/@me", {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!response.ok) return undefined;
  return (await response.json().catch(() => undefined)) as
    | DiscordUser
    | undefined;
}

async function resolveDiscordWebhook(
  request: PublishRequest,
  options: DiscordProviderOptions,
): Promise<string | undefined> {
  // Inline override: caller passed the webhook URL as accountId.
  if (
    typeof request.accountId === "string" &&
    request.accountId.startsWith("https://")
  ) {
    return request.accountId;
  }
  if (!request.connectionId || !options.resolveWebhookUrl) {
    return undefined;
  }
  return options.resolveWebhookUrl(request.connectionId);
}

function appendWaitParam(webhookUrl: string): string {
  const url = new URL(webhookUrl);
  if (!url.searchParams.has("wait")) {
    url.searchParams.set("wait", "true");
  }
  return url.toString();
}

function discordWebhookUrl(
  webhook: DiscordWebhook | undefined,
): string | undefined {
  const explicitUrl = stringValue(webhook?.url);
  if (explicitUrl) return explicitUrl;
  const id = stringValue(webhook?.id);
  const token = stringValue(webhook?.token);
  if (!id || !token) return undefined;
  return `https://discord.com/api/webhooks/${id}/${token}`;
}

function redactToken(token: DiscordTokenResponse): Record<string, unknown> {
  return {
    expiresIn: token.expires_in,
    scope: token.scope,
    tokenType: token.token_type,
    hasRefreshToken: Boolean(token.refresh_token),
    hasWebhook: Boolean(discordWebhookUrl(token.webhook)),
  };
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== ""
    ? value.trim()
    : undefined;
}

function formatProviderError(message?: string): string {
  return message ? ` (${message})` : "";
}

/** Provider metadata is read from the frozen webhook, never from a retargetable stored label. */
async function strictDiscordWebhook(credentials: Record<string, unknown>, fetchImpl: typeof fetch) {
  const direct = credentials.webhookUrl ?? credentials.webhook_url;
  const id = credentials.webhookId ?? credentials.webhook_id;
  const token = credentials.webhookToken ?? credentials.webhook_token;
  const raw = typeof direct === "string" ? direct : typeof id === "string" && typeof token === "string" ? `https://discord.com/api/webhooks/${id}/${token}` : "";
  const url = new URL(raw);
  if (url.protocol !== "https:" || !["discord.com", "discordapp.com"].includes(url.hostname) || url.username || url.password || url.port || url.search || url.hash || !/^\/api\/webhooks\/[\w-]+\/[\w-]+$/.test(url.pathname)) throw new Error("Stored webhook unavailable");
  const response = await fetchImpl(url, { redirect: "error" });
  const metadata = await response.json() as { id?: string; channel_id?: string };
  if (!response.ok || metadata.id !== url.pathname.split("/")[3] || typeof metadata.channel_id !== "string" || !/^\d+$/.test(metadata.channel_id)) throw new Error("Discord channel unavailable");
  return { url, channelId: metadata.channel_id };
}
