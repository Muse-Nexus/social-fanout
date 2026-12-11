import { validLinkedInReviewBinding, type LinkedInReviewBinding } from './linkedin-review-scope.js';
import { createHash, randomBytes } from "node:crypto";

/** Private start context. None of these fields travel in public OAuth state. */
export type OAuthTransaction = {
  linkedInReview?: LinkedInReviewBinding;
  apiKeyFingerprint: string;
  apiKeyRecordId: string;
  ownerUserId: string;
  authorizationUrl: string;
  provider: string;
  nonce: string;
  issuedAt: string;
  returnTo?: string;
  useCase?: string;
  /**
   * Presence marks a bearer-capability handoff for one exact Instagram
   * username. The value is canonical (lowercase, without @) and remains in
   * server-side transaction storage only.
   */
  expectedAccountHandle?: string;
  handoffMode?: "delegated_instagram";
  replaceConnectionId?: string;
  pkceCodeVerifier?: string;
  musaTenantId?: string;
  musaActorId?: string;
  musaAttemptToken?: string;
};

export type OAuthTransactionStore = {
  create(transaction: OAuthTransaction): Promise<string>;
  getForOwner(state: string, ownerUserId: string): Promise<OAuthTransaction | undefined>;
  getForDelegate(state: string): Promise<OAuthTransaction | undefined>;
  bind(state: string, ownerUserId: string, browserHash: string): Promise<OAuthTransaction | undefined>;
  bindDelegate(state: string, browserHash: string): Promise<OAuthTransaction | undefined>;
  consume(state: string, expectedProvider?: string, browserHash?: string): Promise<OAuthTransaction | undefined>;
  markMusa?(state: string, context: { ownerId: string; keyId: string; tenantId: string; actorId: string; attemptToken: string }): Promise<boolean>;
  bindMusa?(state: string, browserHash: string): Promise<OAuthTransaction | undefined>;
  checkReadiness(): Promise<void>;
};

export const isOpaqueOAuthState = (state: unknown): state is string =>
  typeof state === "string" && /^sfoauth_[A-Za-z0-9_-]{43}$/.test(state);
export const oauthStateHash = (state: string) => createHash("sha256").update(state).digest("hex");
const newState = () => `sfoauth_${randomBytes(32).toString("base64url")}`;
const TTL_MS = 10 * 60 * 1000;

function isDelegatedInstagramTransaction(transaction: OAuthTransaction): boolean {
  return transaction.handoffMode === "delegated_instagram"
    && transaction.provider === "instagram"
    && transaction.useCase === "publishing"
    && typeof transaction.expectedAccountHandle === "string"
    && /^[a-z0-9._]{1,30}$/.test(transaction.expectedAccountHandle);
}

