import request from "supertest";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import {
  createInstagramProvider,
  createLinkedInProvider,
  createMetaProvider,
  createPinterestProvider,
  createProviderRegistry,
  createRegistryAdapter,
  createThreadsProvider,
  createTikTokProvider,
  createTwitterProvider,
  createYouTubeProvider,
} from "../src/providers/index.js";
import {
  computeSellableToday,
  resolveProviderReadiness,
} from "../src/providers/readiness.js";
import type { ProviderDescriptor } from "../src/providers/types.js";

function descriptor(
  id: string,
  configured: boolean,
): ProviderDescriptor {
  return {
    id,
    name: id,
    kind: "native",
    configured,
    capabilities: {
      platforms: [],
      supportsPublishText: true,
      supportsMedia: true,
      supportsSchedule: false,
    },
  };
}

function buildApp(
  overrides: Record<string, "production" | "limited" | "sandbox"> = {},
) {
  const registry = createProviderRegistry({
    providers: [
      createPinterestProvider({
        appId: "x",
        appSecret: "y",
        redirectUri: "https://example.test/cb",
      }),
      createTikTokProvider({
        clientKey: "ck",
        clientSecret: "cs",
        redirectUri: "https://example.test/cb",
      }),
      createTwitterProvider({
        clientId: "tw",
        clientSecret: "tws",
        redirectUri: "https://example.test/cb",
      }),
      createYouTubeProvider({
        clientId: "yt",
        clientSecret: "yts",
        redirectUri: "https://example.test/cb",
      }),
    ],
  });
  const adapter = createRegistryAdapter(registry);
  return createApp({
    apiKeys: ["test-key"],
    adapter,
    providerRegistry: registry,
    providerReadinessOverrides: overrides,
  });
}

