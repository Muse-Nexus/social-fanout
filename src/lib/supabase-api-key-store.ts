import type {FacebookLifecycleCoordinator} from './facebook-lifecycle-coordinator.js';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type {
  ApiKeyAuthRecord,
  ApiKeyBillingMetadata,
  ApiKeyBillingReference,
  ApiKeyBillingStatus,
  ApiKeyBillingUpdate,
  ApiKeyCreateMetadata,
  ApiKeyEntitlements,
  ApiKeyListItem,
  ApiKeyPlanId,
  ApiKeyStore,
  ApiKeyUsageMetadata,
  ApiKeyUsageReservationResult,
  CheckoutBindingConflictReason,
  CreatedApiKey,
  StripeCheckoutFulfillmentResult,
  TrialKeyCandidate,
} from "./api-key-store.js";
import {
  CheckoutBindingConflictError,
  fingerprintApiKey,
  assertBillingReferencePreserved,
  billingMatchesStripeReference,
  entitlementsForBilling,
  billingHasGraceRemaining,
  billingShowsTrialUse,
  isBillingStatusPublishable,
  isTrialActive,
  publishingClosedMessage,
  trialAttemptsOf,
  trialEndsInWindow,
  TRIAL_PUBLISH_LIMIT,
} from "./api-key-store.js";
import type { ApiKeyVault } from "./api-key-vault.js";
import { normalizeAttribution } from "./attribution.js";

export type SupabaseApiKeyStoreOptions = {
  publishQuotaGuarded?: boolean;
  url: string;
  serviceRoleKey: string;
  fetchImpl?: typeof fetch;
  facebookLifecycle?: FacebookLifecycleCoordinator;
  /**
   * Enables owner key viewing. Only set it once the `key_ciphertext` column
   * exists (migration 20261020010000); without it the column is never written.
   */
  vault?: ApiKeyVault;
};

/**
 * Exact fulfillment RPC raise messages (SQLSTATE P0001, which PostgREST
 * returns as HTTP 400) for a key already bound to other paid billing:
 * fulfill_social_fanout_checkout_current (20260925010000) raises the first
 * two, and the legacy fulfill_social_fanout_checkout behind
 * fulfill_social_fanout_checkout_with_paid_receipt (20260812020000) the last.
 */
export const CHECKOUT_BINDING_CONFLICT_RAISES: ReadonlyMap<
  string,
  CheckoutBindingConflictReason
> = new Map([
  ["Checkout API key is already bound to different paid billing", "bound_to_other_session"],
  ["Checkout API key is already bound to newer paid billing", "bound_to_newer_billing"],
  ["Checkout API key is already bound to a different paid session", "bound_to_other_session"],
]);

type FulfillmentRpcRow = {
  status: "fulfilled" | "already_fulfilled";
  api_key_id: string;
};

type SupabaseApiKeyRow = {
  id: string;
  user_id: string | null;
  name: string;
  key_hash: string;
  key_fingerprint: string | null;
  /** Absent until migration 20261020010000 is applied. */
  key_ciphertext?: string | null;
  key_prefix: string;
  created_at: string;
  revoked_at: string | null;
  acquisition_attribution: Record<string, string> | null;
  acquisition_attribution_recorded_at: string | null;
  billing: Record<string, unknown> | null;
  usage: Record<string, unknown> | null;
};

