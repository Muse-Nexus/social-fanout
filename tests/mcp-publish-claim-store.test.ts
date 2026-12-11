import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import {
  createMemoryMcpPublishClaimStore,
  createSupabaseMcpPublishClaimStore,
  type McpPublishClaimBinding,
} from "../src/lib/mcp-publish-claim-store.js";

const USER_ID = "00000000-0000-4000-8000-000000000001";
const RECEIPT_KEY = `mcp-confirm:${"a".repeat(64)}`;
const binding: McpPublishClaimBinding = {
  receiptKey: RECEIPT_KEY,
  userId: USER_ID,
  oauthClientId: "registered-claude-client",
  apiKeyId: "key-one",
};
const firstResult = {
  content: [{ type: "text" as const, text: '{"ok":true,"jobId":"job-1"}' }],
};
const laterResult = {
  isError: true as const,
  content: [{ type: "text" as const, text: "later result must not win" }],
};

const response = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" },
  });

describe("memory MCP publish claim store", () => {
  it("atomically lets only one concurrent caller acquire a receipt", async () => {
    const store = createMemoryMcpPublishClaimStore();
    const results = await Promise.all([
      store.claim(binding),
      store.claim(binding),
      store.claim(binding),
    ]);

    expect(
      results.filter((result) => result.status === "acquired"),
    ).toHaveLength(1);
    expect(
      results.filter((result) => result.status === "in_progress"),
    ).toHaveLength(2);
  });

  it("binds a receipt to the exact user, client, and API key", async () => {
    const store = createMemoryMcpPublishClaimStore();
    await store.claim(binding);

    for (const mismatch of [
      { ...binding, userId: "00000000-0000-4000-8000-000000000002" },
      { ...binding, oauthClientId: "registered-openai-client" },
      { ...binding, apiKeyId: "key-two" },
    ]) {
      await expect(store.claim(mismatch)).rejects.toThrow(
        "bound to another principal",
      );
    }
  });

  it("stores the first completion and returns it unchanged to every replay", async () => {
    const store = createMemoryMcpPublishClaimStore();
    await expect(store.claim(binding)).resolves.toEqual({ status: "acquired" });
    await expect(
      store.complete({ ...binding, result: firstResult }),
    ).resolves.toEqual({ status: "completed", result: firstResult });
    await expect(
      store.complete({ ...binding, result: laterResult }),
    ).resolves.toEqual({ status: "completed", result: firstResult });
    await expect(store.claim(binding)).resolves.toEqual({
      status: "completed",
      result: firstResult,
    });
  });

  it("fails closed on unclaimed completion, malformed bindings, and non-JSON results", async () => {
    const store = createMemoryMcpPublishClaimStore();
    await expect(
      store.complete({ ...binding, result: firstResult }),
    ).rejects.toThrow("has not been claimed");
    await expect(
      store.claim({ ...binding, receiptKey: "untrusted" }),
    ).rejects.toThrow("binding is invalid");
    await store.claim(binding);
    const cyclic: Record<string, unknown> = { content: [] };
    cyclic.self = cyclic;
    await expect(
      store.complete({
        ...binding,
        result: cyclic as typeof firstResult,
      }),
    ).rejects.toThrow("tool result is invalid");
  });

  it("rejects retention shorter than 24 hours", () => {
    expect(() =>
      createMemoryMcpPublishClaimStore({ retentionMs: 86_399_999 }),
    ).toThrow("at least 24 hours");
  });

  it("retains completed results for the full 24-hour minimum", async () => {
    let now = Date.parse("2026-09-26T00:00:00.000Z");
    const store = createMemoryMcpPublishClaimStore({ now: () => now });
    await store.claim(binding);
    await store.complete({ ...binding, result: firstResult });

    now += 86_399_999;
    await expect(store.claim(binding)).resolves.toEqual({
      status: "completed",
      result: firstResult,
    });
    now += 1;
    await expect(store.claim(binding)).resolves.toEqual({ status: "acquired" });
  });
});

