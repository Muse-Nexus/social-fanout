import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import {
  createMemoryMcpOAuthGrantStore,
  createSupabaseMcpOAuthGrantStore,
  type McpOAuthGrant,
  type UpsertActiveMcpOAuthGrantInput,
} from "../src/lib/mcp-oauth-grant-store.js";

const USER_ID = "00000000-0000-4000-8000-000000000001";
const OTHER_USER_ID = "00000000-0000-4000-8000-000000000002";
const CLIENT_ID = "registered-claude-client";
const OTHER_CLIENT_ID = "registered-openai-client";

const firstInput: UpsertActiveMcpOAuthGrantInput = {
  userId: USER_ID,
  oauthClientId: CLIENT_ID,
  apiKeyId: "key-one",
  source: "claude",
};

const row = (
  overrides: Partial<Record<string, unknown>> = {},
): Record<string, unknown> => ({
  id: "00000000-0000-4000-8000-000000000010",
  user_id: USER_ID,
  oauth_client_id: CLIENT_ID,
  api_key_id: "key-one",
  source: "claude",
  approved_at: "2026-09-25T20:00:00.000Z",
  approval_attempt_id: "00000000-0000-4000-8000-000000000020",
  revoked_at: null,
  ...overrides,
});

const response = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" },
  });