export function createSupabaseApiKeyStore(
  options: SupabaseApiKeyStoreOptions,
): ApiKeyStore {
  const client = createRestClient(options);
  const { vault } = options;
  let ownedUsage: {call(action:string,input?:Record<string,unknown>):Promise<unknown>}|undefined;

  return {
    installOwnedUsageAccounting(store){ownedUsage=store;},
    async recordPublishJobSuccess(id,platform,jobId){return this.recordPublishSuccess(id,platform,jobId);},
    async list(userId) {
      const filters = [
        "select=*",
        "revoked_at=is.null",
        userId === undefined
          ? null
          : `user_id=eq.${encodeURIComponent(userId)}`,
        "order=created_at.desc",
      ]
        .filter(Boolean)
        .join("&");
      const rows = await client.request<SupabaseApiKeyRow[]>("api_keys", {
        method: "GET",
        query: filters,
      });
      return rows.map(toListItem);
    },

    async listTrialKeysExpiringBetween(after, atOrBefore) {
      // Trial timestamps are always written by toISOString(), so the JSON text
      // range filter narrows the scan; the parsed check below is authoritative.
      const filters = [
        "select=id,name,user_id,key_fingerprint,billing,acquisition_attribution,created_at,revoked_at",
        "revoked_at=is.null",
        "billing->>plan=eq.free",
        `billing->>trialExpiresAt=gt.${encodeURIComponent(after.toISOString())}`,
        `billing->>trialExpiresAt=lte.${encodeURIComponent(atOrBefore.toISOString())}`,
        "order=created_at.asc",
        "limit=500",
      ].join("&");
      const rows = await client.request<SupabaseApiKeyRow[]>("api_keys", {
        method: "GET",
        query: filters,
      });
      const candidates: TrialKeyCandidate[] = [];
      for (const row of rows) {
        if (row.revoked_at) continue;
        const billing = privateBilling(row);
        if (!trialEndsInWindow(billing, after, atOrBefore)) continue;
        const ref = normalizeAttribution(row.acquisition_attribution).ref;
        candidates.push({
          id: row.id,
          name: row.name,
          billing,
          ...(row.user_id ? { userId: row.user_id } : {}),
          ...(row.key_fingerprint
            ? { keyFingerprint: row.key_fingerprint }
            : {}),
          ...(ref ? { acquisitionRef: ref } : {}),
        });
      }
      return candidates;
    },

    async listFingerprints(userId) {
      const rows = await client.request<
        Pick<SupabaseApiKeyRow, "key_fingerprint">[]
      >("api_keys", {
        method: "GET",
        query: `select=key_fingerprint&revoked_at=is.null&user_id=eq.${encodeURIComponent(userId)}`,
      });
      return rows
        .map((row) => row.key_fingerprint)
        .filter((fp): fp is string => typeof fp === "string" && fp.length > 0);
    },

    async userHasUsedTrial(userId) {
      // Fetch just the billing column for ALL of the user's keys (including
      // revoked — no revoked_at filter) and check for any trial grant or
      // completed paid Checkout (which removes the key's trial fields).
      const rows = await client.request<
        { billing: Record<string, unknown> | null }[]
      >("api_keys", {
        method: "GET",
        query: `select=billing&user_id=eq.${encodeURIComponent(userId)}`,
      });
      return rows.some((row) => billingShowsTrialUse(row.billing));
    },

    async create(
      name,
      userId,
      metadata?: ApiKeyCreateMetadata,
    ): Promise<CreatedApiKey> {
      const trimmed = name.trim();
      const key = `spk_${randomBytes(24).toString("hex")}`;
      const keyPrefix = key.slice(0, 12);
      const id = randomBytes(12).toString("hex");
      const createdAt = new Date().toISOString();
      const billing = billingFromCreateMetadata(metadata, createdAt);
      const usage = emptyUsageForCurrentPeriod(createdAt);
      const acquisitionAttribution = normalizeAttribution(
        metadata?.attribution,
      );
      const hasAcquisitionAttribution =
        Object.keys(acquisitionAttribution).length > 0;

      const rows = await client.request<SupabaseApiKeyRow[]>("api_keys", {
        method: "POST",
        query: "select=*",
        body: [
          {
            id,
            user_id: userId ?? null,
            name: trimmed,
            key_hash: hashApiKey(key),
            key_fingerprint: fingerprintApiKey(key),
            ...(vault ? { key_ciphertext: vault.seal(key, id) } : {}),
            key_prefix: keyPrefix,
            created_at: createdAt,
            acquisition_attribution: acquisitionAttribution,
            acquisition_attribution_recorded_at: hasAcquisitionAttribution
              ? createdAt
              : null,
            billing,
            usage,
          },
        ],
        prefer: "return=representation",
      });
      const row = rows[0];
      if (!row) {
        throw new Error("Supabase did not return a created api_key row");
      }
      return {
        id: row.id,
        name: row.name,
        key,
        keyPrefix: row.key_prefix,
        ...(row.key_ciphertext ? { revealReady: true as const } : {}),
        createdAt: row.created_at,
        billing: publicBilling(row),
        usage: currentUsage(row),
        entitlements: entitlementsForRow(row),
        ...(row.user_id ? { userId: row.user_id } : {}),
      };
    },

    async revoke(id, userId) {
      const gate=await options.facebookLifecycle?.revokeKey(id,userId);if(gate?.handled)return gate.changed>0;
      const query =
        `id=eq.${encodeURIComponent(id)}` +
        `&revoked_at=is.null` +
        (userId === undefined
          ? ""
          : `&user_id=eq.${encodeURIComponent(userId)}`) +
        `&select=id`;
      const rows = await client.request<{ id: string }[]>("api_keys", {
        method: "PATCH",
        query,
        body: { revoked_at: new Date().toISOString() },
        prefer: "return=representation",
      });
      return rows.length > 0;
    },

    async revealOwnedKey(userId, id) {
      const rows = await client.request<
        Pick<SupabaseApiKeyRow, "id" | "key_ciphertext">[]
      >("api_keys", {
        method: "GET",
        query:
          `select=id,key_ciphertext&id=eq.${encodeURIComponent(id)}&revoked_at=is.null` +
          (userId === undefined
            ? ""
            : `&user_id=eq.${encodeURIComponent(userId)}`) +
          "&limit=1",
      });
      const row = rows[0];
      if (!row) return { status: "not_found" };
      if (!vault) return { status: "disabled" };
      const key = row.key_ciphertext
        ? vault.open(row.key_ciphertext, row.id)
        : undefined;
      return key ? { status: "revealed", key } : { status: "not_stored" };
    },

    async verify(candidate) {
      return Boolean(await findActiveRowForCandidate(client, candidate));
    },

    async getOwnedRecord(userId, id) {
      const rows = await client.request<SupabaseApiKeyRow[]>("api_keys", {
        method: "GET",
        query: `select=*&id=eq.${encodeURIComponent(id)}&user_id=eq.${encodeURIComponent(userId)}&revoked_at=is.null&limit=1`,
      });
      const row = rows[0];
      return row ? toAuthRecord(row) : undefined;
    },

    async lookup(candidate) {
      const row = await findActiveRowForCandidate(client, candidate);
      if (!row) return undefined;
      if (!row.key_fingerprint) {
        // Backfill: pre-fingerprint keys gain one the first time the
        // plaintext passes through auth, enabling later select-by-id.
        const keyFingerprint = fingerprintApiKey(candidate);
        try {
          await client.request<SupabaseApiKeyRow[]>("api_keys", {
            method: "PATCH",
            query: `id=eq.${encodeURIComponent(row.id)}`,
            body: { key_fingerprint: keyFingerprint },
          });
          row.key_fingerprint = keyFingerprint;
        } catch {
          /* best-effort; selection just stays unavailable until next use */
        }
      }
      if (vault && !row.key_ciphertext) {
        // Same first-use backfill for the owner-viewable sealed copy.
        const keyCiphertext = vault.seal(candidate, row.id);
        try {
          await client.request<SupabaseApiKeyRow[]>("api_keys", {
            method: "PATCH",
            query: `id=eq.${encodeURIComponent(row.id)}&key_ciphertext=is.null`,
            body: { key_ciphertext: keyCiphertext },
          });
          row.key_ciphertext = keyCiphertext;
        } catch (error) {
          console.error(
            "[api-keys] sealed copy backfill failed",
            error instanceof Error ? error.message : String(error),
          );
        }
      }
      return toAuthRecord(row);
    },

    async updateBillingForStripeReference(reference, update) {
      if (!hasStripeReference(reference)) return 0;
      const completed = new Set<string>();
      const filters = ["select=*", "revoked_at=is.null"];
      for (const key of ["stripeSubscriptionId", "stripeCustomerId", "checkoutSessionId"] as const) {
        if (reference[key]) filters.push(`billing->>${key}=eq.${encodeURIComponent(reference[key])}`);
      }
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const rows = await client.request<SupabaseApiKeyRow[]>("api_keys", {
          method: "GET", query: filters.join("&"),
        });
        const matchingRows = rows.filter((row) => !row.revoked_at && !completed.has(row.id) && matchesStripeReference(row, reference));
        if (!matchingRows.length) return completed.size;
        // Read Stripe AFTER the database snapshot. A concurrent billing write
        // makes the compare-and-swap fail, and the next attempt rereads Stripe.
        const resolved = typeof update === "function" ? await update() : update;
        assertBillingReferencePreserved(reference, resolved);
        const updatedAt = resolved.updatedAt ?? new Date().toISOString();
        const writes = await Promise.all(matchingRows.map(async (row) => {
          const previousBilling = row.billing === null ? "is.null" : `eq.${encodeURIComponent(JSON.stringify(row.billing))}`;
          const owner = row.user_id === null ? "is.null" : `eq.${encodeURIComponent(row.user_id)}`;
          const nextBilling={...mergeBillingUpdate(privateBilling(row),{...resolved,updatedAt,source:resolved.source??"stripe"}),stripeReconciliationVersion:randomUUID()};
          const gate=await options.facebookLifecycle?.compareBilling({id:row.id,ownerId:row.user_id,previousBilling:row.billing,billing:nextBilling});
          if(gate?.handled){if(gate.changed>0)completed.add(row.id);return gate.changed>0;}
          const changed = await client.request<SupabaseApiKeyRow[]>("api_keys", {
            method: "PATCH",
            query: `id=eq.${encodeURIComponent(row.id)}&revoked_at=is.null&user_id=${owner}&billing=${previousBilling}`,
            prefer: "return=representation",
            body: { billing: nextBilling },
          });
          if (changed.some((current) => current.id === row.id)) completed.add(row.id);
          return changed.length > 0;
        }));
        if (writes.every(Boolean)) return completed.size;
      }
      // A non-2xx webhook remains retryable; never silently discard a race.
      throw new Error("Stripe billing reconciliation conflicted; retry the webhook.");
    },

    async fulfillStripeCheckout(fulfillment): Promise<StripeCheckoutFulfillmentResult> {
      let rows: FulfillmentRpcRow[];
      try {
        if(options.facebookLifecycle){
          if(!options.facebookLifecycle.fulfillCheckout)throw new Error("facebook_lifecycle_fulfillment_required");
          rows=await options.facebookLifecycle.fulfillCheckout(fulfillment);
        }else rows = await client.request<FulfillmentRpcRow[]>(fulfillment.currentBilling ? "rpc/fulfill_social_fanout_checkout_current" : "rpc/fulfill_social_fanout_checkout_with_paid_receipt", {
          method: "POST",
          body: {
            p_api_key_id: fulfillment.apiKeyId,
            p_user_id: fulfillment.userId,
            p_checkout_session_id: fulfillment.checkoutSessionId,
            p_plan: fulfillment.plan,
            p_stripe_customer_id: fulfillment.stripeCustomerId ?? null,
            p_stripe_subscription_id: fulfillment.stripeSubscriptionId ?? null,
            p_updated_at: fulfillment.updatedAt ?? new Date().toISOString(),
            p_stripe_event_id: fulfillment.paidReceipt?.stripeEventId ?? null,
            p_paid_at: fulfillment.paidReceipt?.paidAt ?? null,
            ...(fulfillment.currentBilling ? {
              p_current_status: fulfillment.currentBilling.status,
              p_current_plan: fulfillment.currentBilling.plan ?? null,
              p_grace_until: fulfillment.currentBilling.graceUntil ?? null,
            } : {}),
          },
        });
      } catch (error) {
        // Only the exact "already bound" refusals become typed; the RPC
        // rolled back, so billing and receipts are unchanged either way.
        throw checkoutBindingConflictFromRpcError(error) ?? error;
      }
      const result = rows[0];
      if (!result || result.api_key_id !== fulfillment.apiKeyId) {
        throw new Error("Stripe checkout fulfillment returned no API key.");
      }
      // The combined RPC permits one narrow paid-receipt repair when the exact
      // owner/session/plan key was revoked after fulfillment. Read that record
      // back only for the signed paid-receipt path; browser provisioning keeps
      // the non-revoked filter.
      const revokedFilter = fulfillment.paidReceipt
        ? ""
        : "&revoked_at=is.null";
      const ownedRows = await client.request<SupabaseApiKeyRow[]>("api_keys", {
        method: "GET",
        query: `select=*&id=eq.${encodeURIComponent(fulfillment.apiKeyId)}&user_id=eq.${encodeURIComponent(fulfillment.userId)}${revokedFilter}&limit=1`,
      });
      const row = ownedRows[0];
      if (!row) {
        throw new Error("Fulfilled Stripe checkout API key could not be read.");
      }
      return { status: result.status, record: toAuthRecord(row) };
    },

    async checkPublishAttempt(id, platform) {
      const row = await fetchActiveRow(client, id);
      return evaluatePublishAttempt(row, platform);
    },

    async recordPublishSuccess(id, platform, jobId) {
      if (options.publishQuotaGuarded) throw new Error("quota_operation_required");
      const row = await fetchActiveRow(client, id);
      if (!row) {
        return {
          ok: false,
          status: 401,
          code: "api_key_not_found",
          message: "A valid API key is required.",
        } satisfies ApiKeyUsageReservationResult;
      }

      if(ownedUsage){
        if(!jobId)throw Error('ordinary_usage_job_receipt_required');
        const result=await ownedUsage.call('ordinary_accounted',{keyId:id,platform,jobId});
        if(!result||typeof result!=='object'||!('accounted' in result)||result.accounted!==true)throw Error('ordinary_usage_receipt_unavailable');
        const current=await fetchActiveRow(client,id);if(!current)throw Error('ordinary_usage_owner_unavailable');
        return {ok:true,usage:currentUsage(current),entitlements:entitlementsForRow(current)} satisfies ApiKeyUsageReservationResult;
      }
      const usage = currentUsage(row);
      const entitlements = entitlementsForRow(row);
      const inTrial = isTrialActive(privateBilling(row));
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
      const updated = await client.request<SupabaseApiKeyRow[]>("api_keys", {
        method: "PATCH",
        query: `id=eq.${encodeURIComponent(id)}&select=*`,
        body: { usage: updatedUsage },
        prefer: "return=representation",
      });
      return {
        ok: true,
        usage: currentUsage(updated[0] ?? { ...row, usage: updatedUsage }),
        entitlements,
      } satisfies ApiKeyUsageReservationResult;
    },
  };
}