describe("provider readiness", () => {
  it("defaults approved Instagram Publishing to production readiness", () => {
    const result = resolveProviderReadiness(descriptor("instagram", true));
    expect(result).toMatchObject({
      status: "production",
      label: "Production",
      sellableToday: true,
    });
    expect(result.note).toMatch(/approved for production/i);
    expect(result.note).toMatch(/eligible professional account/i);
    expect(result.note).toMatch(/instagram_business_content_publish/i);
  });

  it("defaults approved Threads publishing to production readiness", () => {
    const result = resolveProviderReadiness(descriptor("threads", true));
    expect(result).toMatchObject({
      status: "production",
      label: "Production",
      sellableToday: true,
    });
    expect(result.note).toMatch(/approved.*for production/i);
    expect(result.note).toMatch(/token renewal/i);
    expect(result.note).toMatch(/threads_content_publish/i);
  });

  it("makes member publishing available with periodic reconnect while Pages keep their approval gate", () => {
    const member = resolveProviderReadiness(descriptor("linkedin", true));
    expect(member).toMatchObject({
      status: "production",
      label: "Production",
      sellableToday: true,
    });
    expect(member.note).toMatch(/member publishing is available/i);
    expect(member.note).toMatch(/dashboard warns before expiry/i);
    expect(member.note).toMatch(/does not include refresh access/i);
    expect(member.note).toMatch(/reconnects periodically/i);

    const pages = resolveProviderReadiness(
      descriptor("linkedin-pages", true),
    );
    expect(pages).toMatchObject({
      status: "limited",
      label: "Administered Pages",
      sellableToday: false,
      blocker: {
        owner: "provider",
        label: "LinkedIn Pages",
      },
    });
    expect(pages.note).toMatch(/development tier/i);
    expect(pages.note).toMatch(/renew on publish/i);
    expect(pages.note).toMatch(/standard tier review/i);
  });

  it("preserves Pages sandbox and missing-configuration labels", () => {
    expect(resolveProviderReadiness(descriptor("linkedin-pages", true), {
      overrides: { "linkedin-pages": "sandbox" },
    })).toMatchObject({ status: "sandbox", label: "Sandbox / app review", sellableToday: false });
    expect(resolveProviderReadiness(descriptor("linkedin-pages", false), {
      overrides: { "linkedin-pages": "production" },
    })).toMatchObject({ status: "unconfigured", label: "Not configured", sellableToday: false });
    expect(resolveProviderReadiness(descriptor("linkedin-pages", true), {
      overrides: { "linkedin-pages": "unconfigured" },
    })).toMatchObject({ status: "unconfigured", label: "Not configured", sellableToday: false });
  });

  it.each(["limited", "sandbox", "unconfigured"] as const)(
    "keeps an explicit member %s override non-sellable",
    (status) => {
      const result = resolveProviderReadiness(descriptor("linkedin", true), {
        overrides: { linkedin: status },
      });
      expect(result).toMatchObject({ status, sellableToday: false });
      expect(result.note).toMatch(/reconnects periodically/i);
    },
  );

  it("keeps a missing member configuration unavailable even with a production override", () => {
    expect(resolveProviderReadiness(descriptor("linkedin", false), {
      overrides: { linkedin: "production" },
    })).toMatchObject({ status: "unconfigured", sellableToday: false });
  });

  it("makes verified Instagram Comments available for eligible authorized accounts", () => {
    const result = resolveProviderReadiness(
      descriptor("instagram_comments", true),
    );
    expect(result).toMatchObject({
      status: "production",
      label: "Production",
      sellableToday: true,
    });
    expect(result.note).toMatch(/separate authorization for this service/i);
    expect(result.note).toMatch(/eligible Professional accounts after separate authorization/i);
  });

  it.each(["instagram_comments", "instagram_messages"] as const)(
    "%s is production-ready after its independent approval and native acceptance",
    (provider) => {
      expect(computeSellableToday(descriptor(provider, true), "production")).toBe(true);
      const readiness = resolveProviderReadiness(descriptor(provider, true));
      expect(readiness).toMatchObject({
        status: "production", sellableToday: true,
      });
      expect(readiness.note).toMatch(/available to eligible Professional accounts/i);
      expect(readiness.note).toMatch(/separate authorization/i);
      expect(readiness.note).toMatch(/eligible Professional accounts after separate authorization/i);
    },
  );

  it("keeps configured TikTok Comments in app-review readiness until approval", () => {
    const result = resolveProviderReadiness(
      descriptor("tiktok_comments", true),
    );
    expect(result).toMatchObject({
      status: "sandbox",
      label: "Sandbox / app review",
      sellableToday: false,
      blocker: {
        owner: "provider",
        label: "Waiting on TikTok",
      },
    });
    expect(result.note).toMatch(/unavailable for production use/i);
    expect(result.note).toMatch(/provider approval/i);
    expect(result.note).toMatch(/eligible account grant/i);
    expect(result.note).toMatch(/native comment\/reply verification/i);
  });

  it("keeps missing TikTok Comments credentials attributed to its provider approval gate", () => {
    const result = resolveProviderReadiness(
      descriptor("tiktok_comments", false),
    );
    expect(result).toMatchObject({
      status: "unconfigured",
      sellableToday: false,
      blocker: {
        owner: "provider",
        label: "Waiting on TikTok",
      },
    });
    expect(result.blocker?.nextStep).toMatch(/TikTok must approve/i);
  });

  it("defaults approved Facebook Page publishing to production readiness", () => {
    const result = resolveProviderReadiness(descriptor("meta", true));
    expect(result).toMatchObject({
      status: "production",
      label: "Production",
      sellableToday: true,
    });
    expect(result.note).toMatch(/Facebook Page publishing permissions are approved/i);
    expect(result.note).toMatch(/standalone instagram publishing is independently approved/i);
  });

  it("defaults production-verified Facebook Comments to eligible-Page availability", () => {
    const result = resolveProviderReadiness(
      descriptor("facebook_comments", true),
    );
    expect(result).toMatchObject({
      status: "production",
      label: "Production",
      sellableToday: true,
    });
    expect(result.note).toMatch(/available to eligible Page admins/i);
    expect(result.note).toMatch(/separate authorization for each Page/i);
    expect(result.note).toMatch(/Replies require an explicit request/i);
    expect(result.note).toMatch(/does not auto-reply/i);
    expect(result.note).toMatch(/eligible Page admins/i);
    expect(result.note).toMatch(/does not auto-reply/i);
    expect(result.note).toMatch(/dashboard replies require a human click/i);
    expect(result.note).toMatch(/human click/i);
  });

  it("defaults production-verified Facebook Messenger to eligible-Page availability", () => {
    const result = resolveProviderReadiness(
      descriptor("facebook_messages", true),
    );
    expect(result).toMatchObject({
      status: "production",
      label: "Production",
      sellableToday: true,
    });
    expect(result.note).toMatch(/available to eligible Page admins/i);
    expect(result.note).toMatch(/separate authorization for each Page/i);
    expect(result.note).toMatch(/customer-initiated/i);
    expect(result.note).toMatch(/eligible Page admins/i);
    expect(result.note).toMatch(/standard 24-hour window/i);
    expect(result.note).toMatch(/cold outreach/i);
    expect(result.note).toMatch(/text-only/i);
  });

  it("reports unconfigured Instagram Comments as not configured", () => {
    const result = resolveProviderReadiness(
      descriptor("instagram_comments", false),
    );
    expect(result).toMatchObject({
      status: "unconfigured",
      label: "Not configured",
      sellableToday: false,
      blocker: {
        owner: "deployment",
        label: "Runtime setup required",
      },
    });
    expect(result.note).toMatch(/separate authorization for this service/i);
  });

  it("returns readiness on /v1/providers with safe defaults", async () => {
    const response = await request(buildApp())
      .get("/v1/providers")
      .set("x-api-key", "test-key");

    expect(response.status).toBe(200);
    const byId: Record<string, { status: string; label: string; note?: string; blocker?: { owner: string; label: string; nextStep: string } }> = {};
    for (const p of response.body.providers) {
      byId[p.id] = p.readiness;
    }
    // The public native Pin proof passed on 2026-11-01.
    expect(byId.pinterest.status).toBe("production");
    expect(byId.pinterest.blocker).toBeUndefined();
    expect(byId.pinterest.note).toMatch(/Pinterest publishing is available/i);
    expect(byId.pinterest.note).toMatch(/destination link/i);
    expect(byId.pinterest.note).toMatch(/scheduling is not available/i);
    expect(byId.pinterest.note).not.toMatch(/owner-approved|provider defect|remains limited/i);
    expect(byId.tiktok.status).toBe("limited");
    expect(byId.tiktok.note).toContain("Public TikTok Direct Post");
    const tiktok = resolveProviderReadiness(descriptor("tiktok", true), {
      overrides: { tiktok: "production" }, notes: { tiktok: "Production publishing approved." },
    });
    expect(tiktok).toMatchObject({ status: "limited", sellableToday: false });
    expect(tiktok.note).toContain("Public TikTok Direct Post");
    expect(byId.twitter.status).toBe("production");
    expect(byId.twitter.note).toBeUndefined();
    expect(byId.youtube.status).toBe("limited");
    expect(byId.youtube.blocker).toMatchObject({
      owner: "mixed",
      label: "SocialFanout + Google",
    });
    expect(byId.youtube.blocker?.nextStep).toMatch(/Google\/YouTube review and SocialFanout live upload verification/i);
    expect(byId.youtube.note).toMatch(/required Google\/YouTube reviews/i);
    expect(byId.youtube.note).toMatch(/remains Limited/i);
    expect(byId.youtube.note).toMatch(/live upload verification/i);
  });

  it("honors env-style overrides via createApp options", async () => {
    const response = await request(
      buildApp({ pinterest: "limited", tiktok: "limited" }),
    )
      .get("/v1/providers")
      .set("x-api-key", "test-key");

    const byId: Record<string, { status: string }> = {};
    for (const p of response.body.providers) {
      byId[p.id] = p.readiness;
    }
    expect(byId.pinterest.status).toBe("limited");
    expect(byId.tiktok.status).toBe("limited");
  });

  it("reports unconfigured providers as readiness=unconfigured regardless of override", () => {
    const result = resolveProviderReadiness(
      {
        id: "pinterest",
        name: "Pinterest",
        kind: "native",
        configured: false,
        capabilities: {
          platforms: ["pinterest"],
          supportsPublishText: true,
          supportsMedia: true,
          supportsSchedule: false,
        },
      },
      { overrides: { pinterest: "production" } },
    );
    expect(result.status).toBe("unconfigured");
    expect(result.blocker).toMatchObject({
      owner: "deployment",
      label: "Runtime setup required",
    });
    expect(result.note).toMatch(/Standard access/i);
    expect(result.note).toMatch(/never calls a Board mutation endpoint/i);
    expect(result.sellableToday).toBe(false);
  });
});

