import { createHmac } from "node:crypto";
import { loadEnv } from "../src/lib/env.js";
import { createMemoryBillingEventStore } from "../src/lib/billing-event-store.js";
import { describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { createAnnualBilling, parseBillingCadence, type AnnualBillingConfig } from '../src/lib/billing-annual.js';
import { BillingPlanChangeBlockedError, createStripeBillingClient } from '../src/lib/billing.js';
import { createApp } from '../src/app.js';
import { createProviderRegistry } from '../src/providers/registry.js';
import { createTestAdapter } from './helpers.js';
import { createMemoryApiKeyStore, TRIAL_PUBLISH_LIMIT, entitlementsForPlan } from '../src/lib/api-key-store.js';
// Synthetic identifiers and policy, with the published price amounts.
const config: AnnualBillingConfig = { enabled: true, policyApproved: true, portalVerified: true, yearlyRenewalApproved: true, cancellationText: 'Synthetic cancellation policy.', refundText: 'Synthetic refund policy.', termsVersion: 'test-only', builderPriceId: 'price_annualB', proPriceId: 'price_annualP', builderAmount: 5990, proAmount: 7990, builderProductId: 'prod_B', proProductId: 'prod_P' };
const price = (plan = 'builder') => ({ id: plan === 'builder' ? config.builderPriceId : config.proPriceId, product: plan === 'builder' ? 'prod_B' : 'prod_P', active: true, livemode: false, currency: 'usd', unit_amount: plan === 'builder' ? 5990 : 7990, type: 'recurring', billing_scheme: 'per_unit', transform_quantity: null, recurring: { interval: 'year', interval_count: 1, usage_type: 'licensed' } });
const subscription = () => ({ id: 'sub_test', customer: 'cus_test', status: 'active', metadata: { plan: 'builder', cadence: 'year' }, items: { data: [{ id: 'si_test', quantity: 1, price: price() }] } });
const make = (patch: Partial<AnnualBillingConfig> = {}, retrievePrice: (id: string) => Promise<unknown> = vi.fn(async () => price())) => ({ service: createAnnualBilling({ config: { ...config, ...patch }, monthlyPriceIds: ['price_monthB', 'price_monthP'], livemode: false, retrievePrice }), retrievePrice });
const env = { stripeSecretKey: 'sk_test_synthetic', stripeBuilderPriceId: 'price_monthB', stripeProPriceId: 'price_monthP', billingSuccessUrl: 'https://example.invalid/success', billingCancelUrl: 'https://example.invalid/cancel', annualBilling: config };
function fetcher(sub = subscription()) {
  return vi.fn<typeof fetch>(async (url, init) => {
    if (String(url).includes('/prices/')) return Response.json(price(String(url).endsWith('price_annualP') ? 'pro' : 'builder'));
    if (String(url).includes('/subscriptions/')) return Response.json(sub);
    return Response.json({ id: 'cs_test', url: 'https://checkout.stripe.test/synthetic' });
  });
}
describe('annual billing source-only preparation', () => {
  it('defaults cadence to month and rejects every malformed supplied cadence', () => {
    expect(parseBillingCadence(undefined)).toBe('month');
    for (const value of [null, '', 'annual', 'YEAR', 1, {}, ['year']]) expect(() => parseBillingCadence(value)).toThrow();
  });
  it('has no enabled or commercial defaults and does not read Stripe while disabled', async () => {
    const { service, retrievePrice } = make({ enabled: undefined });
    expect((await service.check()).status).toBe('disabled');
    await expect(service.checkout('builder', 'year', undefined)).rejects.toThrow('unavailable');
    expect(retrievePrice).not.toHaveBeenCalled();
  });
  it.each(['termsVersion', 'builderAmount', 'builderProductId', 'builderPriceId'] as const)('requires approved %s, not inferred proposal values', async field => {
    const { service, retrievePrice } = make({ [field]: undefined });
    await expect(service.checkout('builder', 'year', undefined)).rejects.toThrow();
    expect(retrievePrice).not.toHaveBeenCalled();
  });
  it.each([{ unit_amount: 999 }, { currency: 'eur' }, { active: false }, { livemode: true }, { product: 'prod_wrong' }, { type: 'one_time' }, { billing_scheme: 'tiered' }, { transform_quantity: {} }, { recurring: { interval: 'month', interval_count: 1, usage_type: 'licensed' } }, { recurring: { interval: 'year', interval_count: 2, usage_type: 'licensed' } }, { recurring: { interval: 'year', interval_count: 1, usage_type: 'metered' } }])('fails closed on mismatched annual price %#', async patch => {
    const { service } = make({}, vi.fn(async () => ({ ...price(), ...patch })));
    await expect(service.checkout('builder', 'year', undefined)).rejects.toThrow('unavailable');
  });
  it('never uses stale success after a price lookup failure and sanitizes readiness', async () => {
    const retrieve = vi.fn(async () => price()); const { service } = make({}, retrieve);
    await expect(service.checkout('builder', 'year', undefined)).resolves.toBe('price_annualB');
    retrieve.mockRejectedValue(new Error('secret_unsafe'));
    await expect(service.checkout('builder', 'year', undefined)).rejects.toThrow('unavailable');
    const result = JSON.stringify(await service.check());
    expect(result).not.toMatch(/secret_|price_|prod_/);
  });
  it.each([
    { proPriceId: 'price_annualB' },
    { builderPriceId: 'price_monthB' },
    { legacyBuilderPriceIds: ['price_annualP'] },
    { legacyProPriceIds: ['price_monthB'] },
    { legacyBuilderPriceIds: ['price_oldYear'], legacyProPriceIds: ['price_oldYear'] },
  ])('rejects ambiguous configuration %#', async patch => {
    const { service } = make(patch); await expect(service.checkout('builder', 'year', undefined)).rejects.toThrow();
  });
  it('blocks annual promos, override bypass, unsupported plans before network calls', async () => {
    const { service, retrievePrice } = make();
    for (const promo of ['RIDEORDIE', 'rideordie', 'WELCOME', {}, null]) await expect(service.checkout('builder', 'year', promo)).rejects.toThrow('promotion');
    await expect(service.checkout('builder', 'year', undefined, 'price_monthB')).rejects.toThrow('override');
    await expect(service.checkout('builder', 'month', undefined, 'price_annualB')).rejects.toThrow('Annual prices');
    await expect(service.checkout('starter', 'year', undefined)).rejects.toThrow();
    expect(retrievePrice).not.toHaveBeenCalled();
  });
  it('retains annual authoritative mappings when new annual sales are disabled', () => {
    const { service } = make({ enabled: false });
    expect(service.subscriptionPlan(subscription())).toBe('builder');
    expect(service.annualPlan('price_annualP')).toBe('pro');
  });
  it.each([
    ['builder', 'builderAmount', 9990],
    ['pro', 'proAmount', 11990],
  ] as const)('rejects the superseded %s amount even if the configured Stripe price matches it', async (plan, field, previousAmount) => {
    const retrievePrice = vi.fn(async () => ({ ...price(plan), unit_amount: previousAmount }));
    const { service } = make({ [field]: previousAmount }, retrievePrice);
    await expect(service.checkout(plan, 'year', undefined)).rejects.toThrow('unavailable');
    expect(retrievePrice).not.toHaveBeenCalled();
  });
  it.each([
    ['builder', 'price_retiredYearlyB', 9990, 5990],
    ['pro', 'price_retiredYearlyP', 11990, 7990],
  ] as const)('keeps retired annual %s terms in reconciliation and uses only the current offer for new purchases', async (plan, oldPriceId, oldAmount, newAmount) => {
    const currentConfig = { ...config, termsVersion: 'annual-2026-11-29' };
    const retiredPrice = { ...price(plan), id: oldPriceId, unit_amount: oldAmount };
    const retiredSubscription = {
      ...subscription(),
      metadata: { plan, cadence: 'year', terms_version: 'annual-2026-11-01' },
      items: { data: [{ quantity: 1, price: retiredPrice }] },
    };
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async (input, init) => {
      if (String(input).endsWith('/price_annualB')) return Response.json(price('builder'));
      if (String(input).endsWith('/price_annualP')) return Response.json(price('pro'));
      if (init?.method === 'POST') return Response.json({ id: 'cs_fixture', url: 'https://checkout.stripe.test/' });
      throw new Error('Unexpected Stripe request');
    });
    const client = createStripeBillingClient({
      ...env,
      annualBilling: {
        ...currentConfig,
        legacyBuilderPriceIds: ['price_retiredYearlyB'],
        legacyProPriceIds: ['price_retiredYearlyP'],
      },
    }, fetch);
    expect(client.annualSubscriptionPlan?.(retiredSubscription)).toBe(plan);
    expect(client.planForPriceId?.(retiredPrice.id)).toBe(plan);
    expect(() => client.annualSubscriptionPlan?.({
      ...retiredSubscription,
      items: { data: [{ quantity: 1, price: { ...retiredPrice, recurring: { ...retiredPrice.recurring, interval: 'month' } } }] },
    })).toThrow('price and cadence');
    await expect(client.createCheckoutSession({ plan, priceId: retiredPrice.id }))
      .rejects.toThrow('Annual prices require annual checkout');

    const { service: oldOffer } = make({ builderAmount: 9990, proAmount: 11990, termsVersion: 'annual-2026-11-01' });
    await expect(client.createCheckoutSession({ plan, cadence: 'year', annualOfferId: oldOffer.offerId(plan) }))
      .rejects.toThrow('Annual offer changed');
    expect(fetch).not.toHaveBeenCalled();

    const offer = await client.getAnnualAvailability!();
    if (!offer.available) throw new Error('Fixture unavailable');
    expect(offer.plans[plan].amount).toBe(newAmount);
    await client.createCheckoutSession({ plan, cadence: 'year', annualOfferId: offer.plans[plan].offerId });
    const checkout = fetch.mock.calls.find(([, init]) => init?.method === 'POST');
    const body = checkout?.[1]?.body as URLSearchParams;
    expect(body.get('line_items[0][price]')).toBe(price(plan).id);
    expect(body.get('subscription_data[metadata][terms_version]')).toBe('annual-2026-11-29');
    expect(fetch.mock.calls.every(([url]) => !String(url).includes(retiredPrice.id))).toBe(true);
  });
  it('rejects unknown, mixed, wrong quantity, metadata disagreement and recurrence', () => {
    const { service } = make();
    const good = subscription();
    for (const bad of [
      { ...good, items: { data: [] } },
      { ...good, items: { data: [...good.items.data, { ...good.items.data[0], price: { id: 'price_unknown' } }] } },
      { ...good, items: { data: [{ ...good.items.data[0], quantity: 2 }] } },
      { ...good, items: { data: [{ ...good.items.data[0], price: { ...price(), id: 'price_unknown' } }] } },
      { ...good, metadata: { plan: 'pro', cadence: 'year' } },
      { ...good, metadata: { plan: 'builder', cadence: 'month' } },
      { ...good, items: { data: [{ ...good.items.data[0], price: { id: 'price_annualB' } }] } },
    ]) expect(() => service.subscriptionPlan(bad)).toThrow();
    expect(() => service.subscriptionPlan({ ...good, metadata: {}, items: { data: [{ ...good.items.data[0], price: { ...price(), id: 'price_unknown' } }] } })).toThrow();
  });
  it('annual Stripe checkout uses exact ID and terms version, never discount entry', async () => {
    for (const plan of ['builder', 'pro'] as const) {
      const fetch = fetcher(); const client = createStripeBillingClient(env, fetch);
      const offer = await client.getAnnualAvailability!();
      if (!offer.available) throw new Error('Fixture unavailable');
      fetch.mockClear();
      await client.createCheckoutSession({ plan, cadence: 'year', annualOfferId: offer.plans[plan].offerId });
      const body = fetch.mock.calls[1][1]?.body as URLSearchParams;
      expect(body.get('line_items[0][price]')).toBe(plan === 'builder' ? 'price_annualB' : 'price_annualP');
      expect(body.get('subscription_data[metadata][cadence]')).toBe('year');
      expect(body.get('subscription_data[metadata][terms_version]')).toBe('test-only');
      expect(body.has('allow_promotion_codes')).toBe(false); expect(body.has('discounts[0][promotion_code]')).toBe(false);
    }
  });
  it('monthly checkout remains unchanged and does not read annual prices', async () => {
    const fetch = fetcher(); const client = createStripeBillingClient(env, fetch);
    await client.createCheckoutSession({ plan: 'builder' });
    expect(fetch).toHaveBeenCalledTimes(1);
    const body = fetch.mock.calls[0][1]?.body as URLSearchParams;
    expect(body.get('line_items[0][price]')).toBe('price_monthB'); expect(body.has('metadata[cadence]')).toBe(false);
  });
  it('blocks annual changes before any subscription POST including during sales rollback', async () => {
    const fetch = fetcher(); const client = createStripeBillingClient({ ...env, annualBilling: { ...config, enabled: false } }, fetch);
    await expect(client.changeSubscriptionPlan!({ subscriptionId: 'sub_test', plan: 'pro' })).rejects.toBeInstanceOf(BillingPlanChangeBlockedError);
    expect(fetch.mock.calls.every(([, init]) => init?.method === 'GET')).toBe(true);
  });
  it('blocks unknown current price changes when annual bindings exist', async () => {
    const { service } = make(); expect(() => service.assertMonthlyPlanChange({ items: { data: [{ price: { id: 'price_unknown' } }] } })).toThrow();
    expect(() => service.assertMonthlyPlanChange({ items: { data: [{ price: { id: 'price_monthB' } }] } })).not.toThrow();
  });
  it('rejects annual promo aliases at route before normalization can silently retire them', async () => {
    const fetch = fetcher(); const client = createStripeBillingClient(env, fetch);
    const app = createApp({ apiKeys: ['test'], adapter: createTestAdapter(), billingClient: client, apiKeyStore: createMemoryApiKeyStore() });
    for (const name of ['promotionCode', 'promoCode', 'couponCode']) {
      await request(app).post('/v1/billing/checkout').send({ plan: 'builder', cadence: 'year', [name]: 'rideordie' }).expect(400);
    }
    await request(app).post('/v1/billing/checkout').send({ plan: 'builder', cadence: null }).expect(400);
    expect(fetch).not.toHaveBeenCalled();
  });
  it('does not change paid monthly or total-trial allowance constants', () => {
    expect(TRIAL_PUBLISH_LIMIT).toBe(300);
    expect(entitlementsForPlan('builder').monthlyPublishLimit).toBe(3000);
    expect(entitlementsForPlan('pro').monthlyPublishLimit).toBe(3000);
  });
});


