import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { ApiKeyVault } from "./api-key-vault.js";
import {
  normalizeAttribution,
  type Attribution,
} from "./attribution.js";

/**
 * Stable fingerprint of a plaintext API key. Connections and OAuth state are
 * scoped to this value. Stored on the key record at creation (and backfilled
 * on first use) so a signed-in owner can select a key without re-pasting it.
 */
export function fingerprintApiKey(apiKey: string): string {
  return createHmac("sha256", "social-publisher-api-key-fingerprint")
    .update(apiKey)
    .digest("hex");
}

type StoredApiKey = {
  id: string;
  name: string;
  keyHash: string;
  keyFingerprint?: string;
  /** Sealed plaintext for owner viewing; see api-key-vault.ts. Never listed. */
  keyCiphertext?: string;
  keyPrefix: string;
  createdAt: string;
  revokedAt?: string;
  userId?: string;
  /** Protected acquisition anchor. Never returned by list/lookup responses. */
  acquisitionAttribution?: Attribution;
  acquisitionAttributionRecordedAt?: string;
  billing?: ApiKeyBillingMetadata;
  usage?: ApiKeyUsageMetadata;
};

type ApiKeyStoreFile = {
  keys: StoredApiKey[];
};

export type ApiKeyListItem = {
  id: string;
  name: string;
  key: string;
  keyPrefix: string;
  /** Whether a signed-in owner can select this key by id without re-pasting it. */
  selectionReady: boolean;
  /**
   * Present (true) when a signed-in owner can view the full key again. Keys
   * created before viewing was enabled gain it on their next authenticated use.
   */
  revealReady?: true;
  createdAt: string;
  userId?: string;
  billing: PublicApiKeyBilling;
  usage: ApiKeyUsageMetadata;
  entitlements: ApiKeyEntitlements;
};

export type CreatedApiKey = {
  id: string;
  name: string;
  key: string;
  keyPrefix: string;
  /** Present when the owner can view this key again later. */
  revealReady?: true;
  createdAt: string;
  userId?: string;
  billing: PublicApiKeyBilling;
  usage: ApiKeyUsageMetadata;
  entitlements: ApiKeyEntitlements;
};

export type ApiKeyPlanId = "free" | "starter" | "builder" | "pro" | "scale";

export type ApiKeyBillingStatus =
  | "active"
  | "trialing"
  | "past_due"
  | "unpaid"
  | "canceled";

export type ApiKeyBillingSource =
  | "dashboard"
  | "stripe"
  | "internal"
  | "legacy";

export type ApiKeyBillingMetadata = {
  plan: ApiKeyPlanId;
  status: ApiKeyBillingStatus;
  source: ApiKeyBillingSource;
  stripeCustomerId?: string;
  stripeSubscriptionId?: string;
  checkoutSessionId?: string;
  /**
   * ISO timestamp marking the end of a payment-failure grace window.
   * While status='past_due' AND graceUntil > now, publishes are still
   * allowed (soft warning). After graceUntil, the existing past_due
   * block kicks in.
   */
  graceUntil?: string;
  /**
   * Reverse-trial window. Set on a user's FIRST free key at signup: from
   * `trialStartedAt` until `trialExpiresAt` the key gets elevated (all-platform)
   * entitlements, then silently falls back to its stored `free` plan limits.
   * Only ever elevates a `free` key — never downgrades a paid plan. Absent or
   * expired => normal plan limits (fail-closed).
   */
  trialStartedAt?: string;
  trialExpiresAt?: string;
  updatedAt: string;
};

export type ApiKeyBillingReference = {
  stripeCustomerId?: string;
  stripeSubscriptionId?: string;
  checkoutSessionId?: string;
};

export type ApiKeyBillingUpdate = Partial<
  Pick<
    ApiKeyBillingMetadata,
    | "plan"
    | "status"
    | "source"
    | "stripeCustomerId"
    | "stripeSubscriptionId"
    | "checkoutSessionId"
    | "graceUntil"
    | "trialStartedAt"
    | "trialExpiresAt"
  >
> & { updatedAt?: string };

export type StripeCheckoutFulfillment = {
  apiKeyId: string;
  userId: string;
  checkoutSessionId: string;
  plan: Extract<ApiKeyPlanId, "starter" | "builder" | "pro">;
  stripeCustomerId?: string;
  stripeSubscriptionId?: string;
  updatedAt?: string;
  /** Verified before first grant; historical Checkout payment is not current access. */
  currentBilling?: {
    status: ApiKeyBillingStatus;
    plan?: Extract<ApiKeyPlanId, "starter" | "builder" | "pro">;
    graceUntil?: string;
  };
  /** Present only on a verified paid Stripe webhook, never browser polling. */
  paidReceipt?: {
    stripeEventId: string;
    paidAt: string;
  };
};

export type StripeCheckoutFulfillmentResult = {
  status: "fulfilled" | "already_fulfilled";
  record: ApiKeyAuthRecord;
};

export type CheckoutBindingConflictReason =
  /** The key is bound to another Checkout Session or other live billing. */
  | "bound_to_other_session"
  /** A canceled key's signed payment predates the key's current billing. */
  | "bound_to_newer_billing";

/**
 * Fulfillment refused one Checkout Session because the key already holds
 * other paid billing. Billing and receipts are left unchanged. Callers decide
 * from the refused session's own current subscription whether this is a
 * harmless superseded replay or a second live subscription.
 */
export class CheckoutBindingConflictError extends Error {
  readonly reason: CheckoutBindingConflictReason;

  constructor(
    reason: CheckoutBindingConflictReason,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "CheckoutBindingConflictError";
    this.reason = reason;
  }
}

type StripeCheckoutFulfillmentWithPaidReceipt = StripeCheckoutFulfillment & {
  paidReceipt: NonNullable<StripeCheckoutFulfillment["paidReceipt"]>;
};

export type PublicApiKeyBilling = Pick<
  ApiKeyBillingMetadata,
  "plan" | "status" | "source" | "updatedAt"
> & { graceUntil?: string; trialExpiresAt?: string };

export type ApiKeyUsageMetadata = {
  periodStart: string;
  publishAttempts: number;
  platformTypes: string[];
  /**
   * Posts made during the reverse-trial window so far. Unlike publishAttempts,
   * this is NOT reset on the UTC month boundary — it enforces the absolute trial
   * cap (TRIAL_PUBLISH_LIMIT) even for a trial that spans two calendar months.
   * Only incremented while the key is inside its trial window.
   */
  trialPublishAttempts?: number;
  updatedAt: string;
};

export type ApiKeyEntitlements = {
  plan: ApiKeyPlanId;
  monthlyPublishLimit: number | null;
  platformTypeLimit: number | null;
  /** Comments, replies and messages (the inbox). Pro, Scale and the trial. */
  engagement: boolean;
};

export type ApiKeyCreateMetadata = {
  billing?: Partial<ApiKeyBillingMetadata> & { plan: ApiKeyPlanId };
  /**
   * Allowlisted first-touch acquisition fields stored with the key so a
   * best-effort analytics outage cannot sever later activation receipts.
   */
  attribution?: Attribution;
};

