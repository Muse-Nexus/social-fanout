import { describe, expect, it } from "vitest";
import { createMemoryConnectionsStore } from "../src/lib/connections-store.js";
import { createSupabaseConnectionsStore } from "../src/lib/supabase-connections-store.js";

const oldCredentials = {
  accessToken: "sandbox-access",
  refreshToken: "sandbox-refresh",
  sandbox: true,
  refreshExpiresAt: 123,
};
const oauthCredentials = { accessToken: "production-access", sandbox: false };

describe("memory scoped OAuth credential replacement", () => {
  it("replaces the whole payload without duplicating or relabeling the connection", async () => {
    const store = createMemoryConnectionsStore();
    const original = await store.create({
      apiKeyId: "owner",
      provider: "pinterest",
      handle: "@saved-handle",
      credentials: oldCredentials,
      brandLabel: "Saved brand",
      brandColor: "#c8440a",
      brandMetadata: { logoUrl: "https://example.invalid/logo.png" },
    });

    const result = await store.replaceCredentialsForOAuth!(
      original.id,
      "owner",
      "pinterest",
      oauthCredentials,
    );

    expect(result).toEqual({ ...original, updatedAt: expect.any(String) });
    expect(result).not.toHaveProperty("credentials");
    expect(await store.getCredentials(original.id)).toEqual(oauthCredentials);
    expect(await store.list("owner")).toEqual([result]);
    expect(oldCredentials.refreshToken).toBe("sandbox-refresh");
  });

  it.each([
    { owner: "other-owner", provider: "pinterest", reason: "another owner" },
    { owner: "", provider: "pinterest", reason: "an empty expected owner" },
    { owner: "owner", provider: "twitter", reason: "another provider" },
  ])(
    "denies $reason without changing credentials",
    async ({ owner, provider }) => {
      const store = createMemoryConnectionsStore();
      const original = await store.create({
        apiKeyId: "owner",
        provider: "pinterest",
        handle: "@saved-handle",
        credentials: oldCredentials,
      });

      await expect(
        store.replaceCredentialsForOAuth!(
          original.id,
          owner,
          provider,
          oauthCredentials,
        ),
      ).resolves.toBeUndefined();
      expect(await store.getCredentials(original.id)).toEqual(oldCredentials);
      expect(await store.list("owner")).toEqual([original]);
    },
  );

  it("does not claim an unowned connection", async () => {
    const store = createMemoryConnectionsStore();
    const original = await store.create({
      apiKeyId: "",
      provider: "pinterest",
      handle: "@saved-handle",
      credentials: oldCredentials,
    });

    await expect(
      store.replaceCredentialsForOAuth!(
        original.id,
        "owner",
        "pinterest",
        oauthCredentials,
      ),
    ).resolves.toBeUndefined();
    expect(await store.list("")).toEqual([original]);
    expect(await store.list("owner")).toEqual([]);
  });

  it("rejects a callback after the connection was re-homed", async () => {
    const store = createMemoryConnectionsStore();
    const original = await store.create({
      apiKeyId: "owner",
      provider: "pinterest",
      handle: "@saved-handle",
      credentials: oldCredentials,
    });
    await store.claim(original.id, "new-owner", ["owner"]);

    await expect(
      store.replaceCredentialsForOAuth!(
        original.id,
        "owner",
        "pinterest",
        oauthCredentials,
      ),
    ).resolves.toBeUndefined();
    expect(await store.getCredentials(original.id)).toEqual(oldCredentials);
    expect(await store.list("owner")).toEqual([]);
    expect(await store.list("new-owner")).toHaveLength(1);
  });

  it("does not revive a revoked connection", async () => {
    const store = createMemoryConnectionsStore();
    const revoked = await store.create({
      apiKeyId: "owner",
      provider: "pinterest",
      handle: "@saved-handle",
      credentials: oldCredentials,
    });
    const replacement = await store.create({
      apiKeyId: "old-owner",
      provider: "pinterest",
      handle: "@saved-handle",
      credentials: { accessToken: "other-token" },
    });
    await store.claim(replacement.id, "owner", ["old-owner"]);

    await expect(
      store.replaceCredentialsForOAuth!(
        revoked.id,
        "owner",
        "pinterest",
        oauthCredentials,
      ),
    ).resolves.toBeUndefined();
    expect(await store.getCredentials(revoked.id)).toBeUndefined();
    expect((await store.list("owner")).map((row) => row.id)).toEqual([
      replacement.id,
    ]);
    expect(await store.getCredentials(replacement.id)).toEqual({
      accessToken: "other-token",
    });
  });

  it("does not recreate a deleted or missing connection", async () => {
    const store = createMemoryConnectionsStore();
    const original = await store.create({
      apiKeyId: "owner",
      provider: "pinterest",
      handle: "@saved-handle",
      credentials: oldCredentials,
    });
    await store.delete(original.id, "owner");

    for (const id of [original.id, "missing-connection"]) {
      await expect(
        store.replaceCredentialsForOAuth!(
          id,
          "owner",
          "pinterest",
          oauthCredentials,
        ),
      ).resolves.toBeUndefined();
      expect(await store.getCredentials(id)).toBeUndefined();
    }
    expect(await store.list("owner")).toEqual([]);
  });

  it("denies replacement while a deletion scope is locked", async () => {
    const store = createMemoryConnectionsStore();
    const original = await store.create({
      apiKeyId: "owner",
      provider: "instagram_comments",
      handle: "@saved-handle",
      credentials: oldCredentials,
    });
    let release!: () => void;
    const pendingEffect = new Promise<void>((resolve) => {
      release = resolve;
    });
    const deletion = store.runIfCurrentInstagramCommentDeletionScope!(
      { id: original.id, expectedApiKeyId: "owner" },
      () => pendingEffect,
    );

    try {
      await expect(
        store.replaceCredentialsForOAuth!(
          original.id,
          "owner",
          "instagram_comments",
          oauthCredentials,
        ),
      ).resolves.toBeUndefined();
      expect(await store.getCredentials(original.id)).toEqual(oldCredentials);
    } finally {
      release();
      await deletion;
    }
    await expect(
      store.replaceCredentialsForOAuth!(
        original.id,
        "owner",
        "instagram_comments",
        oauthCredentials,
      ),
    ).resolves.toMatchObject({ id: original.id });
  });
});

