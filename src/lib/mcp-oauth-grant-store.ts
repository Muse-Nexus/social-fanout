import { randomUUID } from "node:crypto";

export const MCP_OAUTH_SOURCES = ["claude", "openai", "other"] as const;

export type McpOAuthSource = (typeof MCP_OAUTH_SOURCES)[number];

export type McpOAuthGrant = {
  id: string;
  userId: string;
  oauthClientId: string;
  apiKeyId: string;
  source: McpOAuthSource;
  /** Rotates for every approval attempt, even when the fixed binding is reused. */
  approvalAttemptId: string;
  approvedAt: string;
  revokedAt: string | null;
};

export type UpsertActiveMcpOAuthGrantInput = {
  userId: string;
  oauthClientId: string;
  apiKeyId: string;
  source: McpOAuthSource;
};

export type McpOAuthGrantStore = {
  /**
   * Approve one fixed API-key binding for an OAuth client. An exact replay is
   * idempotent for the binding, but rotates its approval attempt revision.
   * Changing the key or source revokes the old row and creates a new row so
   * attribution history is never overwritten.
   */
  upsertActive(input: UpsertActiveMcpOAuthGrantInput): Promise<McpOAuthGrant>;
  /** Compensate only while the failed attempt still owns the current binding. */
  rollbackFailedApproval(
    userId: string,
    oauthClientId: string,
    attemptedGrantId: string,
    approvalAttemptId: string,
  ): Promise<void>;
  getActive(
    userId: string,
    oauthClientId: string,
  ): Promise<McpOAuthGrant | undefined>;
  revokeActive(
    userId: string,
    oauthClientId: string,
  ): Promise<McpOAuthGrant | undefined>;
  list(userId: string): Promise<McpOAuthGrant[]>;
  checkReadiness(): Promise<void>;
};

export type MemoryMcpOAuthGrantStoreOptions = {
  now?: () => Date;
  isOwnedApiKeyActive?: (
    userId: string,
    apiKeyId: string,
  ) => Promise<boolean>;
};

export type SupabaseMcpOAuthGrantStoreOptions = {
  url: string;
  serviceRoleKey: string;
  fetchImpl?: typeof fetch;
};

