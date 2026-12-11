import { describe, expect, it, vi } from "vitest";
import {
  planFacebookFirstComment, runFacebookFirstComment,
  type FirstCommentAction, type FirstCommentContext, type FirstCommentStore,
} from "../src/lib/facebook-first-comment.js";
import { FACEBOOK_COMMENTS_OAUTH_SCOPES } from "../src/providers/facebook-engagement.js";
const now = Date.parse("2026-11-01T10:00:00Z");
function context(): FirstCommentContext {
  return {
    key: { id: "key-record", fingerprint: "key-fingerprint", active: true, engagementAllowed: true },
    intent: { id: "intent", apiKeyRecordId: "key-record", jobId: "job", commentsConnectionId: "comments", text: "More details about this post.", reviewedAt: new Date(now-1000).toISOString() },
    job: { id: "job", apiKeyId: "key-record", accountId: "publishing", platform: "facebook", provider: "meta", text: "Original post", mediaUrls: [], scheduledAt: null, status: "published", providerPostId: "123_456", errorMessage: null, createdAt: new Date(now-2000).toISOString(), updatedAt: new Date(now-1500).toISOString(), originalRequest: { accountId: "publishing", connectionId: "publishing", platform: "facebook", text: "Original post", pageId: "123" } },
    connection: { id: "comments", apiKeyId: "key-fingerprint", provider: "facebook_comments", handle: "Page", status: "active", createdAt: "2026-10-01", updatedAt: "2026-10-31", credentials: { userId: "789", userAccessToken: "synthetic-user-token", expiresAt: new Date(now+60000).toISOString(), scopes: [...FACEBOOK_COMMENTS_OAUTH_SCOPES], useCase: "comments", grantState: "active", pages: [{ id: "123", name: "Sample Page", accessToken: "synthetic-page-token" }] } },
  };
}
function harness() {
  let current: FirstCommentContext | undefined = context();
  let action: FirstCommentAction | undefined;
  let barrier = true;
  let beforeScope: (()=>void) | undefined;
  const finish = vi.fn(async (a: FirstCommentAction, result: { status: "confirmed"|"blocked"|"outcome_unknown" }) => { a.status=result.status; });
  const store: FirstCommentStore = {
    loadContext: vi.fn(async ()=> current && structuredClone(current)),
    claim: vi.fn(async plan => {
      if(action) return { kind: "existing" as const, action };
      action = { id: "action", ownerId: plan.ownerId, jobId: plan.jobId, fingerprint: plan.fingerprint, status: "claimed" };
      return { kind: "claimed" as const, action };
    }),
    withCurrentScope: vi.fn(async (_a, effect)=> {
      beforeScope?.();
      if(!barrier || !current) return false;
      await effect(structuredClone(current)); return true;
    }), finish,
  };
  const send = vi.fn(async ()=> ({ id: "456_999" }));
  const run = (extra: Partial<Parameters<typeof runFacebookFirstComment>[0]>={})=>runFacebookFirstComment({ enabled:true, ownerId:"key-record",intentId:"intent",store,send,now:()=>now,...extra });
  return { store,send,finish,run, mutate:(fn:(c:FirstCommentContext)=>void)=>fn(current!), before:(fn:()=>void)=>{beforeScope=fn;}, remove:()=>{current=undefined;}, block:()=>{barrier=false;} };
}
describe("prepared Facebook first-comment contract (not wired to production)",()=>{
  it("is disabled by default and fails closed without durable dependencies",async()=>{
    const h=harness();expect(await h.run({enabled:undefined})).toEqual({status:"disabled"});expect(h.store.loadContext).not.toHaveBeenCalled();
    expect(await h.run({store:undefined})).toEqual({status:"unavailable"});expect(h.send).not.toHaveBeenCalled();
  });
  it("plans the exact reviewed comment on the explicitly selected Page, without leaking tokens",()=>{
    const p=planFacebookFirstComment(context(),{ownerId:"key-record",intentId:"intent"},now);
    expect(p).toMatchObject({pageId:"123",postId:"123_456",text:"More details about this post."});
    expect(JSON.stringify(p)).not.toContain("token");expect(p.fingerprint).toMatch(/^[a-f0-9]{64}$/);
  });
  it.each([
    ["wrong key", (c:FirstCommentContext)=>{c.key.id="other";}],
    ["wrong job owner", (c:FirstCommentContext)=>{c.job.apiKeyId="other";}],
    ["fingerprint confused with record id", (c:FirstCommentContext)=>{c.connection.apiKeyId="key-record";}],
    ["wrong intent", (c:FirstCommentContext)=>{c.intent.id="other";}],
    ["wrong job", (c:FirstCommentContext)=>{c.intent.jobId="other";}],
    ["wrong Page", (c:FirstCommentContext)=>{c.job.originalRequest!.pageId="999";}],
    ["missing explicit Page", (c:FirstCommentContext)=>{delete c.job.originalRequest!.pageId;}],
    ["queued result", (c:FirstCommentContext)=>{c.job.status="queued";}],
    ["scheduled result", (c:FirstCommentContext)=>{c.job.status="scheduled";}],
    ["other platform", (c:FirstCommentContext)=>{c.job.platform="instagram";}],
    ["bridge provider", (c:FirstCommentContext)=>{c.job.provider="bridge";}],
    ["arbitrary target URL", (c:FirstCommentContext)=>{c.job.providerPostId="https://attacker.invalid";}],
    ["publishing rather than comments grant", (c:FirstCommentContext)=>{c.connection.provider="meta";}],
    ["expired grant", (c:FirstCommentContext)=>{c.connection.credentials.expiresAt=new Date(now).toISOString();}],
    ["missing scopes", (c:FirstCommentContext)=>{c.connection.credentials.scopes=[];}],
    ["revoked connection", (c:FirstCommentContext)=>{c.connection.status="revoked";}],
    ["expired trial or no engagement", (c:FirstCommentContext)=>{c.key.engagementAllowed=false;}],
    ["revoked key", (c:FirstCommentContext)=>{c.key.active=false;}],
    ["missing review", (c:FirstCommentContext)=>{c.intent.reviewedAt="";}],
    ["future review", (c:FirstCommentContext)=>{c.intent.reviewedAt=new Date(now+1).toISOString();}],
    ["empty comment", (c:FirstCommentContext)=>{c.intent.text=" ";}],
    ["overlong comment", (c:FirstCommentContext)=>{c.intent.text="x".repeat(2001);}],
  ])("blocks %s before any claim/effect",async(_label,edit)=>{
    const h=harness();h.mutate(edit);expect(await h.run()).toEqual({status:"blocked"});expect(h.store.claim).not.toHaveBeenCalled();expect(h.send).not.toHaveBeenCalled();
  });
  it("claims once under concurrent calls and never republishes the original post",async()=>{
    const h=harness();const results=await Promise.all([h.run(),h.run(),h.run()]);
    expect(results.filter(r=>r.status==="confirmed")).toHaveLength(1);expect(h.send).toHaveBeenCalledTimes(1);
    expect(h.send).toHaveBeenCalledWith({postId:"123_456",text:"More details about this post.",pageAccessToken:"synthetic-page-token"});
    expect(h.finish.mock.calls[0][1]).toMatchObject({status:"confirmed"});expect(JSON.stringify(h.finish.mock.calls)).not.toContain("synthetic");
    expect(await h.run()).toEqual({status:"existing"});
  });
  it.each(["revoke","delete","entitlement","text","credential","job"])("rechecks %s between claim and effect",async(kind)=>{
    const h=harness();h.before(()=>{
      if(kind==="delete")h.block();
      else h.mutate(c=>{if(kind==="revoke")c.connection.status="revoked";if(kind==="entitlement")c.key.engagementAllowed=false;if(kind==="text")c.intent.text="Changed after review";if(kind==="credential")c.connection.updatedAt="2026-11-01";if(kind==="job")c.job.status="failed";});
    });
    expect(await h.run()).toEqual({status:"blocked"});expect(h.send).not.toHaveBeenCalled();h.mutate(c=>Object.assign(c,context()));expect(await h.run()).toEqual({status:"existing"});
  });
  it("does not dispatch when committing the durable claim fails",async()=>{
    const h=harness();vi.mocked(h.store.claim).mockRejectedValueOnce(new Error("storage unavailable"));
    await expect(h.run()).rejects.toThrow("storage unavailable");expect(h.send).not.toHaveBeenCalled();
  });
  it("guards against an erroneous duplicate scope callback",async()=>{
    const h=harness();h.store.withCurrentScope=async (_a,effect)=>{await effect(context());await effect(context());return true;};
    expect(await h.run()).toEqual({status:"outcome_unknown"});expect(h.send).toHaveBeenCalledTimes(1);
  });
  it("does not retry uncertain sends, including across a new runner invocation",async()=>{
    const h=harness();h.send.mockRejectedValueOnce(new Error("network timeout with secret detail"));
    expect(await h.run()).toEqual({status:"outcome_unknown"});expect(await h.run()).toEqual({status:"existing"});expect(h.send).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(h.finish.mock.calls)).not.toContain("secret");
  });
  it("does not invent success when the provider omits a receipt",async()=>{
    const h=harness();h.send.mockResolvedValueOnce({id:""});expect(await h.run()).toEqual({status:"outcome_unknown"});
  });
  it("does not resend if persisting the confirmed outcome fails",async()=>{
    const h=harness();h.finish.mockRejectedValueOnce(new Error("storage unavailable"));expect(await h.run()).toEqual({status:"outcome_unknown"});expect(await h.run()).toEqual({status:"existing"});expect(h.send).toHaveBeenCalledTimes(1);
  });
});