describe("memory MCP OAuth grant store", () => {
  it("keeps one active binding, makes exact approval idempotent, and preserves revoked history", async () => {
    const times = [
      "2026-09-25T20:00:00.000Z",
      "2026-09-25T20:01:00.000Z",
      "2026-09-25T20:02:00.000Z",
    ];
    const store = createMemoryMcpOAuthGrantStore({
      now: () => new Date(times.shift() ?? "invalid"),
      isOwnedApiKeyActive: async (userId, apiKeyId) =>
        userId === USER_ID && ["key-one", "key-two"].includes(apiKeyId),
    });

    const first = await store.upsertActive(firstInput);
    const replay = await store.upsertActive(firstInput);
    expect(replay).toEqual({ ...first, approvalAttemptId: replay.approvalAttemptId });
    expect(replay.approvalAttemptId).not.toBe(first.approvalAttemptId);

    const replacement = await store.upsertActive({
      ...firstInput,
      apiKeyId: "key-two",
    });
    expect(replacement.id).not.toBe(first.id);
    expect(await store.getActive(USER_ID, CLIENT_ID)).toEqual(replacement);

    const history = await store.list(USER_ID);
    expect(history).toHaveLength(2);
    expect(history.filter((grant) => grant.revokedAt === null)).toEqual([
      replacement,
    ]);
    expect(history.find((grant) => grant.id === first.id)?.revokedAt).toBe(
      replacement.approvedAt,
    );

    const revoked = await store.revokeActive(USER_ID, CLIENT_ID);
    expect(revoked?.revokedAt).toBe("2026-09-25T20:02:00.000Z");
    await expect(store.getActive(USER_ID, CLIENT_ID)).resolves.toBeUndefined();
    await expect(store.revokeActive(USER_ID, CLIENT_ID)).resolves.toBeUndefined();
    expect(await store.list(USER_ID)).toHaveLength(2);
  });

  it("isolates users and clients and rechecks key ownership for every active lookup", async () => {
    let owned = true;
    const store = createMemoryMcpOAuthGrantStore({
      isOwnedApiKeyActive: async (userId, apiKeyId) =>
        owned && userId === USER_ID && apiKeyId === "key-one",
    });
    await store.upsertActive(firstInput);
    expect(await store.getActive(USER_ID, OTHER_CLIENT_ID)).toBeUndefined();
    expect(await store.getActive(OTHER_USER_ID, CLIENT_ID)).toBeUndefined();

    owned = false;
    expect(await store.getActive(USER_ID, CLIENT_ID)).toBeUndefined();
    await expect(
      store.upsertActive({ ...firstInput, apiKeyId: "foreign-key" }),
    ).rejects.toThrow("unavailable or not owned");
  });

  it("fences concurrent approvals so only the final binding remains active", async () => {
    const store = createMemoryMcpOAuthGrantStore({
      isOwnedApiKeyActive: async () => true,
    });
    await Promise.all([
      store.upsertActive(firstInput),
      store.upsertActive({
        ...firstInput,
        apiKeyId: "key-two",
        source: "openai",
      }),
    ]);
    const history = await store.list(USER_ID);
    expect(history).toHaveLength(2);
    expect(history.filter((grant) => grant.revokedAt === null)).toHaveLength(1);
  });

  it("atomically restores the immediately preceding binding and preserves history", async () => {
    const store = createMemoryMcpOAuthGrantStore();
    const prior = await store.upsertActive(firstInput);
    const attempted = await store.upsertActive({ ...firstInput, apiKeyId: "key-two" });
    await store.rollbackFailedApproval(USER_ID, CLIENT_ID, attempted.id, attempted.approvalAttemptId);
    const restored = await store.getActive(USER_ID, CLIENT_ID);
    expect(restored).toMatchObject({ apiKeyId: prior.apiKeyId, source: prior.source });
    expect(restored?.id).not.toBe(prior.id);
    expect(await store.list(USER_ID)).toHaveLength(3);
  });

  it.each(["disconnect", "different-key", "same-key"])("never overwrites a newer %s decision", async (decision) => {
    const store = createMemoryMcpOAuthGrantStore();
    const attempted = await store.upsertActive(firstInput);
    if (decision === "disconnect") await store.revokeActive(USER_ID, CLIENT_ID);
    else await store.upsertActive({ ...firstInput, apiKeyId: decision === "same-key" ? "key-one" : "key-two" });
    const newer = await store.getActive(USER_ID, CLIENT_ID);
    await store.rollbackFailedApproval(USER_ID, CLIENT_ID, attempted.id, attempted.approvalAttemptId);
    expect(await store.getActive(USER_ID, CLIENT_ID)).toEqual(newer);
  });

  it("serializes Disconnect behind an in-flight restore without resurrecting access", async () => {
    let releaseCheck: () => void = () => {};
    let signalCheck: () => void = () => {};
    const checkEntered = new Promise<void>((resolve) => { signalCheck = resolve; });
    const checkRelease = new Promise<void>((resolve) => { releaseCheck = resolve; });
    let blockCheck = false;
    const store = createMemoryMcpOAuthGrantStore({ isOwnedApiKeyActive: async () => {
      if (blockCheck) { signalCheck(); await checkRelease; }
      return true;
    } });
    await store.upsertActive(firstInput);
    const attempted = await store.upsertActive({ ...firstInput, apiKeyId: "key-two" });
    blockCheck = true;
    const restoring = store.rollbackFailedApproval(USER_ID, CLIENT_ID, attempted.id, attempted.approvalAttemptId);
    await checkEntered;
    const disconnecting = store.revokeActive(USER_ID, CLIENT_ID);
    releaseCheck();
    await Promise.all([restoring, disconnecting]);
    expect(await store.getActive(USER_ID, CLIENT_ID)).toBeUndefined();
  });

  it("does not restore a prior key that is no longer owned and active", async () => {
    let priorUsable = true;
    const store = createMemoryMcpOAuthGrantStore({ isOwnedApiKeyActive: async (_user, key) => key !== "key-one" || priorUsable });
    await store.upsertActive(firstInput);
    const attempted = await store.upsertActive({ ...firstInput, apiKeyId: "key-two" });
    priorUsable = false;
    await store.rollbackFailedApproval(USER_ID, CLIENT_ID, attempted.id, attempted.approvalAttemptId);
    expect(await store.getActive(USER_ID, CLIENT_ID)).toBeUndefined();
  });

  it.each([
    { ...firstInput, userId: "not-a-uuid" },
    { ...firstInput, oauthClientId: "" },
    { ...firstInput, oauthClientId: " client" },
    { ...firstInput, oauthClientId: "client\nheader" },
    { ...firstInput, apiKeyId: "bad/key" },
    { ...firstInput, source: "chatgpt" as "claude" },
  ])("rejects malformed approval input %#", async (input) => {
    const store = createMemoryMcpOAuthGrantStore();
    await expect(store.upsertActive(input)).rejects.toThrow(
      "MCP OAuth grant input is invalid",
    );
  });
});

