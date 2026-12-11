import { createHash } from "node:crypto";

/**
 * Durable ledger for lifecycle email (the day-5 trial reminder today).
 *
 * Two facts must survive restarts and be shared by every instance:
 *
 * - A send claim per (kind, API key). The claim is taken BEFORE the provider
 *   call and is never released, so a key gets at most one email of a kind even
 *   when two workers race or a process dies mid-send.
 * - An opt-out per signed-in user, written by the unsubscribe link.
 * - A comp-recipient marker per canonical address, written when an operator
 *   provisions a complimentary key, so upgrade reminders skip that person.
 *
 * Production keeps both in `public.analytics_events`, which already records
 * product email events. Each row uses a deterministic UUID primary key derived
 * from its subject, so the database primary key is the idempotency guard and no
 * new table or migration is needed. Claim and outcome rows are append-only.
 */

export type LifecycleEmailKind = "trial_ending_day5";

export type LifecycleEmailClaim = {
  kind: LifecycleEmailKind;
  apiKeyId: string;
  userId: string;
  userEmail: string;
  /** Tracking ref carried by the email's upgrade link. */
  ref: string;
  /** Short variant label, e.g. which offer the copy stated. */
  variant?: string;
};

export type LifecycleEmailOutcome =
  | { kind: LifecycleEmailKind; apiKeyId: string; status: "sent"; providerMessageId: string }
  | { kind: LifecycleEmailKind; apiKeyId: string; status: "failed"; reason: string };

export type LifecycleOptOut = {
  userId: string;
  /** Key whose email carried the link. Kept only as a property. */
  apiKeyId?: string;
  source: "link" | "one_click";
};

/** Marks someone Social Fanout gave a complimentary key to. */
export type LifecycleCompRecipient = {
  /** The address the comp key was provisioned for. Only its hash is stored. */
  email: string;
  /** The comp key. Kept only as a property. */
  apiKeyId?: string;
};

export type LifecycleEmailStore = {
  /** True if a send was ever claimed for this key and kind. Read-only. */
  hasClaim(kind: LifecycleEmailKind, apiKeyId: string): Promise<boolean>;
  /**
   * Atomically claims the single send for (kind, apiKeyId). Resolves true for
   * exactly one caller across all instances; every later call resolves false.
   */
  claim(input: LifecycleEmailClaim): Promise<boolean>;
  /** Records the provider result for a claimed send. Idempotent. */
  recordOutcome(outcome: LifecycleEmailOutcome): Promise<void>;
  isOptedOut(userId: string): Promise<boolean>;
  /** Idempotent: a repeated opt-out for the same user is a no-op. */
  optOut(input: LifecycleOptOut): Promise<void>;
  /**
   * Records that this address received a complimentary key, so upgrade
   * reminders skip it even before an operator binds the key to an account.
   * Idempotent. The row id is derived from the canonical address; the address
   * itself is not stored.
   */
  markCompRecipient(input: LifecycleCompRecipient): Promise<void>;
  isCompRecipient(email: string): Promise<boolean>;
};

export const LIFECYCLE_EMAIL_CLAIM_EVENT = "lifecycle_email_claimed";
export const LIFECYCLE_EMAIL_SENT_EVENT = "lifecycle_email_sent";
export const LIFECYCLE_EMAIL_FAILED_EVENT = "lifecycle_email_failed";
export const LIFECYCLE_EMAIL_OPT_OUT_EVENT = "lifecycle_email_opt_out";
export const LIFECYCLE_EMAIL_COMP_RECIPIENT_EVENT =
  "lifecycle_email_comp_recipient";

const GMAIL_DOMAINS = new Set(["gmail.com", "googlemail.com"]);

/**
 * Canonical form of an address for matching only (never for sending):
 * lowercased, with any "+tag" removed from the local part, and for Gmail the
 * dots removed and googlemail.com folded into gmail.com. Two addresses that
 * deliver to the same mailbox at those providers compare equal. Over-matching
 * an unrelated provider's "+" address only ever excludes more people.
 */
