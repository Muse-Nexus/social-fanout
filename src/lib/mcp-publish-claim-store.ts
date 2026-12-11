import type { CallToolResult } from "@modelcontextprotocol/server";

const RECEIPT_KEY_PATTERN = /^mcp-confirm:[a-f0-9]{64}$/;
const USER_ID_PATTERN =
  /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const API_KEY_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const MIN_RETENTION_MS = 24 * 60 * 60_000;
const MAX_RESULT_BYTES = 256 * 1024;

export type McpPublishClaimBinding = {
  receiptKey: string;
  userId: string;
  oauthClientId: string;
  apiKeyId: string;
};

export type McpPublishClaimResult =
  | { status: "acquired" }
  | { status: "in_progress" }
  | { status: "completed"; result: CallToolResult };

export type CompleteMcpPublishClaimInput = McpPublishClaimBinding & {
  result: CallToolResult;
};

export type CompletedMcpPublishClaim = {
  status: "completed";
  result: CallToolResult;
};

export type McpPublishClaimStore = {
  /**
   * Atomically reserves one signed preflight receipt. Only the first caller may
   * dispatch a publish; exact concurrent/replayed callers observe in_progress
   * or the first durable completed result.
   */
  claim(input: McpPublishClaimBinding): Promise<McpPublishClaimResult>;
  /** Persist the first terminal tool result. Later completions return it unchanged. */
  complete(
    input: CompleteMcpPublishClaimInput,
  ): Promise<CompletedMcpPublishClaim>;
  checkReadiness(): Promise<void>;
};

export type MemoryMcpPublishClaimStoreOptions = {
  now?: () => number;
  /** Must retain every completed result for at least 24 hours. */
  retentionMs?: number;
};

export type SupabaseMcpPublishClaimStoreOptions = {
  url: string;
  serviceRoleKey: string;
  fetchImpl?: typeof fetch;
};

type MemoryClaim = McpPublishClaimBinding & {
  status: "in_progress" | "completed";
  result?: CallToolResult;
  retainUntilMs: number;
};

export function createMemoryMcpPublishClaimStore(
  options: MemoryMcpPublishClaimStoreOptions = {},
): McpPublishClaimStore {
  const now = options.now ?? Date.now;
  const retentionMs = options.retentionMs ?? MIN_RETENTION_MS;
  if (!Number.isFinite(retentionMs) || retentionMs < MIN_RETENTION_MS) {
    throw new Error("MCP publish claim retention must be at least 24 hours.");
  }
  const claims = new Map<string, MemoryClaim>();

  function pruneCompletedClaims(nowMs: number): void {
    for (const [receiptKey, claim] of claims) {
      // Never reclaim an ambiguous in-flight operation. Only a completed result
      // may be pruned, and never before the configured >=24-hour retention.
      if (claim.status === "completed" && claim.retainUntilMs <= nowMs) {
        claims.delete(receiptKey);
      }
    }
  }

  return {
    async claim(input) {
      assertBinding(input);
      const nowMs = validNow(now);
      pruneCompletedClaims(nowMs);
      const existing = claims.get(input.receiptKey);
      if (existing) {
        assertSameBinding(existing, input);
        if (existing.status === "completed" && existing.result) {
          return { status: "completed", result: cloneResult(existing.result) };
        }
        return { status: "in_progress" };
      }

      claims.set(input.receiptKey, {
        ...input,
        status: "in_progress",
        retainUntilMs: nowMs + retentionMs,
      });
      return { status: "acquired" };
    },

    async complete(input) {
      assertBinding(input);
      const result = normalizeResult(input.result);
      const existing = claims.get(input.receiptKey);
      if (!existing) {
        throw new Error("MCP publish receipt has not been claimed.");
      }
      assertSameBinding(existing, input);
      if (existing.status === "completed" && existing.result) {
        return { status: "completed", result: cloneResult(existing.result) };
      }

      existing.status = "completed";
      existing.result = result;
      existing.retainUntilMs = validNow(now) + retentionMs;
      return { status: "completed", result: cloneResult(result) };
    },

    async checkReadiness() {},
  };
}