describe("Supabase MCP OAuth grant store", () => {
  it("uses one revision-fenced RPC for failed approval compensation", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(response(null));
    const store = createSupabaseMcpOAuthGrantStore({ url: "https://database.example.invalid", serviceRoleKey: "synthetic-service-role-key", fetchImpl });
    const grant = row();
    await store.rollbackFailedApproval(USER_ID, CLIENT_ID, String(grant.id), String(grant.approval_attempt_id));
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(String(fetchImpl.mock.calls[0][0])).toMatch(/\/rollback_failed_mcp_oauth_approval$/);
    expect(JSON.parse(String(fetchImpl.mock.calls[0][1]?.body))).toEqual({
      p_user_id: USER_ID, p_oauth_client_id: CLIENT_ID,
      p_attempted_grant_id: grant.id, p_approval_attempt_id: grant.approval_attempt_id,
    });
  });
  it("uses service-role RPCs for approval, lookup, revocation, history, and readiness", async () => {
    const active = row();
    const revoked = row({ revoked_at: "2026-09-25T20:02:00.000Z" });
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(response(active))
      .mockResolvedValueOnce(response(active))
      .mockResolvedValueOnce(response(revoked))
      .mockResolvedValueOnce(response([revoked]))
      .mockResolvedValueOnce(response(true));
    const store = createSupabaseMcpOAuthGrantStore({
      url: "https://database.example.invalid/",
      serviceRoleKey: "synthetic-service-role-key",
      fetchImpl,
    });

    expect(await store.upsertActive(firstInput)).toMatchObject({
      userId: USER_ID,
      oauthClientId: CLIENT_ID,
      apiKeyId: "key-one",
      source: "claude",
      revokedAt: null,
    });
    await expect(store.getActive(USER_ID, CLIENT_ID)).resolves.toMatchObject({
      apiKeyId: "key-one",
    });
    await expect(store.revokeActive(USER_ID, CLIENT_ID)).resolves.toMatchObject(
      { revokedAt: "2026-09-25T20:02:00.000Z" },
    );
    await expect(store.list(USER_ID)).resolves.toHaveLength(1);
    await expect(store.checkReadiness()).resolves.toBeUndefined();

    expect(
      fetchImpl.mock.calls.map(([input]) => String(input)),
    ).toEqual([
      "https://database.example.invalid/rest/v1/rpc/upsert_mcp_oauth_grant",
      "https://database.example.invalid/rest/v1/rpc/get_active_mcp_oauth_grant",
      "https://database.example.invalid/rest/v1/rpc/revoke_mcp_oauth_grant",
      "https://database.example.invalid/rest/v1/rpc/list_mcp_oauth_grants",
      "https://database.example.invalid/rest/v1/rpc/mcp_oauth_grants_ready",
    ]);
    expect(JSON.parse(String(fetchImpl.mock.calls[0][1]?.body))).toEqual({
      p_user_id: USER_ID,
      p_oauth_client_id: CLIENT_ID,
      p_api_key_id: "key-one",
      p_source: "claude",
    });
    for (const [, init] of fetchImpl.mock.calls) {
      const headers = new Headers(init?.headers);
      expect(headers.get("apikey")).toBe("synthetic-service-role-key");
      expect(headers.get("authorization")).toBe(
        "Bearer synthetic-service-role-key",
      );
    }
  });

  it("fails closed on missing and malformed RPC replies", async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(response(null))
      .mockResolvedValueOnce(response(null))
      .mockResolvedValueOnce(response({ ...row(), source: "spoofed" }))
      .mockResolvedValueOnce(response({}))
      .mockResolvedValueOnce(response(false));
    const store = createSupabaseMcpOAuthGrantStore({
      url: "https://database.example.invalid",
      serviceRoleKey: "synthetic-service-role-key",
      fetchImpl,
    });

    await expect(store.getActive(USER_ID, CLIENT_ID)).resolves.toBeUndefined();
    await expect(store.revokeActive(USER_ID, CLIENT_ID)).resolves.toBeUndefined();
    await expect(store.upsertActive(firstInput)).rejects.toThrow(
      "response is invalid",
    );
    await expect(store.list(USER_ID)).rejects.toThrow(
      "history response is invalid",
    );
    await expect(store.checkReadiness()).rejects.toThrow(
      "schema is unavailable",
    );
  });

  it("does not expose database or transport diagnostics", async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response("private synthetic database diagnostic", { status: 500 }),
      )
      .mockRejectedValueOnce(
        new Error("private synthetic transport diagnostic"),
      );
    const store = createSupabaseMcpOAuthGrantStore({
      url: "https://database.example.invalid",
      serviceRoleKey: "synthetic-service-role-key",
      fetchImpl,
    });
    for (let attempt = 0; attempt < 2; attempt++) {
      await expect(store.upsertActive(firstInput)).rejects.toThrow(
        /^MCP OAuth grant storage is unavailable\.$/,
      );
    }
  });

  it("rejects malformed identities before contacting Supabase", async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const store = createSupabaseMcpOAuthGrantStore({
      url: "https://database.example.invalid",
      serviceRoleKey: "synthetic-service-role-key",
      fetchImpl,
    });
    await expect(store.getActive("not-a-uuid", CLIENT_ID)).resolves.toBeUndefined();
    await expect(store.revokeActive(USER_ID, "bad\nclient")).resolves.toBeUndefined();
    await expect(store.list("not-a-uuid")).resolves.toEqual([]);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe("MCP OAuth grant migration contract", () => {
  const migration = readFileSync(
    "supabase/migrations/20260926010000_mcp_oauth_grants.sql",
    "utf8",
  );
  const rollback = readFileSync(
    "supabase/rollback/20260926010000_mcp_oauth_grants.sql",
    "utf8",
  );

  it("keeps one active fixed owned-key grant and preserves revoked rows", () => {
    expect(migration).toMatch(/create table public\.mcp_oauth_grants/i);
    expect(migration).toMatch(/api_key_id text not null references public\.api_keys\(id\) on delete restrict/i);
    expect(migration).toMatch(/source in \('claude', 'openai', 'other'\)/i);
    expect(migration).toMatch(/unique index mcp_oauth_grants_one_active_client_idx[\s\S]*where revoked_at is null/i);
    expect(migration).toMatch(/keys\.user_id = p_user_id[\s\S]*keys\.revoked_at is not null/i);
    expect(migration).toMatch(/set revoked_at = v_now/i);
    expect(migration).not.toMatch(/delete from public\.mcp_oauth_grants/i);
    expect(migration).toMatch(
      /create trigger api_keys_revoke_mcp_oauth_grants[\s\S]*after update of revoked_at on public\.api_keys/i,
    );
    expect(migration).toMatch(
      /where api_key_id = new\.id and revoked_at is null/i,
    );
  });

  it("keeps the table behind RLS and service-role-only RPCs", () => {
    expect(migration).toMatch(/alter table public\.mcp_oauth_grants enable row level security/i);
    expect(migration).toMatch(/revoke all on public\.mcp_oauth_grants[\s\S]*public, anon, authenticated, service_role/i);
    expect(migration).toMatch(/grant execute on function[\s\S]*to service_role/i);
    expect(migration).not.toMatch(/create policy/i);
  });

  it("defines but does not enable an active-grant-only MCP token hook", () => {
    expect(migration).toMatch(/create function public\.socialfanout_mcp_access_token_hook\(event jsonb\)/i);
    expect(migration).toContain("https://socialfanout.com/mcp");
    expect(migration).toContain("'{mcp_source}'");
    expect(migration).toMatch(/grants\.revoked_at is null/i);
    expect(migration).toMatch(/keys\.revoked_at is null/i);
    expect(migration).toMatch(/grants\.oauth_client_id = v_client_id/i);
    expect(migration).toMatch(
      /coalesce\([\s\S]*event->'claims'->>'client_id'[\s\S]*event->>'client_id'[\s\S]*\)/i,
    );
    expect(migration).toMatch(/grant execute on function public\.socialfanout_mcp_access_token_hook\(jsonb\)[\s\S]*to supabase_auth_admin/i);
    expect(migration).not.toMatch(/auth\.hook|enabled\s*=\s*true|pg-functions:\/\//i);
  });

  it("ships an explicit rollback that warns about hook disablement and history loss", () => {
    expect(rollback).toMatch(/Disable socialfanout_mcp_access_token_hook/i);
    expect(rollback).toMatch(/including revoked audit[\s\S]*history/i);
    expect(rollback).toMatch(/drop table if exists public\.mcp_oauth_grants/i);
    expect(rollback).toMatch(
      /drop trigger if exists api_keys_revoke_mcp_oauth_grants on public\.api_keys/i,
    );
  });
});

// Compile-time assertion that the public shape remains content- and secret-free.
const _grantShape: McpOAuthGrant = {
  id: "00000000-0000-4000-8000-000000000010",
  userId: USER_ID,
  oauthClientId: CLIENT_ID,
  apiKeyId: "key-one",
  source: "other",
  approvalAttemptId: "00000000-0000-4000-8000-000000000020",
  approvedAt: "2026-09-25T20:00:00.000Z",
  revokedAt: null,
};
void _grantShape;
