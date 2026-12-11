import type {FacebookEarlyErasure} from './facebook-early-erasure.js';
import type {FacebookRefreshLifecycle} from './facebook-refresh-lifecycle.js';
import type { LinkedInReviewBinding } from './linkedin-review-scope.js';
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

export type Connection = {
  id: string;
  apiKeyId: string;
  provider: string;
  handle: string;
  status: "active" | "revoked";
  /** Optional human-friendly label, e.g. "Acme Corp - IG". Surface in dashboards. */
  brandLabel?: string;
  /** Optional brand color swatch (hex), e.g. "#c8440a". */
  brandColor?: string;
  /** Optional small open-ended brand context (logo URL, notes). */
  brandMetadata?: Record<string, unknown>;
  /**
   * Opaque credential material. Never returned to API responses — only
   * surfaced to providers via ConnectionsStore.getCredentials().
   */
  credentials: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
};

export type PublicConnection = Omit<Connection, "credentials">;

export type CreateConnectionInput = {
  apiKeyId: string;
  provider: string;
  handle: string;
  credentials: Record<string, unknown>;
  brandLabel?: string;
  brandColor?: string;
  brandMetadata?: Record<string, unknown>;
};

export type UpdateConnectionBrandInput = {
  brandLabel?: string | null;
  brandColor?: string | null;
  brandMetadata?: Record<string, unknown> | null;
};

export type ProviderUserConnectionReference = {
  id: string;
  /** Page / Instagram professional account ids safe to use for data cleanup. */
  platformAccountIds: string[];
};

export type InstagramCommentDeletionScope =
  | { expectedApiKeyId: string; expectedProviderUserId?: never }
  | { expectedApiKeyId?: never; expectedProviderUserId: string };

export type InstagramCommentScopedEffectResult<T> =
  | { kind: "ran"; value: T }
  | { kind: "scope_mismatch" };

export type CredentialCompareExpectation = Record<string, unknown>;
/** Internal server-only CAS captured before a provider token exchange. */
export type OwnedCredentialRefreshCapture = {
  state: "captured";
  actor: { ownerId: string; keyId: string; keyFingerprint: string };
  connectionId: string;
  provider: string;
  expectedCredentials: Record<string, unknown>;
  expectedOwnerSecurityGeneration: number;
  expectedKeySecurityGeneration: number;
  expectedSecurityGeneration: number;
  expectedCredentialRevision: number;
};
export type CredentialCompareScope = {
  apiKeyId: string;
  provider: string;
};

export function credentialFieldsMatch(
  credentials: Record<string, unknown>,
  expected: CredentialCompareExpectation,
): boolean {
  return Object.entries(expected).every(
    ([key, value]) => isDeepStrictEqual(credentials[key], value),
  );
}

export function providerAccountIdsFromCredentials(
  credentials: Record<string, unknown>,
  provider?: string,
): string[] {
  const ids = new Set<string>();
  const add = (value: unknown) => {
    if (typeof value === "string" && value.trim()) ids.add(value.trim());
  };
  for (const key of [
    "accountId",
    "account_id",
    "pageId",
    "page_id",
    "defaultPageId",
    "default_page_id",
    "igAccountId",
    "ig_account_id",
    "instagramBusinessAccountId",
    "instagram_business_account_id",
    "businessId",
    "business_id",
  ]) {
    add(credentials[key]);
  }
  // Business Login for Instagram returns two distinct identifiers: userId is
  // the app-scoped identity used to match signed deletion requests, while
  // instagramUserId is the professional account that owns media containers
  // and legacy publish jobs. Never use the app-scoped id as an account target.
  if (
    provider === "instagram" ||
    provider === "instagram_comments" ||
    provider === "instagram_messages"
  ) {
    add(credentials.instagramUserId);
  }
  const pages = Array.isArray(credentials.pages) ? credentials.pages : [];
  for (const page of pages) {
    if (!page || typeof page !== "object" || Array.isArray(page)) continue;
    const row = page as Record<string, unknown>;
    add(row.id);
    for (const key of [
      "instagramBusinessAccount",
      "instagram_business_account",
    ]) {
      const instagram = row[key];
      if (
        !instagram ||
        typeof instagram !== "object" ||
        Array.isArray(instagram)
      ) {
        continue;
      }
      add((instagram as Record<string, unknown>).id);
    }
  }
  return [...ids];
}

