import type {FacebookLifecycleCoordinator} from './facebook-lifecycle-coordinator.js';
import { isDeepStrictEqual } from 'node:util';
import type { OwnedCredentialRefreshCapture } from './connections-store.js';
import { validLinkedInReviewBinding, type LinkedInReviewBinding } from './linkedin-review-scope.js';
import type {
  Connection,
  ConnectionsStore,
  CredentialCompareExpectation,
  CreateConnectionInput,
  ProviderUserConnectionReference,
  PublicConnection,
  UpdateConnectionBrandInput,
} from "./connections-store.js";
import {
  credentialFieldsMatch,
  providerAccountIdsFromCredentials,
} from "./connections-store.js";

export type SupabaseConnectionsStoreOptions = {
  url: string;
  serviceRoleKey: string;
  fetchImpl?: typeof fetch;
  facebookLifecycle?: FacebookLifecycleCoordinator;
};

type SupabaseConnectionRow = {
  id: string;
  api_key_id: string;
  provider: string;
  handle: string;
  status: "active" | "revoked";
  credentials: Record<string, unknown>;
  brand_label?: string | null;
  brand_color?: string | null;
  brand_metadata?: Record<string, unknown> | null;
  created_at: string;
  updated_at: string;
};

export function createSupabaseConnectionsStore(
  options: SupabaseConnectionsStoreOptions,
): ConnectionsStore {
  const client = createSupabaseRestClient(options);
  let ownedRefresh: Parameters<NonNullable<ConnectionsStore['installOwnedCredentialRefresh']>>[0] | undefined;
  const captures = new WeakMap<OwnedCredentialRefreshCapture, OwnedCredentialRefreshCapture>();

  return {
    installOwnedCredentialRefresh(store) { ownedRefresh = store; },
    async captureCredentialRefresh(id, observed) {
      if (!ownedRefresh) return undefined;
      const rows = await client.request<SupabaseConnectionRow[]>('connections', {
        method: 'GET', query: `select=*&id=eq.${encodeURIComponent(id)}&status=eq.active&limit=1`,
      });
      const row = rows[0];
      if (!row || !isDeepStrictEqual(row.credentials, observed)) throw Error('credential_refresh_stale');
      const value = await ownedRefresh.call('refresh_capture', {connectionId:id,keyFingerprint:row.api_key_id});
      if (value && typeof value === 'object' && (value as {state?:unknown}).state === 'not_owned') return undefined;
      // Null, invalid subject or an ambiguous RPC failure is not proof
      // that this connection is outside the owned security boundary.
      const capture = value as OwnedCredentialRefreshCapture;
      if (!capture || capture.state !== 'captured' || capture.connectionId !== id || capture.provider !== row.provider ||
          capture.actor?.keyFingerprint !== row.api_key_id || !capture.actor.ownerId || !capture.actor.keyId ||
          ![capture.expectedOwnerSecurityGeneration, capture.expectedKeySecurityGeneration,
            capture.expectedSecurityGeneration, capture.expectedCredentialRevision]
            .every(value => Number.isSafeInteger(value) && value > 0) ||
          !isDeepStrictEqual(capture.expectedCredentials, observed)) throw Error('credential_refresh_stale');
      captures.set(capture, structuredClone(capture));
      return capture;
    },
    async commitCredentialRefresh(capture, patch) {
      const expected = captures.get(capture);
      captures.delete(capture);
      if (!ownedRefresh || !expected) return false;
      const value = await ownedRefresh.call('refresh', {...expected,patch});
      return !!value && typeof value === 'object' && (value as {changed?:unknown}).changed === true;
    },
    ...(options.facebookLifecycle ? {facebookEarlyErase:options.facebookLifecycle.earlyErase??{erase:async()=>{throw Error('facebook_erase_guard_unavailable');},status:async()=>{throw Error('facebook_erase_guard_unavailable');}}} : {}),
    ...(options.facebookLifecycle?.refresh ? {facebookRefresh:options.facebookLifecycle.refresh} : {}),
    async list(apiKeyId: string): Promise<PublicConnection[]> {
      const rows = await client.request<SupabaseConnectionRow[]>(
        "connections",
        {
          method: "GET",
          query: `select=*&api_key_id=eq.${encodeURIComponent(apiKeyId)}&status=eq.active&order=created_at.desc`,
        },
      );
      return rows.map(fromRow).map(toPublic);
    },

    async listManyWithCredentials(
      apiKeyIds: readonly string[],
    ): Promise<Connection[]> {
      const owners = [...new Set(apiKeyIds.filter(Boolean))];
      if (owners.length === 0) return [];
      const ownerList = owners.map(encodeURIComponent).join(",");
      const rows = await client.request<SupabaseConnectionRow[]>(
        "connections",
        {
          method: "GET",
          query:
            `select=*` +
            `&api_key_id=in.(${ownerList})` +
            `&status=eq.active` +
            `&order=created_at.desc`,
        },
      );
      return rows.map(fromRow);
    },

    async create(input: CreateConnectionInput): Promise<PublicConnection> {
      const gate=await options.facebookLifecycle?.connectionMutation({kind:'create',input});
      if(gate?.handled){if(!gate.connection)throw Error('facebook_lifecycle_create_unavailable');return gate.connection;}
      // The unique index on (api_key_id, provider, handle) is partial
      // (`where status = 'active'`), so Postgres ON CONFLICT cannot infer it
      // from column names. Do a select-then-insert-or-update instead so that
      // re-running the OAuth flow refreshes credentials rather than 409-ing.
      const apiKeyId = input.apiKeyId ?? "";
      const existing = await client.request<SupabaseConnectionRow[]>(
        "connections",
        {
          method: "GET",
          query:
            `select=*` +
            `&api_key_id=eq.${encodeURIComponent(apiKeyId)}` +
            `&provider=eq.${encodeURIComponent(input.provider)}` +
            `&handle=eq.${encodeURIComponent(input.handle)}` +
            `&status=eq.active` +
            `&limit=1`,
        },
      );

      if (existing[0]) {
        const updated = await client.request<SupabaseConnectionRow[]>(
          "connections",
          {
            method: "PATCH",
            query: `id=eq.${encodeURIComponent(existing[0].id)}&select=*`,
            body: {
              credentials: input.credentials,
              status: "active",
              updated_at: new Date().toISOString(),
              ...(input.brandLabel !== undefined
                ? { brand_label: input.brandLabel }
                : {}),
              ...(input.brandColor !== undefined
                ? { brand_color: input.brandColor }
                : {}),
              ...(input.brandMetadata !== undefined
                ? { brand_metadata: input.brandMetadata }
                : {}),
            },
            prefer: "return=representation",
          },
        );
        if (!updated[0]) {
          throw new Error("Supabase did not return an updated connection row");
        }
        return toPublic(fromRow(updated[0]));
      }

      const rows = await client.request<SupabaseConnectionRow[]>(
        "connections",
        {
          method: "POST",
          query: "select=*",
          body: [
            {
              api_key_id: apiKeyId,
              provider: input.provider,
              handle: input.handle,
              status: "active",
              credentials: input.credentials,
              ...(input.brandLabel !== undefined
                ? { brand_label: input.brandLabel }
                : {}),
              ...(input.brandColor !== undefined
                ? { brand_color: input.brandColor }
                : {}),
              ...(input.brandMetadata !== undefined
                ? { brand_metadata: input.brandMetadata }
                : {}),
            },
          ],
          prefer: "return=representation",
        },
      );
      if (!rows[0]) {
        throw new Error("Supabase did not return a created connection row");
      }
      return toPublic(fromRow(rows[0]));
    },

    async moveOwned(id, sourceKey, targetKey, updatedAt) {
      const gate=await options.facebookLifecycle?.connectionMutation({kind:'move',id,sourceKey,targetKey,updatedAt});if(gate?.handled)return gate.connection;
      try {
        const rows = await client.request<SupabaseConnectionRow[]>("connections", {
          method: "PATCH",
          query: `id=eq.${encodeURIComponent(id)}&api_key_id=eq.${encodeURIComponent(sourceKey)}&status=eq.active&updated_at=eq.${encodeURIComponent(updatedAt)}&select=*`,
          body: { api_key_id: targetKey, updated_at: new Date().toISOString() },
          prefer: "return=representation",
        });
        return rows[0] ? toPublic(fromRow(rows[0])) : undefined;
      } catch (error) {
        // Concurrent same-destination moves can hit the existing unique index.
        if (error instanceof Error && /23505|duplicate key/.test(error.message)) return undefined;
        throw error;
      }
    },

    async claim(
      id: string,
      apiKeyId: string,
      allowedFromFingerprints?: readonly string[],
    ): Promise<PublicConnection | undefined> {
      const gate=await options.facebookLifecycle?.connectionMutation({kind:'claim',id,apiKeyId,allowedFromFingerprints});if(gate?.handled)return gate.connection;
      const existing = await client.request<SupabaseConnectionRow[]>(
        "connections",
        {
          method: "GET",
          query: `select=*&id=eq.${encodeURIComponent(id)}&status=eq.active&limit=1`,
        },
      );
      const row = existing[0];
      if (!row) return undefined;
      const owner = row.api_key_id;
      // An empty owner is not "anyone's": legacy OAuth rows filed under ''
      // must be re-homed by the operator after verifying the real owner, never
      // by whichever key learns the connection id first.
      const ownedByCaller =
        Boolean(owner) &&
        (owner === apiKeyId ||
          (allowedFromFingerprints?.includes(owner) ?? false));
      if (!ownedByCaller) return undefined;

      if (owner && owner !== apiKeyId) {
        // Re-homing to another key the same user owns. Free the partial unique
        // index (api_key_id, provider, handle) WHERE status='active' by revoking
        // any stale active row already sitting under the target key, so the
        // PATCH below doesn't 409.
        const conflicts = await client.request<SupabaseConnectionRow[]>(
          "connections",
          {
            method: "GET",
            query:
              `select=id` +
              `&api_key_id=eq.${encodeURIComponent(apiKeyId)}` +
              `&provider=eq.${encodeURIComponent(row.provider)}` +
              `&handle=eq.${encodeURIComponent(row.handle)}` +
              `&status=eq.active` +
              `&id=neq.${encodeURIComponent(id)}`,
          },
        );
        for (const conflict of conflicts) {
          await client.request("connections", {
            method: "PATCH",
            query: `id=eq.${encodeURIComponent(conflict.id)}`,
            body: { status: "revoked", updated_at: new Date().toISOString() },
          });
        }
      }

      const updated = await client.request<SupabaseConnectionRow[]>(
        "connections",
        {
          method: "PATCH",
          query: `id=eq.${encodeURIComponent(id)}&select=*`,
          body: {
            api_key_id: apiKeyId,
            updated_at: new Date().toISOString(),
          },
          prefer: "return=representation",
        },
      );
      return updated[0] ? toPublic(fromRow(updated[0])) : undefined;
    },

    async delete(id: string, apiKeyId: string): Promise<boolean> {
      const gate=await options.facebookLifecycle?.connectionMutation({kind:'delete',id,apiKeyId});if(gate?.handled)return gate.changed>0;
      const rows = await client.request<SupabaseConnectionRow[]>(
        "connections",
        {
          // User-requested disconnect is a credential deletion boundary, not
          // a soft status change. Remove the row so access/refresh tokens and
          // provider metadata cannot remain in a revoked record.
          method: "DELETE",
          query: `id=eq.${encodeURIComponent(id)}&api_key_id=eq.${encodeURIComponent(apiKeyId)}&select=*`,
          prefer: "return=representation",
        },
      );
      return rows.length > 0;
    },

    async deleteByProviderUser(
      providers: string[],
      providerUserId: string,
    ): Promise<number> {
      const gate=await options.facebookLifecycle?.connectionMutation({kind:'deleteProviderUser',providers,providerUserId});if(gate?.handled)return gate.changed;
      // Hard delete: Meta data-deletion requests require removing stored
      // credentials, not just revoking. credentials->>userId is the
      // provider-issued (app-scoped) user id captured at OAuth time.
      const providerList = providers.map(encodeURIComponent).join(",");
      const rows = await client.request<SupabaseConnectionRow[]>(
        "connections",
        {
          method: "DELETE",
          query:
            `provider=in.(${providerList})` +
            `&credentials->>userId=eq.${encodeURIComponent(providerUserId)}` +
            `&select=id`,
          prefer: "return=representation",
        },
      );
      return rows.length;
    },

    async listByProviderUser(
      providers: string[],
      providerUserId: string,
    ): Promise<ProviderUserConnectionReference[]> {
      const providerList = providers.map(encodeURIComponent).join(",");
      const rows = await client.request<SupabaseConnectionRow[]>(
        "connections",
        {
          method: "GET",
          query:
            `select=id,provider,credentials` +
            `&provider=in.(${providerList})` +
            `&credentials->>userId=eq.${encodeURIComponent(providerUserId)}`,
        },
      );
      return rows.map((row) => ({
        id: row.id,
        platformAccountIds: providerAccountIdsFromCredentials(
          row.credentials ?? {},
          row.provider,
        ),
      }));
    },

    async hardDeleteByIds(ids: readonly string[]): Promise<number> {
      const gate=await options.facebookLifecycle?.connectionMutation({kind:'deleteIds',ids});if(gate?.handled)return gate.changed;
      if (ids.length === 0) return 0;
      const encodedIds = ids.map((id) => encodeURIComponent(id)).join(",");
      const rows = await client.request<Array<{ id: string }>>("connections", {
        method: "DELETE",
        query: `id=in.(${encodedIds})&select=id`,
        prefer: "return=representation",
      });
      return rows.length;
    },

    async runIfCurrentInstagramCommentDeletionScope(input, effect) {
      const scopeQuery =
        input.expectedApiKeyId !== undefined
          ? `&api_key_id=eq.${encodeURIComponent(input.expectedApiKeyId)}&status=eq.active`
          : `&credentials->>userId=eq.${encodeURIComponent(input.expectedProviderUserId)}`;
      const rows = await client.request<SupabaseConnectionRow[]>(
        "connections",
        {
          method: "GET",
          query:
            `select=*&id=eq.${encodeURIComponent(input.id)}` +
            "&provider=eq.instagram_comments" +
            `${scopeQuery}&limit=1`,
        },
      );
      const row = rows[0];
      if (!row) return { kind: "scope_mismatch" };
      const pending = effect(row.credentials ?? {});
      return { kind: "ran", value: await pending };
    },

    async listByProvider(provider: string) {
      const rows = await client.request<SupabaseConnectionRow[]>(
        "connections",
        {
          method: "GET",
          query:
            `select=id,api_key_id,credentials` +
            `&provider=eq.${encodeURIComponent(provider)}` +
            `&status=eq.active`,
        },
      );
      return rows.map((row) => ({
        id: row.id,
        apiKeyId: row.api_key_id,
        credentials: row.credentials ?? {},
      }));
    },

    async getOwnedCredentials(id, apiKeyId, provider) {
      const rows = await client.request<Pick<SupabaseConnectionRow, "credentials">[]>("connections", {
        method: "GET",
        query: `select=credentials&id=eq.${encodeURIComponent(id)}&api_key_id=eq.${encodeURIComponent(apiKeyId)}&provider=eq.${encodeURIComponent(provider)}&status=eq.active&limit=1`,
      });
      return rows[0]?.credentials;
    },

    async getCredentials(
      id: string,
    ): Promise<Record<string, unknown> | undefined> {
      const rows = await client.request<SupabaseConnectionRow[]>(
        "connections",
        {
          method: "GET",
          query: `select=*&id=eq.${encodeURIComponent(id)}&status=eq.active&limit=1`,
        },
      );
      const row = rows[0];
      if (!row) return undefined;
      return row.credentials;
    },

    async updateCredentials(
      id: string,
      patch: Record<string, unknown>,
    ): Promise<void> {
      const gate=await options.facebookLifecycle?.connectionMutation({kind:'mergeCredentials',id,patch});if(gate?.handled)return;
      // Merge the patch into the freshest stored credentials instead of
      // replacing the whole blob, so a token refresh can't clobber a field
      // updated concurrently (for example, a re-OAuth callback for the same
      // provider row). Optimistic concurrency on updated_at serializes racing
      // writers — on conflict the guarded PATCH matches zero rows and we
      // re-read + re-merge. Every attempt stays guarded: dropping the guard
      // would let a stale full-JSON document overwrite a token another writer
      // just changed.
      const MAX_ATTEMPTS = 3;
      for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
        const rows = await client.request<
          Array<{
            credentials: Record<string, unknown> | null;
            updated_at: string;
          }>
        >("connections", {
          method: "GET",
          query:
            `select=credentials,updated_at` +
            `&id=eq.${encodeURIComponent(id)}` +
            `&status=eq.active` +
            `&limit=1`,
        });
        const row = rows[0];
        if (!row) return; // connection gone or revoked — nothing to update
        const merged = { ...(row.credentials ?? {}), ...patch };
        const guard = `&updated_at=eq.${encodeURIComponent(row.updated_at)}`;
        const updated = await client.request<Array<{ id: string }>>(
          "connections",
          {
            method: "PATCH",
            query:
              `id=eq.${encodeURIComponent(id)}` +
              `&status=eq.active` +
              guard +
              `&select=id`,
            body: { credentials: merged, updated_at: new Date().toISOString() },
            prefer: "return=representation",
          },
        );
        if (updated.length > 0) return; // applied
        // else: a concurrent writer moved updated_at — re-read and retry
      }
    },

    async compareAndUpdateCredentials(
      id: string,
      expected: CredentialCompareExpectation,
      patch: Record<string, unknown>,
      scope,
    ): Promise<boolean> {
      const gate=await options.facebookLifecycle?.connectionMutation({kind:'compareCredentials',id,expected,patch,scope});if(gate?.handled)return gate.changed>0;
      if (scope && (!scope.apiKeyId || !scope.provider)) return false;
      const scopeQuery = scope
        ? `&api_key_id=eq.${encodeURIComponent(scope.apiKeyId)}` +
          `&provider=eq.${encodeURIComponent(scope.provider)}`
        : "";
      // Keep credential values out of the PostgREST query string. Each attempt
      // validates the source-grant tuple in memory, then guards the write with
      // that row version. Unlike generic updateCredentials, this never drops
      // the updated_at guard: a racing OAuth replacement must always win.
      const MAX_ATTEMPTS = 3;
      for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
        const rows = await client.request<
          Array<{
            credentials: Record<string, unknown> | null;
            updated_at: string;
          }>
        >("connections", {
          method: "GET",
          query:
            `select=credentials,updated_at` +
            `&id=eq.${encodeURIComponent(id)}` +
            `&status=eq.active` +
            scopeQuery +
            `&limit=1`,
        });
        const row = rows[0];
        if (
          !row ||
          !credentialFieldsMatch(row.credentials ?? {}, expected)
        ) {
          return false;
        }
        const updated = await client.request<Array<{ id: string }>>(
          "connections",
          {
            method: "PATCH",
            query:
              `id=eq.${encodeURIComponent(id)}` +
              `&status=eq.active` +
              scopeQuery +
              `&updated_at=eq.${encodeURIComponent(row.updated_at)}` +
              `&select=id`,
            body: {
              credentials: { ...(row.credentials ?? {}), ...patch },
              updated_at: new Date().toISOString(),
            },
            prefer: "return=representation",
          },
        );
        if (updated.length > 0) return true;
      }
      return false;
    },

    async captureLinkedInReview(connectionId: string, apiKeyRecordId: string, ownerUserId: string, fingerprint: string): Promise<LinkedInReviewBinding | undefined> {
      const value=await client.request<unknown>('rpc/capture_linkedin_review_reconnect',{method:'POST',body:{p_connection_id:connectionId,p_key_id:apiKeyRecordId,p_owner_id:ownerUserId,p_fingerprint:fingerprint}});
      return validLinkedInReviewBinding(value) && value.connectionId===connectionId && value.apiKeyRecordId===apiKeyRecordId && value.ownerUserId===ownerUserId ? value : undefined;
    },

    async completeLinkedInReview(binding: LinkedInReviewBinding, expectedFingerprint: string, credentials: Record<string, unknown>): Promise<PublicConnection | undefined> {
      if(!validLinkedInReviewBinding(binding)) throw new Error('Invalid LinkedIn review binding');
      const row = await client.request<SupabaseConnectionRow | null>('rpc/complete_linkedin_review_reconnect', {
        method: 'POST', body: {p_connection_id:binding.connectionId,p_key_id:binding.apiKeyRecordId,p_owner_id:binding.ownerUserId,p_fingerprint:expectedFingerprint,p_version:binding.connectionVersion,p_organization_id:binding.organizationId,p_credentials:credentials},
      });
      return row ? toPublic(fromRow({...row,credentials:{}})) : undefined;
    },

    async replaceCredentialsForOAuth(
      id: string,
      expectedApiKeyId: string,
      expectedProvider: string,
      credentials: Record<string, unknown>,
    ): Promise<PublicConnection | undefined> {
      const gate=await options.facebookLifecycle?.connectionMutation({kind:'replaceOAuth',id,expectedApiKeyId,expectedProvider,credentials});if(gate?.handled)return gate.connection;
      // One conditional write is the scope check. A missing match must never
      // fall back to an insert, an unscoped write, or a credentials merge.
      const rows = await client.request<SupabaseConnectionRow[]>(
        "connections",
        {
          method: "PATCH",
          query:
            `id=eq.${encodeURIComponent(id)}` +
            `&api_key_id=eq.${encodeURIComponent(expectedApiKeyId)}` +
            `&provider=eq.${encodeURIComponent(expectedProvider)}` +
            "&status=eq.active&select=*",
          body: { credentials, updated_at: new Date().toISOString() },
          prefer: "return=representation",
        },
      );
      return rows[0] ? toPublic(fromRow(rows[0])) : undefined;
    },

    async updateBrand(
      id: string,
      apiKeyId: string,
      input: UpdateConnectionBrandInput,
    ): Promise<PublicConnection | undefined> {
      const body: Record<string, unknown> = {
        updated_at: new Date().toISOString(),
      };
      if (input.brandLabel !== undefined) body.brand_label = input.brandLabel;
      if (input.brandColor !== undefined) body.brand_color = input.brandColor;
      if (input.brandMetadata !== undefined)
        body.brand_metadata = input.brandMetadata;

      const rows = await client.request<SupabaseConnectionRow[]>(
        "connections",
        {
          method: "PATCH",
          query: `id=eq.${encodeURIComponent(id)}&api_key_id=eq.${encodeURIComponent(apiKeyId)}&status=eq.active&select=*`,
          body,
          prefer: "return=representation",
        },
      );
      return rows[0] ? toPublic(fromRow(rows[0])) : undefined;
    },
  };
}

