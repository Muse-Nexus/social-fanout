import { createHash } from "node:crypto";
import { BUILDER_LIST_PRICE_CENTS, PRO_LIST_PRICE_CENTS } from "./billing-promotions.js";

// Published in the annual terms. Verify these against the approved deployment
// configuration before presenting an offer or issuing new Checkout sessions.
const ANNUAL_LIST_PRICE_CENTS = {
  builder: BUILDER_LIST_PRICE_CENTS * 10,
  pro: PRO_LIST_PRICE_CENTS * 10,
};

/** Annual sales are opt-in AND require an explicitly approved commercial contract.
 * No proposed price or terms are defaults. This module never mutates Stripe. */
export type BillingCadence = 'month' | 'year';
export type AnnualPlan = 'builder' | 'pro';
export type AnnualBillingConfig = {
  enabled?: boolean;
  policyApproved?: boolean;
  portalVerified?: boolean;
  cancellationText?: string;
  refundText?: string;
  yearlyRenewalApproved?: boolean;
  termsVersion?: string;
  builderPriceId?: string;
  proPriceId?: string;
  legacyBuilderPriceIds?: string[];
  legacyProPriceIds?: string[];
  builderAmount?: number;
  proAmount?: number;
  builderProductId?: string;
  proProductId?: string;
};
export type AnnualReadiness = { status: 'disabled'|'unconfigured'|'ready'|'unavailable'; checks: Record<AnnualPlan, 'disabled'|'unconfigured'|'ready'|'unavailable'> };
export type AnnualPublicAvailability = { available: false } | {
  available: true;
  currency: 'usd';
  plans: Record<AnnualPlan, { amount: number; offerId: string }>;
  policy: { version: string; cancellation: string; refunds: string; renewal: 'year'; termsPath: '/terms' };
};
export class AnnualBillingError extends Error {}
const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const id = (v: unknown): string | undefined => typeof v === 'string' ? v : record(v) && typeof v.id === 'string' ? v.id : undefined;
export function parseBillingCadence(value: unknown): BillingCadence {
  if (value === undefined) return 'month';
  if (value === 'month' || value === 'year') return value;
  throw new AnnualBillingError('cadence must be month or year.');
}
export function createAnnualBilling(options: {
  config?: AnnualBillingConfig;
  monthlyPriceIds: string[];
  livemode: boolean;
  retrievePrice: (id: string) => Promise<unknown>;
}) {
  const config = options.config ?? {};
  const bindings = [
    { plan: 'builder' as const, priceId: config.builderPriceId, amount: config.builderAmount, productId: config.builderProductId },
    { plan: 'pro' as const, priceId: config.proPriceId, amount: config.proAmount, productId: config.proProductId },
  ];
  const plansByPriceId = new Map<string, AnnualPlan>();
  let conflict = false;
  for (const binding of bindings) {
    const legacyIds = binding.plan === "builder" ? config.legacyBuilderPriceIds : config.legacyProPriceIds;
    for (const priceId of [binding.priceId, ...(legacyIds ?? [])]) {
      if (!priceId) continue;
      const priorPlan = plansByPriceId.get(priceId);
      if (options.monthlyPriceIds.includes(priceId) || (priorPlan && priorPlan !== binding.plan)) {
        conflict = true;
      }
      plansByPriceId.set(priceId, binding.plan);
    }
  }
  const annualPlan = (priceId: string): AnnualPlan | undefined => {
    const plan = plansByPriceId.get(priceId);
    if (plan && conflict) throw new AnnualBillingError('Annual price configuration is ambiguous.');
    return plan;
  };
  const policyReady = () => config.policyApproved === true && config.portalVerified === true && config.yearlyRenewalApproved === true &&
    [config.termsVersion, config.cancellationText, config.refundText].every(value => typeof value === 'string' && value.trim().length > 0 && value.length <= 1000);
  const offerId = (plan: string) => createHash('sha256').update(JSON.stringify({ plan, amount: bindings.find(b => b.plan === plan)?.amount, version: config.termsVersion, cancellation: config.cancellationText, refunds: config.refundText, renewal: 'year' })).digest('hex');
  let publicCached: AnnualPublicAvailability | undefined;
  let publicExpires = 0;
  let publicInflight: Promise<AnnualPublicAvailability> | undefined;
  async function checkPlan(plan: AnnualPlan): Promise<AnnualReadiness['checks'][AnnualPlan]> {
    if (config.enabled !== true) return 'disabled';
    const b = bindings.find(b => b.plan === plan)!;
    if (!policyReady() || conflict || !b.priceId || !/^price_[A-Za-z0-9]+$/.test(b.priceId) || !b.productId || !/^prod_[A-Za-z0-9]+$/.test(b.productId) || b.amount !== ANNUAL_LIST_PRICE_CENTS[plan]) return 'unconfigured';
    try {
      const price = await options.retrievePrice(b.priceId);
      if (!record(price)) return 'unavailable';
      const recurring = record(price.recurring) ? price.recurring : {};
      return price.id === b.priceId && price.active === true && price.livemode === options.livemode && price.currency === 'usd' && price.unit_amount === b.amount && id(price.product) === b.productId && price.type === 'recurring' && price.billing_scheme === 'per_unit' && price.transform_quantity == null && recurring.interval === 'year' && recurring.interval_count === 1 && recurring.usage_type === 'licensed' ? 'ready' : 'unavailable';
    } catch { return 'unavailable'; }
  }
  return {
    annualPlan,
    offerId,
    async publicAvailability(): Promise<AnnualPublicAvailability> {
      if (config.enabled !== true || !policyReady()) return { available: false };
      if (publicCached && Date.now() < publicExpires) return structuredClone(publicCached);
      publicInflight ??= (async () => {
        const ready = (await Promise.all([checkPlan('builder'), checkPlan('pro')])).every(status => status === 'ready');
        const result: AnnualPublicAvailability = ready ? {
          available: true, currency: 'usd',
          plans: { builder: { amount: config.builderAmount!, offerId: offerId('builder') }, pro: { amount: config.proAmount!, offerId: offerId('pro') } },
          policy: { version: config.termsVersion!, cancellation: config.cancellationText!, refunds: config.refundText!, renewal: 'year', termsPath: '/terms' },
        } : { available: false };
        publicCached = result; publicExpires = Date.now() + 30_000;
        return result;
      })().finally(() => { publicInflight = undefined; });
      return structuredClone(await publicInflight);
    },
    async check(): Promise<AnnualReadiness> {
      const [builder, pro] = await Promise.all([checkPlan('builder'), checkPlan('pro')]);
      const checks = { builder, pro };
      return { status: config.enabled !== true ? 'disabled' : builder === 'ready' && pro === 'ready' ? 'ready' : builder === 'unconfigured' || pro === 'unconfigured' ? 'unconfigured' : 'unavailable', checks };
    },
    async checkout(plan: string, cadence: BillingCadence, promotion: unknown, override?: string): Promise<string | undefined> {
      if (cadence === 'month') {
        if (override && annualPlan(override)) throw new AnnualBillingError('Annual prices require annual checkout.');
        return undefined;
      }
      if (plan !== 'builder' && plan !== 'pro') throw new AnnualBillingError('Annual billing supports Builder and Pro only.');
      if (promotion !== undefined && promotion !== '') throw new AnnualBillingError('Annual billing cannot be combined with a promotion.');
      if (override) throw new AnnualBillingError('Annual checkout does not accept a price override.');
      // Fresh read on every annual checkout, never a stale successful cache.
      if (await checkPlan(plan) !== 'ready') throw new AnnualBillingError('Annual billing is unavailable.');
      return bindings.find(b => b.plan === plan)!.priceId!;
    },
    /** Undefined means a legacy/monthly subscription: preserve its existing path.
     * Annual signals must never fall through to metadata-only plan inference. */
    subscriptionPlan(subscription: Record<string, unknown>): AnnualPlan | undefined {
      const items = record(subscription.items) && Array.isArray(subscription.items.data) ? subscription.items.data : [];
      const metadata = record(subscription.metadata) ? subscription.metadata : {};
      const annual = metadata.cadence === 'year' || items.some(item => {
        if (!record(item)) return false;
        const price = record(item.price) ? item.price : {};
        const recurring = record(price.recurring) ? price.recurring : {};
        const legacy = record(item.plan) ? item.plan : {};
        return !!annualPlan(id(item.price) ?? '') || !!annualPlan(id(item.plan) ?? '') || recurring.interval === 'year' || legacy.interval === 'year';
      });
      if (!annual) return undefined;
      if (conflict || (record(subscription.items) && subscription.items.has_more === true) || items.length !== 1 || !record(items[0]) || items[0].quantity !== 1) throw new AnnualBillingError('Annual subscription items cannot be verified.');
      const price = record(items[0].price) ? items[0].price : {};
      const recurring = record(price.recurring) ? price.recurring : {};
      const legacyId = id(items[0].plan);
      if (legacyId !== undefined && legacyId !== id(items[0].price)) throw new AnnualBillingError('Annual price identities disagree.');
      const plan = annualPlan(id(items[0].price) ?? '');
      if (!plan || recurring.interval !== 'year' || recurring.interval_count !== 1 || recurring.usage_type !== 'licensed' || (metadata.plan !== undefined && metadata.plan !== plan) || (metadata.cadence !== undefined && metadata.cadence !== 'year')) throw new AnnualBillingError('Annual subscription price and cadence cannot be verified.');
      return plan;
    },
    assertMonthlyPlanChange(subscription: Record<string, unknown>): void {
      if (this.subscriptionPlan(subscription)) throw new AnnualBillingError('Annual subscription changes require support; no change was made.');
      // With annual bindings present, unknown/mixed current prices must not be
      // converted to a monthly price by the legacy automatic proration route.
      if (plansByPriceId.size > 0) {
        const items = record(subscription.items) && Array.isArray(subscription.items.data) ? subscription.items.data : [];
        if ((record(subscription.items) && subscription.items.has_more === true) || items.length !== 1 || !record(items[0]) || !options.monthlyPriceIds.includes(id(items[0].price) ?? '')) throw new AnnualBillingError('Subscription cadence cannot be verified; no change was made.');
      }
    },
  };
}
