import { createHash } from "node:crypto";
import type {
  CommercialMoneyEventSnapshot,
  CommercialMoneyReceipt,
  CommercialMoneySourceResolution,
  CommercialMoneyStore,
  ParsedCommercialMoneyEvent,
} from "./commercial-money.js";

export type MemoryCommercialMoneyStoreOptions = {
  now?: () => Date;
  /** Resolve an exact subscription id when invoice metadata lacks the key id. */
  resolveSubscriptionApiKey?: (
    subscriptionId: string,
  ) => Promise<string | undefined>;
  /** Resolve immutable first-touch and trusted OAuth-grant source snapshots. */
  resolveSources?: (
    apiKeyId: string,
    occurredAt: string,
  ) => Promise<CommercialMoneySourceResolution>;
  resolveSubjectClass?: (
    apiKeyId: string,
  ) => Promise<CommercialMoneyReceipt["subjectClass"]>;
};

/** Development/tests only. Production uses the protected Supabase ledger. */
export function createMemoryCommercialMoneyStore(
  options: MemoryCommercialMoneyStoreOptions = {},
): CommercialMoneyStore {
  const rows = new Map<string, CommercialMoneyEventSnapshot>();
  const inputs = new Map<string, ParsedCommercialMoneyEvent>();
  const pending = new Map<string, ParsedCommercialMoneyEvent>();
  const now = options.now ?? (() => new Date());
  let tail: Promise<void> = Promise.resolve();

  async function recordEvent(event: ParsedCommercialMoneyEvent) {
    const original = inputs.get(event.stripeEventId);
    if (original && !sameInput(original, event)) {
      throw new Error("Commercial money event conflicts with an existing Stripe receipt.");
    }
    const existing = rows.get(event.stripeEventId);
    if (existing) return cloneSnapshot(existing);

    const isReversal = ["refund", "dispute_withdrawal", "dispute_reinstatement"]
      .includes(event.kind);
    const parent = isReversal ? resolveCashParent(event, rows) : undefined;
    if (isReversal && !parent) {
      inputs.set(event.stripeEventId, { ...event });
      pending.set(event.stripeEventId, { ...event });
      return undefined;
    }
    if (parent && event.apiKeyId && event.apiKeyId !== parent.apiKeyId) {
      throw new Error("Commercial reversal conflicts with its cash parent.");
    }
    const apiKeyId = parent?.apiKeyId ?? await resolveApiKey(event, options);
    if (!apiKeyId) return undefined;

    const cashAlias = event.kind === "cash_collected"
      ? Array.from(rows.values()).find((row) => row.kind === "cash_collected" &&
        row.economicObjectId === event.economicObjectId && row.livemode === event.livemode)
      : undefined;
    if (cashAlias && (cashAlias.apiKeyId !== apiKeyId || cashAlias.currency !== event.currency)) {
      throw new Error("Commercial cash identity conflicts with an existing receipt.");
    }
    const inherited = parent ?? cashAlias;
    const sources = inherited ?? (options.resolveSources
      ? await options.resolveSources(apiKeyId, event.occurredAt)
      : { acquisitionSource: "unknown", connectorSource: "unknown" } as const);
    const candidate: CommercialMoneyEventSnapshot = {
      ...event,
      apiKeyId,
      acquisitionSource: sources.acquisitionSource,
      connectorSource: sources.connectorSource,
      recordedAt: validNow(now),
    };
    inputs.set(event.stripeEventId, { ...event });
    rows.set(event.stripeEventId, candidate);
    pending.delete(event.stripeEventId);
    if (event.kind === "cash_collected") {
      for (const reversal of Array.from(pending.values())) {
        await recordEvent(reversal);
      }
    }
    return cloneSnapshot(candidate);
  }

  return {
    record(event) {
      // Match the database transaction lock: no early reversal can miss the
      // reconciliation pass while a concurrent cash event is being inserted.
      const input = { ...event };
      const result = tail.then(() => recordEvent(input));
      tail = result.then(() => undefined, () => undefined);
      return result;
    },

    async collect() {
      const latest = latestEconomicStates(Array.from(rows.values()));
      return Promise.all(
        latest.map(async (row) => ({
          moneyReceipt: fingerprint(
            `sf-money-v1:${row.stripeEventId}:${row.kind}`,
            "sfm_",
          ),
          keyReceipt: fingerprint(`sf-dir-key-v1:${row.apiKeyId}`, "sfk_"),
          subjectClass: options.resolveSubjectClass
            ? await options.resolveSubjectClass(row.apiKeyId)
            : "UNKNOWN",
          acquisitionSource: row.acquisitionSource,
          connectorSource: row.connectorSource,
          kind: row.kind,
          status: row.status,
          amountMinor: row.amountMinor,
          currency: row.currency,
          livemode: row.livemode,
          occurredAt: row.occurredAt,
        })),
      );
    },
  };
}