export type ApiKeyAuthRecord = {
  id: string;
  name: string;
  keyPrefix: string;
  /** Missing on keys created before fingerprints were stored; backfilled on first authenticated use. */
  keyFingerprint?: string;
  createdAt: string;
  userId?: string;
  billing: ApiKeyBillingMetadata;
  usage: ApiKeyUsageMetadata;
  entitlements: ApiKeyEntitlements;
};

export type ApiKeyRevealResult =
  | { status: "revealed"; key: string }
  | { status: "not_found" }
  /** The key exists but no viewable copy is stored yet. */
  | { status: "not_stored" }
  /** Key viewing is not configured on this deployment. */
  | { status: "disabled" };

export type ApiKeyStoreOptions = {
  /** Installed guarded quota never falls back to unkeyed legacy writes. */
  publishQuotaGuarded?: boolean;
  /** Enables owner key viewing. Without it keys are stored as hashes only. */
  vault?: ApiKeyVault;
};

export type ApiKeyUsageReservationResult =
  | {
      ok: true;
      usage?: ApiKeyUsageMetadata;
      entitlements?: ApiKeyEntitlements;
    }
  | {
      ok: false;
      status: number;
      code: "api_key_not_found" | "billing_inactive" | "plan_limit_exceeded";
      message: string;
      usage?: ApiKeyUsageMetadata;
      entitlements?: ApiKeyEntitlements;
    };

/**
 * Server-internal view of a Free key whose reverse trial ends inside a window.
 * Used only by the lifecycle email worker; never returned by an API.
 */
export type TrialKeyCandidate = {
  id: string;
  name: string;
  userId?: string;
  keyFingerprint?: string;
  billing: ApiKeyBillingMetadata;
  /** First-touch `ref` recorded when the key was created, if any. */
  acquisitionRef?: string;
};

export type ApiKeyStore = {
  list(userId?: string): Promise<ApiKeyListItem[]>;
  /**
   * Non-revoked Free keys whose `trialExpiresAt` is after `after` and at or
   * before `atOrBefore`. Optional: stores without it never send trial email.
   */
  listTrialKeysExpiringBetween?(
    after: Date,
    atOrBefore: Date,
  ): Promise<TrialKeyCandidate[]>;
  /**
   * All non-revoked key fingerprints owned by a user. Lets the dashboard scope
   * connection listing to the signed-in user instead of a single active key, so
   * connections survive key switches and sign-out/in. Keys without a stored
   * fingerprint (pre-fingerprint, unused since) are omitted.
   */
  listFingerprints(userId: string): Promise<string[]>;
  /**
   * True if the user has EVER been granted a reverse trial — including on a
   * now-revoked key. Lets the dashboard refuse a second trial to a user who
   * revokes their first key and creates another (trial farming). A key that
   * completed paid Checkout also counts: fulfillment clears its trial fields,
   * so a trial key upgraded in place must not re-qualify after cancellation.
   */
  userHasUsedTrial(userId: string): Promise<boolean>;
  /**
   * Owner-only read of a single key's full record, including private
   * billing fields like `stripeCustomerId` / `stripeSubscriptionId`. Used
   * when an authenticated user mints a new key that should inherit
   * subscription metadata from one of their existing keys.
   */
  getOwnedRecord(
    userId: string,
    id: string,
  ): Promise<ApiKeyAuthRecord | undefined>;
  create(
    name: string,
    userId?: string,
    metadata?: ApiKeyCreateMetadata,
  ): Promise<CreatedApiKey>;
  revoke(id: string, userId?: string): Promise<boolean>;
  /**
   * Owner-only read of a key's plaintext from its sealed copy. `userId`
   * undefined is the single-tenant dev scope, matching `list`/`revoke`.
   * Optional: stores without it never offer key viewing.
   */
  revealOwnedKey?(
    userId: string | undefined,
    id: string,
  ): Promise<ApiKeyRevealResult>;
  verify(candidate: string): Promise<boolean>;
  lookup(candidate: string): Promise<ApiKeyAuthRecord | undefined>;
  updateBillingForStripeReference(
    reference: ApiKeyBillingReference,
    // Resolve after reading the matching records. Production retries a fresh
    // read when another worker changes billing before the conditional write.
    update: ApiKeyBillingUpdate | (() => Promise<ApiKeyBillingUpdate>),
  ): Promise<number>;
  /**
   * Atomically upgrades one customer-owned key from a verified Stripe
   * Checkout Session. Replaying the same session is a no-op; a different
   * paid session can never silently replace billing already bound to the key
   * while that billing is live. A key whose subscription ended (`canceled`,
   * which Stripe never revives) can be checked out again and is rebound, but
   * only to a session whose own subscription is not canceled too: replaying
   * such a session returns `already_fulfilled`, keeps billing and writes no
   * paid receipt. A signed payment older than the key's billing `updatedAt`
   * is refused rather than rebound. Both refusals of other paid billing throw
   * `CheckoutBindingConflictError` and change nothing.
   */
  fulfillStripeCheckout(
    fulfillment: StripeCheckoutFulfillment,
  ): Promise<StripeCheckoutFulfillmentResult>;
  /**
   * Read-only preflight. Returns the same 402 envelope shape as
   * `recordPublishSuccess` but never mutates `usage`. Call before the provider
   * so failed provider calls do not consume publish slots.
   */
  checkPublishAttempt(
    id: string,
    platform: string,
  ): Promise<ApiKeyUsageReservationResult>;
  /**
   * Records a successful publish. Increments `publishAttempts` and adds
   * `platform` to `platformTypes`. Call only after the upstream provider call
   * succeeded so a provider failure cannot burn a slot.
   */
  installOwnedUsageAccounting?(store:{call(action:string,input?:Record<string,unknown>):Promise<unknown>}):void;
  recordPublishJobSuccess?(id:string,platform:string,jobId:string):Promise<ApiKeyUsageReservationResult>;
  recordPublishSuccess(
    id: string,
    platform: string,
    jobId?: string,
  ): Promise<ApiKeyUsageReservationResult>;
};

// Free has no publishing of its own: it is what a key holds before the trial
// is granted and after the trial or a subscription ends. Builder ($5.99)
// publishes; Pro ($7.99) adds comments and messages. Starter is legacy.
const PLAN_LIMITS: Record<ApiKeyPlanId, Omit<ApiKeyEntitlements, "plan">> = {
  free: { monthlyPublishLimit: 0, platformTypeLimit: 0, engagement: false },
  starter: { monthlyPublishLimit: 1_000, platformTypeLimit: 4, engagement: false },
  builder: { monthlyPublishLimit: 3_000, platformTypeLimit: 13, engagement: false },
  pro: { monthlyPublishLimit: 3_000, platformTypeLimit: 13, engagement: true },
  scale: { monthlyPublishLimit: null, platformTypeLimit: null, engagement: true },
};

