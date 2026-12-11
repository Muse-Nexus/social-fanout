import express, { type Request } from 'express';
import request from 'supertest';
import {createHmac} from 'node:crypto';
import {describe,it,expect,vi} from 'vitest';
import {createSocialWebhookRouter} from '../src/routes/social-webhooks.js';
import {createMemoryEngagementStore} from '../src/lib/engagement-store.js';
describe('recovered Instagram inbox webhook ownership',()=>{
  it.each(['comments','messages'] as const)('emits %s only to the owner returned by persistence, despite a cached resolver',async(lane)=>{
    const store=createMemoryEngagementStore();const ingest=store.ingest.bind(store);
    vi.spyOn(store,'ingest').mockImplementation(input=>ingest({...input,apiKeyFingerprint:'new-owner'}));
    const emit=vi.fn();const app=express();
    app.use(express.json({verify(req,_res,raw){(req as Request & {rawBody:Buffer}).rawBody=Buffer.from(raw)}}));
    const target={connectionId:'synthetic',apiKeyFingerprint:'old-owner',pageId:'professional',instagramMessagesAccessToken:'synthetic-only'};
    app.use(createSocialWebhookRouter({
      engagementStore:store,emitWebhook:emit,instagramCommentsAppSecret:'synthetic-secret',instagramMessagesAppSecret:'synthetic-secret',
      resolveInstagramEngagementTarget:async()=>[target],resolveInstagramMessagesTarget:async()=>[target],
      instagramMessagesFetchImpl:async()=>Response.json({username:'synthetic.sender'})
    }));
    const raw=JSON.stringify({object:'instagram',entry:[{id:'professional',...(lane==='comments'?{changes:[{field:'comments',value:{id:'comment',text:'Synthetic only',from:{id:'sender'},media:{id:'media'}}}]}:{messaging:[{sender:{id:'sender'},recipient:{id:'professional'},timestamp:Date.now(),message:{mid:'message',text:'Synthetic only'}}]})}]});
    await request(app).post('/v1/webhooks/instagram-'+lane).set('content-type','application/json').set('x-hub-signature-256','sha256='+createHmac('sha256','synthetic-secret').update(raw).digest('hex')).send(raw).expect(200);
    expect(emit).toHaveBeenCalledTimes(1);expect(emit.mock.calls[0]![0]).toBe('new-owner');expect(await store.list('old-owner')).toEqual([]);
    expect(await store.list('new-owner')).toHaveLength(1);
  });
});