describe('annual authoritative webhook integration', () => {
  it.each(['active', 'retired-price', 'canceled', 'unknown', 'mixed'])('current %s annual state cannot be overridden by checkout metadata', async mode => {
    const store = createMemoryApiKeyStore();
    const key = await store.create('Annual synthetic', 'owner_test', { billing: { plan: 'free' } });
    const current: Record<string, unknown> = subscription();
    if (mode === 'canceled') current.status = 'canceled';
    if (mode === 'retired-price') {
      current.items = { data: [{ quantity: 1, price: { ...price(), id: 'price_retiredYearlyB', unit_amount: 9990 } }] };
      current.metadata = { plan: 'builder', cadence: 'year', terms_version: 'annual-2026-11-01' };
    }
    if (mode === 'unknown') current.items = { data: [{ quantity: 1, price: { ...price(), id: 'price_unknown' } }] };
    if (mode === 'mixed') current.items = { data: [...subscription().items.data, { quantity: 1, price: { id: 'price_monthP' } }] };
    const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json(current));
    const secret = 'whsec_synthetic_annual';
    const client = createStripeBillingClient({
      ...env,
      stripeWebhookSecret: secret,
      annualBilling: { ...config, legacyBuilderPriceIds: ['price_retiredYearlyB'] },
    }, fetch);
    const app = createApp({ apiKeys: [], adapter: createTestAdapter(), apiKeyStore: store, billingEventStore: createMemoryBillingEventStore(), billingClient: client });
    const body = JSON.stringify({ id: 'evt_annual_test', type: 'checkout.session.completed', created: 2000, data: { object: { id: 'cs_annual_test', status: 'complete', payment_status: 'paid', customer: 'cus_test', subscription: 'sub_test', metadata: { product: 'social_publisher_api', fulfillment_version: 'owned_key_v1', user_id: 'owner_test', api_key_id: key.id, plan: 'pro', cadence: 'year' } } } });
    const t = Math.floor(Date.now() / 1000); const sig = createHmac('sha256', secret).update(`${t}.${body}`).digest('hex');
    const send = () => request(app).post('/v1/billing/webhook').set('stripe-signature', `t=${t},v1=${sig}`).set('content-type', 'application/json').send(body);
    const response = await send();
    if (mode === 'unknown' || mode === 'mixed') { expect(response.status).toBe(500); expect((await store.lookup(key.key))?.billing.plan).toBe('free'); }
    else {
      expect(response.status).toBe(200); expect((await store.lookup(key.key))?.billing.plan).toBe('builder');
      expect((await store.lookup(key.key))?.billing.status).toBe(mode === 'canceled' ? 'canceled' : 'active');
      expect((await send()).body.duplicate).toBe(true);
      expect((await store.checkPublishAttempt(key.id, 'threads')).ok).toBe(mode !== 'canceled');
    }
  });
  it('env is disabled with no annual prices, terms or amounts by default', () => {
    expect(loadEnv({}).annualBilling).toMatchObject({ enabled: false, termsVersion: undefined, builderAmount: undefined, proAmount: undefined });
    for (const amount of ['', '-1', '0', '99.90', '1e5', '9007199254740992']) expect(loadEnv({ STRIPE_BUILDER_ANNUAL_AMOUNT_CENTS: amount }).annualBilling?.builderAmount).toBeUndefined();
  });
});


