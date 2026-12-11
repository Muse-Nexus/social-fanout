import { describe, expect, it } from "vitest";
import { createSupabaseConnectionsStore } from "../src/lib/supabase-connections-store.js";

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
  } as unknown as Response;
}

describe("supabase updateCredentials", () => {
  it("merges the patch onto the freshest row and retries once on an optimistic conflict", async () => {
    // Server-side row state the fake PostgREST endpoint reads and mutates.
    let current = {
      credentials: {
        accessToken: "old",
        refreshToken: "r1",
        scope: "pins:write",
      } as Record<string, unknown>,
      updated_at: "t2",
    };
    let getCount = 0;
    let patchCount = 0;

    const fetchImpl = (async (url: string, init: RequestInit) => {
      const u = new URL(url);
      if (init.method === "GET") {
        getCount += 1;
        // First read hands out a STALE updated_at to force one conflict;
        // later reads reflect the row's real version.
        const updated_at = getCount === 1 ? "t1" : current.updated_at;
        return jsonResponse([{ credentials: current.credentials, updated_at }]);
      }
      if (init.method === "PATCH") {
        patchCount += 1;
        const body = JSON.parse(String(init.body)) as {
          credentials: Record<string, unknown>;
        };
        const guard = u.searchParams.get("updated_at"); // "eq.t1" | null
        if (guard && guard !== `eq.${current.updated_at}`) {
          return jsonResponse([]); // optimistic conflict: zero rows matched
        }
        current = { credentials: body.credentials, updated_at: "t3" };
        return jsonResponse([{ id: "conn1" }]);
      }
      return jsonResponse([]);
    }) as unknown as typeof fetch;

    const store = createSupabaseConnectionsStore({
      url: "https://example.supabase.co",
      serviceRoleKey: "service-role",
      fetchImpl,
    });

    await store.updateCredentials!("conn1", {
      accessToken: "new",
      refreshedAt: 42,
    });

    // Retried exactly once after the forced conflict.
    expect(getCount).toBe(2);
    expect(patchCount).toBe(2);
    // Patch merged onto the row: rotated token applied, scope + refresh token
    // preserved (the bug this fixes would have dropped them).
    expect(current.credentials).toEqual({
      accessToken: "new",
      refreshToken: "r1",
      scope: "pins:write",
      refreshedAt: 42,
    });
  });

  it("stops without writing when the connection is gone or revoked", async () => {
    let getCount = 0;
    let patchCount = 0;
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      if (init.method === "GET") {
        getCount += 1;
        return jsonResponse([]); // no active row
      }
      patchCount += 1;
      return jsonResponse([{ id: "x" }]);
    }) as unknown as typeof fetch;

    const store = createSupabaseConnectionsStore({
      url: "https://example.supabase.co",
      serviceRoleKey: "service-role",
      fetchImpl,
    });

    await store.updateCredentials!("missing", { accessToken: "new" });
    expect(getCount).toBe(1);
    expect(patchCount).toBe(0);
  });

  it("never drops the row-version guard when optimistic conflicts are exhausted", async () => {
    let read = 0;
    const guards: Array<string | null> = [];
    const fetchImpl = (async (url: string, init: RequestInit) => {
      if (init.method === "GET") {
        read += 1;
        return jsonResponse([
          {
            credentials: { accessToken: "current-token" },
            updated_at: `version-${read}`,
          },
        ]);
      }
      guards.push(new URL(url).searchParams.get("updated_at"));
      return jsonResponse([]);
    }) as unknown as typeof fetch;
    const store = createSupabaseConnectionsStore({
      url: "https://example.supabase.co",
      serviceRoleKey: "service-role",
      fetchImpl,
    });

    await expect(
      store.updateCredentials!("conn1", { accessToken: "stale-patch" }),
    ).resolves.toBeUndefined();
    expect(guards).toEqual([
      "eq.version-1",
      "eq.version-2",
      "eq.version-3",
    ]);
  });
});