async function fetchActiveRow(
  client: RestClient,
  id: string,
): Promise<SupabaseApiKeyRow | undefined> {
  const rows = await client.request<SupabaseApiKeyRow[]>("api_keys", {
    method: "GET",
    query: `select=*&id=eq.${encodeURIComponent(id)}&revoked_at=is.null&limit=1`,
  });
  return rows[0];
}

function evaluatePublishAttempt(
  row: SupabaseApiKeyRow | undefined,
  platform: string,
): ApiKeyUsageReservationResult {
  if (!row) {
    return {
      ok: false,
      status: 401,
      code: "api_key_not_found",
      message: "A valid API key is required.",
    };
  }

  const usage = currentUsage(row);
  const entitlements = entitlementsForRow(row);
  const billing = privateBilling(row);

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

function toListItem(row: SupabaseApiKeyRow): ApiKeyListItem {
  return {
    id: row.id,
    name: row.name,
    key: `${row.key_prefix}************************`,
    keyPrefix: row.key_prefix,
    selectionReady: Boolean(row.key_fingerprint),
    ...(row.key_ciphertext ? { revealReady: true as const } : {}),
    createdAt: row.created_at,
    billing: publicBilling(row),
    usage: currentUsage(row),
    entitlements: entitlementsForRow(row),
    ...(row.user_id ? { userId: row.user_id } : {}),
  };
}

function toAuthRecord(row: SupabaseApiKeyRow): ApiKeyAuthRecord {
  return {
    id: row.id,
    name: row.name,
    keyPrefix: row.key_prefix,
    ...(row.key_fingerprint ? { keyFingerprint: row.key_fingerprint } : {}),
    createdAt: row.created_at,
    billing: privateBilling(row),
    usage: currentUsage(row),
    entitlements: entitlementsForRow(row),
    ...(row.user_id ? { userId: row.user_id } : {}),
  };
}

function hashApiKey(key: string): string {
  return createHash("sha256").update(key).digest("hex");
}

function hashesMatch(left: string, right: string): boolean {
  const a = Buffer.from(left, "hex");
  const b = Buffer.from(right, "hex");
  return a.length === b.length && timingSafeEqual(a, b);
}

function createRestClient(options: SupabaseApiKeyStoreOptions) {
  const baseUrl = options.url.replace(/\/$/, "");
  const fetchImpl = options.fetchImpl ?? fetch;

  async function request<T>(
    table: string,
    requestOptions: {
      method: "GET" | "POST" | "PATCH" | "DELETE";
      query?: string;
      body?: unknown;
      prefer?: string;
    },
  ): Promise<T> {
    const query = requestOptions.query ? `?${requestOptions.query}` : "";
    const response = await fetchImpl(`${baseUrl}/rest/v1/${table}${query}`, {
      method: requestOptions.method,
      headers: {
        apikey: options.serviceRoleKey,
        Authorization: `Bearer ${options.serviceRoleKey}`,
        "Content-Type": "application/json",
        ...(requestOptions.prefer ? { Prefer: requestOptions.prefer } : {}),
      },
      body:
        requestOptions.body === undefined
          ? undefined
          : JSON.stringify(requestOptions.body),
    });

    if (!response.ok) {
      const errorText = await response.text().catch(() => "");
      const detail = errorText ? `: ${errorText}` : "";
      throw new SupabaseRequestError(
        `Supabase ${requestOptions.method} ${table} failed: ${response.status}${detail}`,
        response.status,
        errorText,
      );
    }

    if (response.status === 204) {
      return [] as T;
    }

    return (await response.json()) as T;
  }

  return { request };
}

type RestClient = ReturnType<typeof createRestClient>;

/** A non-2xx PostgREST response. The message format is unchanged. */
class SupabaseRequestError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly body: string,
  ) {
    super(message);
  }
}