describe('annual transition intent is never silently ignored', () => {
  it.each(['year', 'annual', null])('rejects requested cadence %s before any Stripe calls', async cadence => {
    const fetch = fetcher(); const client = createStripeBillingClient(env, fetch);
    await expect(client.changeSubscriptionPlan!({ subscriptionId: 'sub_month', plan: 'pro', cadence: cadence as 'year' })).rejects.toBeInstanceOf(BillingPlanChangeBlockedError);
    const app = createApp({ apiKeys: ['test'], adapter: createTestAdapter(), billingClient: client });
    await request(app).post('/v1/billing/change-plan').set('x-api-key', 'test').send({ plan: 'pro', subscriptionId: 'sub_month', cadence }).expect(409);
    expect(fetch).not.toHaveBeenCalled();
  });
});


it('rejects legacy-ID-only annual bypasses and incomplete/conflicting item lists', () => {
  const { service } = make();
  expect(() => service.subscriptionPlan({ items: { data: [{ quantity: 99, plan: { id: 'price_annualB' } }, { price: { id: 'price_unknown' } }] } })).toThrow();
  expect(() => service.subscriptionPlan({ items: { data: [{ quantity: 1, plan: { id: 'price_annualB' } }] } })).toThrow();
  const current = subscription();
  expect(() => service.subscriptionPlan({ ...current, items: { ...current.items, has_more: true } })).toThrow();
  expect(() => service.subscriptionPlan({ ...current, items: { data: [{ ...current.items.data[0], plan: { id: 'price_monthB' } }] } })).toThrow();
});


