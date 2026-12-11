import { describe, expect, it } from "vitest";
import { loadEnv } from "../src/lib/env.js";

describe("direct-send publish targets", () => {
  it("keeps email and SMS publishing off unless explicitly enabled", () => {
    expect(loadEnv({}).directSendPublishEnabled).toBe(false);
    expect(loadEnv({ ENABLE_DIRECT_SEND_PUBLISH: "1" }).directSendPublishEnabled).toBe(false);
    expect(loadEnv({ ENABLE_DIRECT_SEND_PUBLISH: "true" }).directSendPublishEnabled).toBe(true);
  });
});

describe("loadEnv", () => {
  it("loads native OAuth provider settings", () => {
    const env = loadEnv({
      PORT: "3456",
      API_KEYS: "test-key",
      TIKTOK_CLIENT_KEY: "tt-key",
      TIKTOK_CLIENT_SECRET: "tt-secret",
      TIKTOK_REDIRECT_URI:
        "https://api.example.com/v1/connections/tiktok/callback",
      LINKEDIN_CLIENT_ID: "li-client",
      LINKEDIN_CLIENT_SECRET: "li-secret",
      LINKEDIN_REDIRECT_URI:
        "https://api.example.com/v1/connections/linkedin/callback",
      LINKEDIN_OAUTH_SCOPES: "openid profile w_member_social",
      LINKEDIN_API_VERSION: "202610",
      LINKEDIN_PAGES_CLIENT_ID: "li-pages-client",
      LINKEDIN_PAGES_CLIENT_SECRET: "li-pages-secret",
      LINKEDIN_PAGES_REDIRECT_URI: "https://api.example.com/v1/oauth/callback",
      LINKEDIN_PAGES_OAUTH_SCOPES: "r_organization_admin w_organization_social",
      LINKEDIN_PAGES_API_VERSION: "202610",
      PINTEREST_APP_ID: "pin-app",
      PINTEREST_APP_SECRET: "pin-secret",
      PINTEREST_API_BASE_URL: "https://api-sandbox.pinterest.com",
      PINTEREST_SANDBOX_BOARD_IDS: "100000000000000001, 111222333 100000000000000001",
      PINTEREST_REDIRECT_URI:
        "https://api.example.com/v1/connections/pinterest/callback",
      REDDIT_CLIENT_ID: "reddit-client",
      REDDIT_CLIENT_SECRET: "reddit-secret",
      REDDIT_REDIRECT_URI: "https://api.example.com/v1/oauth/callback",
      REDDIT_USER_AGENT: "postfizz-test/0.1",
      DISCORD_CLIENT_ID: "discord-client",
      DISCORD_CLIENT_SECRET: "discord-secret",
      DISCORD_REDIRECT_URI: "https://api.example.com/v1/oauth/callback",
      OAUTH_STATE_SECRET: "oauth-secret",
    } as NodeJS.ProcessEnv);

    expect(env).toMatchObject({
      port: 3456,
      tiktokClientKey: "tt-key",
      tiktokClientSecret: "tt-secret",
      tiktokRedirectUri:
        "https://api.example.com/v1/connections/tiktok/callback",
      linkedinClientId: "li-client",
      linkedinClientSecret: "li-secret",
      linkedinRedirectUri:
        "https://api.example.com/v1/connections/linkedin/callback",
      linkedinOAuthScopes: ["openid", "profile", "w_member_social"],
      linkedinApiVersion: "202610",
      linkedinPagesClientId: "li-pages-client",
      linkedinPagesClientSecret: "li-pages-secret",
      linkedinPagesRedirectUri: "https://api.example.com/v1/oauth/callback",
      linkedinPagesOAuthScopes: [
        "r_organization_admin",
        "w_organization_social",
      ],
      linkedinPagesApiVersion: "202610",
      pinterestAppId: "pin-app",
      pinterestAppSecret: "pin-secret",
      pinterestApiBaseUrl: "https://api-sandbox.pinterest.com",
      pinterestSandboxBoardIds: ["100000000000000001", "111222333"],
      pinterestRedirectUri:
        "https://api.example.com/v1/connections/pinterest/callback",
      redditClientId: "reddit-client",
      redditClientSecret: "reddit-secret",
      redditRedirectUri: "https://api.example.com/v1/oauth/callback",
      redditUserAgent: "postfizz-test/0.1",
      discordClientId: "discord-client",
      discordClientSecret: "discord-secret",
      discordRedirectUri: "https://api.example.com/v1/oauth/callback",
      oauthStateSecret: "oauth-secret",
    });
  });

  it("rejects malformed Pinterest Sandbox Board IDs", () => {
    expect(() =>
      loadEnv({
        PORT: "3000",
        PINTEREST_SANDBOX_BOARD_IDS: "100000000000000001,not-a-board",
      } as NodeJS.ProcessEnv),
    ).toThrow("PINTEREST_SANDBOX_BOARD_IDS must contain only numeric IDs");
  });

  it("falls back to Meta app secret for OAuth state signing", () => {
    const env = loadEnv({
      PORT: "3000",
      META_APP_SECRET: "meta-secret",
    } as NodeJS.ProcessEnv);

    expect(env.oauthStateSecret).toBe("meta-secret");
  });

  it("loads the public Supabase anon key for browser auth", () => {
    const env = loadEnv({
      PORT: "3000",
      SUPABASE_URL: "https://project.supabase.co",
      SUPABASE_ANON_KEY: "anon-public-key",
      SUPABASE_SERVICE_ROLE_KEY: "service-role-secret",
    } as NodeJS.ProcessEnv);

    expect(env.supabaseUrl).toBe("https://project.supabase.co");
    expect(env.supabaseAnonKey).toBe("anon-public-key");
    expect(env.supabaseServiceRoleKey).toBe("service-role-secret");
  });

  it("derives one shared OAuth callback and social webhook URI from PUBLIC_BASE_URL", () => {
    const env = loadEnv({
      PORT: "3000",
      PUBLIC_BASE_URL: "https://socialfanout.com/app",
    } as NodeJS.ProcessEnv);

    expect(env.oauthRedirectUri).toBe(
      "https://socialfanout.com/v1/oauth/callback",
    );
    expect(env.socialWebhookUri).toBe(
      "https://socialfanout.com/v1/webhooks/social",
    );
    expect(env.openAiAdsConversionSourceUrl).toBe(
      "https://socialfanout.com/signup?checkout=success",
    );
    expect(env.openAiAdsCapiValidateOnly).toBe(true);
    expect(env.metaRedirectUri).toBe(env.oauthRedirectUri);
    expect(env.instagramRedirectUri).toBe(env.oauthRedirectUri);
    expect(env.instagramCommentsRedirectUri).toBe(
      "https://socialfanout.com/v1/connections/instagram_comments/callback",
    );
    expect(env.tiktokRedirectUri).toBe(env.oauthRedirectUri);
    expect(env.linkedinRedirectUri).toBe(env.oauthRedirectUri);
    expect(env.linkedinPagesRedirectUri).toBe(env.oauthRedirectUri);
    expect(env.pinterestRedirectUri).toBe(env.oauthRedirectUri);
    expect(env.redditRedirectUri).toBe(env.oauthRedirectUri);
    expect(env.discordRedirectUri).toBe(env.oauthRedirectUri);
    expect(env.twitterRedirectUri).toBe(env.oauthRedirectUri);
    expect(env.threadsRedirectUri).toBe(env.oauthRedirectUri);
    expect(env.youtubeRedirectUri).toBe(env.oauthRedirectUri);
  });

  it("loads OpenAI Ads conversion settings with an explicit delivery gate", () => {
    const env = loadEnv({
      PORT: "3000",
      OPENAI_ADS_PIXEL_ID: "pixel_123",
      OPENAI_ADS_CAPI_KEY: "capi_secret",
      OPENAI_ADS_CAPI_ENDPOINT: "https://example.com/v1/events",
      OPENAI_ADS_CONVERSION_SOURCE_URL:
        "https://socialfanout.com/signup?source=openai",
      OPENAI_ADS_CAPI_VALIDATE_ONLY: "false",
    } as NodeJS.ProcessEnv);

    expect(env).toMatchObject({
      openAiAdsPixelId: "pixel_123",
      openAiAdsCapiKey: "capi_secret",
      openAiAdsCapiEndpoint: "https://example.com/v1/events",
      openAiAdsConversionSourceUrl:
        "https://socialfanout.com/signup?source=openai",
      openAiAdsCapiValidateOnly: false,
    });
  });

  it("defaults runtime file paths and Meta Graph API version", () => {
    const env = loadEnv({
      PORT: "3000",
      DATA_DIR: "tmp-data",
    } as NodeJS.ProcessEnv);

    expect(env.apiKeyStorePath).toBe("tmp-data/api-keys.json");
    expect(env.metaGraphApiVersion).toBe("v21.0");
  });

  it("loads exact OAuth client attribution and the OpenAI domain token", () => {
    const env = loadEnv({
      PORT: "3000",
      MCP_CLIENT_SOURCE_MAP: JSON.stringify({
        "claude-client-id": "claude",
        "chatgpt-client-id": "chatgpt",
        "codex-client-id": "codex",
      }),
      OPENAI_APPS_CHALLENGE_TOKEN: "openai-domain-token-123",
    } as NodeJS.ProcessEnv);

    expect(env.mcpClientSourceMap).toEqual({
      "claude-client-id": "claude",
      "chatgpt-client-id": "chatgpt",
      "codex-client-id": "codex",
    });
    expect(env.openAiAppsChallengeToken).toBe("openai-domain-token-123");
  });

  it.each([
    '{" client":"chatgpt"}',
    '{"client ":"chatgpt"}',
    '{"client":"not-a-surface"}',
    "[]",
    "not-json",
  ])("rejects malformed MCP client source maps: %s", (value) => {
    expect(() =>
      loadEnv({
        PORT: "3000",
        MCP_CLIENT_SOURCE_MAP: value,
      } as NodeJS.ProcessEnv),
    ).toThrow(/MCP_CLIENT_SOURCE_MAP/);
  });

  it.each([" leading", "trailing ", "two words", "line\nbreak", "tab\tvalue"])(
    "rejects OpenAI challenge tokens containing whitespace: %j",
    (value) => {
      expect(() =>
        loadEnv({
          PORT: "3000",
          OPENAI_APPS_CHALLENGE_TOKEN: value,
        } as NodeJS.ProcessEnv),
      ).toThrow(/OPENAI_APPS_CHALLENGE_TOKEN/);
    },
  );
});

