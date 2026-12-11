import { readFileSync } from "node:fs";
import {webcrypto} from "node:crypto";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { createMemoryApiKeyStore } from "../src/lib/api-key-store.js";
import { createMemoryRuntimeStore, toHistoryPost, type PublishJob } from "../src/lib/runtime-store.js";

const html = readFileSync(new URL("../src/dashboard/ui.html", import.meta.url), "utf8");

function fixtureJob(apiKeyId: string | null, overrides: Partial<PublishJob> = {}): PublishJob {
  return {
    id: "job_repaired", accountId: "original-connection", apiKeyId,
    platform: "facebook", provider: "meta", text: "Approved text\nhttps://example.com/offer",
    mediaUrls: [], scheduledAt: null, status: "failed", providerPostId: null,
    errorMessage: "Meta Facebook publish failed (400)",
    createdAt: "2030-01-02T03:04:00Z", updatedAt: "2030-01-02T03:04:00Z",
    originalRequest: { accountId: "original-connection", platform: "facebook", pageId: "page_original", text: "Approved text\nhttps://example.com/offer", mediaUrls: [], scheduledAt: null },
    ...overrides,
  };
}

describe("dashboard manual replay eligibility", () => {
  it("keeps human failures nonautomatic and permits manual review only under the originating key", async () => {
    const keys = createMemoryApiKeyStore();
    const owner = await keys.create("Owner fixture");
    const other = await keys.create("Other fixture");
    const store = createMemoryRuntimeStore();
    const rows = [
      fixtureJob(owner.id),
      fixtureJob(other.id, { id: "job_other_key" }),
      fixtureJob(owner.id, { id: "job_transient", errorMessage: "Network temporarily unavailable" }),
      fixtureJob(owner.id, { id: "job_blank_receipt", providerPostId: "  " }),
    ].map(toHistoryPost);
    // History may include more than one key owned by a signed-in user.
    vi.spyOn(store, "listPosts").mockResolvedValue(rows);
    const publishPost = vi.fn();
    const app = createApp({ apiKeys: [], apiKeyStore: keys, runtimeStore: store, adapter: { listAccounts: async () => [], publishPost } });
    const response = await request(app).get("/dashboard/api/posts").set("x-api-key", owner.key).expect(200);
    expect(response.body.posts).toEqual([
      expect.objectContaining({ jobId: "job_repaired", errorSeverity: "human", retryable: false, canReplay: false, canManualReplay: true }),
      expect.objectContaining({ jobId: "job_other_key", canManualReplay: false }),
      expect.objectContaining({ jobId: "job_transient", retryable: true, canReplay: true, canManualReplay: true }),
      expect.objectContaining({ jobId: "job_blank_receipt", canManualReplay: true }),
    ]);
    await request(app).get("/dashboard/api/posts").expect(401);
    expect(publishPost).not.toHaveBeenCalled();
  });

  it("excludes strict, Pinterest, missing-request, nonfailed, private validation, and unowned receipts", async () => {
    const keys = createMemoryApiKeyStore();
    const owner = await keys.create("Owner fixture");
    const store = createMemoryRuntimeStore();
    const overrides: Partial<PublishJob>[] = [
      { strictPublish: true }, { platform: "pinterest" }, { originalRequest: undefined },
      { status: "published" }, { status: "queued" }, { status: "action_required" },
      { provider: "dry-run" }, { apiKeyId: null },
      { providerPostId: "page_original_post_existing" },
      { originalRequest: { accountId: "original-connection", platform: "facebook", text: "No Page selector" } },
      { originalRequest: { accountId: "original-connection", platform: "facebook", pageId: "  ", text: "Blank Page selector" } },
    ];
    vi.spyOn(store, "listPosts").mockResolvedValue(overrides.map((override, index) => toHistoryPost(fixtureJob(owner.id, { ...override, id: `job_excluded_${index}` }))));
    const app = createApp({ apiKeys: [], apiKeyStore: keys, runtimeStore: store, adapter: { listAccounts: async () => [], publishPost: vi.fn() } });
    const response = await request(app).get("/dashboard/api/posts").set("x-api-key", owner.key).expect(200);
    expect(response.body.posts).toHaveLength(overrides.length);
    expect(response.body.posts.every((post: { canManualReplay: boolean }) => post.canManualReplay === false)).toBe(true);
  });

  it("preserves static-key automatic eligibility without granting manual replay", async () => {
    const store = createMemoryRuntimeStore();
    vi.spyOn(store, "listPosts").mockResolvedValue([toHistoryPost(fixtureJob(null, { errorMessage: "Network temporarily unavailable" }))]);
    const app = createApp({ apiKeys: ["static-fixture-key"], runtimeStore: store, adapter: { listAccounts: async () => [], publishPost: vi.fn() } });
    const response = await request(app).get("/dashboard/api/posts").set("x-api-key", "static-fixture-key").expect(200);
    expect(response.body.posts[0]).toMatchObject({ apiKeyId: null, canReplay: true, retryable: true, canManualReplay: false });
  });
});