/** Development/tests only. Production must use the durable Supabase store. */
export function createMemoryMcpOAuthGrantStore(
  options: MemoryMcpOAuthGrantStoreOptions = {},
): McpOAuthGrantStore {
  const now = options.now ?? (() => new Date());
  const rows: McpOAuthGrant[] = [];
  const previousGrantIds = new Map<string, string | undefined>();
  const mutationTails = new Map<string, Promise<void>>();

  async function serialized<T>(
    userId: string,
    clientId: string,
    work: () => Promise<T>,
  ): Promise<T> {
    const key = JSON.stringify([userId, clientId]);
    const previous = mutationTails.get(key) ?? Promise.resolve();
    const result = previous.then(work);
    const tail = result.then(
      () => {},
      () => {},
    );
    mutationTails.set(key, tail);
    try {
      return await result;
    } finally {
      if (mutationTails.get(key) === tail) mutationTails.delete(key);
    }
  }

  async function ownedKeyIsActive(userId: string, apiKeyId: string) {
    return options.isOwnedApiKeyActive
      ? options.isOwnedApiKeyActive(userId, apiKeyId)
      : true;
  }

  return {
    async upsertActive(input) {
      assertUpsertInput(input);
      return serialized(input.userId, input.oauthClientId, async () => {
        if (!(await ownedKeyIsActive(input.userId, input.apiKeyId))) {
          throw new Error(
            "MCP OAuth grant API key is unavailable or not owned by the user.",
          );
        }

        const active = rows.find(
          (row) =>
            row.userId === input.userId &&
            row.oauthClientId === input.oauthClientId &&
            row.revokedAt === null,
        );
        if (
          active?.apiKeyId === input.apiKeyId &&
          active.source === input.source
        ) {
          active.approvalAttemptId = randomUUID();
          previousGrantIds.set(active.id, active.id);
          return cloneGrant(active);
        }

        const approvedAt = validNow(now);
        if (active) active.revokedAt = approvedAt;
        const created: McpOAuthGrant = {
          id: randomUUID(),
          userId: input.userId,
          oauthClientId: input.oauthClientId,
          apiKeyId: input.apiKeyId,
          source: input.source,
          approvalAttemptId: randomUUID(),
          approvedAt,
          revokedAt: null,
        };
        rows.push(created);
        previousGrantIds.set(created.id, active?.id);
        return cloneGrant(created);
      });
    },

    async rollbackFailedApproval(userId, oauthClientId, attemptedGrantId, approvalAttemptId) {
      assertRollbackInput(userId, oauthClientId, attemptedGrantId, approvalAttemptId);
      return serialized(userId, oauthClientId, async () => {
        const current = rows.find(
          (row) => row.userId === userId &&
            row.oauthClientId === oauthClientId && row.revokedAt === null,
        );
        if (current?.id !== attemptedGrantId || current.approvalAttemptId !== approvalAttemptId) return;
        const previousGrantId = previousGrantIds.get(current.id);
        // This attempt reused a pre-existing binding; it must not remove it.
        if (previousGrantId === current.id) return;
        const previous = rows.find(
          (row) => row.id === previousGrantId &&
            row.userId === userId && row.oauthClientId === oauthClientId,
        );
        const canRestore = previous && await ownedKeyIsActive(userId, previous.apiKeyId);
        const approvedAt = validNow(now);
        current.revokedAt = approvedAt;
        if (canRestore && previous) {
          rows.push({
            ...previous,
            id: randomUUID(),
            approvalAttemptId: randomUUID(),
            approvedAt,
            revokedAt: null,
          });
        }
      });
    },

    async getActive(userId, oauthClientId) {
      if (!isUserId(userId) || !isClientId(oauthClientId)) return undefined;
      return serialized(userId, oauthClientId, async () => {
        const row = rows.find(
          (candidate) =>
            candidate.userId === userId &&
            candidate.oauthClientId === oauthClientId &&
            candidate.revokedAt === null,
        );
        if (!row || !(await ownedKeyIsActive(userId, row.apiKeyId))) {
          return undefined;
        }
        return cloneGrant(row);
      });
    },

    async revokeActive(userId, oauthClientId) {
      if (!isUserId(userId) || !isClientId(oauthClientId)) return undefined;
      return serialized(userId, oauthClientId, async () => {
        const row = rows.find(
          (candidate) =>
            candidate.userId === userId &&
            candidate.oauthClientId === oauthClientId &&
            candidate.revokedAt === null,
        );
        if (!row) return undefined;
        row.revokedAt = validNow(now);
        return cloneGrant(row);
      });
    },

    async list(userId) {
      if (!isUserId(userId)) return [];
      return rows
        .filter((row) => row.userId === userId)
        .sort((left, right) =>
          right.approvedAt.localeCompare(left.approvedAt),
        )
        .map(cloneGrant);
    },

    async checkReadiness() {},
  };
}

export function createSupabaseMcpOAuthGrantStore(
  options: SupabaseMcpOAuthGrantStoreOptions,
): McpOAuthGrantStore {
  if (!options.url.trim() || !options.serviceRoleKey.trim()) {
    throw new Error("Supabase MCP OAuth grant storage is not configured.");
  }
  const rpc = createRpcClient(options);

  return {
    async upsertActive(input) {
      assertUpsertInput(input);
      const value = await rpc("upsert_mcp_oauth_grant", {
        p_user_id: input.userId,
        p_oauth_client_id: input.oauthClientId,
        p_api_key_id: input.apiKeyId,
        p_source: input.source,
      });
      return parseGrant(value);
    },

    async getActive(userId, oauthClientId) {
      if (!isUserId(userId) || !isClientId(oauthClientId)) return undefined;
      const value = await rpc("get_active_mcp_oauth_grant", {
        p_user_id: userId,
        p_oauth_client_id: oauthClientId,
      });
      return value === null ? undefined : parseGrant(value);
    },

    async rollbackFailedApproval(userId, oauthClientId, attemptedGrantId, approvalAttemptId) {
      assertRollbackInput(userId, oauthClientId, attemptedGrantId, approvalAttemptId);
      await rpc("rollback_failed_mcp_oauth_approval", {
        p_user_id: userId,
        p_oauth_client_id: oauthClientId,
        p_attempted_grant_id: attemptedGrantId,
        p_approval_attempt_id: approvalAttemptId,
      });
    },

    async revokeActive(userId, oauthClientId) {
      if (!isUserId(userId) || !isClientId(oauthClientId)) return undefined;
      const value = await rpc("revoke_mcp_oauth_grant", {
        p_user_id: userId,
        p_oauth_client_id: oauthClientId,
      });
      return value === null ? undefined : parseGrant(value);
    },

    async list(userId) {
      if (!isUserId(userId)) return [];
      const value = await rpc("list_mcp_oauth_grants", {
        p_user_id: userId,
      });
      if (!Array.isArray(value)) {
        throw new Error("MCP OAuth grant history response is invalid.");
      }
      return value.map(parseGrant);
    },

    async checkReadiness() {
      if ((await rpc("mcp_oauth_grants_ready", {})) !== true) {
        throw new Error("MCP OAuth grant schema is unavailable.");
      }
    },
  };
}