type ConnectionRow = {
  id: string;
  api_key_id: string;
  provider: string;
  handle: string;
  status: "active" | "revoked";
  credentials: Record<string, unknown>;
  brand_label: string;
  brand_color: string;
  brand_metadata: Record<string, unknown>;
  created_at: string;
  updated_at: string;
};

function connectionRow(): ConnectionRow {
  return {
    id: "connection-id",
    api_key_id: "owner",
    provider: "pinterest",
    handle: "@saved-handle",
    status: "active",
    credentials: { ...oldCredentials },
    brand_label: "Saved brand",
    brand_color: "#c8440a",
    brand_metadata: { logoUrl: "https://example.invalid/logo.png" },
    created_at: "2026-08-31T00:00:00.000Z",
    updated_at: "2026-08-31T00:00:00.000Z",
  };
}

function scopedSupabaseFixture(initial?: ConnectionRow, failureStatus?: number) {
  let current = initial;
  const calls: Array<{ url: URL; init: RequestInit }> = [];
  const store = createSupabaseConnectionsStore({
    url: "https://example.supabase.co",
    serviceRoleKey: "synthetic-service-role",
    fetchImpl: (async (input: string | URL | Request, init: RequestInit) => {
      const url = new URL(String(input));
      calls.push({ url, init });
      if (failureStatus) {
        return new Response(JSON.stringify({ code: "P0001" }), {
          status: failureStatus,
        });
      }
      if (init.method !== "PATCH") {
        throw new Error("Expected one conditional PATCH only");
      }
      const matches =
        current &&
        (["id", "api_key_id", "provider", "status"] as const).every(
          (column) =>
            url.searchParams.get(column) === `eq.${current![column]}`,
        );
      if (!matches) return new Response("[]", { status: 200 });
      const body = JSON.parse(String(init.body)) as Partial<ConnectionRow>;
      current = { ...current!, ...body };
      return new Response(JSON.stringify([current]), { status: 200 });
    }) as typeof fetch,
  });
  return { store, calls, current: () => current };
}