export type ConnectionsStore = {
  /** Installed only after the owned-media runtime passes active readiness. */
  installOwnedCredentialRefresh?(store: {call(action:string,input?:Record<string,unknown>):Promise<unknown>}): void;
  /** Undefined only when disabled or explicitly not owned; unavailable throws. */
  captureCredentialRefresh?(id: string, observed: Record<string, unknown>): Promise<OwnedCredentialRefreshCapture | undefined>;
  /** Only reviewed provider verification paths may invoke this token-only CAS. */
  commitCredentialRefresh?(capture: OwnedCredentialRefreshCapture, patch: Record<string, unknown>): Promise<boolean>;
  facebookEarlyErase?:FacebookEarlyErasure;
  facebookRefresh?: FacebookRefreshLifecycle;
  list(apiKeyId: string): Promise<PublicConnection[]>;
  /**
   * Fetch active connections for several owned API keys with credential
   * material in one server-side operation. Dashboard profile enrichment uses
   * this to avoid one credential lookup per connection. Never expose the
   * returned credentials directly in an API response.
   */
  listManyWithCredentials?(
    apiKeyIds: readonly string[],
  ): Promise<Connection[]>;
  create(input: CreateConnectionInput): Promise<PublicConnection>;
  /**
   * Re-home a connection onto `apiKeyId` (the active key) so it shows up for the
   * signed-in user. A connection is created under whatever key fingerprint was
   * active during OAuth; if that drifts from the active key, the connection
   * would otherwise be stranded. `allowedFromFingerprints` lists the caller's
   * own key fingerprints — claim re-homes only when the connection currently
   * belongs to the caller (its api_key_id equals apiKeyId or is in that list),
   * which keeps it scoped to the same user. A row with an empty api_key_id is
   * never claimable.
   */
  claim(
    id: string,
    apiKeyId: string,
    allowedFromFingerprints?: readonly string[],
  ): Promise<PublicConnection | undefined>;
  /** Same-owner move: compare the exact source snapshot; never replace another row. */
  moveOwned?(id: string, sourceKey: string, targetKey: string, updatedAt: string): Promise<PublicConnection | undefined>;
  delete(id: string, apiKeyId: string): Promise<boolean>;
  getCredentials(id: string): Promise<Record<string, unknown> | undefined>;
  /** Read a grant only while its row is active on this exact publishing key and provider lane. */
  getOwnedCredentials?(id: string, apiKeyId: string, provider: string): Promise<Record<string, unknown> | undefined>;
  /**
   * Merge a partial credentials patch into the stored credentials, preserving
   * keys not present in the patch. Used by OAuth token auto-refresh to persist
   * refreshed/rotated tokens without clobbering fields updated concurrently
   * (e.g. a re-OAuth callback for the same provider row). Pass
   * only the keys that changed, not a full credentials blob. Optional method —
   * stores may omit.
   */
  updateCredentials?(id: string, patch: Record<string, unknown>): Promise<void>;
  /**
   * Merge a credential patch only if every expected top-level value still
   * matches the active row. Token renewal uses this source-grant CAS so a
   * refresh derived from an old token cannot overwrite a newer OAuth grant.
   * Returns false on a missing/revoked row, expectation mismatch, or exhausted
   * optimistic conflicts. Optional stores must be treated as unable to safely
   * persist a refresh. When scope is supplied, the owner and provider must also
   * match atomically at the write; an empty scope value is rejected.
   */
  compareAndUpdateCredentials?(
    id: string,
    expected: CredentialCompareExpectation,
    patch: Record<string, unknown>,
    scope?: CredentialCompareScope,
  ): Promise<boolean>;
  /**
   * Replace the complete credential payload after OAuth only while the exact
   * connection remains active under the expected owner and provider. Preserve
   * its identity and brand metadata; never insert, re-home, or revive a row.
   * Unlike token refresh patches, omitted old credentials must not survive.
   * Optional method - callers must fail closed when it is unavailable.
   */
  /** Atomic selected-Page credential replacement, active key/owner/version checked in DB. */
  captureLinkedInReview?(connectionId: string, apiKeyRecordId: string, ownerUserId: string, fingerprint: string): Promise<LinkedInReviewBinding | undefined>;
  completeLinkedInReview?(binding: LinkedInReviewBinding, expectedFingerprint: string, credentials: Record<string, unknown>): Promise<PublicConnection | undefined>;
  replaceCredentialsForOAuth?(
    id: string,
    expectedApiKeyId: string,
    expectedProvider: string,
    credentials: Record<string, unknown>,
  ): Promise<PublicConnection | undefined>;
  /** Update brand metadata. Pass null to clear a field. Optional method — stores may omit. */
  updateBrand?(
    id: string,
    apiKeyId: string,
    input: UpdateConnectionBrandInput,
  ): Promise<PublicConnection | undefined>;
  /**
   * Hard-delete every connection for the given providers whose credentials
   * carry the provider-issued user id (credentials.userId). Used by the Meta
   * data-deletion callback. Returns the number of deleted connections.
   * Optional method — stores may omit.
   */
  deleteByProviderUser?(
    providers: string[],
    providerUserId: string,
  ): Promise<number>;
  /**
   * Find every connection carrying a provider-issued user id without exposing
   * its credential payload. The Meta deletion callback uses these ids to purge
   * dependent runtime and engagement records before deleting credentials.
   * Optional method - stores may omit, in which case deletion must fail closed.
   */
  listByProviderUser?(
    providers: string[],
    providerUserId: string,
  ): Promise<ProviderUserConnectionReference[]>;
  /** Hard-delete the exact connection rows after dependent data is purged. */
  hardDeleteByIds?(ids: readonly string[]): Promise<number>;
  /**
   * Re-check a standalone Comments row and invoke an irreversible effect at
   * that linearization point. Supabase's deletion-gate trigger freezes later
   * updates; memory invokes the effect in the same JavaScript stack.
   */
  runIfCurrentInstagramCommentDeletionScope?<T>(
    input: { id: string } & InstagramCommentDeletionScope,
    effect: (
      credentials: Record<string, unknown>,
    ) => T | Promise<T>,
  ): Promise<InstagramCommentScopedEffectResult<T>>;
  /**
   * All active connections for one provider WITH their credentials — used
   * server-side only, to map inbound webhook events (keyed by the provider's
   * page/account id inside the credentials blob) back to the owning
   * connection + API key. Never expose the result to API responses.
   * Optional method — stores may omit (webhook ingestion then stores events
   * unmatched).
   */
  listByProvider?(
    provider: string,
  ): Promise<
    Array<{
      id: string;
      apiKeyId: string;
      credentials: Record<string, unknown>;
    }>
  >;
};