export function entitlementsForPlan(plan: ApiKeyPlanId): ApiKeyEntitlements {
  return { plan, ...PLAN_LIMITS[plan] };
}

/**
 * Hand-granted paid keys were issued before comments and messages had a plan
 * gate, so they keep the inbox whatever their plan id. Stored "comp" grants
 * read back as "legacy".
 */
const HAND_GRANTED_SOURCES: ReadonlySet<ApiKeyBillingSource> = new Set([
  "internal",
  "legacy",
]);

/**
 * Internal keys issued on Free (Musa managed workspaces) are infrastructure,
 * not customers: they keep the limits Free had before the trial-first change,
 * plus the inbox their reply bridge uses.
 */
const INTERNAL_FREE_LIMITS: Omit<ApiKeyEntitlements, "plan"> = {
  monthlyPublishLimit: 100,
  platformTypeLimit: 2,
  engagement: true,
};

/** Length of the reverse trial granted on a user's first free key (7 days). */
export const TRIAL_DURATION_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Entitlements during an active reverse trial: every platform type plus comments
 * and messages (the trial is full access) but a bounded post volume (caps spam
 * through our OAuth apps on a no-card trial). When the trial ends the key falls
 * back to Free, which cannot publish until a plan is chosen.
 */
/**
 * Absolute cap on posts across the whole 7-day trial window. Enforced via
 * usage.trialPublishAttempts, which (unlike the monthly counter) does NOT reset
 * on the UTC month boundary — so a trial that straddles month-end can't double
 * its allowance.
 */
export const TRIAL_PUBLISH_LIMIT = 300;

const TRIAL_LIMITS: Omit<ApiKeyEntitlements, "plan"> = {
  monthlyPublishLimit: TRIAL_PUBLISH_LIMIT,
  platformTypeLimit: null,
  engagement: true,
};

/** Coerce a stored trialPublishAttempts (possibly absent / junk) to a count. */
export function trialAttemptsOf(
  usage: { trialPublishAttempts?: unknown } | null | undefined,
): number {
  const n = usage?.trialPublishAttempts;
  return typeof n === "number" && Number.isFinite(n)
    ? Math.max(0, Math.trunc(n))
    : 0;
}

/**
 * True while a key is inside its reverse-trial window. Fail-closed: a missing or
 * unparseable `trialExpiresAt` is treated as "no trial", so a data glitch can
 * only ever drop a key to its normal plan, never grant access.
 */
export function isTrialActive(
  billing: Pick<ApiKeyBillingMetadata, "trialExpiresAt">,
  now: Date = new Date(),
): boolean {
  if (!billing.trialExpiresAt) return false;
  const ms = Date.parse(billing.trialExpiresAt);
  if (Number.isNaN(ms)) return false;
  return ms > now.getTime();
}

/**
 * Entitlements for a billing record, applying the reverse trial. The trial only
 * ever ELEVATES a `free` key to all-platform breadth; it never downgrades a paid
 * plan (paid keys never carry trial fields, and the `plan === "free"` guard is a
 * belt-and-braces second line). Expired or absent trial => the stored plan.
 */
export function entitlementsForBilling(
  billing: ApiKeyBillingMetadata,
  now: Date = new Date(),
): ApiKeyEntitlements {
  // A canceled subscription ends paid access, not the key: the key keeps its
  // connections and drops to Free, which pauses publishing until a new plan.
  // Stored billing keeps Stripe's canceled plan/status for reconciliation.
  if (billing.status === "canceled") return entitlementsForPlan("free");
  if (billing.plan === "free" && isTrialActive(billing, now)) {
    return { plan: "free", ...TRIAL_LIMITS };
  }
  if (billing.plan === "free" && billing.source === "internal") {
    return { plan: "free", ...INTERNAL_FREE_LIMITS };
  }
  const entitlements = entitlementsForPlan(billing.plan);
  if (billing.plan !== "free" && HAND_GRANTED_SOURCES.has(billing.source)) {
    return { ...entitlements, engagement: true };
  }
  return entitlements;
}

/**
 * Why a key with no publishing allowance (Free outside its trial) cannot post.
 * One message for both stores so callers and the dashboard read the same text.
 */
export function publishingClosedMessage(
  billing: Pick<ApiKeyBillingMetadata, "status" | "trialExpiresAt">,
): string {
  if (billing.status === "canceled") {
    return "Your subscription has ended. Choose a plan to keep publishing.";
  }
  if (billing.trialExpiresAt) {
    return "Your 7-day trial has ended. Choose a plan to keep publishing.";
  }
  return "Publishing needs a plan. Choose Builder or Pro to start publishing.";
}

/**
 * True for a Free key whose stored trial end falls in (after, atOrBefore].
 * Shared by both stores so the lifecycle window means the same thing.
 */
export function trialEndsInWindow(
  billing: Pick<ApiKeyBillingMetadata, "plan" | "trialExpiresAt">,
  after: Date,
  atOrBefore: Date,
): boolean {
  if (billing.plan !== "free" || !billing.trialExpiresAt) return false;
  const endsAt = Date.parse(billing.trialExpiresAt);
  if (Number.isNaN(endsAt)) return false;
  return endsAt > after.getTime() && endsAt <= atOrBefore.getTime();
}

/** Trial-window fields for a new key starting at `nowIso`. */
export function trialFieldsForNewKey(nowIso: string): {
  trialStartedAt: string;
  trialExpiresAt: string;
} {
  const startMs = Date.parse(nowIso);
  const base = Number.isNaN(startMs) ? Date.now() : startMs;
  return {
    trialStartedAt: new Date(base).toISOString(),
    trialExpiresAt: new Date(base + TRIAL_DURATION_MS).toISOString(),
  };
}

export function createFileApiKeyStore(
  filePath: string,
  options: ApiKeyStoreOptions = {},
): ApiKeyStore {
  return createApiKeyStore(
    async () => readStoreFile(filePath),
    async (records) => writeStoreFile(filePath, records),
    options.vault,
    options.publishQuotaGuarded ?? false,
  );
}

export function createMemoryApiKeyStore(
  options: ApiKeyStoreOptions = {},
): ApiKeyStore {
  let records: StoredApiKey[] = [];

  return createApiKeyStore(
    async () => [...records],
    async (nextRecords) => {
      records = [...nextRecords];
    },
    options.vault,
    options.publishQuotaGuarded ?? false,
  );
}