export function canonicalEmail(email: string): string {
  const normalized = email.trim().toLowerCase();
  const at = normalized.lastIndexOf("@");
  if (at <= 0 || at === normalized.length - 1) return normalized;
  let local = normalized.slice(0, at);
  let domain = normalized.slice(at + 1);
  const plus = local.indexOf("+");
  if (plus > 0) local = local.slice(0, plus);
  if (GMAIL_DOMAINS.has(domain)) {
    local = local.replaceAll(".", "");
    domain = "gmail.com";
  }
  return `${local}@${domain}`;
}

// Fixed RFC 4122 namespace for Social Fanout lifecycle email row ids.
const LIFECYCLE_NAMESPACE = "5b0f2f0e-6a4c-4d59-9a8e-0c7f3e1b2d61";

/** RFC 4122 version-5 UUID (SHA-1, namespace + name). */
export function uuidV5(name: string, namespace = LIFECYCLE_NAMESPACE): string {
  const ns = Buffer.from(namespace.replaceAll("-", ""), "hex");
  const hash = createHash("sha1")
    .update(ns)
    .update(name, "utf8")
    .digest()
    .subarray(0, 16);
  hash[6] = (hash[6] & 0x0f) | 0x50;
  hash[8] = (hash[8] & 0x3f) | 0x80;
  const hex = hash.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function lifecycleClaimRowId(
  kind: LifecycleEmailKind,
  apiKeyId: string,
): string {
  return uuidV5(`claim:${kind}:${apiKeyId}`);
}

export function lifecycleOutcomeRowId(
  kind: LifecycleEmailKind,
  apiKeyId: string,
): string {
  return uuidV5(`outcome:${kind}:${apiKeyId}`);
}

export function lifecycleOptOutRowId(userId: string): string {
  return uuidV5(`opt-out:${userId}`);
}

export function lifecycleCompRecipientRowId(email: string): string {
  return uuidV5(`comp:${canonicalEmail(email)}`);
}

export function createMemoryLifecycleEmailStore(): LifecycleEmailStore & {
  outcomes(): LifecycleEmailOutcome[];
  claims(): LifecycleEmailClaim[];
} {
  const claims = new Map<string, LifecycleEmailClaim>();
  const outcomes = new Map<string, LifecycleEmailOutcome>();
  const optOuts = new Map<string, LifecycleOptOut>();
  const compRecipients = new Set<string>();
  return {
    async hasClaim(kind, apiKeyId) {
      return claims.has(lifecycleClaimRowId(kind, apiKeyId));
    },
    async claim(input) {
      const id = lifecycleClaimRowId(input.kind, input.apiKeyId);
      if (claims.has(id)) return false;
      claims.set(id, { ...input });
      return true;
    },
    async recordOutcome(outcome) {
      const id = lifecycleOutcomeRowId(outcome.kind, outcome.apiKeyId);
      if (!outcomes.has(id)) outcomes.set(id, { ...outcome });
    },
    async isOptedOut(userId) {
      return optOuts.has(lifecycleOptOutRowId(userId));
    },
    async optOut(input) {
      const id = lifecycleOptOutRowId(input.userId);
      if (!optOuts.has(id)) optOuts.set(id, { ...input });
    },
    async markCompRecipient(input) {
      compRecipients.add(lifecycleCompRecipientRowId(input.email));
    },
    async isCompRecipient(email) {
      return compRecipients.has(lifecycleCompRecipientRowId(email));
    },
    outcomes() {
      return [...outcomes.values()];
    },
    claims() {
      return [...claims.values()];
    },
  };
}

export type SupabaseLifecycleEmailStoreOptions = {
  url: string;
  serviceRoleKey: string;
  fetchImpl?: typeof fetch;
};

type AnalyticsRow = {
  id: string;
  event_type: string;
  api_key_id?: string | null;
  user_email?: string | null;
  properties: Record<string, unknown>;
};

export function createSupabaseLifecycleEmailStore(
  options: SupabaseLifecycleEmailStoreOptions,
): LifecycleEmailStore {
  const baseUrl = `${options.url.replace(/\/$/, "")}/rest/v1/analytics_events`;
  const fetchImpl = options.fetchImpl ?? fetch;
  const headers = {
    apikey: options.serviceRoleKey,
    Authorization: `Bearer ${options.serviceRoleKey}`,
    "Content-Type": "application/json",
  };

  async function rowExists(id: string): Promise<boolean> {
    const response = await fetchImpl(
      `${baseUrl}?select=id&id=eq.${encodeURIComponent(id)}&limit=1`,
      { method: "GET", headers },
    );
    if (!response.ok) {
      throw new Error(
        `Lifecycle email ledger read failed: ${response.status}`,
      );
    }
    const rows = (await response.json()) as unknown;
    return Array.isArray(rows) && rows.length > 0;
  }

  /**
   * Inserts one row with a deterministic primary key. Returns false when the
   * row already exists (PostgREST 409 / SQLSTATE 23505), true when inserted.
   */
  async function insertOnce(row: AnalyticsRow): Promise<boolean> {
    const response = await fetchImpl(baseUrl, {
      method: "POST",
      headers: { ...headers, Prefer: "return=minimal" },
      body: JSON.stringify([row]),
    });
    if (response.ok) return true;
    const text = await response.text().catch(() => "");
    if (response.status === 409 || text.includes("23505")) return false;
    throw new Error(
      `Lifecycle email ledger write failed: ${response.status}`,
    );
  }

  return {
    async hasClaim(kind, apiKeyId) {
      return rowExists(lifecycleClaimRowId(kind, apiKeyId));
    },
    async claim(input) {
      return insertOnce({
        id: lifecycleClaimRowId(input.kind, input.apiKeyId),
        event_type: LIFECYCLE_EMAIL_CLAIM_EVENT,
        api_key_id: input.apiKeyId,
        user_email: input.userEmail,
        properties: {
          kind: input.kind,
          ref: input.ref,
          ...(input.variant ? { variant: input.variant } : {}),
        },
      });
    },
    async recordOutcome(outcome) {
      await insertOnce({
        id: lifecycleOutcomeRowId(outcome.kind, outcome.apiKeyId),
        event_type:
          outcome.status === "sent"
            ? LIFECYCLE_EMAIL_SENT_EVENT
            : LIFECYCLE_EMAIL_FAILED_EVENT,
        api_key_id: outcome.apiKeyId,
        properties:
          outcome.status === "sent"
            ? { kind: outcome.kind, providerMessageId: outcome.providerMessageId }
            : { kind: outcome.kind, reason: outcome.reason.slice(0, 300) },
      });
    },
    async isOptedOut(userId) {
      return rowExists(lifecycleOptOutRowId(userId));
    },
    async optOut(input) {
      // The key id is a property, not the FK column, so an opt-out can never
      // fail on a key row that no longer exists.
      await insertOnce({
        id: lifecycleOptOutRowId(input.userId),
        event_type: LIFECYCLE_EMAIL_OPT_OUT_EVENT,
        properties: {
          userId: input.userId,
          source: input.source,
          ...(input.apiKeyId ? { apiKeyId: input.apiKeyId } : {}),
        },
      });
    },
    async markCompRecipient(input) {
      // No user_email: the deterministic id is enough to match later.
      await insertOnce({
        id: lifecycleCompRecipientRowId(input.email),
        event_type: LIFECYCLE_EMAIL_COMP_RECIPIENT_EVENT,
        properties: {
          source: "internal_provision",
          ...(input.apiKeyId ? { apiKeyId: input.apiKeyId } : {}),
        },
      });
    },
    async isCompRecipient(email) {
      return rowExists(lifecycleCompRecipientRowId(email));
    },
  };
}