export function createMemoryConnectionsStore(): ConnectionsStore {
  const byId = new Map<string, Connection>();
  const deletionScopeLocks = new Set<string>();

  function toPublic(c: Connection): PublicConnection {
    const { credentials: _ignored, ...rest } = c;
    return rest;
  }

  return {
    async list(apiKeyId: string): Promise<PublicConnection[]> {
      const results: PublicConnection[] = [];
      for (const conn of byId.values()) {
        if (conn.apiKeyId === apiKeyId && conn.status === "active") {
          results.push(toPublic(conn));
        }
      }
      results.sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
      return results;
    },

    async listManyWithCredentials(
      apiKeyIds: readonly string[],
    ): Promise<Connection[]> {
      const owners = new Set(apiKeyIds);
      const results = [...byId.values()]
        .filter(
          (connection) =>
            connection.status === "active" && owners.has(connection.apiKeyId),
        )
        .map((connection) => ({
          ...connection,
          credentials: { ...connection.credentials },
        }));
      results.sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
      return results;
    },

    async create(input: CreateConnectionInput): Promise<PublicConnection> {
      const now = new Date().toISOString();
      const conn: Connection = {
        id: randomUUID(),
        apiKeyId: input.apiKeyId,
        provider: input.provider,
        handle: input.handle,
        status: "active",
        credentials: input.credentials,
        ...(input.brandLabel !== undefined
          ? { brandLabel: input.brandLabel }
          : {}),
        ...(input.brandColor !== undefined
          ? { brandColor: input.brandColor }
          : {}),
        ...(input.brandMetadata !== undefined
          ? { brandMetadata: input.brandMetadata }
          : {}),
        createdAt: now,
        updatedAt: now,
      };
      byId.set(conn.id, conn);
      return toPublic(conn);
    },

    async moveOwned(id, sourceKey, targetKey, updatedAt) {
      const row = byId.get(id);
      if (!row || row.status !== "active" || row.apiKeyId !== sourceKey ||
          row.updatedAt !== updatedAt || deletionScopeLocks.has(id)) return undefined;
      if ([...byId.values()].some(other => other.id !== id && other.status === "active" &&
          other.apiKeyId === targetKey && other.provider === row.provider && other.handle === row.handle)) return undefined;
      row.apiKeyId = targetKey;
      row.updatedAt = new Date().toISOString();
      return toPublic(row);
    },

    async claim(
      id: string,
      apiKeyId: string,
      allowedFromFingerprints?: readonly string[],
    ): Promise<PublicConnection | undefined> {
      const conn = byId.get(id);
      if (
        !conn ||
        conn.status !== "active" ||
        deletionScopeLocks.has(id)
      ) {
        return undefined;
      }
      const owner = conn.apiKeyId;
      // An empty owner is not "anyone's": legacy OAuth rows filed under ''
      // must be re-homed by the operator after verifying the real owner, never
      // by whichever key learns the connection id first.
      const ownedByCaller =
        Boolean(owner) &&
        (owner === apiKeyId ||
          (allowedFromFingerprints?.includes(owner) ?? false));
      if (!ownedByCaller) return undefined;
      if (owner && owner !== apiKeyId) {
        // Re-homing to another key the same user owns. The unique index on
        // (api_key_id, provider, handle) WHERE status='active' would reject the
        // move if a stale active row already sits under the target key — revoke
        // any such collision first.
        const now = new Date().toISOString();
        if (
          [...byId.values()].some(
            (other) =>
              other.id !== conn.id &&
              deletionScopeLocks.has(other.id) &&
              other.status === "active" &&
              other.apiKeyId === apiKeyId &&
              other.provider === conn.provider &&
              other.handle === conn.handle,
          )
        ) {
          return undefined;
        }
        for (const other of byId.values()) {
          if (
            other.id !== conn.id &&
            other.status === "active" &&
            other.apiKeyId === apiKeyId &&
            other.provider === conn.provider &&
            other.handle === conn.handle
          ) {
            other.status = "revoked";
            other.updatedAt = now;
            byId.set(other.id, other);
          }
        }
      }
      conn.apiKeyId = apiKeyId;
      conn.updatedAt = new Date().toISOString();
      byId.set(conn.id, conn);
      return toPublic(conn);
    },

    async delete(id: string, apiKeyId: string): Promise<boolean> {
      const conn = byId.get(id);
      if (!conn || conn.apiKeyId !== apiKeyId) return false;
      byId.delete(id);
      return true;
    },

    async deleteByProviderUser(
      providers: string[],
      providerUserId: string,
    ): Promise<number> {
      let deleted = 0;
      for (const conn of [...byId.values()]) {
        if (!providers.includes(conn.provider)) continue;
        if (String(conn.credentials.userId ?? "") !== providerUserId) continue;
        byId.delete(conn.id);
        deleted += 1;
      }
      return deleted;
    },

    async listByProviderUser(
      providers: string[],
      providerUserId: string,
    ): Promise<ProviderUserConnectionReference[]> {
      const matches: ProviderUserConnectionReference[] = [];
      for (const conn of byId.values()) {
        if (!providers.includes(conn.provider)) continue;
        if (String(conn.credentials.userId ?? "") !== providerUserId) continue;
        matches.push({
          id: conn.id,
          platformAccountIds: providerAccountIdsFromCredentials(
            conn.credentials,
            conn.provider,
          ),
        });
      }
      return matches;
    },

    async hardDeleteByIds(ids: readonly string[]): Promise<number> {
      const targetIds = new Set(ids);
      let deleted = 0;
      for (const id of targetIds) {
        if (!byId.delete(id)) continue;
        deleted += 1;
      }
      return deleted;
    },

    async runIfCurrentInstagramCommentDeletionScope(input, effect) {
      const conn = byId.get(input.id);
      if (
        !conn ||
        deletionScopeLocks.has(input.id) ||
        conn.provider !== "instagram_comments" ||
        (input.expectedApiKeyId !== undefined
          ? conn.status !== "active" || conn.apiKeyId !== input.expectedApiKeyId
          : String(conn.credentials.userId ?? "") !==
            input.expectedProviderUserId)
      ) {
        return { kind: "scope_mismatch" };
      }
      // Invoke before the first await so a memory-store rehome cannot pass
      // between the scope check and the effect's synchronous entry point.
      deletionScopeLocks.add(input.id);
      try {
        const pending = effect({ ...conn.credentials });
        return { kind: "ran", value: await pending };
      } finally {
        deletionScopeLocks.delete(input.id);
      }
    },

    async getOwnedCredentials(id, apiKeyId, provider) {
      const row = byId.get(id);
      if (row?.status !== "active" || row.apiKeyId !== apiKeyId || row.provider !== provider) return undefined;
      return structuredClone(row.credentials);
    },

    async getCredentials(
      id: string,
    ): Promise<Record<string, unknown> | undefined> {
      const conn = byId.get(id);
      if (!conn || conn.status !== "active") return undefined;
      return conn.credentials;
    },

    async listByProvider(provider: string) {
      const results: Array<{
        id: string;
        apiKeyId: string;
        credentials: Record<string, unknown>;
      }> = [];
      for (const conn of byId.values()) {
        if (conn.provider !== provider || conn.status !== "active") continue;
        results.push({
          id: conn.id,
          apiKeyId: conn.apiKeyId,
          credentials: conn.credentials,
        });
      }
      return results;
    },

    async updateCredentials(
      id: string,
      patch: Record<string, unknown>,
    ): Promise<void> {
      const conn = byId.get(id);
      if (!conn || conn.status !== "active") return;
      if (deletionScopeLocks.has(id)) {
        throw new Error("Instagram Comments connection is being deleted");
      }
      conn.credentials = { ...conn.credentials, ...patch };
      conn.updatedAt = new Date().toISOString();
      byId.set(conn.id, conn);
    },

    async compareAndUpdateCredentials(id, expected, patch, scope) {
      const conn = byId.get(id);
      if (
        !conn ||
        conn.status !== "active" ||
        (scope && (!scope.apiKeyId || !scope.provider ||
          conn.apiKeyId !== scope.apiKeyId || conn.provider !== scope.provider)) ||
        deletionScopeLocks.has(id) ||
        !credentialFieldsMatch(conn.credentials, expected)
      ) {
        return false;
      }
      // No await occurs between comparison and write, so this is one
      // linearization point in the in-memory store.
      conn.credentials = { ...conn.credentials, ...patch };
      conn.updatedAt = new Date().toISOString();
      byId.set(conn.id, conn);
      return true;
    },

    async replaceCredentialsForOAuth(
      id: string,
      expectedApiKeyId: string,
      expectedProvider: string,
      credentials: Record<string, unknown>,
    ): Promise<PublicConnection | undefined> {
      const conn = byId.get(id);
      if (
        !conn ||
        conn.status !== "active" ||
        conn.apiKeyId !== expectedApiKeyId ||
        conn.provider !== expectedProvider ||
        deletionScopeLocks.has(id)
      ) {
        return undefined;
      }
      // Scope check and replacement share one synchronous linearization point.
      conn.credentials = { ...credentials };
      conn.updatedAt = new Date().toISOString();
      byId.set(conn.id, conn);
      return toPublic(conn);
    },

    async updateBrand(
      id: string,
      apiKeyId: string,
      input: UpdateConnectionBrandInput,
    ): Promise<PublicConnection | undefined> {
      const conn = byId.get(id);
      if (
        !conn ||
        conn.apiKeyId !== apiKeyId ||
        conn.status !== "active" ||
        deletionScopeLocks.has(id)
      ) {
        return undefined;
      }
      if (input.brandLabel === null) delete conn.brandLabel;
      else if (input.brandLabel !== undefined)
        conn.brandLabel = input.brandLabel;
      if (input.brandColor === null) delete conn.brandColor;
      else if (input.brandColor !== undefined)
        conn.brandColor = input.brandColor;
      if (input.brandMetadata === null) delete conn.brandMetadata;
      else if (input.brandMetadata !== undefined)
        conn.brandMetadata = input.brandMetadata;
      conn.updatedAt = new Date().toISOString();
      byId.set(conn.id, conn);
      return toPublic(conn);
    },
  };
}
