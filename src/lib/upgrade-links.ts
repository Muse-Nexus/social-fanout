import type { ApiKeyEntitlements } from "./api-key-store.js";

/**
 * Builder upgrade link returned with Free-plan `402 plan_limit_exceeded`
 * responses. A signed-in customer who follows it upgrades the key they already
 * use (see public/signup.html), so the `ref` only labels this upgrade touch.
 */
export const PLAN_LIMIT_UPGRADE_URL =
  "https://socialfanout.com/signup?plan=builder&ref=g1-402";

/** Pro upgrade link returned when a key without comments and messages uses the inbox. */
export const ENGAGEMENT_UPGRADE_URL =
  "https://socialfanout.com/signup?plan=pro&ref=inbox-402";

/**
 * Extra response fields for a plan-limit rejection. Only Free keys (including
 * reverse-trial keys) get the Builder link; paid plans change plans from the
 * dashboard's billing portal instead of starting a second subscription.
 */
export function planLimitUpgradeFields(rejection: {
  code: string;
  entitlements?: Pick<ApiKeyEntitlements, "plan">;
}): { upgrade_url?: string } {
  return rejection.code === "plan_limit_exceeded" &&
    rejection.entitlements?.plan === "free"
    ? { upgrade_url: PLAN_LIMIT_UPGRADE_URL }
    : {};
}
