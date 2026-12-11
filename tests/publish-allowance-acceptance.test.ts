import request from "supertest";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { createMemoryApiKeyStore } from "../src/lib/api-key-store.js";
import { runPublishReconciliationTick } from "../src/lib/publish-reconciliation.js";
import { createMemoryRuntimeStore } from "../src/lib/runtime-store.js";
import { createProviderRegistry } from "../src/providers/registry.js";
import { createTestAdapter } from "./helpers.js";

describe("ordinary provider-accepted publish allowance", () => {
  it("counts a queued acceptance even when the provider later reports failure", async () => {
    const apiKeyStore = createMemoryApiKeyStore();
    const key = await apiKeyStore.create("Queued allowance contract", undefined, {
      billing: { plan: "builder", status: "active", source: "stripe" },
    });
    const runtimeStore = createMemoryRuntimeStore();
    const adapter = createTestAdapter();
    const app = createApp({ apiKeys: [], apiKeyStore, runtimeStore, adapter });
    const response = await request(app).post("/v1/publish").set("x-api-key", key.key)
      .send({ accountId: "acct_test", platform: "instagram", text: "Queued receipt", mediaUrls: [], scheduledAt: null })
      .expect(202);
    expect(response.body.status).toBe("queued");
    expect((await apiKeyStore.lookup(key.key))?.usage.publishAttempts).toBe(1);

    const providerRegistry = createProviderRegistry({ providers: [{
      descriptor: {
        id: "mock", name: "Mock", kind: "native", configured: true,
        capabilities: { platforms: ["instagram"], supportsPublishText: true, supportsMedia: true, supportsSchedule: true },
      },
      ...adapter,
      async getPublishStatus() {
        return { status: "failed" as const, providerStatus: "FAILED", message: "Rejected after initial acceptance." };
      },
    }] });
    const result = await runPublishReconciliationTick({ runtimeStore, providerRegistry });
    expect(result.failed).toBe(1);
    expect((await runtimeStore.getJob?.(response.body.jobId))?.status).toBe("failed");
    expect((await apiKeyStore.lookup(key.key))?.usage.publishAttempts).toBe(1);
  });
});