function createApiKeyStore(
  readRecords: () => Promise<StoredApiKey[]>,
  writeRecords: (records: StoredApiKey[]) => Promise<void>,
  vault: ApiKeyVault | undefined,
  publishQuotaGuarded = false,
): ApiKeyStore {
  let writeQueue = Promise.resolve();
  // Production stores these inside the same Supabase transaction as checkout
  // fulfillment. Local fallback stores keep only process-level replay state so
  // protected Stripe identifiers never enter the API-key JSON file.
  const paidReceiptsByEvent = new Map<
    string,
    StripeCheckoutFulfillmentWithPaidReceipt
  >();
  const paidReceiptsBySession = new Map<
    string,
    StripeCheckoutFulfillmentWithPaidReceipt
  >();

  async function updateRecords<T>(
    updater: (
      records: StoredApiKey[],
    ) =>
      | Promise<{ records: StoredApiKey[]; result: T }>
      | { records: StoredApiKey[]; result: T },
  ): Promise<T> {
    const operation = writeQueue.then(async () => {
      const records = await readRecords();
      const update = await updater(records);
      await writeRecords(update.records);
      return update.result;
    });

    writeQueue = operation.then(
      () => undefined,
      () => undefined,
    );

    return operation;
  }

  return {
    async list(userId) {
      const records = await readRecords();
      return records
        .filter((record) => !record.revokedAt)
        .filter((record) =>
          userId === undefined ? true : record.userId === userId,
        )
        .map(toListItem);
    },

    async listTrialKeysExpiringBetween(after, atOrBefore) {
      const records = await readRecords();
      return records
        .filter((record) => !record.revokedAt)
        .map((record) => ({ record, billing: privateBilling(record) }))
        .filter(({ billing }) =>
          trialEndsInWindow(billing, after, atOrBefore),
        )
        .map(({ record, billing }) => ({
          id: record.id,
          name: record.name,
          billing,
          ...(record.userId ? { userId: record.userId } : {}),
          ...(record.keyFingerprint
            ? { keyFingerprint: record.keyFingerprint }
            : {}),
          ...(record.acquisitionAttribution?.ref
            ? { acquisitionRef: record.acquisitionAttribution.ref }
            : {}),
        }));
    },

    async listFingerprints(userId) {
      const records = await readRecords();
      return records
        .filter(
          (record) =>
            !record.revokedAt &&
            record.userId === userId &&
            Boolean(record.keyFingerprint),
        )
        .map((record) => record.keyFingerprint as string);
    },

    async userHasUsedTrial(userId) {
      const records = await readRecords();
      // Include revoked keys — a revoked trial key still counts as "used".
      return records.some(
        (record) =>
          record.userId === userId && billingShowsTrialUse(record.billing),
      );
    },

    async getOwnedRecord(userId, id) {
      const records = await readRecords();
      const record = records.find(
        (candidate) =>
          candidate.id === id &&
          !candidate.revokedAt &&
          candidate.userId === userId,
      );
      return record ? toAuthRecord(record) : undefined;
    },

    async create(name, userId, metadata) {
      const trimmedName = name.trim();
      const key = `spk_${randomBytes(24).toString("hex")}`;
      const keyPrefix = key.slice(0, 12);
      const createdAt = new Date().toISOString();
      const billing = billingFromCreateMetadata(metadata, createdAt);
      const acquisitionAttribution = normalizeAttribution(
        metadata?.attribution,
      );
      const id = randomBytes(12).toString("hex");
      const record: StoredApiKey = {
        id,
        name: trimmedName,
        keyHash: hashApiKey(key),
        keyFingerprint: fingerprintApiKey(key),
        ...(vault ? { keyCiphertext: vault.seal(key, id) } : {}),
        keyPrefix,
        createdAt,
        ...(Object.keys(acquisitionAttribution).length > 0
          ? {
              acquisitionAttribution,
              acquisitionAttributionRecordedAt: createdAt,
            }
          : {}),
        ...(billing ? { billing } : {}),
        usage: emptyUsageForCurrentPeriod(createdAt),
        ...(userId ? { userId } : {}),
      };

      return updateRecords((records) => ({
        records: [...records, record],
        result: {
          id: record.id,
          name: record.name,
          key,
          keyPrefix,
          ...(record.keyCiphertext ? { revealReady: true as const } : {}),
          createdAt,
          billing: publicBilling(record),
          usage: currentUsage(record),
          entitlements: entitlementsForRecord(record),
          ...(userId ? { userId } : {}),
        },
      }));
    },

    async revoke(id, userId) {
      return updateRecords((records) => {
        let revoked = false;
        const revokedAt = new Date().toISOString();
        const nextRecords = records.map((record) => {
          if (record.id !== id || record.revokedAt) {
            return record;
          }
          if (userId !== undefined && record.userId !== userId) {
            return record;
          }

          revoked = true;
          return { ...record, revokedAt };
        });

        return { records: nextRecords, result: revoked };
      });
    },

    async revealOwnedKey(userId, id) {
      const records = await readRecords();
      const record = records.find(
        (candidate) =>
          candidate.id === id &&
          !candidate.revokedAt &&
          (userId === undefined || candidate.userId === userId),
      );
      if (!record) return { status: "not_found" };
      if (!vault) return { status: "disabled" };
      const key = record.keyCiphertext
        ? vault.open(record.keyCiphertext, record.id)
        : undefined;
      return key ? { status: "revealed", key } : { status: "not_stored" };
    },

    async verify(candidate) {
      return Boolean(
        await findActiveRecordForCandidate(candidate, readRecords),
      );
    },

    async lookup(candidate) {
      const record = await findActiveRecordForCandidate(candidate, readRecords);
      if (!record) return undefined;
      // Backfill: older keys gain a fingerprint (select-by-id) and, when key
      // viewing is enabled, a sealed copy the first time the plaintext passes
      // through auth.
      const keyFingerprint = record.keyFingerprint
        ? undefined
        : fingerprintApiKey(candidate);
      const keyCiphertext =
        vault && !record.keyCiphertext
          ? vault.seal(candidate, record.id)
          : undefined;
      if (keyFingerprint || keyCiphertext) {
        await updateRecords((records) => ({
          records: records.map((existing) =>
            existing.id === record.id
              ? {
                  ...existing,
                  ...(keyFingerprint ? { keyFingerprint } : {}),
                  ...(keyCiphertext ? { keyCiphertext } : {}),
                }
              : existing,
          ),
          result: undefined,
        }));
        if (keyFingerprint) record.keyFingerprint = keyFingerprint;
        if (keyCiphertext) record.keyCiphertext = keyCiphertext;
      }
      return toAuthRecord(record);
    },

    async updateBillingForStripeReference(reference, update) {
      if (!hasStripeReference(reference)) return 0;
      return updateRecords(async (records) => {
        if (!records.some((record) => !record.revokedAt && matchesStripeReference(record, reference))) {
          return { records, result: 0 };
        }
        const resolved = typeof update === "function" ? await update() : update;
        assertBillingReferencePreserved(reference, resolved);
        let updatedCount = 0;
        const updatedAt = resolved.updatedAt ?? new Date().toISOString();
        const nextRecords = records.map((record) => {
          if (record.revokedAt || !matchesStripeReference(record, reference)) {
            return record;
          }

          updatedCount += 1;
          return {
            ...record,
            billing: mergeBillingUpdate(privateBilling(record), {
              ...resolved,
              updatedAt,
              source: resolved.source ?? "stripe",
            }),
          };
        });

        return { records: nextRecords, result: updatedCount };
      });
    },

    async fulfillStripeCheckout(fulfillment) {
      return updateRecords<StripeCheckoutFulfillmentResult>((records) => {
        const index = records.findIndex(
          (record) =>
            record.id === fulfillment.apiKeyId &&
            record.userId === fulfillment.userId,
        );
        if (index === -1) {
          throw new Error("Checkout API key is missing, revoked, or owned by another user.");
        }

        const record = records[index];
        const current = privateBilling(record);
        const revokedExactPaidReplay = Boolean(
          record.revokedAt &&
            fulfillment.paidReceipt &&
            current.source === "stripe" &&
            current.checkoutSessionId === fulfillment.checkoutSessionId &&
            (fulfillment.currentBilling || current.plan === fulfillment.plan),
        );
        if (record.revokedAt && !revokedExactPaidReplay) {
          throw new Error(
            "Checkout API key is missing, revoked, or owned by another user.",
          );
        }
        const alreadyFulfilled =
          current.checkoutSessionId === fulfillment.checkoutSessionId;
        const bindsOtherBilling =
          !alreadyFulfilled &&
          Boolean(
            current.checkoutSessionId ||
              (fulfillment.currentBilling &&
                ((current.stripeCustomerId &&
                  current.stripeCustomerId !== fulfillment.stripeCustomerId) ||
                  (current.stripeSubscriptionId &&
                    current.stripeSubscriptionId !==
                      fulfillment.stripeSubscriptionId))),
          );
        // Stripe never revives a canceled subscription, so a key whose paid
        // billing ended may be bound to a new Checkout Session. Like the
        // Postgres RPC, only verified current Stripe billing can rebind.
        const rebindsEndedBilling =
          bindsOtherBilling &&
          current.status === "canceled" &&
          Boolean(fulfillment.currentBilling);
        if (
          rebindsEndedBilling &&
          fulfillment.currentBilling?.status === "canceled"
        ) {
          // A checkout whose subscription is canceled too (for example an
          // older session replayed after the key was rebound and canceled
          // again) has nothing live to bind. Keep billing, write no receipt.
          return {
            records,
            result: {
              status: "already_fulfilled" as const,
              record: toAuthRecord(record),
            },
          };
        }
        if (rebindsEndedBilling && fulfillment.paidReceipt) {
          // A signed payment older than the key's current billing never
          // takes the key back. Unreadable timestamps skip this check.
          const paidAtMs = Date.parse(fulfillment.paidReceipt.paidAt);
          const billingUpdatedAtMs = Date.parse(current.updatedAt);
          if (
            Number.isFinite(paidAtMs) &&
            Number.isFinite(billingUpdatedAtMs) &&
            paidAtMs < billingUpdatedAtMs
          ) {
            throw new CheckoutBindingConflictError(
              "bound_to_newer_billing",
              "Checkout API key is already bound to newer paid billing.",
            );
          }
        }
        if (
          current.checkoutSessionId &&
          !alreadyFulfilled &&
          !rebindsEndedBilling
        ) {
          throw new CheckoutBindingConflictError(
            "bound_to_other_session",
            "Checkout API key is already bound to a different paid session.",
          );
        }
        if (bindsOtherBilling && !rebindsEndedBilling) {
          // Live billing without a Checkout Session (for example a comped key
          // holding other Stripe ids) is refused like the Postgres RPC does.
          throw new CheckoutBindingConflictError(
            "bound_to_other_session",
            "Checkout API key is already bound to different paid billing.",
          );
        }
        if (fulfillment.currentBilling && !rebindsEndedBilling && (
          (current.stripeCustomerId && current.stripeCustomerId !== fulfillment.stripeCustomerId) ||
          (current.stripeSubscriptionId && current.stripeSubscriptionId !== fulfillment.stripeSubscriptionId) ||
          (alreadyFulfilled && current.source !== "stripe")
        )) throw new Error("Checkout API key billing identity does not match.");

        const updated: StoredApiKey = alreadyFulfilled
          ? record
          : {
              ...record,
              billing: {
                plan: fulfillment.currentBilling?.plan ?? fulfillment.plan,
                status: fulfillment.currentBilling?.status ?? "active",
                ...(fulfillment.currentBilling?.graceUntil ? { graceUntil: fulfillment.currentBilling.graceUntil } : {}),
                source: "stripe",
                checkoutSessionId: fulfillment.checkoutSessionId,
                ...(fulfillment.stripeCustomerId
                  ? { stripeCustomerId: fulfillment.stripeCustomerId }
                  : {}),
                ...(fulfillment.stripeSubscriptionId
                  ? { stripeSubscriptionId: fulfillment.stripeSubscriptionId }
                  : {}),
                updatedAt: fulfillment.updatedAt ?? new Date().toISOString(),
              },
            };

        if (fulfillment.paidReceipt) {
          const effectiveBilling = privateBilling(updated);
          const paidAtMs = Date.parse(fulfillment.paidReceipt.paidAt);
          if (
            effectiveBilling.source !== "stripe" ||
            effectiveBilling.checkoutSessionId !==
              fulfillment.checkoutSessionId ||
            (!fulfillment.currentBilling && effectiveBilling.plan !== fulfillment.plan) ||
            !Number.isFinite(paidAtMs) ||
            paidAtMs <= 0
          ) {
            throw new Error(
              "Paid entitlement receipt does not match the fulfilled API key.",
            );
          }
          const existing =
            paidReceiptsByEvent.get(fulfillment.paidReceipt.stripeEventId) ??
            paidReceiptsBySession.get(fulfillment.checkoutSessionId);
          if (
            existing &&
            (existing.paidReceipt.stripeEventId !==
              fulfillment.paidReceipt.stripeEventId ||
              existing.checkoutSessionId !== fulfillment.checkoutSessionId ||
              existing.apiKeyId !== fulfillment.apiKeyId ||
              existing.plan !== fulfillment.plan ||
              existing.paidReceipt.paidAt !== fulfillment.paidReceipt.paidAt)
          ) {
            throw new Error(
              "Paid entitlement receipt conflicts with an existing receipt.",
            );
          }
          if (!existing) {
            const stored = {
              ...fulfillment,
              paidReceipt: { ...fulfillment.paidReceipt },
            };
            paidReceiptsByEvent.set(
              fulfillment.paidReceipt.stripeEventId,
              stored,
            );
            paidReceiptsBySession.set(fulfillment.checkoutSessionId, stored);
          }
        }

        const nextRecords = [...records];
        nextRecords[index] = updated;
        return {
          records: nextRecords,
          result: {
            status: alreadyFulfilled
              ? ("already_fulfilled" as const)
              : ("fulfilled" as const),
            record: toAuthRecord(updated),
          },
        };
      });
    },

    async checkPublishAttempt(id, platform) {
      const records = await readRecords();
      return evaluatePublishAttempt(records, id, platform);
    },

    async recordPublishSuccess(id, platform) {
      if (publishQuotaGuarded) throw new Error("quota_operation_required");
      return updateRecords<ApiKeyUsageReservationResult>((records) => {
        const index = records.findIndex(
          (record) => record.id === id && !record.revokedAt,
        );
        if (index === -1) {
          return {
            records,
            result: {
              ok: false,
              status: 401,
              code: "api_key_not_found",
              message: "A valid API key is required.",
            } satisfies ApiKeyUsageReservationResult,
          };
        }

        const record = records[index];
        const usage = currentUsage(record);
        const entitlements = entitlementsForRecord(record);
        const inTrial = isTrialActive(privateBilling(record));
        const updatedUsage: ApiKeyUsageMetadata = {
          ...usage,
          publishAttempts: usage.publishAttempts + 1,
          platformTypes: Array.from(
            new Set([...usage.platformTypes, platform]),
          ).sort(),
          ...(inTrial
            ? { trialPublishAttempts: trialAttemptsOf(usage) + 1 }
            : {}),
          updatedAt: new Date().toISOString(),
        };
        const nextRecords = [...records];
        nextRecords[index] = { ...record, usage: updatedUsage };
        return {
          records: nextRecords,
          result: {
            ok: true,
            usage: updatedUsage,
            entitlements,
          } satisfies ApiKeyUsageReservationResult,
        };
      });
    },
  };
}