function replayHarness(overrides: Record<string, unknown> = {}, options: {guarded?:boolean;storage?:Map<string,string>;storageFails?:boolean;locks?:Map<string,Promise<unknown>>} = {}) {
  const post = { ...toHistoryPost(fixtureJob("owner-key")), canReplay: false, canManualReplay: true, ...overrides };
  const confirm = vi.fn(() => true);
  const publishedResult = { ok: true, jobId: post.jobId, status: "published", providerPostId: "page_original_post_new" };
  const durableJob = { id: post.jobId, status: "published", providerPostId: publishedResult.providerPostId };
  const dashboardFetch = vi.fn(async (url: string, _init: RequestInit): Promise<{ ok: boolean; json: () => Promise<any> }> => ({ ok: true, json: async () => url.endsWith('/replay-capability')?{available:options.guarded===true,...(options.guarded?{protocolVersion:1}:{})}:url.endsWith('/status')?{ok:true,jobId:post.jobId,quota:{protocolVersion:1,operationId:'synthetic-operation',jobId:post.jobId,kind:'replay',state:'accounted',accounting:'confirmed',periodStart:'2030-01-01T00:00:00Z',retryAllowed:false}}:url.includes("/v1/jobs/") ? { ok: true, job: durableJob } : publishedResult }));
  const loadPosts = vi.fn(async () => {});
  const toast = vi.fn();
  const openPostFlightDeck = vi.fn();
  const source = html.slice(html.indexOf("const replayingPostJobIds ="), html.indexOf("function renderPostPreview("));
  const storage=options.storage||new Map<string,string>(), locks=options.locks||new Map<string,Promise<unknown>>();
  const browser={crypto:webcrypto,navigator:{locks:{request:(key:string,fn:()=>unknown)=>{const next=(locks.get(key)||Promise.resolve()).then(fn);locks.set(key,next.catch(()=>{}));return next;}}},localStorage:{getItem:(key:string)=>{if(options.storageFails)throw Error('storage blocked');return storage.get(key)||null;},setItem:(key:string,value:string)=>{if(options.storageFails)throw Error('storage blocked');storage.set(key,value);}}};
  const api = new Function("post", "confirm", "dashboardFetch", "loadPosts", "toast", "openPostFlightDeck", "browser", `
    const {crypto,navigator,localStorage}=browser;
    let selectedKeyRevision=1;
    const API = "https://example.com";
    let activeKey = "id:owner-key";
    let pendingOAuthKey = "";
    let publishingKeySwitchPending = false;
    let publishingKeyCreationPending = null;
    let activePostFlightJobId = "";
    const postReviewState = { posts: [post] };
    const window = { confirm };
    const activeOwnedKeyId = () => activeKey.startsWith("id:") ? activeKey.slice(3) : "";
    const keyAuthHeaders = (extra) => ({ ...extra, "x-api-key": activeKey });
    const renderPostFlightDeck = () => {};
    const messageFrom = (value, fallback) => value?.error?.message || value?.message || fallback;
    ${source}
    return { replayFailedJob:replayFailedJobLegacy,replayWithQuota:replayFailedJob,checkReplayCommandStatus,hydrateReplayCommand, reviewRequired: () => replayReviewRequiredJobIds.has(post.jobId), selectKey(key) { activeKey = key;selectedKeyRevision++; }, repairPending() { pendingOAuthKey = activeKey; } };
  `)(post, confirm, dashboardFetch, loadPosts, toast, openPostFlightDeck,browser) as {
    replayWithQuota:(jobId:string,afterRepair?:boolean)=>Promise<void>;
    checkReplayCommandStatus:(jobId:string)=>Promise<void>;
    hydrateReplayCommand:(post:unknown)=>Promise<void>;
    replayFailedJob: (jobId: string, afterRepair?: boolean) => Promise<void>;
    selectKey: (key: string) => void;
    repairPending: () => void;
    reviewRequired: () => boolean;
  };
  return { ...api, post, confirm, dashboardFetch, loadPosts, toast, openPostFlightDeck, publishedResult, durableJob,storage };
}

