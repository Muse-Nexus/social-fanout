import express, { type Request } from "express";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import type { PublishRequest } from "../src/adapters/types.js";
import type { ApiKeyStore } from "../src/lib/api-key-store.js";
import { createMemoryConnectionsStore } from "../src/lib/connections-store.js";
import type { MediaPublishingFeature } from "../src/lib/media-publishing-feature.js";
import type { PublishQuota } from "../src/lib/publish-quota.js";
import { createMemoryRuntimeStore } from "../src/lib/runtime-store.js";
import type { XUsageStore } from "../src/lib/x-usage-store.js";
import { createProviderRegistry } from "../src/providers/registry.js";
import { createTwitterProvider } from "../src/providers/twitter.js";
import { checkPublishEntitlement, createPublishRouter, type PublishRouterOptions } from "../src/routes/publish.js";
import { canonicalStrictBody, strictHash } from "../src/routes/strict-publish.js";

const owner = "text-validation-key";
const fingerprint = "a".repeat(64);
const invalidText = "漢".repeat(141);
const body = { accountId: "x-acct", platform: "twitter", text: invalidText, mediaUrls: [], scheduledAt: null };

function harness(overrides: Partial<PublishRouterOptions> = {}) {
  const runtimeStore = createMemoryRuntimeStore();
  runtimeStore.lookupFacebookVideoCommand = vi.fn(async () => ({ status: "absent" as const }));
  const createJob = vi.spyOn(runtimeStore, "createPendingPublish");
  const claimStrict = vi.spyOn(runtimeStore, "claimStrictPublish");
  const adapter = { listAccounts: vi.fn(async () => []), publishPost: vi.fn(async () => { throw new Error("unexpected provider dispatch"); }) };
  const billingCheck = vi.fn(async () => ({ ok: true as const }));
  const apiKeyStore = { checkPublishAttempt: billingCheck } as unknown as ApiKeyStore;
  const xCheck = vi.fn(async () => { throw new Error("unexpected X credit check"); });
  const xReserve = vi.fn(async () => { throw new Error("unexpected X credit reservation"); });
  const xUsageStore = { check: xCheck, reserve: xReserve } as unknown as XUsageStore;
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.apiKeyRecordId = owner; req.apiKeyFingerprint = fingerprint; next(); });
  app.use(createPublishRouter({ adapter, runtimeStore, apiKeyStore, xUsageStore, ...overrides }));
  return { app, runtimeStore, adapter, billingCheck, apiKeyStore, xCheck, xReserve, createJob, claimStrict };
}

function expectNoAdmission(h: ReturnType<typeof harness>) {
  expect(h.createJob).not.toHaveBeenCalled();
  expect(h.claimStrict).not.toHaveBeenCalled();
  expect(h.billingCheck).not.toHaveBeenCalled();
  expect(h.xCheck).not.toHaveBeenCalled();
  expect(h.xReserve).not.toHaveBeenCalled();
  expect(h.adapter.publishPost).not.toHaveBeenCalled();
}

