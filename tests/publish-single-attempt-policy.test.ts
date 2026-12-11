import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { parsePublishRequest } from '../src/routes/publish.js';
import { createMemoryRuntimeStore, publishRequestForPersistence } from '../src/lib/runtime-store.js';
import { runScheduledPublishTick } from '../src/lib/scheduled-publish.js';
const body={accountId:'account',platform:'linkedin',text:'Test only',mediaUrls:[],scheduledAt:null,retryPolicy:'single-attempt'};
describe('explicit single-attempt publishing policy',()=>{
  it('validates only the narrower policy and never forwards the public flag',()=>{
    const parsed=parsePublishRequest(body);expect(parsed.ok).toBe(true);if(!parsed.ok) return;
    expect(parsed.value.connectorRetryPolicy).toBe('single-attempt');expect(parsed.value).not.toHaveProperty('retryPolicy');
    expect(parsePublishRequest({...body,retryPolicy:'retry-unlimited'}).ok).toBe(false);
    expect(parsePublishRequest({...body,retryPolicy:5}).ok).toBe(false);
    expect(parsePublishRequest({...body,targets:[{}]}).ok).toBe(false);
    expect(parsePublishRequest({...body,platform:'meta'}).ok).toBe(false);
    const legacy=parsePublishRequest({...body,retryPolicy:undefined});expect(legacy.ok).toBe(false);
    const {retryPolicy:_,...ordinary}=body;const normal=parsePublishRequest(ordinary);expect(normal.ok && normal.value.connectorRetryPolicy).toBeUndefined();
  });
  it('uses existing auth and calls a failing provider once, retaining policy in job',async()=>{
    const runtimeStore=createMemoryRuntimeStore();const publishPost=vi.fn(async (_input: unknown)=>{throw Error('ECONNRESET after write');});
    const app=createApp({apiKeys:['test-key'],runtimeStore,adapter:{async listAccounts(){return [];},publishPost}});
    await request(app).post('/v1/publish').send(body).expect(401);expect(publishPost).not.toHaveBeenCalled();
    await request(app).post('/v1/publish').set('x-api-key','test-key').send(body).expect(500);
    expect(publishPost).toHaveBeenCalledTimes(1);expect(publishPost.mock.calls[0]?.[0]).not.toHaveProperty('connectorRetryPolicy');
    const [job]=await runtimeStore.listJobs();expect(job.originalRequest?.connectorRetryPolicy).toBe('single-attempt');
  });
  it('preserves policy through persistence and scheduled execution, without retry',async()=>{
    const parsed=parsePublishRequest({...body,scheduledAt:new Date(Date.now()-1000).toISOString()});if(!parsed.ok) throw Error(parsed.message);
    const persisted=JSON.parse(JSON.stringify(publishRequestForPersistence(parsed.value)));
    const runtimeStore=createMemoryRuntimeStore();const job=await runtimeStore.createPendingPublish(persisted);await runtimeStore.markPublishScheduled?.(job.id);
    const publishPost=vi.fn(async (_input:unknown)=>{throw Error('provider 503');});
    const result=await runScheduledPublishTick({runtimeStore,adapter:{async listAccounts(){return [];},publishPost}});
    expect(result.failed).toBe(1);expect(publishPost).toHaveBeenCalledTimes(1);expect(publishPost.mock.calls[0][0]).not.toHaveProperty('connectorRetryPolicy');
    await runScheduledPublishTick({runtimeStore,adapter:{async listAccounts(){return [];},publishPost}});expect(publishPost).toHaveBeenCalledTimes(1);
  });
});