export function createSupabaseMcpPublishClaimStore(
  options: SupabaseMcpPublishClaimStoreOptions,
): McpPublishClaimStore {
  if (!options.url.trim() || !options.serviceRoleKey.trim()) {
    throw new Error("Supabase MCP publish claim storage is not configured.");
  }
  const rpc = createRpcClient(options);

  return {
    async claim(input) {
      assertBinding(input);
      return parseClaimResult(
        await rpc("claim_mcp_publish", rpcBinding(input)),
      );
    },

    async complete(input) {
      assertBinding(input);
      const result = normalizeResult(input.result);
      const completed = parseClaimResult(
        await rpc("complete_mcp_publish", {
          ...rpcBinding(input),
          p_result: result,
        }),
      );
      if (completed.status !== "completed") {
        throw new Error("MCP publish completion response is invalid.");
      }
      return completed;
    },

    async checkReadiness() {
      if ((await rpc("mcp_publish_claims_ready", {})) !== true) {
        throw new Error("MCP publish claim schema is unavailable.");
      }
    },
  };
}

function rpcBinding(input: McpPublishClaimBinding): Record<string, unknown> {
  return {
    p_receipt_key: input.receiptKey,
    p_user_id: input.userId,
    p_oauth_client_id: input.oauthClientId,
    p_api_key_id: input.apiKeyId,
  };
}

function createRpcClient(options: SupabaseMcpPublishClaimStoreOptions) {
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
      // Never surface a PostgREST body: it may include schema or stored-result
      // details, while a missed claim must fail closed before publishing.
      throw new Error("MCP publish claim storage is unavailable.");
    }
  };
}

function parseClaimResult(value: unknown): McpPublishClaimResult {
  if (!isRecord(value)) {
    throw new Error("MCP publish claim response is invalid.");
  }
  if (value.status === "acquired") return { status: "acquired" };
  if (value.status === "in_progress") return { status: "in_progress" };
  if (value.status === "completed") {
    return { status: "completed", result: normalizeResult(value.result) };
  }
  throw new Error("MCP publish claim response is invalid.");
}

function assertBinding(input: McpPublishClaimBinding): void {
  if (
    !RECEIPT_KEY_PATTERN.test(input.receiptKey) ||
    !USER_ID_PATTERN.test(input.userId) ||
    !validClientId(input.oauthClientId) ||
    !API_KEY_ID_PATTERN.test(input.apiKeyId)
  ) {
    throw new Error("MCP publish claim binding is invalid.");
  }
}

function assertSameBinding(
  existing: McpPublishClaimBinding,
  requested: McpPublishClaimBinding,
): void {
  if (
    existing.userId !== requested.userId ||
    existing.oauthClientId !== requested.oauthClientId ||
    existing.apiKeyId !== requested.apiKeyId
  ) {
    throw new Error("MCP publish receipt is bound to another principal.");
  }
}

function validClientId(value: string): boolean {
  return (
    value.length >= 1 &&
    value.length <= 512 &&
    value === value.trim() &&
    !/[\u0000-\u001f\u007f]/.test(value)
  );
}

function normalizeResult(value: unknown): CallToolResult {
  let serialized: string;
  let parsed: unknown;
  try {
    serialized = JSON.stringify(value);
    if (
      !serialized ||
      Buffer.byteLength(serialized, "utf8") > MAX_RESULT_BYTES
    ) {
      throw new Error("invalid result");
    }
    parsed = JSON.parse(serialized) as unknown;
  } catch {
    throw new Error("MCP publish tool result is invalid.");
  }
  if (
    !isRecord(parsed) ||
    !Array.isArray(parsed.content) ||
    parsed.content.some(
      (item) => !isRecord(item) || typeof item.type !== "string",
    ) ||
    (parsed.isError !== undefined && typeof parsed.isError !== "boolean")
  ) {
    throw new Error("MCP publish tool result is invalid.");
  }
  return parsed as CallToolResult;
}

function cloneResult(result: CallToolResult): CallToolResult {
  return normalizeResult(result);
}

function validNow(now: () => number): number {
  const value = now();
  if (!Number.isFinite(value)) {
    throw new Error("MCP publish claim clock is invalid.");
  }
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
