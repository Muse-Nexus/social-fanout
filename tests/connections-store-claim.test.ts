import { describe, expect, it } from "vitest";
import { createMemoryConnectionsStore } from "../src/lib/connections-store.js";
import { createSupabaseConnectionsStore } from "../src/lib/supabase-connections-store.js";

const creds = { accessToken: "tok" };

describe("ConnectionsStore.claim re-homing", () => {
  it("re-homes a connection onto the active key when the caller owns the old fingerprint", async () => {
    const store = createMemoryConnectionsStore();
    const conn = await store.create({
      apiKeyId: "fpOld",
      provider: "meta",
      handle: "Sample Person",
      credentials: creds,
    });

    // Active key is fpNew; the user also owns fpOld. The connection was filed
    // under fpOld (e.g. a pre-fingerprint key during OAuth) — claim must move it.
    const claimed = await store.claim(conn.id, "fpNew", ["fpOld", "fpNew"]);

    expect(claimed?.apiKeyId).toBe("fpNew");
    // Now visible under the active key, not the old one.
    expect((await store.list("fpNew")).map((c) => c.id)).toContain(conn.id);
    expect((await store.list("fpOld")).map((c) => c.id)).not.toContain(conn.id);
  });

  it("revokes a stale active row under the target key so the unique index does not block the move", async () => {
    const store = createMemoryConnectionsStore();
    const stale = await store.create({
      apiKeyId: "fpNew",
      provider: "meta",
      handle: "Sample Person",
      credentials: creds,
    });
    const fresh = await store.create({
      apiKeyId: "fpOld",
      provider: "meta",
      handle: "Sample Person",
      credentials: creds,
    });

    const claimed = await store.claim(fresh.id, "fpNew", ["fpOld", "fpNew"]);
    expect(claimed?.apiKeyId).toBe("fpNew");

    // Exactly one active meta connection under the active key — the fresh one.
    const active = await store.list("fpNew");
    expect(active.map((c) => c.id)).toEqual([fresh.id]);
    expect(active.map((c) => c.id)).not.toContain(stale.id);
  });

  it("refuses to re-home a connection the caller does not own (security)", async () => {
    const store = createMemoryConnectionsStore();
    const other = await store.create({
      apiKeyId: "fpSomeoneElse",
      provider: "meta",
      handle: "Someone Else",
      credentials: creds,
    });

    // Caller owns only fpNew — must not be able to claim a stranger's row by id.
    const claimed = await store.claim(other.id, "fpNew", ["fpNew"]);
    expect(claimed).toBeUndefined();
    expect((await store.list("fpNew")).map((c) => c.id)).not.toContain(other.id);
  });

  it("preserves legacy behavior: no allow-list means only same-owner claims succeed", async () => {
    const store = createMemoryConnectionsStore();
    const conn = await store.create({
      apiKeyId: "fpA",
      provider: "bluesky",
      handle: "h",
      credentials: creds,
    });

    // Mismatched owner, no allow-list -> refused (unchanged old semantics).
    expect(await store.claim(conn.id, "fpB")).toBeUndefined();
    // Same owner -> succeeds (idempotent).
    expect((await store.claim(conn.id, "fpA"))?.apiKeyId).toBe("fpA");
  });

  it("never claims a connection filed under an empty owner, even with an allow-list", async () => {
    const store = createMemoryConnectionsStore();
    const orphan = await store.create({
      apiKeyId: "",
      provider: "meta",
      handle: "Legacy orphan",
      credentials: creds,
    });

    expect(await store.claim(orphan.id, "fpAnyone")).toBeUndefined();
    expect(await store.claim(orphan.id, "fpAnyone", ["fpAnyone", ""])).toBeUndefined();
    expect((await store.list("fpAnyone")).map((c) => c.id)).not.toContain(orphan.id);
    expect(await store.getCredentials(orphan.id)).toEqual(creds);
    expect((await store.list("")).map((c) => c.apiKeyId)).toEqual([""]);
  });

  it("never re-homes an empty-owner row in the Supabase store", async () => {
    const calls: Array<{ method: string; url: string }> = [];
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ method: init?.method ?? "GET", url: String(url) });
      return new Response(
        JSON.stringify([
          {
            id: "conn_orphan",
            api_key_id: "",
            provider: "meta",
            handle: "Legacy orphan",
            status: "active",
            credentials: creds,
            created_at: "2026-05-10T00:00:00.000Z",
            updated_at: "2026-05-10T00:00:00.000Z",
          },
        ]),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as typeof fetch;
    const store = createSupabaseConnectionsStore({
      url: "https://example.supabase.co",
      serviceRoleKey: "service-role",
      fetchImpl,
    });

    await expect(
      store.claim("conn_orphan", "fpAnyone", ["fpAnyone", ""]),
    ).resolves.toBeUndefined();
    // Only the ownership read ran; no PATCH moved the row or revoked others.
    expect(calls).toHaveLength(1);
    expect(calls[0]?.method).toBe("GET");
    expect(new URL(calls[0]!.url).searchParams.get("id")).toBe("eq.conn_orphan");
  });
});
