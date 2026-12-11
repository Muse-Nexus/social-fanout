import {createApp} from '../src/app.js';
import {createTestAdapter} from './helpers.js';
import {createProviderRegistry} from '../src/providers/registry.js';
import {describe,it,expect,vi} from 'vitest';
import request from 'supertest';
import express from 'express';
import {createBillingCatalogReadiness} from '../src/lib/billing-catalog-readiness.js';
import {createBillingReadinessRouter} from '../src/routes/billing-readiness.js';
import {createStripeBillingClient} from '../src/lib/billing.js';
const ids={builder:'price_builder',pro:'price_pro',x_link_pack:'price_pack'};
function price(id:string){return {id,active:true,livemode:true,unit_amount:id===ids.builder?599:id===ids.pro?799:1000,currency:'usd',billing_scheme:'per_unit',transform_quantity:null,type:id===ids.x_link_pack?'one_time':'recurring',recurring:id===ids.x_link_pack?null:{interval:'month',interval_count:1,usage_type:'licensed'}};}
function harness(){let now=1_790_000_000_000;const retrievePrice=vi.fn(async(id:string)=>price(id));const checker=createBillingCatalogReadiness({priceIds:ids,configured:true,livemode:true,retrievePrice,now:()=>now});return{checker,retrievePrice,advance:(n:number)=>now+=n};}
describe('billing catalog readiness',()=>{
 it.each([NaN,Infinity,-1,9e15])('fails closed on invalid clock %s',async now=>{const get=vi.fn();await expect(createBillingCatalogReadiness({configured:true,livemode:true,priceIds:ids,retrievePrice:get,now:()=>now}).check()).rejects.toThrow('clock_unavailable');expect(get).not.toHaveBeenCalled();});
 it('single-flights and caches concurrent reads without revealing IDs',async()=>{const h=harness();const all=await Promise.all(Array.from({length:20},()=>h.checker.check()));expect(h.retrievePrice).toHaveBeenCalledTimes(3);expect(all[0]?.status).toBe('ready');expect(JSON.stringify(all)).not.toContain('price_');all[0]!.checks.builder.status='mismatch';expect((await h.checker.check()).checks.builder.status).toBe('ready');h.advance(300001);await h.checker.check();expect(h.retrievePrice).toHaveBeenCalledTimes(6);});
 it.each([{unit_amount:null},{unit_amount:999},{unit_amount:1900},{currency:'eur'},{active:false},{livemode:false},{billing_scheme:'tiered'},{transform_quantity:{divide_by:2}},{type:'one_time',recurring:null},{recurring:{interval:'year',interval_count:1,usage_type:'licensed'}},{recurring:{interval:'month',interval_count:2,usage_type:'licensed'}},{recurring:{interval:'month',interval_count:1,usage_type:'metered'}}])('detects verified wrong Builder price %j',async patch=>{const h=harness();h.retrievePrice.mockImplementation(async id=>({...price(id),...(id===ids.builder?patch:{})}) as ReturnType<typeof price>);const s=await h.checker.check();expect(s.status).toBe('degraded');expect(s.checks.builder).toMatchObject({status:'mismatch',verifiedMatch:false,expectedAmount:599});expect(s.checks.pro.status).toBe('ready');});
 it('degrades without leaking raw exceptions and retains verified mismatch through outages',async()=>{const h=harness();h.retrievePrice.mockImplementation(async id=>({...price(id),unit_amount:99999}));await h.checker.check();h.advance(30001);h.retrievePrice.mockRejectedValue(new Error('SECRET key and price_private'));const s=await h.checker.check();expect(s.checks.builder).toMatchObject({status:'degraded',verifiedMatch:false});expect(JSON.stringify(s)).not.toMatch(/SECRET|price_private/);});
 it('does not call Stripe when absent or malformed configuration',async()=>{const get=vi.fn();const s=await createBillingCatalogReadiness({configured:false,livemode:true,priceIds:ids,retrievePrice:get}).check();expect(s.checks.builder.status).toBe('unconfigured');expect(get).not.toHaveBeenCalled();});
 it('does not call malformed provider data a verified mismatch',async()=>{const h=harness();h.retrievePrice.mockResolvedValue({id:'wrong'} as ReturnType<typeof price>);expect((await h.checker.check()).checks.builder).toMatchObject({status:'degraded',verifiedMatch:null});});
 it('requires existing internal authorization and never changes public health',async()=>{const h=harness(),check=vi.fn(()=>h.checker.check()),app=express();app.use(createBillingReadinessRouter({internalToken:'synthetic-internal',check}));await request(app).get('/internal/billing/readiness').expect(401);expect(check).not.toHaveBeenCalled();const r=await request(app).get('/internal/billing/readiness').set('x-internal-token','synthetic-internal').expect(200);expect(r.headers['cache-control']).toBe('no-store');expect(JSON.stringify(r.body)).not.toMatch(/price_|synthetic/);});
 it('fails new checkout before POST on mismatch, leaves subscription GET and portal unchanged',async()=>{const calls:string[]=[];const fetchImpl=vi.fn(async(input:string|URL|Request,init?:RequestInit)=>{const u=String(input);calls.push(`${init?.method??'GET'} ${u}`);if(u.includes('/prices/'))return Response.json({...price(u.split('/').pop()!),unit_amount:999});if(u.includes('/subscriptions/'))return Response.json({id:'sub_existing',status:'active'});return Response.json({id:'bps_fixture',url:'https://billing.stripe.test/portal'});});const c=createStripeBillingClient({enableCatalogGuard:true,stripeSecretKey:'sk_live_synthetic',stripeBuilderPriceId:ids.builder,stripeProPriceId:ids.pro,stripeXLinkPackPriceId:ids.x_link_pack,billingSuccessUrl:'https://example.test/success',billingCancelUrl:'https://example.test/cancel',billingPortalReturnUrl:'https://example.test/'},fetchImpl);await expect(c.createCheckoutSession({plan:'builder'})).rejects.toThrow('configured price');expect(calls.filter(x=>x.startsWith('POST'))).toHaveLength(0);expect(await c.retrieveSubscription!('sub_existing')).toMatchObject({status:'active'});await c.createPortalSession({customerId:'cus_existing'});expect(calls.filter(x=>x.startsWith('POST'))).toHaveLength(1);});
 it('permits correct configured prices without using product defaults or metadata credits',async()=>{const fetchImpl=vi.fn(async(input:string|URL|Request)=>{const u=String(input);return u.includes('/prices/')?Response.json({...price(u.split('/').pop()!),metadata:{credits:'10'},product:'prod_old_default'}):Response.json({id:'cs_fixture',url:'https://checkout.stripe.test/fixture'});});const c=createStripeBillingClient({enableCatalogGuard:true,stripeSecretKey:'sk_live_synthetic',stripeBuilderPriceId:ids.builder,stripeProPriceId:ids.pro,stripeXLinkPackPriceId:ids.x_link_pack,billingSuccessUrl:'https://example.test/success',billingCancelUrl:'https://example.test/cancel'},fetchImpl);await expect(c.createCheckoutSession({plan:'builder'})).resolves.toMatchObject({id:'cs_fixture'});await expect(c.createXLinkPackCheckoutSession!({apiKeyId:'key_fixture'})).resolves.toMatchObject({id:'cs_fixture'});});
});

