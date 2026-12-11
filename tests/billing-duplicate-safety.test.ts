import { createHmac } from 'node:crypto';
import request from 'supertest';
import { afterEach,describe,it,expect,vi } from 'vitest';
import { createApp } from '../src/app.js';
import { createMemoryApiKeyStore,CheckoutBindingConflictError } from '../src/lib/api-key-store.js';
import { createMemoryBillingEventStore } from '../src/lib/billing-event-store.js';
import { createStripeBillingClient } from '../src/lib/billing.js';
import { createMemoryXUsageStore } from '../src/lib/x-usage-store.js';
import { createTestAdapter } from './helpers.js';
const secret='whsec_synthetic_duplicate_fixture';
async function harness(){
 const keys=createMemoryApiKeyStore(),events=createMemoryBillingEventStore(),usage=createMemoryXUsageStore();
 const key=await keys.create('Synthetic duplicate key','fixture_owner',{billing:{plan:'free'}});
 const current={id:'sub_fixture',customer:'cus_fixture',status:'active',metadata:{plan:'builder'}};
 const stripe=vi.fn(async()=>Response.json(current));
 const money={record:vi.fn(async()=>undefined),collect:vi.fn(async()=>[])};
 const ads={isConfigured:vi.fn(()=>true),recordStripeWebhook:vi.fn(async()=>({status:'skipped' as const,reason:'fixture'}))};
 const originalComplete=events.markProcessed.bind(events);
 const complete=vi.spyOn(events,'markProcessed'),fail=vi.spyOn(events,'markFailed');
 const fulfill=vi.spyOn(keys,'fulfillStripeCheckout'),reconcile=vi.spyOn(keys,'updateBillingForStripeReference'),grant=vi.spyOn(usage,'grantLinkPack');
 const app=createApp({apiKeys:[],adapter:createTestAdapter(),apiKeyStore:keys,billingEventStore:events,xUsageStore:usage,commercialMoneyStore:money,openAiAdsConversions:ads,billingClient:createStripeBillingClient({stripeWebhookSecret:secret,stripeSecretKey:'sk_test_fixture'},stripe)});
 const event={id:'evt_fixture_duplicate',type:'checkout.session.completed',created:1787191200,livemode:true,data:{object:{id:'cs_fixture',status:'complete',payment_status:'paid',amount_total:999,currency:'usd',customer:'cus_fixture',subscription:'sub_fixture',metadata:{product:'social_publisher_api',fulfillment_version:'owned_key_v1',api_key_id:key.id,user_id:'fixture_owner',plan:'builder'}}}};
 const post=()=>{const body=JSON.stringify(event),t=Math.floor(Date.now()/1000),sig=createHmac('sha256',secret).update(`${t}.${body}`).digest('hex');return request(app).post('/v1/billing/webhook').set('stripe-signature',`t=${t},v1=${sig}`).set('content-type','application/json').send(body);};
 return {keys,key,events,current,stripe,money,ads,complete,fail,fulfill,reconcile,grant,event,post,originalComplete};
}
afterEach(()=>vi.restoreAllMocks());
describe('billing duplicate and terminal outcome safety',()=>{
 it('returns retryable503 for processing duplicates without any downstream effect',async()=>{
  const h=await harness();await h.events.startProcessing({eventId:h.event.id,type:h.event.type});
  const r=await h.post();expect(r.status).toBe(503);expect(r.headers['retry-after']).toBe('30');expect(r.body.error.code).toBe('billing_event_in_progress');
  for(const fn of [h.fulfill,h.reconcile,h.grant,h.stripe,h.money.record,h.ads.isConfigured,h.ads.recordStripeWebhook,h.complete,h.fail])expect(fn).not.toHaveBeenCalled();
  expect((await h.events.list())[0].status).toBe('processing');
 });
 it('acknowledges processed legacy duplicates without receipt repair or unproven ad replay',async()=>{
  const h=await harness();await h.events.startProcessing({eventId:h.event.id,type:h.event.type});await h.events.markProcessed(h.event.id,1);h.complete.mockClear();
  const r=await h.post();expect(r.status).toBe(200);expect(r.body).toMatchObject({duplicate:true,affectedApiKeys:1});
  for(const fn of [h.fulfill,h.reconcile,h.grant,h.stripe,h.money.record,h.ads.isConfigured,h.ads.recordStripeWebhook,h.complete,h.fail])expect(fn).not.toHaveBeenCalled();
 });
 it.each(['payment_pending','checkout_superseded'] as const)('does not convert ignored %s on first delivery or duplicate',async reason=>{
  const h=await harness();vi.spyOn(console,'warn').mockImplementation(()=>{});
  if(reason==='payment_pending')h.event.data.object.payment_status='unpaid';
  else {h.current.status='canceled';h.fulfill.mockRejectedValue(new CheckoutBindingConflictError('bound_to_other_session','Synthetic superseded binding'));}
  const first=await h.post();expect(first.status).toBe(200);expect(first.body.ignored).toBe(reason);
  const moneyCalls=h.money.record.mock.calls.length,fulfillCalls=h.fulfill.mock.calls.length;
  const duplicate=await h.post();expect(duplicate.status).toBe(200);expect(duplicate.body.duplicate).toBe(true);
  expect(h.ads.isConfigured).not.toHaveBeenCalled();expect(h.ads.recordStripeWebhook).not.toHaveBeenCalled();
  expect(h.money.record).toHaveBeenCalledTimes(moneyCalls);expect(h.fulfill).toHaveBeenCalledTimes(fulfillCalls);expect(h.fail).not.toHaveBeenCalled();
 });
 it.each(['configuration','delivery'] as const)('keeps financial completion terminal after ad %s failure',async phase=>{
  const h=await harness();const log=vi.spyOn(console,'error').mockImplementation(()=>{});
  if(phase==='configuration')h.ads.isConfigured.mockImplementation(()=>{throw Error('Synthetic measurement config error');});
  else h.ads.recordStripeWebhook.mockRejectedValue(Error('Synthetic uncertain conversion send'));
  expect((await h.post()).status).toBe(200);expect((await h.events.list())[0].status).toBe('processed');expect(h.fail).not.toHaveBeenCalled();
  expect(log).toHaveBeenCalledWith(JSON.stringify({level:'error',event:'billing_measurement_failed',category:'processing'}));
  expect(JSON.stringify(log.mock.calls)).not.toContain('Synthetic');
  const calls=h.ads.isConfigured.mock.calls.length;expect((await h.post()).status).toBe(200);expect(h.ads.isConfigured).toHaveBeenCalledTimes(calls);expect(h.money.record).toHaveBeenCalledTimes(1);
 });
 it.each([true,false])('does not downgrade ambiguous completion transport failure (committed=%s)',async committed=>{
  const h=await harness();const original=h.originalComplete;
  h.complete.mockImplementationOnce(async(id,count)=>{if(committed)await original(id,count);throw Error('Synthetic completion response lost');});
  expect((await h.post()).status).toBe(500);expect(h.fail).not.toHaveBeenCalled();expect(h.ads.isConfigured).not.toHaveBeenCalled();
  expect((await h.events.list())[0].status).toBe(committed?'processed':'processing');
  expect((await h.post()).status).toBe(committed?200:503);expect(h.money.record).toHaveBeenCalledTimes(1);expect(h.fulfill).toHaveBeenCalledTimes(1);
 });
});