describe("manual replay UI dispatch boundary", () => {
  it("requires explicit repair and native duplicate confirmation without changing automatic eligibility", async () => {
    const h = replayHarness();
    await h.replayFailedJob(h.post.jobId);
    expect(h.confirm).not.toHaveBeenCalled();
    expect(h.dashboardFetch).not.toHaveBeenCalled();
    h.confirm.mockReturnValue(false);
    await h.replayFailedJob(h.post.jobId, true);
    expect(h.confirm).toHaveBeenCalledWith(expect.stringContaining("native posts"));
    expect(h.confirm).toHaveBeenCalledWith(expect.stringContaining(h.post.jobId));
    expect(h.confirm).toHaveBeenCalledWith(expect.stringContaining("Original Facebook Page: page_original"));
    expect(h.dashboardFetch).not.toHaveBeenCalled();
  });

  it.each(["ineligible", "wrong-key", "repair-pending", "missing-page", "retained-receipt"])("rejects %s before confirmation or dispatch", async (reason) => {
    const h = replayHarness(reason === "ineligible" ? { canManualReplay: false } : reason === "missing-page" ? { originalPageId: null } : reason === "retained-receipt" ? { providerPostId: "  retained_receipt  " } : {});
    if (reason === "wrong-key") h.selectKey("id:another-key");
    if (reason === "repair-pending") h.repairPending();
    await h.replayFailedJob(h.post.jobId, true);
    expect(h.confirm).not.toHaveBeenCalled();
    expect(h.dashboardFetch).not.toHaveBeenCalled();
  });

  it("sends the exact job once with a captured key and no replacement request body", async () => {
    const h = replayHarness({ jobId: "job_original/receipt" });
    let finish!: (response: { ok: boolean; json: () => Promise<any> }) => void;
    h.dashboardFetch.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const pending = h.replayFailedJob(h.post.jobId, true);
    await h.replayFailedJob(h.post.jobId, true);
    expect(h.dashboardFetch).toHaveBeenCalledExactlyOnceWith("https://example.com/v1/publish/replay/job_original%2Freceipt", {
      method: "POST", headers: { "content-type": "application/json", "x-api-key": "id:owner-key" },
    });
    expect(h.confirm).toHaveBeenCalledOnce();
    h.selectKey("id:another-key");
    finish({ ok: true, json: async () => h.publishedResult });
    await pending;
    expect(h.dashboardFetch).toHaveBeenLastCalledWith("https://example.com/v1/jobs/job_original%2Freceipt", {
      headers: { "content-type": "application/json", "x-api-key": "id:owner-key" }, cache: "no-store",
    });
    expect(h.openPostFlightDeck).not.toHaveBeenCalled();
    expect(h.loadPosts).not.toHaveBeenCalled();
    expect(h.toast).not.toHaveBeenCalled();
    expect(h.reviewRequired()).toBe(false);
  });

  it("keeps provider acceptance distinct from publication", async () => {
    const h = replayHarness();
    h.publishedResult.status = "queued";
    h.durableJob.status = "queued";
    await h.replayFailedJob(h.post.jobId, true);
    expect(h.toast).toHaveBeenCalledWith("Retry accepted — final receipt pending");
    expect(h.toast).not.toHaveBeenCalledWith("Retry published");
  });

  it("verifies static-key automatic replay through exact null-owned history while manual replay stays blocked", async () => {
    const h = replayHarness({ apiKeyId: null, canReplay: true, canManualReplay: false });
    h.selectKey("static-fixture-key");
    await h.replayFailedJob(h.post.jobId, true);
    expect(h.dashboardFetch).not.toHaveBeenCalled();
    h.dashboardFetch.mockResolvedValueOnce({ ok: true, json: async () => h.publishedResult });
    h.dashboardFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ ok: true, posts: [
      { ...h.durableJob, id: "provider_row_id", jobId: h.post.jobId, apiKeyId: null },
    ] }) });
    await h.replayFailedJob(h.post.jobId);
    expect(h.dashboardFetch).toHaveBeenLastCalledWith("https://example.com/dashboard/api/posts?limit=200", {
      headers: { "content-type": "application/json", "x-api-key": "static-fixture-key" }, cache: "no-store",
    });
    expect(h.toast).toHaveBeenCalledWith("Retry published");
    expect(h.reviewRequired()).toBe(false);
    await h.replayFailedJob(h.post.jobId);
    expect(h.dashboardFetch).toHaveBeenCalledTimes(2);
  });

  it.each(["other-job", "other-owner"])("does not confirm static replay using %s history", async (mismatch) => {
    const h = replayHarness({ apiKeyId: null, canReplay: true, canManualReplay: false });
    h.dashboardFetch.mockResolvedValueOnce({ ok: true, json: async () => h.publishedResult });
    h.dashboardFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ ok: true, posts: [
      { ...h.durableJob, jobId: mismatch === "other-job" ? "job_other" : h.post.jobId, apiKeyId: mismatch === "other-owner" ? "other-key" : null },
    ] }) });
    await h.replayFailedJob(h.post.jobId);
    expect(h.reviewRequired()).toBe(true);
    expect(h.toast).not.toHaveBeenCalledWith("Retry published");
    await h.replayFailedJob(h.post.jobId);
    expect(h.dashboardFetch).toHaveBeenCalledTimes(2);
  });

  it.each(["published", "queued"])("claims publication only after the exact durable receipt confirms it (provider %s)", async (providerStatus) => {
    const h = replayHarness();
    h.publishedResult.status = providerStatus;
    await h.replayFailedJob(h.post.jobId, true);
    expect(h.dashboardFetch).toHaveBeenCalledTimes(2);
    expect(h.toast).toHaveBeenCalledWith("Retry published");
    expect(h.reviewRequired()).toBe(false);
    // A stale history refresh cannot make the already-confirmed job send again.
    await h.replayFailedJob(h.post.jobId, true);
    expect(h.dashboardFetch).toHaveBeenCalledTimes(2);
  });

  it.each(["failed", "missing", "wrong-receipt", "unavailable"])("latches provider publication with a %s durable receipt and blocks a second dispatch", async (outcome) => {
    const h = replayHarness();
    h.dashboardFetch.mockResolvedValueOnce({ ok: true, json: async () => h.publishedResult });
    h.dashboardFetch.mockResolvedValueOnce({
      ok: outcome !== "unavailable",
      json: async () => ({ ok: outcome !== "unavailable", job: outcome === "missing" ? undefined : { ...h.durableJob, status: outcome === "failed" ? "failed" : "published", providerPostId: outcome === "wrong-receipt" ? "another_receipt" : h.durableJob.providerPostId } }),
    });
    await h.replayFailedJob(h.post.jobId, true);
    expect(h.reviewRequired()).toBe(true);
    expect(h.toast).not.toHaveBeenCalledWith("Retry published");
    expect(h.toast).toHaveBeenCalledWith(expect.stringContaining("This tab will not send this job again"), "error");
    await h.replayFailedJob(h.post.jobId, true);
    await h.replayFailedJob(h.post.jobId);
    expect(h.dashboardFetch).toHaveBeenCalledTimes(2);
    expect(h.confirm).toHaveBeenCalledOnce();
  });

  it("refreshes the original receipt after an uncertain response without dispatching another request", async () => {
    const h = replayHarness();
    h.dashboardFetch.mockRejectedValue({});
    await h.replayFailedJob(h.post.jobId, true);
    expect(h.dashboardFetch).toHaveBeenCalledOnce();
    expect(h.loadPosts).toHaveBeenCalledOnce();
    expect(h.toast).toHaveBeenCalledWith(expect.stringContaining("outcome unconfirmed"), "error");
    expect(h.reviewRequired()).toBe(true);
    await h.replayFailedJob(h.post.jobId, true);
    expect(h.dashboardFetch).toHaveBeenCalledOnce();
  });
});