it('requires annual owner authentication even if the local auth backend is unconfigured', async () => {
  const fetch = fetcher();
  const app = createApp({ apiKeys: [], adapter: createTestAdapter(), billingClient: createStripeBillingClient(env, fetch) });
  await request(app).post('/v1/billing/checkout').send({ plan: 'builder', cadence: 'year' }).expect(401);
  expect(fetch).not.toHaveBeenCalled();
});


describe('approved annual public availability boundary', () => {
  it.each(['policyApproved', 'portalVerified', 'yearlyRenewalApproved', 'cancellationText', 'refundText'] as const)('withholds annual offer and checkout without %s', async field => {
    const { service, retrievePrice } = make({ [field]: undefined });
    expect(await service.publicAvailability()).toEqual({ available: false });
    await expect(service.checkout('builder', 'year', undefined)).rejects.toThrow('unavailable');
    expect(retrievePrice).not.toHaveBeenCalled();
  });
  it('public endpoint is safe, disabled by default and never reveals provider IDs or internal readiness', async () => {
    const fetch = fetcher(); const client = createStripeBillingClient({ ...env, annualBilling: { ...config, enabled: false } }, fetch);
    const app = createApp({ apiKeys: [], adapter: createTestAdapter(), providerRegistry: createProviderRegistry({providers:[]}), billingClient: client });
    const r = await request(app).get('/v1/billing/annual-availability').expect(200);
    expect(r.body).toEqual({ ok: true, annual: { available: false } });
    expect(r.headers['cache-control']).toBe('no-store'); expect(fetch).not.toHaveBeenCalled();
  });
  it('coalesces public price reads and exposes only exact ready contract with stable offer IDs', async () => {
    const fetch = fetcher(); const client = createStripeBillingClient(env, fetch);
    const results = await Promise.all(Array.from({ length: 20 }, () => client.getAnnualAvailability!()));
    expect(fetch).toHaveBeenCalledTimes(2); expect(results[0].available).toBe(true);
    expect(JSON.stringify(results)).not.toMatch(/price_|prod_|sk_test|subscription|customer/);
    if (!results[0].available) throw new Error('Fixture unavailable');
    expect(results[0].plans.builder.amount).toBe(5990); results[0].plans.builder.amount = 1;
    const next = await client.getAnnualAvailability!(); if (!next.available) throw new Error('Fixture unavailable');
    expect(next.plans.builder.amount).toBe(5990);
    await expect(client.createCheckoutSession({ plan: 'builder', cadence: 'year', annualOfferId: 'old' })).rejects.toThrow('offer changed');
    expect(fetch).toHaveBeenCalledTimes(2);
    await client.createCheckoutSession({ plan: 'builder', cadence: 'year', annualOfferId: next.plans.builder.offerId });
    expect(fetch).toHaveBeenCalledTimes(4); // fresh authoritative GET + checkout POST, despite public cache
    const body = fetch.mock.calls[3][1]?.body as URLSearchParams;
    const cancel = new URL(body.get('cancel_url')!); expect(cancel.searchParams.get('cadence')).toBe('year'); expect(cancel.searchParams.get('plan')).toBe('builder');
  });
});


