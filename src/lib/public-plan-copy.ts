// Public support copy only: no account lookup, billing mutation, or entitlement
// override. Read limits and list prices from their existing authoritative code.
import { entitlementsForPlan, TRIAL_DURATION_MS, TRIAL_PUBLISH_LIMIT } from "./api-key-store.js";
import { BUILDER_LIST_PRICE_CENTS, PRO_LIST_PRICE_CENTS } from "./billing-promotions.js";

import { X_TEXT_MONTHLY_LIMIT, X_LINK_PACK_CREDITS, X_LINK_PACK_PRICE_CENTS } from "./x-usage-store.js";

const count = (value: number | null) => value === null ? "custom" : value.toLocaleString("en-US");
const usd = (cents: number) => `$${(cents / 100).toFixed(2)}`;
const trialDays = TRIAL_DURATION_MS / (24 * 60 * 60 * 1000);

export const PUBLIC_PLAN_SUMMARY =
  `The first eligible Free key receives one ${trialDays}-day full-access trial, with ${count(TRIAL_PUBLISH_LIMIT)} total destination publishes across the entire trial (not per month). ` +
  `After the trial, customer Free keys include ${count(entitlementsForPlan("free").monthlyPublishLimit)} destination publishes; choose a paid plan to keep publishing. No automatic trial charge. ` +
  `Builder: ${usd(BUILDER_LIST_PRICE_CENTS)}/month, ${count(entitlementsForPlan("builder").monthlyPublishLimit)} destination publishes/month across currently available destinations. ` +
  `Pro: ${usd(PRO_LIST_PRICE_CENTS)}/month, ${count(entitlementsForPlan("pro").monthlyPublishLimit)} destination publishes/month, plus supported Facebook and Instagram comments and messages. ` +
  "Trial and paid features remain subject to provider approval, connected-account permissions, and messaging eligibility/windows; not every network supports engagement. " +
  "Each destination counts separately when its provider accepts the publish request. Dry runs, scheduling alone, and requests rejected before provider acceptance do not use your allowance. An accepted request still counts if delivery fails later; acceptance does not prove a post is live. Check unclear outcomes before retrying. " +
  `X has additional provider limits: ${X_TEXT_MONTHLY_LIMIT} text-only posts per key per UTC month, subject to plan limits; link-bearing posts require separate prepaid Link Packs (${usd(X_LINK_PACK_PRICE_CENTS)} for ${X_LINK_PACK_CREDITS} credits). Link Pack purchases do not bypass trial or plan limits. ` +
  `Legacy Starter supports existing subscriptions only (${count(entitlementsForPlan("starter").monthlyPublishLimit)} destination publishes/month, ${entitlementsForPlan("starter").platformTypeLimit} platform types), not new purchases. ` +
  "Scale has custom limits. RIDEORDIE is retired and ignored for new Checkout; it is not needed to obtain Builder's current price. " +
  "Existing subscription terms can differ; do not infer a customer's price or entitlement from public list prices. Stripe shows the exact recurring price and terms before payment.";