/** Development/tests only. One store must be shared by start and callback routers. */
export function createMemoryOAuthTransactionStore(options: {
  now?: () => Date;
  isOwnerActive?: (transaction: OAuthTransaction) => Promise<boolean>;
} = {}): OAuthTransactionStore {
  const now = options.now ?? (() => new Date());
  const rows = new Map<string, { expires: number; transaction?: OAuthTransaction; browserHash?: string }>();
  return {
    async create(transaction) {
      const time = now().getTime();
      for (const [key, row] of rows) if (row.expires <= time) rows.delete(key);
      const state = newState();
      rows.set(oauthStateHash(state), { expires: time + TTL_MS, transaction: { ...transaction } });
      return state;
    },
    async getForOwner(state, ownerUserId) {
      if (!isOpaqueOAuthState(state)) return undefined;
      const row = rows.get(oauthStateHash(state));
      if (!row?.transaction || row.browserHash || row.expires <= now().getTime() || row.transaction.ownerUserId !== ownerUserId) return undefined;
      if (options.isOwnerActive && !await options.isOwnerActive(row.transaction)) return undefined;
      return { ...row.transaction };
    },
    async getForDelegate(state) {
      if (!isOpaqueOAuthState(state)) return undefined;
      const row = rows.get(oauthStateHash(state));
      if (!row?.transaction || row.browserHash || row.expires <= now().getTime() || !isDelegatedInstagramTransaction(row.transaction)) return undefined;
      if (options.isOwnerActive && !await options.isOwnerActive(row.transaction)) return undefined;
      return { ...row.transaction };
    },
    async bind(state, ownerUserId, browserHash) {
      if (!isOpaqueOAuthState(state) || !/^[a-f0-9]{64}$/.test(browserHash)) return undefined;
      const row = rows.get(oauthStateHash(state));
      if (!row?.transaction || row.browserHash || row.expires <= now().getTime() || row.transaction.ownerUserId !== ownerUserId) return undefined;
      // Reserve synchronously before the ownership await; a failed bind remains fail-closed.
      row.browserHash = browserHash;
      if (options.isOwnerActive && !await options.isOwnerActive(row.transaction)) return undefined;
      return { ...row.transaction };
    },
    async bindDelegate(state, browserHash) {
      if (!isOpaqueOAuthState(state) || !/^[a-f0-9]{64}$/.test(browserHash)) return undefined;
      const row = rows.get(oauthStateHash(state));
      if (!row?.transaction || row.browserHash || row.expires <= now().getTime() || !isDelegatedInstagramTransaction(row.transaction)) return undefined;
      // Reserve synchronously before the ownership await; a failed bind remains fail-closed.
      row.browserHash = browserHash;
      if (options.isOwnerActive && !await options.isOwnerActive(row.transaction)) return undefined;
      return { ...row.transaction };
    },
    async consume(state, expectedProvider, browserHash) {
      if (!isOpaqueOAuthState(state)) return undefined;
      const row = rows.get(oauthStateHash(state));
      if (!row?.transaction || !browserHash || row.browserHash !== browserHash || (expectedProvider && row.transaction.provider !== expectedProvider)) return undefined;
      if (row.expires <= now().getTime()) { rows.delete(oauthStateHash(state)); return undefined; }
      const transaction = row.transaction;
      // Fence before any await: concurrent callbacks can never both authorize exchange.
      row.transaction = undefined;
      if (options.isOwnerActive && !await options.isOwnerActive(transaction)) return undefined;
      return { ...transaction };
    },
    async markMusa(state, context) {
      const row = rows.get(oauthStateHash(state));
      const t = row?.transaction;
      if (!row || !t || row.browserHash || row.expires <= now().getTime() || t.musaTenantId || t.handoffMode || t.ownerUserId !== context.ownerId || t.apiKeyRecordId !== context.keyId || t.returnTo !== "/integrations/musa/return") return false;
      Object.assign(t, { musaTenantId: context.tenantId, musaActorId: context.actorId, musaAttemptToken: context.attemptToken });
      return true;
    },
    async bindMusa(state, browserHash) {
      const row = rows.get(oauthStateHash(state));
      const t = row?.transaction;
      if (!t?.musaTenantId || !t.musaActorId || !t.musaAttemptToken) return undefined;
      return this.bind(state,t.ownerUserId,browserHash);
    },
    async checkReadiness() {},
  };
}