/**
 * Types a fulfillment RPC failure only when PostgREST reports one of the exact
 * "already bound" raises. Anything else (other raises, lock or network errors,
 * unparseable bodies) stays untyped so it keeps failing as before.
 */
function checkoutBindingConflictFromRpcError(
  error: unknown,
): CheckoutBindingConflictError | undefined {
  if (!(error instanceof SupabaseRequestError) || error.status !== 400) {
    return undefined;
  }
  let body: unknown;
  try {
    body = JSON.parse(error.body);
  } catch {
    return undefined;
  }
  if (
    typeof body !== "object" ||
    body === null ||
    (body as { code?: unknown }).code !== "P0001"
  ) {
    return undefined;
  }
  const message = (body as { message?: unknown }).message;
  const reason =
    typeof message === "string"
      ? CHECKOUT_BINDING_CONFLICT_RAISES.get(message)
      : undefined;
  return reason
    ? new CheckoutBindingConflictError(reason, error.message, { cause: error })
    : undefined;
}

async function findActiveRowForCandidate(
  client: RestClient,
  candidate: string,
): Promise<SupabaseApiKeyRow | undefined> {
  if (!candidate) return undefined;
  const hash = hashApiKey(candidate);
  const rows = await client.request<SupabaseApiKeyRow[]>("api_keys", {
    method: "GET",
    query: `select=*&revoked_at=is.null&key_hash=eq.${encodeURIComponent(hash)}&limit=1`,
  });
  const row = rows[0];
  if (!row) return undefined;
  return hashesMatch(row.key_hash, hash) ? row : undefined;
}