it('blocks new Pro checkout and plan changes when the configured price still charges $11.99', async () => {
  const fetchImpl = vi.fn<typeof fetch>(async (input) => {
    const path = new URL(String(input)).pathname;
    if (path === '/v1/subscriptions/sub_builder') {
      return Response.json({
        discounts: [],
        items: { data: [{ id: 'si_builder', price: { id: ids.builder } }] },
      });
    }
    const priceId = path.split('/').at(-1)!;
    const catalogPrice = price(priceId);
    return Response.json(priceId === ids.pro ? { ...catalogPrice, unit_amount: 1199 } : catalogPrice);
  });
  const client = createStripeBillingClient({
    enableCatalogGuard: true,
    stripeSecretKey: 'sk_live_synthetic',
    stripeBuilderPriceId: ids.builder,
    stripeProPriceId: ids.pro,
    stripeXLinkPackPriceId: ids.x_link_pack,
  }, fetchImpl);

  const readiness = await client.checkCatalogReadiness!();
  expect(readiness.checks.pro).toMatchObject({ expectedAmount: 799, verifiedMatch: false });
  await expect(client.createCheckoutSession({ plan: 'pro' })).rejects.toThrow('configured price');
  await expect(client.changeSubscriptionPlan!({ plan: 'pro', subscriptionId: 'sub_builder' }))
    .rejects.toThrow('configured price');
  expect(fetchImpl.mock.calls.every(([, options]) => options?.method === 'GET')).toBe(true);
});

it('mounts private readiness before broad provider auth without exposing protected APIs',async()=>{
 const h=harness(),client=createStripeBillingClient({});client.checkCatalogReadiness=()=>h.checker.check();
 const app=createApp({apiKeys:['synthetic-valid-api-key'],adapter:createTestAdapter(),providerRegistry:createProviderRegistry({providers:[]}),billingClient:client,billingInternalToken:'synthetic-ops'});
 await request(app).get('/internal/billing/readiness').expect(401);
 await request(app).get('/internal/billing/readiness').set('x-api-key','synthetic-valid-api-key').expect(401);
 await request(app).get('/internal/billing/readiness').set('x-internal-token','wrong').expect(401);
 const r=await request(app).get('/internal/billing/readiness').set('x-internal-token','synthetic-ops').expect(200);
 expect(r.body.status).toBe('ready');expect(r.headers['cache-control']).toBe('no-store');
 await request(app).get('/v1/providers').set('x-internal-token','synthetic-ops').expect(401);
 await request(app).get('/v1/accounts').set('x-internal-token','synthetic-ops').expect(401);
 await request(app).post('/v1/publish').set('x-internal-token','synthetic-ops').send({}).expect(401);
 await request(app).get('/v1/providers').set('x-api-key','synthetic-valid-api-key').expect(200);
});