async function resolveApiKey(
  event: ParsedCommercialMoneyEvent,
  options: MemoryCommercialMoneyStoreOptions,
): Promise<string | undefined> {
  if (event.apiKeyId) return event.apiKeyId;
  if (event.subscriptionId && options.resolveSubscriptionApiKey) {
    const resolved = await options.resolveSubscriptionApiKey(
      event.subscriptionId,
    );
    if (resolved) return resolved;
  }
  return undefined;
}

function resolveCashParent(
  event: ParsedCommercialMoneyEvent,
  rows: Map<string, CommercialMoneyEventSnapshot>,
): CommercialMoneyEventSnapshot | undefined {
  const matches = Array.from(rows.values()).filter((row) =>
    row.kind === "cash_collected" && row.livemode === event.livemode &&
    row.currency === event.currency &&
    ((event.paymentIntentId && row.paymentIntentId === event.paymentIntentId) ||
      (event.chargeId && row.chargeId === event.chargeId)) &&
    (!event.paymentIntentId || !row.paymentIntentId || row.paymentIntentId === event.paymentIntentId) &&
    (!event.chargeId || !row.chargeId || row.chargeId === event.chargeId));
  const identities = new Set(matches.map((row) => `${row.economicObjectId}:${row.apiKeyId}`));
  if (identities.size !== 1) return undefined;
  return matches.sort((left, right) => left.recordedAt.localeCompare(right.recordedAt) ||
    left.stripeEventId.localeCompare(right.stripeEventId))[0];
}

function latestEconomicStates(
  rows: CommercialMoneyEventSnapshot[],
): CommercialMoneyEventSnapshot[] {
  const latest = new Map<string, CommercialMoneyEventSnapshot>();
  for (const row of rows) {
    const key = `${row.kind}:${row.economicObjectType}:${row.economicObjectId}`;
    const previous = latest.get(key);
    if (
      !previous ||
      row.occurredAt > previous.occurredAt ||
      (row.occurredAt === previous.occurredAt &&
        (row.recordedAt > previous.recordedAt ||
          (row.recordedAt === previous.recordedAt &&
            row.stripeEventId > previous.stripeEventId)))
    ) {
      latest.set(key, row);
    }
  }
  return Array.from(latest.values())
    .sort(
      (left, right) =>
        left.occurredAt.localeCompare(right.occurredAt) ||
        left.stripeEventId.localeCompare(right.stripeEventId),
    )
    .map(cloneSnapshot);
}

function sameInput(
  left: ParsedCommercialMoneyEvent,
  right: ParsedCommercialMoneyEvent,
): boolean {
  const canonical = (value: ParsedCommercialMoneyEvent) => JSON.stringify(
    Object.entries(value).filter(([, field]) => field !== undefined)
      .sort(([a], [b]) => a.localeCompare(b)));
  return canonical(left) === canonical(right);
}

function validNow(now: () => Date): string {
  const date = now();
  if (!Number.isFinite(date.getTime())) {
    throw new Error("Commercial money store clock is invalid.");
  }
  return date.toISOString();
}

function fingerprint(value: string, prefix: string): string {
  return `${prefix}${createHash("sha256").update(value).digest("hex")}`;
}

function cloneSnapshot(
  value: CommercialMoneyEventSnapshot,
): CommercialMoneyEventSnapshot {
  return { ...value };
}
