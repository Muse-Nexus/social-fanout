import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { createAnalytics } from "../src/lib/analytics.js";

describe("analytics key identity", () => {
  it("writes durable key ids and fingerprints to distinct columns", async () => {
    let requestCount = 0;
    let postedBody: BodyInit | null | undefined;
    const fetchMock: typeof fetch = async (_input, init) => {
      requestCount += 1;
      postedBody = init?.body;
      return new Response(null, { status: 201 });
    };
    const analytics = createAnalytics({
      supabaseUrl: "https://project.supabase.co/",
      supabaseServiceRoleKey: "service-role-key",
      fetchImpl: fetchMock,
    });

    analytics.record({
      eventType: "publish_succeeded",
      apiKeyId: "key-record-1",
      apiKeyFingerprint: "a".repeat(64),
      properties: { provider: "test" },
    });

    await vi.waitFor(() => expect(requestCount).toBe(1));
    expect(JSON.parse(String(postedBody))).toEqual([
      {
        event_type: "publish_succeeded",
        api_key_id: "key-record-1",
        api_key_fingerprint: "a".repeat(64),
        user_email: null,
        properties: { provider: "test" },
      },
    ]);
  });

  it("ships a nullable dual-column schema with only provable backfill joins", () => {
    const sql = readFileSync(
      new URL(
        "../supabase/migrations/20260812003000_analytics_key_identity.sql",
        import.meta.url,
      ),
      "utf8",
    );

    expect(sql).toMatch(
      /add column if not exists api_key_fingerprint text;/i,
    );
    expect(sql).toMatch(
      /create unique index if not exists api_keys_key_fingerprint_unique_idx\s+on public\.api_keys \(key_fingerprint\);/i,
    );
    expect(sql).toMatch(
      /create unique index if not exists api_keys_id_key_fingerprint_unique_idx\s+on public\.api_keys \(id, key_fingerprint\);/i,
    );
    expect(sql).toMatch(
      /events\.api_key_id = keys\.id[\s\S]*keys\.key_fingerprint is not null/i,
    );
    expect(sql).toMatch(
      /foreign key \(api_key_fingerprint\)[\s\S]*references public\.api_keys \(key_fingerprint\)/i,
    );
    expect(sql).toMatch(
      /foreign key \(api_key_id, api_key_fingerprint\)[\s\S]*references public\.api_keys \(id, key_fingerprint\)[\s\S]*match simple/i,
    );
    expect(sql).not.toMatch(/key_hash|spk_/i);
  });
});