describe("Supabase scoped OAuth credential replacement", () => {
  it("uses one fully scoped PATCH and preserves row identity and labels", async () => {
    const original = connectionRow();
    const fixture = scopedSupabaseFixture(original);
    const result = await fixture.store.replaceCredentialsForOAuth!(
      original.id,
      original.api_key_id,
      original.provider,
      oauthCredentials,
    );

    expect(fixture.calls).toHaveLength(1);
    const { url, init } = fixture.calls[0];
    expect(init.method).toBe("PATCH");
    expect(url.pathname).toBe("/rest/v1/connections");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      id: "eq.connection-id",
      api_key_id: "eq.owner",
      provider: "eq.pinterest",
      status: "eq.active",
      select: "*",
    });
    expect(new Headers(init.headers).get("Prefer")).toBe("return=representation");
    expect(JSON.parse(String(init.body))).toEqual({
      credentials: oauthCredentials,
      updated_at: expect.any(String),
    });
    expect(fixture.current()).toEqual({
      ...original,
      credentials: oauthCredentials,
      updated_at: expect.any(String),
    });
    expect(result).toEqual({
      id: original.id,
      apiKeyId: original.api_key_id,
      provider: original.provider,
      handle: original.handle,
      status: "active",
      brandLabel: original.brand_label,
      brandColor: original.brand_color,
      brandMetadata: original.brand_metadata,
      createdAt: original.created_at,
      updatedAt: expect.any(String),
    });
    expect(result).not.toHaveProperty("credentials");
  });

  it.each([
    { reason: "re-owned", changes: { api_key_id: "new-owner" } },
    { reason: "wrong provider", changes: { provider: "twitter" } },
    { reason: "revoked", changes: { status: "revoked" as const } },
    { reason: "wrong id", changes: { id: "another-connection" } },
    { reason: "unowned", changes: { api_key_id: "" } },
    { reason: "deleted", changes: undefined },
  ])(
    "returns undefined for a $reason row with no insert or retry",
    async ({ changes }) => {
      const original = changes ? { ...connectionRow(), ...changes } : undefined;
      const fixture = scopedSupabaseFixture(original);

      await expect(
        fixture.store.replaceCredentialsForOAuth!(
          "connection-id",
          "owner",
          "pinterest",
          oauthCredentials,
        ),
      ).resolves.toBeUndefined();
      expect(fixture.calls).toHaveLength(1);
      expect(fixture.calls[0].init.method).toBe("PATCH");
      expect(fixture.current()).toEqual(original);
    },
  );

  it("encodes the id, owner, and provider without broadening the conditional query", async () => {
    const original = {
      ...connectionRow(),
      id: "id&status=neq.revoked",
      api_key_id: "owner+key&api_key_id=neq.other",
      provider: "provider&status=neq.active",
    };
    const fixture = scopedSupabaseFixture(original);

    await fixture.store.replaceCredentialsForOAuth!(
      original.id,
      original.api_key_id,
      original.provider,
      oauthCredentials,
    );

    const params = fixture.calls[0].url.searchParams;
    expect(params.getAll("id")).toEqual([`eq.${original.id}`]);
    expect(params.getAll("api_key_id")).toEqual([`eq.${original.api_key_id}`]);
    expect(params.getAll("provider")).toEqual([`eq.${original.provider}`]);
    expect(params.getAll("status")).toEqual(["eq.active"]);
  });

  it("propagates a database rejection without retrying or inserting", async () => {
    const original = connectionRow();
    const fixture = scopedSupabaseFixture(original, 409);

    await expect(
      fixture.store.replaceCredentialsForOAuth!(
        original.id,
        "owner",
        "pinterest",
        oauthCredentials,
      ),
    ).rejects.toThrow("Supabase PATCH connections failed (409) [code=P0001]");
    expect(fixture.calls).toHaveLength(1);
    expect(fixture.current()).toEqual(original);
  });
});