describe("Supabase MCP publish claim store", () => {
  it("uses service-role RPCs for claim, first completion, and readiness", async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(response({ status: "acquired" }))
      .mockResolvedValueOnce(
        response({ status: "completed", result: firstResult }),
      )
      .mockResolvedValueOnce(response(true));
    const store = createSupabaseMcpPublishClaimStore({
      url: "https://database.example.invalid/",
      serviceRoleKey: "synthetic-service-role-key",
      fetchImpl,
    });

    await expect(store.claim(binding)).resolves.toEqual({ status: "acquired" });
    await expect(
      store.complete({ ...binding, result: firstResult }),
    ).resolves.toEqual({ status: "completed", result: firstResult });
    await expect(store.checkReadiness()).resolves.toBeUndefined();

    expect(fetchImpl.mock.calls.map(([input]) => String(input))).toEqual([
      "https://database.example.invalid/rest/v1/rpc/claim_mcp_publish",
      "https://database.example.invalid/rest/v1/rpc/complete_mcp_publish",
      "https://database.example.invalid/rest/v1/rpc/mcp_publish_claims_ready",
    ]);
    expect(JSON.parse(String(fetchImpl.mock.calls[0][1]?.body))).toEqual({
      p_receipt_key: RECEIPT_KEY,
      p_user_id: USER_ID,
      p_oauth_client_id: "registered-claude-client",
      p_api_key_id: "key-one",
    });
    expect(JSON.parse(String(fetchImpl.mock.calls[1][1]?.body))).toEqual({
      p_receipt_key: RECEIPT_KEY,
      p_user_id: USER_ID,
      p_oauth_client_id: "registered-claude-client",
      p_api_key_id: "key-one",
      p_result: firstResult,
    });
    for (const [, init] of fetchImpl.mock.calls) {
      const headers = new Headers(init?.headers);
      expect(headers.get("apikey")).toBe("synthetic-service-role-key");
      expect(headers.get("authorization")).toBe(
        "Bearer synthetic-service-role-key",
      );
    }
  });

  it("parses in-progress and completed replays", async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(response({ status: "in_progress" }))
      .mockResolvedValueOnce(
        response({ status: "completed", result: firstResult }),
      );
    const store = createSupabaseMcpPublishClaimStore({
      url: "https://database.example.invalid",
      serviceRoleKey: "synthetic-service-role-key",
      fetchImpl,
    });

    await expect(store.claim(binding)).resolves.toEqual({
      status: "in_progress",
    });
    await expect(store.claim(binding)).resolves.toEqual({
      status: "completed",
      result: firstResult,
    });
  });

  it("fails closed without exposing database or transport diagnostics", async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response("private synthetic database diagnostic", { status: 500 }),
      )
      .mockRejectedValueOnce(
        new Error("private synthetic transport diagnostic"),
      );
    const store = createSupabaseMcpPublishClaimStore({
      url: "https://database.example.invalid",
      serviceRoleKey: "synthetic-service-role-key",
      fetchImpl,
    });

    for (let attempt = 0; attempt < 2; attempt++) {
      await expect(store.claim(binding)).rejects.toThrow(
        /^MCP publish claim storage is unavailable\.$/,
      );
    }
  });

  it("rejects malformed replies and inputs before publish can proceed", async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(response({ status: "completed", result: null }))
      .mockResolvedValueOnce(response({ status: "unknown" }))
      .mockResolvedValueOnce(response(false));
    const store = createSupabaseMcpPublishClaimStore({
      url: "https://database.example.invalid",
      serviceRoleKey: "synthetic-service-role-key",
      fetchImpl,
    });

    await expect(store.claim(binding)).rejects.toThrow(
      "tool result is invalid",
    );
    await expect(store.claim(binding)).rejects.toThrow("response is invalid");
    await expect(store.checkReadiness()).rejects.toThrow(
      "schema is unavailable",
    );
    await expect(
      store.claim({ ...binding, oauthClientId: "bad\nclient" }),
    ).rejects.toThrow("binding is invalid");
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });
});

describe("MCP publish claim migration contract", () => {
  const migration = readFileSync(
    "supabase/migrations/20260926010000_mcp_oauth_grants.sql",
    "utf8",
  );
  const rollback = readFileSync(
    "supabase/rollback/20260926010000_mcp_oauth_grants.sql",
    "utf8",
  );

  it("atomically claims an active exact grant and never leases it for retry", () => {
    expect(migration).toMatch(/create table public\.mcp_publish_claims/i);
    expect(migration).toMatch(
      /pg_advisory_xact_lock\([\s\S]*socialfanout-mcp-publish/i,
    );
    expect(migration).toMatch(
      /grants\.user_id = p_user_id[\s\S]*grants\.oauth_client_id = p_oauth_client_id[\s\S]*grants\.api_key_id = p_api_key_id[\s\S]*grants\.revoked_at is null/i,
    );
    expect(migration).not.toMatch(/mcp_publish_claims[\s\S]*skip locked/i);
    expect(migration).not.toMatch(/delete from public\.mcp_publish_claims/i);
  });

  it("keeps first-write-wins results service-only for at least 24 hours", () => {
    expect(migration).toMatch(/retain_until[\s\S]*interval '24 hours'/i);
    expect(migration).toMatch(
      /if v_existing\.status = 'completed'[\s\S]*v_existing\.result/i,
    );
    expect(migration).toMatch(
      /alter table public\.mcp_publish_claims enable row level security/i,
    );
    expect(migration).toMatch(
      /revoke all on public\.mcp_publish_claims[\s\S]*public, anon, authenticated, service_role/i,
    );
    expect(migration).toMatch(
      /grant execute on function[\s\S]*public\.claim_mcp_publish[\s\S]*public\.complete_mcp_publish[\s\S]*to service_role/i,
    );
  });

  it("removes claim RPCs and rows in the explicit rollback", () => {
    expect(rollback).toMatch(
      /drop function if exists public\.mcp_publish_claims_ready/i,
    );
    expect(rollback).toMatch(
      /drop function if exists public\.complete_mcp_publish/i,
    );
    expect(rollback).toMatch(
      /drop function if exists public\.claim_mcp_publish/i,
    );
    expect(rollback).toMatch(
      /drop table if exists public\.mcp_publish_claims/i,
    );
  });
});