function billingFromCreateMetadata(
  metadata: ApiKeyCreateMetadata | undefined,
  now: string,
): ApiKeyBillingMetadata | null {
  if (!metadata?.billing) return null;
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

function publicBilling(row: SupabaseApiKeyRow): import("./api-key-store.js").PublicApiKeyBilling {
  const billing = privateBilling(row);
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

function privateBilling(row: SupabaseApiKeyRow): ApiKeyBillingMetadata {
  return normalizeStoredApiKeyBilling(row.billing, row.created_at);
}

/** Shared exact legacy billing normalization; quota must not approximate entitlement defaults. */
export function normalizeStoredApiKeyBilling(value: Record<string, unknown> | null, createdAt: string): ApiKeyBillingMetadata {
  if (value && isPlan(value.plan)) {
    return {
      plan: value.plan,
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
  return {
    // Default to free for rows without an explicit billing block. Plans are
    // assigned by Stripe webhook or by billing payload at create() time —
    // never inferred from human-readable key names.
    plan: "free",
    status: "active",
    source: "legacy",
    updatedAt: createdAt,
  };
}

function currentUsage(row: SupabaseApiKeyRow): ApiKeyUsageMetadata {
  const periodStart = currentPeriodStart();
  const value = row.usage;
  // The trial-window counter carries across the monthly reset below.
  const trialPublishAttempts = trialAttemptsOf(value);
  if (value?.periodStart === periodStart) {
    return {
      periodStart,
      publishAttempts:
        typeof value.publishAttempts === "number"
          ? Math.max(0, Math.trunc(value.publishAttempts))
          : 0,
      platformTypes: Array.isArray(value.platformTypes)
        ? value.platformTypes
            .filter((platform) => typeof platform === "string")
            .sort()
        : [],
      ...(trialPublishAttempts > 0 ? { trialPublishAttempts } : {}),
      updatedAt:
        typeof value.updatedAt === "string" ? value.updatedAt : row.created_at,
    };
  }
  return {
    ...emptyUsageForCurrentPeriod(row.created_at),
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

function entitlementsForRow(row: SupabaseApiKeyRow): ApiKeyEntitlements {
  return entitlementsForBilling(privateBilling(row));
}

function hasStripeReference(reference: ApiKeyBillingReference): boolean {
  return Boolean(
    reference.stripeCustomerId ||
    reference.stripeSubscriptionId ||
    reference.checkoutSessionId,
  );
}

function matchesStripeReference(
  row: SupabaseApiKeyRow,
  reference: ApiKeyBillingReference,
): boolean {
  const billing = privateBilling(row);
  return billingMatchesStripeReference(billing, reference);
}

function mergeBillingUpdate(
  current: ApiKeyBillingMetadata,
  update: ApiKeyBillingUpdate,
): ApiKeyBillingMetadata {
  // Mirror the in-memory store: an explicit graceUntil in the update wins;
  // returning to active/trialing clears any grace; otherwise the current
  // window is preserved (so a recovered key drops its stale grace timestamp).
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