describe("loadEnv production guards", () => {
  it("refuses to boot with the insecure default API key in production", () => {
    expect(() =>
      loadEnv({
        NODE_ENV: "production",
        API_KEYS: "dev-api-key",
        OAUTH_STATE_SECRET: "a-strong-random-secret",
      } as NodeJS.ProcessEnv),
    ).toThrow(/dev-api-key/);
  });

  it("refuses to boot without an OAuth state secret in production", () => {
    expect(() =>
      loadEnv({
        NODE_ENV: "production",
        API_KEYS: "a-real-admin-key",
      } as NodeJS.ProcessEnv),
    ).toThrow(/OAUTH_STATE_SECRET/);
  });

  it("boots in production when strong secrets are set", () => {
    const env = loadEnv({
      NODE_ENV: "production",
      API_KEYS: "a-real-admin-key",
      OAUTH_STATE_SECRET: "a-strong-random-secret",
    } as NodeJS.ProcessEnv);
    expect(env.oauthStateSecret).toBe("a-strong-random-secret");
    expect(env.apiKeys).toEqual(["a-real-admin-key"]);
  });

  it("refuses a short custom OAuth state secret in production", () => {
    expect(() =>
      loadEnv({
        NODE_ENV: "production",
        API_KEYS: "a-real-admin-key",
        OAUTH_STATE_SECRET: "too-short",
      } as NodeJS.ProcessEnv),
    ).toThrow(/at least 16 characters/);
  });

  it("accepts META_APP_SECRET as the production OAuth state secret", () => {
    const env = loadEnv({
      NODE_ENV: "production",
      API_KEYS: "a-real-admin-key",
      META_APP_SECRET: "meta-secret-acts-as-state-secret",
    } as NodeJS.ProcessEnv);
    expect(env.oauthStateSecret).toBe("meta-secret-acts-as-state-secret");
  });

  it("does not enforce the guards outside production", () => {
    const env = loadEnv({
      API_KEYS: "dev-api-key",
    } as NodeJS.ProcessEnv);
    expect(env.apiKeys).toEqual(["dev-api-key"]);
  });
});


it('defaults LinkedIn to a supported version without expanding OAuth scopes', () => {
  const defaults = loadEnv({});
  expect(defaults.linkedinApiVersion).toBe('202610');
  expect(defaults.linkedinPagesApiVersion).toBe('202610');
  expect(defaults.linkedinPagesOAuthScopes).toEqual(['rw_organization_admin', 'w_organization_social']);
  const explicit = loadEnv({ LINKEDIN_API_VERSION: '202609', LINKEDIN_PAGES_API_VERSION: '202608' });
  expect(explicit.linkedinApiVersion).toBe('202609');
  expect(explicit.linkedinPagesApiVersion).toBe('202608');
});