function createRpcClient(options: SupabaseMcpOAuthGrantStoreOptions) {
  const baseUrl = options.url.replace(/\/$/, "");
  const fetchImpl = options.fetchImpl ?? fetch;

  return async function rpc(
    name: string,
    body: Record<string, unknown>,
  ): Promise<unknown> {
    try {
      const response = await fetchImpl(`${baseUrl}/rest/v1/rpc/${name}`, {
        method: "POST",
        headers: {
          apikey: options.serviceRoleKey,
          Authorization: `Bearer ${options.serviceRoleKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      });
      if (!response.ok) throw new Error("Storage request failed");
      return await response.json();
    } catch {
      // Database and transport bodies may contain private schema details.
      throw new Error("MCP OAuth grant storage is unavailable.");
    }
  };
}

function parseGrant(value: unknown): McpOAuthGrant {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("MCP OAuth grant response is invalid.");
  }
  const row = value as Record<string, unknown>;
  const source = row.source;
  const revokedAt = row.revoked_at;
  if (
    typeof row.id !== "string" ||
    !isUuid(row.id) ||
    typeof row.user_id !== "string" ||
    !isUserId(row.user_id) ||
    typeof row.oauth_client_id !== "string" ||
    !isClientId(row.oauth_client_id) ||
    typeof row.api_key_id !== "string" ||
    !isApiKeyId(row.api_key_id) ||
    typeof source !== "string" ||
    !isMcpOAuthSource(source) ||
    typeof row.approval_attempt_id !== "string" ||
    !isUuid(row.approval_attempt_id) ||
    typeof row.approved_at !== "string" ||
    !isTimestamp(row.approved_at) ||
    (revokedAt !== null &&
      (typeof revokedAt !== "string" || !isTimestamp(revokedAt)))
  ) {
    throw new Error("MCP OAuth grant response is invalid.");
  }
  return {
    id: row.id,
    userId: row.user_id,
    oauthClientId: row.oauth_client_id,
    apiKeyId: row.api_key_id,
    source,
    approvalAttemptId: row.approval_attempt_id,
    approvedAt: row.approved_at,
    revokedAt,
  };
}

function assertUpsertInput(input: UpsertActiveMcpOAuthGrantInput) {
  if (
    !isUserId(input.userId) ||
    !isClientId(input.oauthClientId) ||
    !isApiKeyId(input.apiKeyId) ||
    !isMcpOAuthSource(input.source)
  ) {
    throw new Error("MCP OAuth grant input is invalid.");
  }
}

function validNow(now: () => Date): string {
  const value = now();
  if (!Number.isFinite(value.getTime())) {
    throw new Error("MCP OAuth grant clock is invalid.");
  }
  return value.toISOString();
}

function assertRollbackInput(userId: string, clientId: string, grantId: string, attemptId: string): void {
  if (!isUserId(userId) || !isClientId(clientId) || !isUuid(grantId) || !isUuid(attemptId)) {
    throw new Error("MCP OAuth approval rollback input is invalid.");
  }
}

function cloneGrant(grant: McpOAuthGrant): McpOAuthGrant {
  return { ...grant };
}

function isMcpOAuthSource(value: string): value is McpOAuthSource {
  return (MCP_OAUTH_SOURCES as readonly string[]).includes(value);
}

function isUserId(value: string): boolean {
  return isUuid(value);
}

function isUuid(value: string): boolean {
  return /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(
    value,
  );
}

function isClientId(value: string): boolean {
  return (
    value.length >= 1 &&
    value.length <= 512 &&
    value === value.trim() &&
    !/[\u0000-\u001f\u007f]/.test(value)
  );
}

function isApiKeyId(value: string): boolean {
  return /^[A-Za-z0-9_-]{1,128}$/.test(value);
}

function isTimestamp(value: string): boolean {
  return Number.isFinite(Date.parse(value));
}