describe('annual availability full application middleware boundary', () => {
  it('reports unavailable without any billing configuration rather than requiring a customer key', async () => {
    const app = createApp({apiKeys:[],adapter:createTestAdapter(),providerRegistry:createProviderRegistry({providers:[]})});
    await request(app).get('/v1/billing/annual-availability').expect(200,{ok:true,annual:{available:false}});
  });
  it('permits only exact GET and keeps neighboring/mutation routes protected with a real registry', async () => {
    const fetch = fetcher();
    const client = createStripeBillingClient({ ...env, annualBilling: { ...config, enabled: false } }, fetch);
    const app = createApp({ apiKeys: ['synthetic-api-key'], adapter: createTestAdapter(), providerRegistry: createProviderRegistry({providers:[]}), billingClient: client, billingInternalToken: 'synthetic-internal', publicConfig: {supabaseUrl:'https://auth.fixture.invalid',supabaseAnonKey:'synthetic-anon'}, supabaseServiceRoleKey:'synthetic-service' });
    await request(app).get('/v1/billing/annual-availability').expect(200, {ok:true,annual:{available:false}});
    for (const method of ['post','put','patch','delete','head'] as const) await request(app)[method]('/v1/billing/annual-availability').expect(401);
    for (const path of ['/v1/billing/annual-availability/','/v1/billing/ANNUAL-AVAILABILITY','/v1/billing/annual-availability/private','/v1/providers','/v1/accounts']) await request(app).get(path).expect(401);
    for (const path of ['/v1/billing/checkout','/v1/billing/portal','/v1/publish']) await request(app).post(path).send({}).expect(401);
    await request(app).get('/internal/billing/readiness').set('x-api-key','synthetic-api-key').expect(401);
    await request(app).get('/v1/providers').set('x-api-key','synthetic-api-key').expect(200);
    expect(fetch).not.toHaveBeenCalled();
  });
  it('returns only approved synthetic public offer fields and coalesces price reads through the full app', async () => {
    const fetch = fetcher(); const client = createStripeBillingClient(env, fetch);
    const app = createApp({ apiKeys: [], adapter: createTestAdapter(), providerRegistry: createProviderRegistry({providers:[]}), billingClient: client });
    const responses = await Promise.all(Array.from({length:5},()=>request(app).get('/v1/billing/annual-availability').expect(200)));
    for (const r of responses) {
      expect(r.headers['cache-control']).toBe('no-store');
      expect(r.body.annual).toMatchObject({available:true,currency:'usd',plans:{builder:{amount:5990},pro:{amount:7990}},policy:{version:'test-only',renewal:'year',termsPath:'/terms',cancellation:'Synthetic cancellation policy.',refunds:'Synthetic refund policy.'}});
      expect(JSON.stringify(r.body)).not.toMatch(/price_|prod_|sk_test|subscription|customer|readiness/);
    }
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});