function evaluatePublishAttempt(
  records: StoredApiKey[],
  id: string,
  platform: string,
): ApiKeyUsageReservationResult {
  const record = records.find(
    (candidate) => candidate.id === id && !candidate.revokedAt,
  );
  if (!record) {
    return {
      ok: false,
      status: 401,
      code: "api_key_not_found",
      message: "A valid API key is required.",
    };
  }

  const usage = currentUsage(record);
  const entitlements = entitlementsForRecord(record);
  const billing = privateBilling(record);

  if (
    !isBillingStatusPublishable(billing.status) &&
    !billingHasGraceRemaining(billing)
  ) {
    return {
      ok: false,
      status: 402,
      code: "billing_inactive",
      message: `This API key is ${billingStatusLabel(billing.status)}. Update billing to continue publishing.`,
      usage,
      entitlements,
    };
  }

  // Free outside its trial cannot publish: say so plainly rather than
  // reporting a zero platform-type allowance.
  if (entitlements.monthlyPublishLimit === 0) {
    return {
      ok: false,
      status: 402,
      code: "plan_limit_exceeded",
      message: publishingClosedMessage(billing),
      usage,
      entitlements,
    };
  }

  const nextPlatformTypes = Array.from(
    new Set([...usage.platformTypes, platform]),
  ).sort();

  if (
    entitlements.platformTypeLimit !== null &&
    nextPlatformTypes.length > entitlements.platformTypeLimit
  ) {
    return {
      ok: false,
      status: 402,
      code: "plan_limit_exceeded",
      message: `${planLabel(entitlements.plan)} includes ${entitlements.platformTypeLimit} platform type${entitlements.platformTypeLimit === 1 ? "" : "s"} per month. Upgrade to publish to ${platform} this month.`,
      usage,
      entitlements,
    };
  }

  // Absolute trial-window cap — checked first while in trial so the cap can't
  // be doubled by a month-boundary reset of the regular publish counter.
  if (
    isTrialActive(billing) &&
    trialAttemptsOf(usage) >= TRIAL_PUBLISH_LIMIT
  ) {
    return {
      ok: false,
      status: 402,
      code: "plan_limit_exceeded",
      message: `Your 7-day trial includes ${TRIAL_PUBLISH_LIMIT} posts. Upgrade to keep publishing.`,
      usage,
      entitlements,
    };
  }

  if (
    entitlements.monthlyPublishLimit !== null &&
    usage.publishAttempts >= entitlements.monthlyPublishLimit
  ) {
    return {
      ok: false,
      status: 402,
      code: "plan_limit_exceeded",
      message: `${planLabel(entitlements.plan)} includes ${entitlements.monthlyPublishLimit.toLocaleString()} publish attempts per month. Upgrade to continue publishing this month.`,
      usage,
      entitlements,
    };
  }

  return { ok: true, usage, entitlements };
}