function createSupabaseRestClient(options: SupabaseConnectionsStoreOptions) {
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
      const receipt = safePostgrestErrorReceipt(errorText);
      throw new Error(
        `Supabase ${requestOptions.method} ${table} failed (${response.status})${receipt}`,
      );
    }

    if (response.status === 204) {
      return [] as T;
    }

    return (await response.json()) as T;
  }

  return { request };
}

function safePostgrestErrorReceipt(raw: string): string {
  let code: string | undefined;
  let constraint: string | undefined;
  try {
    const parsed = JSON.parse(raw) as {
      code?: unknown;
      message?: unknown;
      details?: unknown;
    };
    if (
      typeof parsed.code === "string" &&
      /^[A-Za-z0-9_]{1,32}$/.test(parsed.code)
    ) {
      code = parsed.code;
    }
    const diagnostic = [parsed.message, parsed.details]
      .filter((value): value is string => typeof value === "string")
      .join(" ");
    const match = diagnostic.match(
      /(?:constraint|index)\s+["']?([A-Za-z0-9_]{1,96})["']?/i,
    );
    constraint = match?.[1];
  } catch {
    // Never reflect an unstructured database response. It can contain the
    // rejected credentials JSON or other sensitive PostgREST diagnostics.
  }
  const fields = [
    code ? `code=${code}` : undefined,
    constraint ? `constraint=${constraint}` : undefined,
  ].filter((value): value is string => Boolean(value));
  return fields.length > 0 ? ` [${fields.join(" ")}]` : "";
}

function fromRow(row: SupabaseConnectionRow): Connection {
  return {
    id: row.id,
    apiKeyId: row.api_key_id,
    provider: row.provider,
    handle: row.handle,
    status: row.status,
    credentials: row.credentials,
    ...(row.brand_label !== null && row.brand_label !== undefined
      ? { brandLabel: row.brand_label }
      : {}),
    ...(row.brand_color !== null && row.brand_color !== undefined
      ? { brandColor: row.brand_color }
      : {}),
    ...(row.brand_metadata !== null && row.brand_metadata !== undefined
      ? { brandMetadata: row.brand_metadata }
      : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toPublic(c: Connection): PublicConnection {
  const { credentials: _ignored, ...rest } = c;
  return rest;
}
