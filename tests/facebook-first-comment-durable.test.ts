import {describe,it,expect,vi} from 'vitest';
import {dispatchDurableFacebookFirstComment,createFirstCommentModelStore,type DurableCommentStore} from '../src/lib/facebook-first-comment-durable.js';
import type {FirstCommentContext} from '../src/lib/facebook-first-comment.js';
import {FACEBOOK_COMMENTS_OAUTH_SCOPES} from '../src/providers/facebook-engagement.js';
const now = Date.parse("2026-11-01T10:00:00Z");
function context(): FirstCommentContext {
  return {
    key: { id: "key-record", fingerprint: "key-fingerprint", active: true, engagementAllowed: true },
    intent: { id: "intent", apiKeyRecordId: "key-record", jobId: "job", commentsConnectionId: "comments", text: "More details about this post.", reviewedAt: new Date(now-1000).toISOString() },
    job: { id: "job", apiKeyId: "key-record", accountId: "publishing", platform: "facebook", provider: "meta", text: "Original post", mediaUrls: [], scheduledAt: null, status: "published", providerPostId: "123_456", errorMessage: null, createdAt: new Date(now-2000).toISOString(), updatedAt: new Date(now-1500).toISOString(), originalRequest: { accountId: "publishing", connectionId: "publishing", platform: "facebook", text: "Original post", pageId: "123" } },
    connection: { id: "comments", apiKeyId: "key-fingerprint", provider: "facebook_comments", handle: "Page", status: "active", createdAt: "2026-10-01", updatedAt: "2026-10-31", credentials: { userId: "789", userAccessToken: "synthetic-user-token", expiresAt: new Date(now+60000).toISOString(), scopes: [...FACEBOOK_COMMENTS_OAUTH_SCOPES], useCase: "comments", grantState: "active", pages: [{ id: "123", name: "Sample Page", accessToken: "synthetic-page-token" }] } },
  };
}

function harness(){
 const store:DurableCommentStore={durable:true,claim:vi.fn(async()=>true),begin:vi.fn(async()=>({context:context(),expiresAt:now+120000})),finish:vi.fn(async()=>true),cancel:vi.fn(async()=>true)};
 const send=vi.fn(async()=>({id:'456_999'}));
 const run=(extra:Partial<Parameters<typeof dispatchDurableFacebookFirstComment>[0]>={})=>dispatchDurableFacebookFirstComment({enabled:true,ownerId:'stable-customer',keyId:'key-record',intentId:'intent',store,send,now:()=>now,...extra});
 return {store,send,run};
}
describe('durable first-comment protocol, not production mounted',()=>{
 it('is default OFF before any access',async()=>{const h=harness();expect(await h.run({enabled:undefined})).toBe('disabled');expect(h.store.claim).not.toHaveBeenCalled();});
 it('binds stable owner separately and sends only one comment after committed admission',async()=>{const h=harness();expect(await h.run()).toBe('confirmed');expect(h.store.claim).toHaveBeenCalledWith(expect.objectContaining({ownerId:'stable-customer',keyId:'key-record'}));expect(h.send).toHaveBeenCalledOnce();expect(h.send).toHaveBeenCalledWith({postId:'123_456',text:'More details about this post.',pageAccessToken:'synthetic-page-token'});expect(h.store.finish).toHaveBeenCalledWith(expect.anything(),expect.stringMatching(/^[a-f0-9]{64}$/));});
 it('does not send for permanent existing attempt',async()=>{const h=harness();vi.mocked(h.store.claim).mockResolvedValue(false);expect(await h.run()).toBe('blocked');expect(h.store.begin).not.toHaveBeenCalled();expect(h.send).not.toHaveBeenCalled();});
 it('explicit begin rejection permits only pre-dispatch cancellation',async()=>{const h=harness();vi.mocked(h.store.begin).mockResolvedValue(null);expect(await h.run()).toBe('blocked');expect(h.store.cancel).toHaveBeenCalledOnce();expect(h.send).not.toHaveBeenCalled();});
 it.each(['begin','send','finish'] as const)('lost %s response remains unknown and never cancels or retries',async(op)=>{const h=harness();if(op==='send')h.send.mockRejectedValue(Error('secret'));else vi.mocked(h.store[op]).mockRejectedValue(Error('secret'));expect(await h.run()).toBe('outcome_unknown');expect(h.store.cancel).not.toHaveBeenCalled();expect(h.send.mock.calls.length).toBe(op==='begin'?0:1);});
 it.each(['revoked','scope','page','entitlement','review'])('rechecks current %s before transport',async(kind)=>{const h=harness();const c=context();if(kind==='revoked')c.connection.status='revoked';if(kind==='scope')c.connection.apiKeyId='other';if(kind==='page')c.job.providerPostId='999_456';if(kind==='entitlement')c.key.engagementAllowed=false;if(kind==='review')c.intent.reviewedAt='';vi.mocked(h.store.begin).mockResolvedValue({context:c,expiresAt:now+120000});expect(await h.run()).toBe('outcome_unknown');expect(h.send).not.toHaveBeenCalled();});

 it.each([now-1,now,NaN,Infinity,-1,1.5,8640000000000001])('never sends an expired or malformed admission %s',async expiresAt=>{const h=harness();vi.mocked(h.store.begin).mockResolvedValue({context:context(),expiresAt});expect(await h.run()).toBe('outcome_unknown');expect(h.send).not.toHaveBeenCalled();expect(h.store.cancel).not.toHaveBeenCalled();expect(h.store.finish).toHaveBeenCalledWith(expect.anything(),null);});
 it('rechecks expiry immediately before transport after a delayed response',async()=>{const h=harness();vi.mocked(h.store.begin).mockResolvedValue({context:context(),expiresAt:now+10});let reads=0;expect(await h.run({now:()=>++reads===1?now:now+10})).toBe('outcome_unknown');expect(h.send).not.toHaveBeenCalled();expect(h.store.cancel).not.toHaveBeenCalled();});
 it.each([NaN,Infinity,-1,1.5,8640000000000001])('rejects unsafe clock %s without clearing dispatched pins',async value=>{const h=harness();expect(await h.run({now:()=>value})).toBe('outcome_unknown');expect(h.send).not.toHaveBeenCalled();expect(h.store.finish).toHaveBeenCalledWith(expect.anything(),null);expect(h.store.cancel).not.toHaveBeenCalled();});
 it('late fenced positive receipt never claims confirmation',async()=>{const h=harness();vi.mocked(h.store.finish).mockResolvedValue(false);expect(await h.run()).toBe('outcome_unknown');expect(h.send).toHaveBeenCalledOnce();});
 it('parameterizes SQL, validates bindings and sanitizes SQL errors',async()=>{const query=vi.fn(async()=>({rows:[{result:true}]}));const store=createFirstCommentModelStore(query);const b={ownerId:'owner',keyId:'key',intentId:'intent',nonce:'10000000-0000-4000-8000-000000000001'};expect(await store.claim(b)).toBe(true);expect(query).toHaveBeenCalledWith('select first_comment_model.claim($1,$2,$3,$4) as result',Object.values(b));query.mockRejectedValueOnce(Error('secret token'));await expect(store.claim(b)).rejects.toThrow('first_comment_store_unavailable');await expect(store.claim({...b,ownerId:"';drop"})).rejects.toThrow('first_comment_store_unavailable');});
});
