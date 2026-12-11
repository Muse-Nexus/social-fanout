import request from "supertest";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import {
  createBlueskyProvider,
  createDiscordProvider,
  createFacebookCommentsProvider,
  createFacebookMessagesProvider,
  createInstagramCommentsProvider,
  createInstagramMessagesProvider,
  createInstagramProvider,
  createLinkedInProvider,
  createMetaProvider,
  createPinterestProvider,
  createProviderRegistry,
  createRedditProvider,
  createRegistryAdapter,
  createResendProvider,
  createThreadsProvider,
  createTikTokCommentsProvider,
  createTikTokProvider,
  createTwilioProvider,
  createTwitterProvider,
  createYouTubeProvider,
} from "../src/providers/index.js";
import { legacySupportsSchedule } from "../src/providers/publishing-capabilities.js";
import type { ProviderPublishingContract } from "../src/providers/types.js";

// Every provider factory registered by src/index.ts.
const providers = () => [
  createFacebookCommentsProvider(), createFacebookMessagesProvider(), createInstagramProvider(),
  createInstagramCommentsProvider(), createInstagramMessagesProvider(), createMetaProvider(),
  createTikTokProvider(), createTikTokCommentsProvider(), createLinkedInProvider(),
  createLinkedInProvider({ id: "linkedin-pages", name: "LinkedIn Pages" }), createTwitterProvider(),
  createPinterestProvider(), createRedditProvider(), createThreadsProvider(), createDiscordProvider(),
  createYouTubeProvider(), createBlueskyProvider(), createResendProvider(), createTwilioProvider(),
];

describe("GET /v1/providers legacy supportsSchedule", () => {
  it("agrees with the per-platform scheduling contracts for every registered provider", async () => {
    const registry = createProviderRegistry({ providers: providers() });
    const app = createApp({ apiKeys: ["test-key"], adapter: createRegistryAdapter(registry), providerRegistry: registry });
    const { body } = await request(app).get("/v1/providers").set("x-api-key", "test-key").expect(200);
    expect(body.providers).toHaveLength(registry.list().length);
    const byId = new Map<string, boolean>();
    for (const p of body.providers as Array<{ id: string; capabilities: { supportsSchedule: boolean; publishing?: ProviderPublishingContract[] } }>) {
      const publishing = p.capabilities.publishing;
      if (publishing?.length) {
        expect({ id: p.id, supportsSchedule: p.capabilities.supportsSchedule })
          .toEqual({ id: p.id, supportsSchedule: publishing.some((c) => c.scheduling.supported) });
      } else {
        // Engagement-only lanes have no publishing path and nothing to schedule.
        expect({ id: p.id, supportsSchedule: p.capabilities.supportsSchedule }).toEqual({ id: p.id, supportsSchedule: false });
      }
      byId.set(p.id, p.capabilities.supportsSchedule);
    }
    // Our own queue schedules these; Pinterest declares no scheduling.
    for (const id of ["twitter", "linkedin", "linkedin-pages", "instagram", "meta", "threads", "tiktok", "youtube", "reddit", "discord", "bluesky", "resend", "twilio"]) expect(byId.get(id), id).toBe(true);
    expect(byId.get("pinterest")).toBe(false);
  });

  it("keeps the declared value when no publishing contract is present", () => {
    expect(legacySupportsSchedule({ platforms: [], supportsPublishText: true, supportsMedia: true, supportsSchedule: true })).toBe(true);
    expect(legacySupportsSchedule({ platforms: [], supportsPublishText: true, supportsMedia: true, supportsSchedule: false })).toBe(false);
  });
});
