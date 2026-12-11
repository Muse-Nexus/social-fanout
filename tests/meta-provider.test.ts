import request from "supertest";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import type {
  PublishRequest,
  PublishResult,
  SocialAccount,
} from "../src/adapters/types.js";
import {
  createMetaProvider,
  createProviderRegistry,
  createRegistryAdapter,
} from "../src/providers/index.js";
import {
  parseMetaConnectionCredentials,
  signMetaWebhookPayloadForTest,
  verifyMetaWebhookSignature,
} from "../src/providers/meta.js";

function createTestApp() {
  const registry = createProviderRegistry({
    providers: [createMetaProvider()],
  });

  const adapter = createRegistryAdapter(registry);

  return createApp({
    apiKeys: ["test-key"],
    adapter,
    providerRegistry: registry,
  });
}

describe("Meta provider scaffold", () => {
  it("lists Meta as a native but unconfigured provider without keys", async () => {
    const response = await request(createTestApp())
      .get("/v1/providers")
      .set("x-api-key", "test-key");

    expect(response.status).toBe(200);
    expect(response.body.providers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "meta",
          kind: "native",
          configured: false,
          capabilities: expect.objectContaining({
            // Threads is intentionally excluded — it has its own provider, and
            // advertising it here would hijack Threads publishes into Meta.
            platforms: expect.arrayContaining(["facebook", "instagram"]),
          }),
        }),
      ]),
    );
  });

  it("does not resolve an unconfigured explicit Meta provider", async () => {
    const registry = createProviderRegistry({
      providers: [createMetaProvider()],
    });

    expect(registry.resolve("instagram", "meta")).toBeUndefined();
  });

  it("keeps publish routing on a configured bridge when Meta is unconfigured", async () => {
    const providerCalls: PublishRequest[] = [];
    const registry = createProviderRegistry({
      providers: [
        createMetaProvider(),
        {
          descriptor: {
            id: "bridge-test",
            name: "Test bridge",
            kind: "bridge",
            configured: true,
            capabilities: {
              platforms: ["instagram"],
              supportsPublishText: true,
              supportsMedia: true,
              supportsSchedule: true,
            },
          },
          async listAccounts(): Promise<SocialAccount[]> {
            return [];
          },
          async publishPost(request: PublishRequest): Promise<PublishResult> {
            providerCalls.push(request);
            return {
              ok: true,
              provider: "bridge-test",
              providerPostId: "post_bridge_123",
              status: "queued",
            };
          },
        },
      ],
    });

    const provider = registry.resolve("instagram");
    const result = await provider?.publishPost({
      accountId: "acct_123",
      platform: "instagram",
      text: "Still routes through bridge while Meta lacks keys",
    });

    expect(result).toMatchObject({
      providerPostId: "post_bridge_123",
    });
    expect(providerCalls).toHaveLength(1);
  });

  it("verifies Meta webhook signatures with x-hub-signature-256 semantics", () => {
    const payload = JSON.stringify({ object: "page", entry: [] });
    const secret = "meta-app-secret";
    const signature = signMetaWebhookPayloadForTest(payload, secret);

    expect(verifyMetaWebhookSignature(payload, signature, secret)).toBe(true);
    expect(
      verifyMetaWebhookSignature(
        JSON.stringify({ object: "instagram", entry: [] }),
        signature,
        secret,
      ),
    ).toBe(false);
    expect(verifyMetaWebhookSignature(payload, undefined, secret)).toBe(false);
    expect(
      verifyMetaWebhookSignature(
        payload,
        signature.replace("sha256=", "sha1="),
        secret,
      ),
    ).toBe(false);
    expect(verifyMetaWebhookSignature(payload, signature, "")).toBe(false);
  });

  it("parses OAuth-stored Meta credentials for publish-time use", () => {
    const parsed = parseMetaConnectionCredentials({
      accessToken: "stored-user-token",
      defaultPageId: "page_1",
      igAccountId: "ig_1",
      igUsername: "meta_ig",
      pages: [
        {
          id: "page_1",
          name: "Page One",
          access_token: "page-token-1",
          instagram_business_account: { id: "ig_1", username: "meta_ig" },
        },
        { id: "page_2", name: "Page Two", accessToken: "page-token-2" },
        { id: "missing-token", name: "Skipped" },
      ],
    });

    expect(parsed).toEqual({
      userAccessToken: "stored-user-token",
      defaultPageId: "page_1",
      igAccountId: "ig_1",
      igUsername: "meta_ig",
      pages: [
        {
          id: "page_1",
          name: "Page One",
          accessToken: "page-token-1",
          instagramBusinessAccount: { id: "ig_1", username: "meta_ig" },
        },
        { id: "page_2", name: "Page Two", accessToken: "page-token-2" },
      ],
    });
  });
});