async function findActiveRecordForCandidate(
  candidate: string,
  readRecords: () => Promise<StoredApiKey[]>,
): Promise<StoredApiKey | undefined> {
  if (!candidate) return undefined;
  const candidateHash = hashApiKey(candidate);
  const records = await readRecords();
  return records.find(
    (record) => !record.revokedAt && hashesMatch(record.keyHash, candidateHash),
  );
}

async function readStoreFile(filePath: string): Promise<StoredApiKey[]> {
  try {
    const raw = await readFile(filePath, "utf8");
    const parsed = JSON.parse(raw) as unknown;

    if (!isRecord(parsed) || !Array.isArray(parsed.keys)) {
      throw new Error("API key store file is invalid.");
    }

    return parsed.keys.map(parseStoredApiKey);
  } catch (error) {
    if (isNodeError(error) && error.code === "ENOENT") {
      return [];
    }

    throw error;
  }
}

async function writeStoreFile(
  filePath: string,
  records: StoredApiKey[],
): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  const payload: ApiKeyStoreFile = { keys: records };
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tempPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  await rename(tempPath, filePath);
}

function toListItem(record: StoredApiKey): ApiKeyListItem {
  return {
    id: record.id,
    name: record.name,
    key: `${record.keyPrefix}************************`,
    keyPrefix: record.keyPrefix,
    selectionReady: Boolean(record.keyFingerprint),
    ...(record.keyCiphertext ? { revealReady: true } : {}),
    createdAt: record.createdAt,
    billing: publicBilling(record),
    usage: currentUsage(record),
    entitlements: entitlementsForRecord(record),
    ...(record.userId ? { userId: record.userId } : {}),
  };
}

function toAuthRecord(record: StoredApiKey): ApiKeyAuthRecord {
  return {
    id: record.id,
    name: record.name,
    keyPrefix: record.keyPrefix,
    ...(record.keyFingerprint ? { keyFingerprint: record.keyFingerprint } : {}),
    createdAt: record.createdAt,
    billing: privateBilling(record),
    usage: currentUsage(record),
    entitlements: entitlementsForRecord(record),
    ...(record.userId ? { userId: record.userId } : {}),
  };
}

function billingFromCreateMetadata(
  metadata: ApiKeyCreateMetadata | undefined,
  now: string,
): ApiKeyBillingMetadata | undefined {
  if (!metadata?.billing) return undefined;
  return {
    plan: metadata.billing.plan,
    status: metadata.billing.status ?? "active",
    source: metadata.billing.source ?? "dashboard",
    updatedAt: metadata.billing.updatedAt ?? now,
    ...(metadata.billing.stripeCustomerId
      ? { stripeCustomerId: metadata.billing.stripeCustomerId }
      : {}),
    ...(metadata.billing.stripeSubscriptionId
      ? { stripeSubscriptionId: metadata.billing.stripeSubscriptionId }
      : {}),
    ...(metadata.billing.checkoutSessionId
      ? { checkoutSessionId: metadata.billing.checkoutSessionId }
      : {}),
    ...(metadata.billing.trialStartedAt
      ? { trialStartedAt: metadata.billing.trialStartedAt }
      : {}),
    ...(metadata.billing.trialExpiresAt
      ? { trialExpiresAt: metadata.billing.trialExpiresAt }
      : {}),
  };
}

