import {createHmac} from 'node:crypto';
import request from 'supertest';
import {describe,expect,it,vi} from 'vitest';
import {createApp} from '../src/app.js';
import {createMemoryConnectionsStore} from '../src/lib/connections-store.js';
const key='synthetic-launch-key';
async function setup() {
 const connectionsStore=createMemoryConnectionsStore();
 const owner=createHmac('sha256','social-publisher-api-key-fingerprint').update(key).digest('hex');
 const connection=await connectionsStore.create({apiKeyId:owner,provider:'bluesky',handle:'synthetic.test',credentials:{}});
 const publish=vi.fn(async()=>({ok:true as const,provider:'bluesky',providerPostId:'at://synthetic/app.bsky.feed.post/fixture',status:'published' as const}));
 const app=createApp({apiKeys:[key,'other-synthetic-key'],connectionsStore,adapter:{listAccounts:async()=>[],publishPost:publish}});
 return {app,publish,single:{accountId:connection.id,connectionId:connection.id,platform:'bluesky',text:'Reviewed launch fixture',mediaUrls:[],scheduledAt:null},fanout:{targets:['bluesky'],text:'Reviewed launch fixture',mediaUrls:[],scheduledAt:null}};
}
describe('customer quickstart validation to approved live request',()=>{
 for(const shape of ['single','fanout'] as const) {
  it(`${shape}: validation never dispatches; live uses a separate key and cached live replay dispatches no more`,async()=>{
   const s=await setup();const body=s[shape];
   const validation=await request(s.app).post('/v1/publish').set('x-api-key',key).set('Idempotency-Key','quickstart-validation-1').send({...body,dryRun:true});
   expect(validation.body.ok).toBe(true);expect(s.publish).not.toHaveBeenCalled();
   const wrong=await request(s.app).post('/v1/publish').set('x-api-key',key).set('Idempotency-Key','quickstart-validation-1').send({...body,dryRun:false}).expect(409);
   expect(wrong.body.error.code).toBe('idempotency_mode_conflict');expect(s.publish).not.toHaveBeenCalled();
   const live=await request(s.app).post('/v1/publish').set('x-api-key',key).set('Idempotency-Key','quickstart-approved-live-1').send({...body,dryRun:false});
   expect(live.body.ok).toBe(true);expect(s.publish).toHaveBeenCalledTimes(1);
   const replay=await request(s.app).post('/v1/publish').set('x-api-key',key).set('Idempotency-Key','quickstart-approved-live-1').send({...body,dryRun:false});
   expect(replay.body).toEqual(live.body);expect(s.publish).toHaveBeenCalledTimes(1);
   const reverse=await request(s.app).post('/v1/publish').set('x-api-key',key).set('Idempotency-Key','quickstart-approved-live-1').send({...body,dryRun:true}).expect(409);
   expect(reverse.body.error.code).toBe('idempotency_mode_conflict');expect(s.publish).toHaveBeenCalledTimes(1);
  });
 }
 it('does not cross API-key ownership when validation keys collide',async()=>{
  const s=await setup();await request(s.app).post('/v1/publish').set('x-api-key',key).set('Idempotency-Key','same').send({...s.single,dryRun:true}).expect(202);
  const foreign=await request(s.app).post('/v1/publish').set('x-api-key','other-synthetic-key').set('Idempotency-Key','same').send(s.single).expect(404);
  expect(foreign.body.error.code).toBe('connection_not_found');expect(s.publish).not.toHaveBeenCalled();
 });
});