describe("supabase compareAndUpdateCredentials", () => {
  it("atomically scopes both read and write to the expected owner/provider after re-home", async () => {
    let owner = "owner";
    let writes = 0;
    let gets = 0;
    const fetchImpl = (async (url: string, init: RequestInit) => {
      const params = new URL(url).searchParams;
      expect(params.get("api_key_id")).toBe("eq.owner");
      expect(params.get("provider")).toBe("eq.instagram_messages");
      expect(params.get("status")).toBe("eq.active");
      if (init.method === "GET") {
        gets++;
        return jsonResponse(owner === "owner" ? [{ credentials: { messagesAccessToken: "source" }, updated_at: "same-version" }] : []);
      }
      writes++;
      expect(params.get("updated_at")).toBe("eq.same-version");
      owner = "other-owner"; // Owner changes between read and conditional PATCH.
      return jsonResponse([]);
    }) as unknown as typeof fetch;
    const store = createSupabaseConnectionsStore({ url: "https://example.supabase.co", serviceRoleKey: "fixture", fetchImpl });
    await expect(store.compareAndUpdateCredentials!("conn1", { messagesAccessToken: "source" },
      { messagesAccessToken: "renewed" }, { apiKeyId: "owner", provider: "instagram_messages" })).resolves.toBe(false);
    expect(writes).toBe(1); expect(gets).toBe(2);
    await expect(store.compareAndUpdateCredentials!("conn1", {}, {}, { apiKeyId: "", provider: "instagram_messages" })).resolves.toBe(false);
    expect(gets).toBe(2);
  });

  it("merges only when the exact source grant and guarded row version still match", async () => {
    let current = {
      credentials: {
        userAccessToken: "source-token",
        grantState: "active",
        pages: [{ id: "page-1", accessToken: "source-page-token" }],
      } as Record<string, unknown>,
      updated_at: "source-version",
    };
    const urls: string[] = [];
    const fetchImpl = (async (url: string, init: RequestInit) => {
      urls.push(url);
      if (init.method === "GET") {
        return jsonResponse([current]);
      }
      const requestUrl = new URL(url);
      expect(requestUrl.searchParams.get("updated_at")).toBe(
        "eq.source-version",
      );
      const body = JSON.parse(String(init.body)) as {
        credentials: Record<string, unknown>;
      };
      current = {
        credentials: body.credentials,
        updated_at: "refreshed-version",
      };
      return jsonResponse([{ id: "conn1" }]);
    }) as unknown as typeof fetch;
    const store = createSupabaseConnectionsStore({
      url: "https://example.supabase.co",
      serviceRoleKey: "service-role",
      fetchImpl,
    });

    await expect(
      store.compareAndUpdateCredentials!(
        "conn1",
        {
          userAccessToken: "source-token",
          grantState: "active",
          pages: [{ id: "page-1", accessToken: "source-page-token" }],
        },
        { userAccessToken: "refreshed-token" },
      ),
    ).resolves.toBe(true);
    expect(current.credentials).toEqual({
      userAccessToken: "refreshed-token",
      grantState: "active",
      pages: [{ id: "page-1", accessToken: "source-page-token" }],
    });
    // Credential values are compared after the GET, never reflected into URLs.
    expect(urls.join("\n")).not.toContain("source-token");
    expect(urls.join("\n")).not.toContain("source-page-token");
  });

  it("does not PATCH when the source-grant expectation no longer matches", async () => {
    let patchCount = 0;
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      if (init.method === "GET") {
        return jsonResponse([
          {
            credentials: {
              userAccessToken: "owner-reauthorized-token",
              grantState: "active",
            },
            updated_at: "owner-version",
          },
        ]);
      }
      patchCount += 1;
      return jsonResponse([{ id: "conn1" }]);
    }) as unknown as typeof fetch;
    const store = createSupabaseConnectionsStore({
      url: "https://example.supabase.co",
      serviceRoleKey: "service-role",
      fetchImpl,
    });

    await expect(
      store.compareAndUpdateCredentials!(
        "conn1",
        { userAccessToken: "stale-source-token", grantState: "active" },
        { userAccessToken: "must-not-write" },
      ),
    ).resolves.toBe(false);
    expect(patchCount).toBe(0);
  });

  it("cannot apply a stale patch when owner reauthorization changes the row during the CAS", async () => {
    let current = {
      credentials: {
        userAccessToken: "source-token",
        grantState: "active",
      } as Record<string, unknown>,
      updated_at: "source-version",
    };
    let patchCount = 0;
    const fetchImpl = (async (url: string, init: RequestInit) => {
      if (init.method === "GET") return jsonResponse([current]);
      patchCount += 1;
      const requestUrl = new URL(url);
      expect(requestUrl.searchParams.get("updated_at")).toBe(
        "eq.source-version",
      );
      // The owner completes OAuth after the refresh read but before its PATCH.
      current = {
        credentials: {
          userAccessToken: "owner-reauthorized-token",
          grantState: "active",
        },
        updated_at: "owner-version",
      };
      return jsonResponse([]);
    }) as unknown as typeof fetch;
    const store = createSupabaseConnectionsStore({
      url: "https://example.supabase.co",
      serviceRoleKey: "service-role",
      fetchImpl,
    });

    await expect(
      store.compareAndUpdateCredentials!(
        "conn1",
        { userAccessToken: "source-token", grantState: "active" },
        { userAccessToken: "stale-refresh-token" },
      ),
    ).resolves.toBe(false);
    expect(patchCount).toBe(1);
    expect(current.credentials.userAccessToken).toBe(
      "owner-reauthorized-token",
    );
  });

  it("retains the updated_at guard on every exhausted retry", async () => {
    let getCount = 0;
    const patchGuards: Array<string | null> = [];
    const fetchImpl = (async (url: string, init: RequestInit) => {
      if (init.method === "GET") {
        getCount += 1;
        return jsonResponse([
          {
            credentials: {
              userAccessToken: "source-token",
              grantState: "active",
            },
            updated_at: `version-${getCount}`,
          },
        ]);
      }
      patchGuards.push(new URL(url).searchParams.get("updated_at"));
      return jsonResponse([]);
    }) as unknown as typeof fetch;
    const store = createSupabaseConnectionsStore({
      url: "https://example.supabase.co",
      serviceRoleKey: "service-role",
      fetchImpl,
    });

    await expect(
      store.compareAndUpdateCredentials!(
        "conn1",
        { userAccessToken: "source-token", grantState: "active" },
        { userAccessToken: "refreshed-token" },
      ),
    ).resolves.toBe(false);
    expect(patchGuards).toEqual([
      "eq.version-1",
      "eq.version-2",
      "eq.version-3",
    ]);
  });
});