describe("X text validation before publish admission", () => {
  it.each([
    { name: "immediate", extra: {} },
    { name: "scheduled", extra: { scheduledAt: new Date(Date.now() + 86_400_000).toISOString() } },
    { name: "dry run", extra: { dryRun: true } },
    { name: "MCP single-attempt request", extra: { retryPolicy: "single-attempt" } },
  ])("rejects invalid $name text without a job or reserved usage", async ({ extra }) => {
    const h = harness();
    const result = await request(h.app).post("/v1/publish").send({ ...body, ...extra }).expect(422);
    expect(result.body).toMatchObject({ ok: false, error: { code: "twitter_text_too_long", message: expect.stringContaining("282/280") } });
    expect(result.body.jobId).toBeUndefined();
    expectNoAdmission(h);
    expect(await h.runtimeStore.listJobs()).toEqual([]);
  });

  it("rejects a legacy fanout X target before a job or usage exists", async () => {
    const h = harness();
    const result = await request(h.app).post("/v1/publish").send({ text: invalidText, mediaUrls: [], targets: [{ platform: "x", accountId: "x-acct" }] }).expect(200);
    expect(result.body.results).toEqual([expect.objectContaining({ platform: "twitter", ok: false, code: "twitter_text_too_long" })]);
    expect(result.body.results[0].jobId).toBeUndefined();
    expectNoAdmission(h);
  });

  it("rejects fresh guarded commands before command admission", async () => {
    const commandLookup = vi.fn(async () => undefined);
    const commandAdmit = vi.fn(async () => { throw new Error("unexpected quota admission"); });
    const publishQuota = { enabled: true, commandLookup, commandAdmit } as unknown as PublishQuota;
    const h = harness({ publishQuota });
    await request(h.app).post("/v1/publish").set("Idempotency-Key", "test-weighted-x").send(body).expect(422);
    expect(commandLookup).toHaveBeenCalledOnce();
    expect(commandAdmit).not.toHaveBeenCalled();
    expectNoAdmission(h);
  });

  it("keeps retained guarded receipt recovery ahead of new text validation", async () => {
    const commandLookup = vi.fn(async () => ({ status: "existing", targets: [{ index: 0, jobId: "job_prior", request: body, status: "published", quota: null }] }));
    const commandAdmit = vi.fn();
    const h = harness({ publishQuota: { enabled: true, commandLookup, commandAdmit } as unknown as PublishQuota });
    const result = await request(h.app).post("/v1/publish").set("Idempotency-Key", "test-weighted-x").send(body).expect(202);
    expect(result.body).toMatchObject({ commandStatus: "existing", jobId: "job_prior", status: "published" });
    expect(commandAdmit).not.toHaveBeenCalled();
    expectNoAdmission(h);
  });

  it.each([false, true])("rejects invalid owned-upload text before the legacy fence (fanout=%s)", async (fanout) => {
    const admitRequest = vi.fn(async () => true);
    const mediaPublishing = { admitRequest } as unknown as MediaPublishingFeature;
    const h = harness({ mediaPublishing });
    const requestBody = fanout
      ? { text: invalidText, targets: [{ platform: "x", accountId: "x-acct" }], mediaAssetIds: ["00000000-0000-4000-8000-000000000001"] }
      : { ...body, mediaAssetIds: ["00000000-0000-4000-8000-000000000001"] };
    await request(h.app).post("/v1/publish").set("Idempotency-Key", "test-owned-weighted-x").send(requestBody).expect(422);
    expect(admitRequest).not.toHaveBeenCalled();
    expectNoAdmission(h);
  });

  it("validates strict text before a claim while retaining earlier receipt recovery", async () => {
    const connectionsStore = createMemoryConnectionsStore();
    const credentials = { accessToken: "fixture", user: { id: "123" } };
    const connection = await connectionsStore.create({ apiKeyId: fingerprint, provider: "twitter", handle: "fixture", credentials });
    const provider = createTwitterProvider();
    const dispatch = vi.spyOn(provider, "publishStrictPost");
    const h = harness({ connectionsStore, providerRegistry: createProviderRegistry({ providers: [provider] }), strictPublishEnabled: true });
    h.runtimeStore.strictPublishDurable = true;
    const strictBody = { ...body, accountId: connection.id, connectionId: connection.id, connectionVersion: connection.updatedAt, reviewedTarget: { kind: "account", id: "123" } };
    const key = "strict-v1:test-weighted-x";
    await request(h.app).post("/v1/publish/strict").set("Idempotency-Key", key).send(strictBody).expect(422);
    expectNoAdmission(h);
    expect(dispatch).not.toHaveBeenCalled();

    const prior = await h.runtimeStore.claimStrictPublish!(owner, strictHash(key), strictHash(canonicalStrictBody(strictBody)), strictBody as PublishRequest, {
      ownerFingerprint: fingerprint, updatedAt: connection.updatedAt, credentials,
    });
    h.claimStrict.mockClear();
    const result = await request(h.app).post("/v1/publish/strict").set("Idempotency-Key", key).send(strictBody).expect(202);
    expect(result.body).toMatchObject({ replay: true, receipt: { jobId: prior.jobId } });
    expectNoAdmission(h);
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("applies without billing and does not impose the X limit on other platforms", async () => {
    const req = {} as Request;
    await expect(checkPublishEntitlement(req, body as PublishRequest, undefined)).resolves.toMatchObject({ ok: false, status: 422 });
    await expect(checkPublishEntitlement(req, { ...body, platform: "linkedin" } as PublishRequest, undefined)).resolves.toEqual({ ok: true });
  });

  it.each(["👨‍👩‍👧‍👦".repeat(140), "e\u0301".repeat(280), "https://example.com/" + "a".repeat(500)])("allows weighted-valid text exceeding 280 UTF-16 code units", async (text) => {
    const h = harness();
    await expect(checkPublishEntitlement({ apiKeyRecordId: owner } as Request, { ...body, text } as PublishRequest, h.apiKeyStore)).resolves.toEqual({ ok: true });
    expect(h.billingCheck).toHaveBeenCalledExactlyOnceWith(owner, "twitter");
  });
});
