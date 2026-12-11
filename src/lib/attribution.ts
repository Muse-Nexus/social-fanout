export const ATTRIBUTION_KEYS = [
  "utm_source",
  "utm_medium",
  "utm_campaign",
  "utm_content",
  "utm_term",
  "oppref",
  "gclid",
  "gbraid",
  "wbraid",
  "fbclid",
  "msclkid",
  "li_fat_id",
  "ttclid",
  "ref",
  "landing_path",
  "referrer_host",
] as const;

export type AttributionKey = (typeof ATTRIBUTION_KEYS)[number];
export type Attribution = Partial<Record<AttributionKey, string>>;
export type AttributionContext = {
  plan?: unknown;
  promotion?: unknown;
};

// Stripe metadata values cap at 500 characters. Keeping one shared ceiling
// lets the same normalized payload travel through checkout without rejection.
const MAX_VALUE_LENGTH = 500;

export function normalizeAttribution(value: unknown): Attribution {
  if (!isRecord(value)) return {};

  const normalized: Attribution = {};
  for (const key of ATTRIBUTION_KEYS) {
    const raw = value[key];
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    normalized[key] = trimmed.slice(0, MAX_VALUE_LENGTH);
  }
  return normalized;
}

export function normalizeCampaignAttribution(
  value: unknown,
  context: AttributionContext,
): Attribution {
  const attribution = normalizeAttribution(value);
  if (
    !attribution.ref &&
    normalizedEquals(context.plan, "builder") &&
    normalizedEquals(context.promotion, "rideordie") &&
    normalizedEquals(attribution.utm_source, "openai") &&
    normalizedEquals(attribution.utm_medium, "cpc") &&
    normalizedEquals(attribution.utm_campaign, "ride_or_die_pilot") &&
    normalizedEquals(attribution.utm_content, "one_call_receipts") &&
    Boolean(attribution.oppref)
  ) {
    attribution.ref = "rod1";
  }
  return attribution;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizedEquals(value: unknown, expected: string): boolean {
  return (
    typeof value === "string" &&
    value.trim().toLowerCase() === expected.toLowerCase()
  );
}