describe('capability-gated replay command identity',()=>{
 const posts=(h:ReturnType<typeof replayHarness>)=>h.dashboardFetch.mock.calls.filter(([,init])=>init.method==='POST');
 it('actual OFF entry preserves confirmation and native receipt behavior without storage',async()=>{
  const h=replayHarness({}, {storageFails:true});await h.replayWithQuota(h.post.jobId,true);
  expect(h.confirm).toHaveBeenCalledOnce();expect(posts(h)).toHaveLength(1);
  expect(posts(h)[0][1]).toEqual({method:'POST',headers:{'content-type':'application/json','x-api-key':'id:owner-key'}});
  expect(h.toast).toHaveBeenCalledWith('Retry published');expect(h.storage.size).toBe(0);
 });
 it('OFF cancellation and ineligibility never dispatch or require new setup',async()=>{
  const h=replayHarness({}, {storageFails:true});h.confirm.mockReturnValue(false);await h.replayWithQuota(h.post.jobId,true);expect(posts(h)).toHaveLength(0);expect(h.storage.size).toBe(0);
  const ineligible=replayHarness({canManualReplay:false},{storageFails:true});await ineligible.replayWithQuota(ineligible.post.jobId,true);expect(ineligible.dashboardFetch).not.toHaveBeenCalled();expect(ineligible.confirm).not.toHaveBeenCalled();
 });
 it('guarded confirmation persists one identity BEFORE the one POST and stores no key/body',async()=>{
  const h=replayHarness({}, {guarded:true});const original=h.dashboardFetch.getMockImplementation()!;h.dashboardFetch.mockImplementation(async(url,init)=>{if(init.method==='POST'){const entries=[...h.storage.values()].map(value=>JSON.parse(value));expect(entries.some(row=>row.id===(init.headers as any)['Idempotency-Key'])).toBe(true);}return original(url,init);});
  await h.replayWithQuota(h.post.jobId,true);expect(posts(h)).toHaveLength(1);expect((posts(h)[0][1].headers as any)['Idempotency-Key']).toMatch(/^sf-replay-[0-9a-f-]{36}$/);expect(JSON.stringify([...h.storage])).not.toMatch(/id:owner-key|Approved text|page_original/);expect(h.toast).toHaveBeenCalledWith(expect.stringContaining('accepted by the provider'));expect(h.toast).not.toHaveBeenCalledWith('Retry published');
 });
 it('lost response and reload recover with original key using GET only',async()=>{
  const storage=new Map<string,string>(),h=replayHarness({}, {guarded:true,storage});const original=h.dashboardFetch.getMockImplementation()!;h.dashboardFetch.mockImplementation(async(url,init)=>{if(init.method==='POST')throw Error('network lost');return original(url,init);});await h.replayWithQuota(h.post.jobId,true);const id=(posts(h)[0][1].headers as any)['Idempotency-Key'];
  const next=replayHarness({}, {guarded:true,storage});await next.replayWithQuota(next.post.jobId,true);expect(posts(next)).toHaveLength(0);expect(next.confirm).not.toHaveBeenCalled();expect(next.dashboardFetch).toHaveBeenCalledWith(expect.stringContaining('/status'),expect.objectContaining({headers:expect.objectContaining({'Idempotency-Key':id})}));
 });
 it('unknown operation never allocates another identity or auto-POST',async()=>{
  const h=replayHarness({}, {guarded:true});const original=h.dashboardFetch.getMockImplementation()!;h.dashboardFetch.mockImplementation(async(url,init)=>{const response=await original(url,init);if(url.endsWith('/status')){const data=await response.json();data.quota.state='unknown';return{ok:true,json:async()=>data};}return response;});await h.replayWithQuota(h.post.jobId,true);await h.replayWithQuota(h.post.jobId,true);expect(posts(h)).toHaveLength(1);expect(h.confirm).toHaveBeenCalledOnce();expect(h.toast).toHaveBeenCalledWith(expect.stringContaining('pending or unknown'));
 });
 it('released no-dispatch command permits only a subsequent explicitly confirmed new identity',async()=>{
  const h=replayHarness({}, {guarded:true});const original=h.dashboardFetch.getMockImplementation()!;h.dashboardFetch.mockImplementation(async(url,init)=>{const response=await original(url,init);if(url.endsWith('/status')){const data=await response.json();data.quota.state='released';return{ok:true,json:async()=>data};}return response;});await h.replayWithQuota(h.post.jobId,true);expect(posts(h)).toHaveLength(1);await h.replayWithQuota(h.post.jobId,true);expect(posts(h)).toHaveLength(2);expect(h.confirm).toHaveBeenCalledTimes(2);expect((posts(h)[0][1].headers as any)['Idempotency-Key']).not.toBe((posts(h)[1][1].headers as any)['Idempotency-Key']);expect([...h.storage.keys()].some(key=>key.endsWith(':history'))).toBe(true);
 });
 it('storage denied or malformed capability fails closed only when guarded',async()=>{
  const h=replayHarness({}, {guarded:true,storageFails:true});await h.replayWithQuota(h.post.jobId,true);expect(posts(h)).toHaveLength(0);
  const bad=replayHarness({}, {guarded:true});bad.dashboardFetch.mockResolvedValue({ok:true,json:async()=>({available:true,protocolVersion:99})});await bad.replayWithQuota(bad.post.jobId,true);expect(posts(bad)).toHaveLength(0);expect(bad.confirm).not.toHaveBeenCalled();
 });
 it('account switch during capability read prevents confirmation, POST and stale rendering',async()=>{
  const h=replayHarness({}, {guarded:true});let finish!:(value:any)=>void;h.dashboardFetch.mockImplementationOnce(()=>new Promise(resolve=>{finish=resolve;}));const pending=h.replayWithQuota(h.post.jobId,true);h.selectKey('id:other-owner');finish({ok:true,json:async()=>({available:true,protocolVersion:1})});await pending;expect(posts(h)).toHaveLength(0);expect(h.confirm).not.toHaveBeenCalled();expect(h.toast).not.toHaveBeenCalled();
 });
 it('separate tabs sharing durable storage and origin locks cannot allocate duplicate commands',async()=>{
  const storage=new Map<string,string>(),locks=new Map<string,Promise<unknown>>(),a=replayHarness({}, {guarded:true,storage,locks}),b=replayHarness({}, {guarded:true,storage,locks});await Promise.all([a.replayWithQuota(a.post.jobId,true),b.replayWithQuota(b.post.jobId,true)]);expect(posts(a).length+posts(b).length).toBe(1);expect([...storage.keys()].filter(key=>!key.endsWith(':history'))).toHaveLength(1);
 });
 it('concurrent same-tab clicks allocate only one command and preserve confirmation',async()=>{
  const h=replayHarness({}, {guarded:true});await Promise.all([h.replayWithQuota(h.post.jobId,true),h.replayWithQuota(h.post.jobId,true)]);expect(posts(h)).toHaveLength(1);expect(h.confirm).toHaveBeenCalledOnce();
 });
});