describe("sellableToday (anti-overclaim guard)", () => {
  it("supports production providers whose token refreshes or never expires", () => {
    // never-expires credentials
    expect(computeSellableToday(descriptor("bluesky", true), "production")).toBe(
      true,
    );
    expect(computeSellableToday(descriptor("discord", true), "production")).toBe(
      true,
    );
    expect(computeSellableToday(descriptor("resend", true), "production")).toBe(
      true,
    );
    // auto-refresh wired on publish
    expect(computeSellableToday(descriptor("twitter", true), "production")).toBe(
      true,
    );
    expect(computeSellableToday(descriptor("youtube", true), "production")).toBe(
      true,
    );
    expect(computeSellableToday(descriptor("reddit", true), "production")).toBe(
      true,
    );
    // Meta (FB/IG) re-exchanges the long-lived user token + re-pulls page
    // tokens; Threads renews its self-refreshing token — both on publish.
    expect(computeSellableToday(descriptor("meta", true), "production")).toBe(
      true,
    );
    expect(computeSellableToday(descriptor("threads", true), "production")).toBe(
      true,
    );
  });

  it("supports the explicit periodic reconnect lifecycle for LinkedIn members", () => {
    expect(
      computeSellableToday(descriptor("linkedin", true), "production"),
    ).toBe(true);
  });

  it("is false for sandbox/limited/unconfigured regardless of token lifecycle", () => {
    // tiktok auto-refreshes but is sandbox-gated → not sellable
    expect(computeSellableToday(descriptor("tiktok", true), "sandbox")).toBe(
      false,
    );
    // youtube auto-refreshes but is review-limited → not sellable
    expect(
      computeSellableToday(descriptor("youtube", true), "limited"),
    ).toBe(false);
    // a sellable provider that is not configured → not sellable
    expect(
      computeSellableToday(descriptor("bluesky", false), "production"),
    ).toBe(false);
  });

  it("defaults unknown providers to NOT sellable (conservative)", () => {
    expect(
      computeSellableToday(descriptor("brand-new-oauth", true), "production"),
    ).toBe(false);
    expect(resolveProviderReadiness(descriptor("brand-new-oauth", true), {
      overrides: { "brand-new-oauth": "production" },
    })).toMatchObject({ status: "production", sellableToday: false });
  });

  it("surfaces sellableToday on /v1/providers per the honesty rule", async () => {
    const registry = createProviderRegistry({
      providers: [
        createTwitterProvider({
          clientId: "tw",
          clientSecret: "tws",
          redirectUri: "https://example.test/cb",
        }),
        createMetaProvider({
          appId: "m",
          appSecret: "ms",
          redirectUri: "https://example.test/cb",
        }),
        createInstagramProvider({
          appId: "ig",
          appSecret: "igs",
          redirectUri: "https://example.test/cb",
        }),
        createThreadsProvider({
          appId: "t",
          appSecret: "ts",
          redirectUri: "https://example.test/cb",
        }),
        createLinkedInProvider({
          clientId: "li",
          clientSecret: "lis",
          redirectUri: "https://example.test/cb",
        }),
        createPinterestProvider({
          appId: "p",
          appSecret: "ps",
          redirectUri: "https://example.test/cb",
        }),
        createTikTokProvider({
          clientKey: "ck",
          clientSecret: "cs",
          redirectUri: "https://example.test/cb",
        }),
      ],
    });
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createRegistryAdapter(registry),
      providerRegistry: registry,
    });

    const response = await request(app)
      .get("/v1/providers")
      .set("x-api-key", "test-key");

    expect(response.status).toBe(200);
    const sellable: Record<string, boolean> = {};
    for (const p of response.body.providers) {
      sellable[p.id] = p.readiness.sellableToday;
    }
    expect(sellable.twitter).toBe(true);
    expect(sellable.meta).toBe(true);
    expect(sellable.instagram).toBe(true);
    expect(sellable.threads).toBe(true);
    expect(sellable.linkedin).toBe(true);
    expect(response.body.providers.find((provider: { id: string }) => provider.id === "linkedin").readiness)
      .toMatchObject({ status: "production", note: expect.stringMatching(/reconnects periodically/i) });
    expect(sellable.pinterest).toBe(true);
    expect(sellable.tiktok).toBe(false);
  });
});