function publicBilling(record: StoredApiKey): PublicApiKeyBilling {
  const billing = privateBilling(record);
  return {
    plan: billing.plan,
    status: billing.status,
    source: billing.source,
    updatedAt: billing.updatedAt,
    ...(billing.graceUntil ? { graceUntil: billing.graceUntil } : {}),
    ...(billing.trialExpiresAt
      ? { trialExpiresAt: billing.trialExpiresAt }
      : {}),
  };
}

function privateBilling(record: StoredApiKey): ApiKeyBillingMetadata {
  return normalizeBilling(record.billing, record);
}

function normalizeBilling(
  value: ApiKeyBillingMetadata | undefined,
  record: Pick<StoredApiKey, "name" | "createdAt">,
): ApiKeyBillingMetadata {
  if (value && isPlan(value.plan)) {
    return {
      plan: value.plan,
      status: isBillingStatus(value.status) ? value.status : "active",
      source: isBillingSource(value.source) ? value.source : "legacy",
      updatedAt: value.updatedAt || record.createdAt,
      ...(typeof value.stripeCustomerId === "string"
        ? { stripeCustomerId: value.stripeCustomerId }
        : {}),
      ...(typeof value.stripeSubscriptionId === "string"
        ? { stripeSubscriptionId: value.stripeSubscriptionId }
        : {}),
      ...(typeof value.checkoutSessionId === "string"
        ? { checkoutSessionId: value.checkoutSessionId }
        : {}),
      ...(typeof value.graceUntil === "string"
        ? { graceUntil: value.graceUntil }
        : {}),
      ...(typeof value.trialStartedAt === "string"
        ? { trialStartedAt: value.trialStartedAt }
        : {}),
      ...(typeof value.trialExpiresAt === "string"
        ? { trialExpiresAt: value.trialExpiresAt }
        : {}),
    };
  }
  return {
    // Default to free for keys with no explicit billing metadata. Plans are
    // assigned by Stripe webhook or by explicit billing payload at create()
    // time — never inferred from human-readable key names.
    plan: "free",
    status: "active",
    source: "legacy",
    updatedAt: record.createdAt,
  };
}

function currentUsage(record: StoredApiKey): ApiKeyUsageMetadata {
  const periodStart = currentPeriodStart();
  const usage = record.usage;
  // The trial-window counter carries across the monthly reset below.
  const trialPublishAttempts = trialAttemptsOf(usage);
  if (usage?.periodStart === periodStart) {
    return {
      periodStart,
      publishAttempts: Math.max(0, Math.trunc(usage.publishAttempts) || 0),
      platformTypes: Array.isArray(usage.platformTypes)
        ? usage.platformTypes
            .filter((platform) => typeof platform === "string")
            .sort()
        : [],
      ...(trialPublishAttempts > 0 ? { trialPublishAttempts } : {}),
      updatedAt:
        typeof usage.updatedAt === "string"
          ? usage.updatedAt
          : record.createdAt,
    };
  }
  return {
    ...emptyUsageForCurrentPeriod(record.createdAt),
    ...(trialPublishAttempts > 0 ? { trialPublishAttempts } : {}),
  };
}

function emptyUsageForCurrentPeriod(updatedAt: string): ApiKeyUsageMetadata {
  return {
    periodStart: currentPeriodStart(),
    publishAttempts: 0,
    platformTypes: [],
    updatedAt,
  };
}

function currentPeriodStart(now = new Date()): string {
  return new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1),
  ).toISOString();
}

function entitlementsForRecord(record: StoredApiKey): ApiKeyEntitlements {
  return entitlementsForBilling(privateBilling(record));
}

function hasStripeReference(reference: ApiKeyBillingReference): boolean {
  return Boolean(
    reference.stripeCustomerId ||
    reference.stripeSubscriptionId ||
    reference.checkoutSessionId,
  );
}

function matchesStripeReference(
  record: StoredApiKey,
  reference: ApiKeyBillingReference,
): boolean {
  const billing = privateBilling(record);
  return billingMatchesStripeReference(billing, reference);
}

/** Every supplied identity must agree. A customer never overrides a subscription. */
export function billingMatchesStripeReference(
  billing: ApiKeyBillingMetadata,
  reference: ApiKeyBillingReference,
): boolean {
  return hasStripeReference(reference) &&
    (!reference.stripeSubscriptionId || billing.stripeSubscriptionId === reference.stripeSubscriptionId) &&
    (!reference.stripeCustomerId || billing.stripeCustomerId === reference.stripeCustomerId) &&
    (!reference.checkoutSessionId || billing.checkoutSessionId === reference.checkoutSessionId);
}

export function assertBillingReferencePreserved(reference: ApiKeyBillingReference, update: ApiKeyBillingUpdate): void {
  for (const key of ["stripeCustomerId", "stripeSubscriptionId", "checkoutSessionId"] as const) {
    if (reference[key] && update[key] && reference[key] !== update[key]) {
      throw new Error("Stripe reconciliation cannot replace the selected billing identity.");
    }
  }
}

function mergeBillingUpdate(
  current: ApiKeyBillingMetadata,
  update: ApiKeyBillingUpdate,
): ApiKeyBillingMetadata {
  // Decide effective graceUntil:
  // - explicit value in update wins (including null-equivalent: undefined keeps current)
  // - returning to active|trialing clears any grace
  const nextStatus = update.status ?? current.status;
  const effectiveGrace =
    update.graceUntil !== undefined
      ? update.graceUntil
      : nextStatus === "active" || nextStatus === "trialing"
        ? undefined
        : current.graceUntil;

  return {
    plan: update.plan ?? current.plan,
    status: nextStatus,
    source: update.source ?? current.source,
    updatedAt: update.updatedAt ?? new Date().toISOString(),
    ...((update.stripeCustomerId ?? current.stripeCustomerId)
      ? {
          stripeCustomerId: update.stripeCustomerId ?? current.stripeCustomerId,
        }
      : {}),
    ...((update.stripeSubscriptionId ?? current.stripeSubscriptionId)
      ? {
          stripeSubscriptionId:
            update.stripeSubscriptionId ?? current.stripeSubscriptionId,
        }
      : {}),
    ...((update.checkoutSessionId ?? current.checkoutSessionId)
      ? {
          checkoutSessionId:
            update.checkoutSessionId ?? current.checkoutSessionId,
        }
      : {}),
    ...(effectiveGrace ? { graceUntil: effectiveGrace } : {}),
    ...((update.trialStartedAt ?? current.trialStartedAt)
      ? { trialStartedAt: update.trialStartedAt ?? current.trialStartedAt }
      : {}),
    ...((update.trialExpiresAt ?? current.trialExpiresAt)
      ? { trialExpiresAt: update.trialExpiresAt ?? current.trialExpiresAt }
      : {}),
  };
}