export function createSupabaseOAuthTransactionStore(options: {
  url: string;
  serviceRoleKey: string;
  fetchImpl?: typeof fetch;
}): OAuthTransactionStore {
  const fetchImpl = options.fetchImpl ?? fetch;
  async function rpc(name: string, body: Record<string, unknown>): Promise<unknown> {
    try {
      const response = await fetchImpl(`${options.url.replace(/\/$/, "")}/rest/v1/rpc/${name}`, {
        method: "POST",
        headers: { apikey: options.serviceRoleKey, Authorization: `Bearer ${options.serviceRoleKey}`, "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      // Never surface database error bodies, transport errors, or private payloads.
      if (!response.ok) throw new Error("Storage request failed");
      return await response.json();
    } catch {
      throw new Error("OAuth transaction storage is unavailable. Start connecting again.");
    }
  }
  return {
    async create(transaction) {
      const state = newState();
      if (transaction.linkedInReview !== undefined && !isTransaction(transaction)) {
        throw new Error("LinkedIn review transaction is invalid.");
      }
      const name = transaction.linkedInReview !== undefined
        ? "create_linkedin_review_oauth_transaction" : "create_provider_oauth_transaction";
      const created = await rpc(name, { p_state_hash: oauthStateHash(state), p_payload: transaction });
      if (created !== true) throw new Error("OAuth transaction could not be stored.");
      return state;
    },
    async getForOwner(state, ownerUserId) {
      if (!isOpaqueOAuthState(state)) return undefined;
      const value = await rpc("get_provider_oauth_transaction_for_owner", { p_state_hash: oauthStateHash(state), p_owner_user_id: ownerUserId });
      if (value === null) return undefined;
      if (!isTransaction(value)) throw new Error("OAuth transaction response is invalid. Start connecting again.");
      return value;
    },
    async getForDelegate(state) {
      if (!isOpaqueOAuthState(state)) return undefined;
      const value = await rpc("get_provider_oauth_transaction_for_delegate", { p_state_hash: oauthStateHash(state) });
      if (value === null) return undefined;
      if (!isTransaction(value) || !isDelegatedInstagramTransaction(value)) throw new Error("OAuth transaction response is invalid. Start connecting again.");
      return value;
    },
    async bind(state, ownerUserId, browserHash) {
      if (!isOpaqueOAuthState(state)) return undefined;
      const value = await rpc("bind_provider_oauth_transaction", { p_state_hash: oauthStateHash(state), p_owner_user_id: ownerUserId, p_browser_hash: browserHash });
      if (value === null) return undefined;
      if (!isTransaction(value)) throw new Error("OAuth transaction response is invalid. Start connecting again.");
      return value;
    },
    async bindDelegate(state, browserHash) {
      if (!isOpaqueOAuthState(state) || !/^[a-f0-9]{64}$/.test(browserHash)) return undefined;
      const value = await rpc("bind_provider_oauth_transaction_for_delegate", { p_state_hash: oauthStateHash(state), p_browser_hash: browserHash });
      if (value === null) return undefined;
      if (!isTransaction(value) || !isDelegatedInstagramTransaction(value)) throw new Error("OAuth transaction response is invalid. Start connecting again.");
      return value;
    },
    async consume(state, expectedProvider, browserHash) {
      if (!isOpaqueOAuthState(state) || !browserHash || !/^[a-f0-9]{64}$/.test(browserHash)) return undefined;
      const value = await rpc("consume_provider_oauth_transaction", { p_state_hash: oauthStateHash(state), p_expected_provider: expectedProvider ?? null, p_browser_hash: browserHash });
      if (value === null) return undefined;
      if (!isTransaction(value)) throw new Error("OAuth transaction response is invalid. Start connecting again.");
      return value;
    },
    async markMusa(state, c) {
      if (!isOpaqueOAuthState(state)) return false;
      return await rpc("musa_mark_oauth_transaction", { p_state_hash: oauthStateHash(state), p_owner_id:c.ownerId, p_key_id:c.keyId, p_tenant_id:c.tenantId, p_actor_id:c.actorId, p_attempt_token:c.attemptToken }) === true;
    },
    async bindMusa(state,browserHash) {
      if (!isOpaqueOAuthState(state) || !/^[a-f0-9]{64}$/.test(browserHash)) return undefined;
      const value=await rpc("musa_bind_oauth_transaction", {p_state_hash:oauthStateHash(state),p_browser_hash:browserHash});
      if (value===null) return undefined;
      if (!isTransaction(value) || !value.musaTenantId || !value.musaAttemptToken) throw new Error("Invalid Musa transaction");
      return value;
    },
    async checkReadiness() {
      if (await rpc("provider_oauth_transactions_ready", {}) !== true) throw new Error("OAuth transaction schema is unavailable.");
      if (await rpc("provider_oauth_delegation_ready", {}) !== true) throw new Error("Delegated OAuth transaction schema is unavailable.");
    },
  };
}

function isTransaction(value: unknown): value is OAuthTransaction {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  return typeof row.apiKeyFingerprint === "string" && /^[a-f0-9]{64}$/.test(row.apiKeyFingerprint)
    && typeof row.apiKeyRecordId === "string" && typeof row.ownerUserId === "string" && typeof row.authorizationUrl === "string"
    && typeof row.provider === "string" && /^[a-z0-9][a-z0-9_-]*$/i.test(row.provider)
    && typeof row.nonce === "string" && /^[a-f0-9]{32}$/.test(row.nonce)
    && typeof row.issuedAt === "string" && Number.isFinite(Date.parse(row.issuedAt))
    && ["apiKeyRecordId", "returnTo", "useCase", "expectedAccountHandle", "handoffMode", "replaceConnectionId", "pkceCodeVerifier", "musaTenantId", "musaActorId", "musaAttemptToken"].every(key => row[key] === undefined || typeof row[key] === "string")
    && (row.linkedInReview === undefined || (row.provider === 'linkedin-pages' && row.useCase === 'engagement-review' && validLinkedInReviewBinding(row.linkedInReview) && row.linkedInReview.connectionId === row.replaceConnectionId && row.linkedInReview.apiKeyRecordId === row.apiKeyRecordId && row.linkedInReview.ownerUserId === row.ownerUserId))
    && ((row.musaTenantId === undefined && row.musaActorId === undefined && row.musaAttemptToken === undefined)
      || (typeof row.musaTenantId === "string" && /^[a-f0-9-]{36}$/i.test(row.musaTenantId) && typeof row.musaActorId === "string" && /^[a-f0-9-]{36}$/i.test(row.musaActorId) && typeof row.musaAttemptToken === "string" && /^[A-Za-z0-9_-]{43}$/.test(row.musaAttemptToken) && row.returnTo === "/integrations/musa/return" && row.handoffMode === undefined))
    && ((row.expectedAccountHandle === undefined && row.handoffMode === undefined)
      || (row.handoffMode === "delegated_instagram" && row.provider === "instagram" && row.useCase === "publishing" && /^[a-z0-9._]{1,30}$/.test(row.expectedAccountHandle as string)));
}

/** Shared validation for the guarded atomic state-consumption adapter. */
export const isOAuthTransaction = isTransaction;