describe("supabase connection bulk reads", () => {
  it("loads several owners and their credentials in one request", async () => {
    const urls: string[] = [];
    const store = createSupabaseConnectionsStore({
      url: "https://example.supabase.co",
      serviceRoleKey: "service-role",
      fetchImpl: (async (url: string) => {
        urls.push(url);
        return jsonResponse([
          {
            id: "conn-x",
            api_key_id: "owner-a",
            provider: "twitter",
            handle: "MuseNexus",
            status: "active",
            credentials: { accessToken: "server-only-token" },
            created_at: "2026-07-28T00:00:00.000Z",
            updated_at: "2026-07-28T00:00:00.000Z",
          },
        ]);
      }) as unknown as typeof fetch,
    });

    await expect(
      store.listManyWithCredentials?.(["owner-a", "owner-b", "owner-a"]),
    ).resolves.toEqual([
      expect.objectContaining({
        id: "conn-x",
        apiKeyId: "owner-a",
        provider: "twitter",
        credentials: { accessToken: "server-only-token" },
      }),
    ]);
    expect(urls).toHaveLength(1);
    const params = new URL(urls[0]).searchParams;
    expect(params.get("api_key_id")).toBe("in.(owner-a,owner-b)");
    expect(params.get("status")).toBe("eq.active");
  });
});

describe("supabase connection error safety", () => {
  it("preserves a safe unique-constraint receipt without reflecting credentials", async () => {
    const secret = "instagram-comments-token-never-reflect";
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      if (init.method === "GET") return jsonResponse([]);
      return jsonResponse(
        {
          code: "23505",
          message:
            'duplicate key value violates unique constraint "connections_instagram_comments_owner_idx"',
          details: `Key credentials=({\"commentsAccessToken\":\"${secret}\"}) already exists`,
        },
        409,
      );
    }) as unknown as typeof fetch;
    const store = createSupabaseConnectionsStore({
      url: "https://example.supabase.co",
      serviceRoleKey: "service-role",
      fetchImpl,
    });

    let error: Error | undefined;
    try {
      await store.create({
        apiKeyId: "owner",
        provider: "instagram_comments",
        handle: "@review · Comments",
        credentials: { commentsAccessToken: secret },
      });
    } catch (caught) {
      error = caught as Error;
    }

    expect(error?.message).toContain("failed (409)");
    expect(error?.message).toContain("code=23505");
    expect(error?.message).toContain(
      "constraint=connections_instagram_comments_owner_idx",
    );
    expect(error?.message).not.toContain(secret);
    expect(error?.message).not.toContain("commentsAccessToken");
  });
});