/** True only when status is past_due and the grace window is still open. */
export function billingHasGraceRemaining(
  billing: ApiKeyBillingMetadata,
  now: Date = new Date(),
): boolean {
  if (billing.status !== "past_due") return false;
  if (!billing.graceUntil) return false;
  const ms = Date.parse(billing.graceUntil);
  if (Number.isNaN(ms)) return false;
  return ms > now.getTime();
}

/**
 * Whether billing status alone allows publishing. `past_due` additionally
 * publishes while its grace window is open. `canceled` publishes at Free
 * limits (see `entitlementsForBilling`); `unpaid` and expired `past_due` keep
 * blocking because their subscription is still live and needs payment.
 */
export function isBillingStatusPublishable(
  status: ApiKeyBillingStatus,
): boolean {
  return status === "active" || status === "trialing" || status === "canceled";
}

/**
 * True when stored billing shows the owner already had a reverse trial or a
 * completed paid Checkout (fulfillment removes trial fields). Accepts raw
 * stored JSON so both stores apply the same rule.
 */
export function billingShowsTrialUse(
  billing: Record<string, unknown> | ApiKeyBillingMetadata | null | undefined,
): boolean {
  const value = billing as Record<string, unknown> | null | undefined;
  return (
    typeof value?.trialStartedAt === "string" ||
    typeof value?.checkoutSessionId === "string"
  );
}

function billingStatusLabel(status: ApiKeyBillingStatus): string {
  if (status === "past_due") return "past due";
  return status;
}

function planLabel(plan: ApiKeyPlanId): string {
  return plan.charAt(0).toUpperCase() + plan.slice(1);
}

function isPlan(value: unknown): value is ApiKeyPlanId {
  return (
    value === "free" ||
    value === "starter" ||
    value === "builder" ||
    value === "pro" ||
    value === "scale"
  );
}

function isBillingStatus(
  value: unknown,
): value is ApiKeyBillingMetadata["status"] {
  return (
    value === "active" ||
    value === "trialing" ||
    value === "past_due" ||
    value === "unpaid" ||
    value === "canceled"
  );
}

function isBillingSource(
  value: unknown,
): value is ApiKeyBillingMetadata["source"] {
  return (
    value === "dashboard" ||
    value === "stripe" ||
    value === "internal" ||
    value === "legacy"
  );
}

function hashApiKey(key: string): string {
  return createHash("sha256").update(key).digest("hex");
}

function hashesMatch(leftHash: string, rightHash: string): boolean {
  const left = Buffer.from(leftHash, "hex");
  const right = Buffer.from(rightHash, "hex");
  return left.length === right.length && timingSafeEqual(left, right);
}

function parseStoredApiKey(value: unknown): StoredApiKey {
  if (!isRecord(value)) {
    throw new Error("API key store record is invalid.");
  }

  const {
    id,
    name,
    keyHash,
    keyFingerprint,
    keyCiphertext,
    keyPrefix,
    createdAt,
    revokedAt,
    userId,
    acquisitionAttribution: rawAcquisitionAttribution,
    acquisitionAttributionRecordedAt,
    billing,
    usage,
  } = value;
  if (
    typeof id !== "string" ||
    typeof name !== "string" ||
    typeof keyHash !== "string" ||
    (keyFingerprint !== undefined && typeof keyFingerprint !== "string") ||
    (keyCiphertext !== undefined && typeof keyCiphertext !== "string") ||
    typeof keyPrefix !== "string" ||
    typeof createdAt !== "string" ||
    (revokedAt !== undefined && typeof revokedAt !== "string") ||
    (userId !== undefined && typeof userId !== "string") ||
    (acquisitionAttributionRecordedAt !== undefined &&
      typeof acquisitionAttributionRecordedAt !== "string") ||
    (billing !== undefined && !isRecord(billing)) ||
    (usage !== undefined && !isRecord(usage))
  ) {
    throw new Error("API key store record is invalid.");
  }
  const acquisitionAttribution = normalizeAttribution(
    rawAcquisitionAttribution,
  );
  const hasAcquisitionAttribution =
    Object.keys(acquisitionAttribution).length > 0 &&
    typeof acquisitionAttributionRecordedAt === "string";

  return {
    id,
    name,
    keyHash,
    ...(keyFingerprint ? { keyFingerprint } : {}),
    ...(keyCiphertext ? { keyCiphertext } : {}),
    keyPrefix,
    createdAt,
    ...(revokedAt ? { revokedAt } : {}),
    ...(userId ? { userId } : {}),
    ...(hasAcquisitionAttribution
      ? {
          acquisitionAttribution,
          acquisitionAttributionRecordedAt,
        }
      : {}),
    ...(billing ? { billing: normalizeBillingObject(billing, createdAt) } : {}),
    ...(usage ? { usage: normalizeUsageObject(usage, createdAt) } : {}),
  };
}

function normalizeBillingObject(
  value: Record<string, unknown>,
  createdAt: string,
): ApiKeyBillingMetadata {
  return {
    plan: isPlan(value.plan) ? value.plan : "free",
    status: isBillingStatus(value.status) ? value.status : "active",
    source: isBillingSource(value.source) ? value.source : "legacy",
    updatedAt:
      typeof value.updatedAt === "string" ? value.updatedAt : createdAt,
    ...(typeof value.stripeCustomerId === "string"
      ? { stripeCustomerId: value.stripeCustomerId }
      : {}),
    ...(typeof value.stripeSubscriptionId === "string"
      ? { stripeSubscriptionId: value.stripeSubscriptionId }
      : {}),
    ...(typeof value.checkoutSessionId === "string"
      ? { checkoutSessionId: value.checkoutSessionId }
      : {}),
    ...(typeof value.graceUntil === "string"
      ? { graceUntil: value.graceUntil }
      : {}),
    ...(typeof value.trialStartedAt === "string"
      ? { trialStartedAt: value.trialStartedAt }
      : {}),
    ...(typeof value.trialExpiresAt === "string"
      ? { trialExpiresAt: value.trialExpiresAt }
      : {}),
  };
}

function normalizeUsageObject(
  value: Record<string, unknown>,
  createdAt: string,
): ApiKeyUsageMetadata {
  return {
    periodStart:
      typeof value.periodStart === "string"
        ? value.periodStart
        : currentPeriodStart(),
    publishAttempts:
      typeof value.publishAttempts === "number"
        ? Math.max(0, Math.trunc(value.publishAttempts))
        : 0,
    platformTypes: Array.isArray(value.platformTypes)
      ? value.platformTypes.filter((platform) => typeof platform === "string")
      : [],
    ...(typeof value.trialPublishAttempts === "number"
      ? {
          trialPublishAttempts: Math.max(
            0,
            Math.trunc(value.trialPublishAttempts),
          ),
        }
      : {}),
    updatedAt:
      typeof value.updatedAt === "string" ? value.updatedAt : createdAt,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}