describe("supabase connection privacy deletion", () => {
  it("hard-deletes credentials when the owner disconnects a connection", async () => {
    let capturedUrl = "";
    let capturedMethod = "";
    let capturedBody: BodyInit | null | undefined;
    const store = createSupabaseConnectionsStore({
      url: "https://example.supabase.co",
      serviceRoleKey: "service-role-key",
      fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
        capturedUrl = String(url);
        capturedMethod = String(init?.method);
        capturedBody = init?.body;
        return jsonResponse([{ id: "conn-pinterest" }]);
      }) as typeof fetch,
    });

    await expect(
      store.delete("conn-pinterest", "owner-fingerprint"),
    ).resolves.toBe(true);
    expect(capturedMethod).toBe("DELETE");
    expect(capturedBody).toBeUndefined();
    const params = new URL(capturedUrl).searchParams;
    expect(params.get("id")).toBe("eq.conn-pinterest");
    expect(params.get("api_key_id")).toBe("eq.owner-fingerprint");
  });

  it("finds provider-user rows without credential payloads and hard-deletes exact ids", async () => {
    const calls: Array<{ url: string; method: string }> = [];
    const fetchImpl = (async (url: string, init: RequestInit) => {
      calls.push({ url, method: String(init.method) });
      if (init.method === "GET") {
        return jsonResponse([
          {
            id: "conn_meta",
            provider: "meta",
            credentials: {
              defaultPageId: "page_1",
              igAccountId: "ig_1",
              pages: [
                {
                  id: "page_1",
                  instagramBusinessAccount: { id: "ig_1" },
                },
                { id: "page_2" },
              ],
            },
          },
          {
            id: "conn_threads",
            provider: "threads",
            credentials: { userId: "provider_user_42" },
          },
          {
            id: "conn_instagram",
            provider: "instagram",
            credentials: {
              userId: "provider_user_42",
              appScopedUserId: "provider_user_42",
              instagramUserId: "17841400000000001",
            },
          },
        ]);
      }
      return jsonResponse([
        { id: "conn_meta" },
        { id: "conn_threads" },
        { id: "conn_instagram" },
      ]);
    }) as unknown as typeof fetch;
    const store = createSupabaseConnectionsStore({
      url: "https://example.supabase.co",
      serviceRoleKey: "service-role",
      fetchImpl,
    });

    await expect(
      store.listByProviderUser?.(
        ["meta", "threads", "instagram"],
        "provider_user_42",
      ),
    ).resolves.toEqual([
      {
        id: "conn_meta",
        platformAccountIds: ["page_1", "ig_1", "page_2"],
      },
      { id: "conn_threads", platformAccountIds: [] },
      {
        id: "conn_instagram",
        platformAccountIds: ["17841400000000001"],
      },
    ]);
    await expect(
      store.hardDeleteByIds?.(["conn_meta", "conn_threads", "conn_instagram"]),
    ).resolves.toBe(3);

    const listUrl = new URL(calls[0].url);
    expect(calls[0].method).toBe("GET");
    expect(listUrl.searchParams.get("provider")).toBe(
      "in.(meta,threads,instagram)",
    );
    expect(listUrl.searchParams.get("credentials->>userId")).toBe(
      "eq.provider_user_42",
    );
    const deleteUrl = new URL(calls[1].url);
    expect(calls[1].method).toBe("DELETE");
    expect(deleteUrl.searchParams.get("id")).toBe(
      "in.(conn_meta,conn_threads,conn_instagram)",
    );
  });

  it("runs Comments effects only under the exact current scope", async () => {
    const urls: string[] = [];
    const store = createSupabaseConnectionsStore({
      url: "https://example.supabase.co",
      serviceRoleKey: "service-role",
      fetchImpl: (async (url: string) => {
        urls.push(url);
        return jsonResponse([
          {
            id: "comments-1",
            provider: "instagram_comments",
            status: "active",
            api_key_id: "owner-a",
            handle: "comments",
            credentials: {
              userId: "comments-user",
              commentsAccessToken: "server-only-token",
            },
            created_at: "2026-07-15T00:00:00.000Z",
            updated_at: "2026-07-15T00:00:00.000Z",
          },
        ]);
      }) as unknown as typeof fetch,
    });

    await expect(
      store.runIfCurrentInstagramCommentDeletionScope?.(
        { id: "comments-1", expectedApiKeyId: "owner-a" },
        (credentials) => credentials.userId,
      ),
    ).resolves.toEqual({ kind: "ran", value: "comments-user" });
    const manual = new URL(urls[0]);
    expect(manual.searchParams.get("provider")).toBe(
      "eq.instagram_comments",
    );
    expect(manual.searchParams.get("api_key_id")).toBe("eq.owner-a");
    expect(manual.searchParams.get("status")).toBe("eq.active");

    await expect(
      store.runIfCurrentInstagramCommentDeletionScope?.(
        { id: "comments-1", expectedProviderUserId: "comments-user" },
        () => "privacy-effect",
      ),
    ).resolves.toEqual({ kind: "ran", value: "privacy-effect" });
    const signed = new URL(urls[1]);
    expect(signed.searchParams.get("credentials->>userId")).toBe(
      "eq.comments-user",
    );
    expect(signed.searchParams.get("status")).toBeNull();
  });

  it("does not invoke a Comments effect when the scoped row is absent", async () => {
    let invoked = false;
    const store = createSupabaseConnectionsStore({
      url: "https://example.supabase.co",
      serviceRoleKey: "service-role",
      fetchImpl: (async () => jsonResponse([])) as unknown as typeof fetch,
    });
    await expect(
      store.runIfCurrentInstagramCommentDeletionScope?.(
        { id: "comments-1", expectedApiKeyId: "wrong-owner" },
        () => {
          invoked = true;
        },
      ),
    ).resolves.toEqual({ kind: "scope_mismatch" });
    expect(invoked).toBe(false);
  });
});
