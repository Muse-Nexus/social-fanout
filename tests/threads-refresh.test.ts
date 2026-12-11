import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { resolveThreadsAccessToken } from "../src/providers/threads.js";
import type { ConnectionsStore } from "../src/lib/connections-store.js";

const DAY_MS = 24 * 60 * 60 * 1000;

function jsonResponse(body: unknown, ok = true): Response {
  return {
    ok,
    async json() {
      return body;
    },
  } as unknown as Response;
}

function fakeStore() {
  const calls: Array<{ id: string; patch: Record<string, unknown> }> = [];
  const updateCredentials = vi.fn(
    async (id: string, patch: Record<string, unknown>) => {
      calls.push({ id, patch });
    },
  );
  const store = { updateCredentials } as unknown as ConnectionsStore;
  return { store, calls, updateCredentials };
}

describe("resolveThreadsAccessToken", () => {
  let errorSpy: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    errorSpy.mockRestore();
  });

  it("returns the current token without refreshing when it is fresh", async () => {
    const fetchImpl = vi.fn();
    const { store, updateCredentials } = fakeStore();
    const credentials = {
      accessToken: "fresh-token",
      expiresAt: Date.now() + 30 * DAY_MS,
    };

    const token = await resolveThreadsAccessToken(credentials, "conn1", {
      connectionsStore: store,
      fetchImpl,
    });

    expect(token).toBe("fresh-token");
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(updateCredentials).not.toHaveBeenCalled();
  });

  it("returns the current token (no refresh) when no store is configured", async () => {
    const fetchImpl = vi.fn();
    const credentials = { accessToken: "tok" }; // no expiry → would refresh

    const token = await resolveThreadsAccessToken(credentials, "conn1", {
      fetchImpl,
    });

    expect(token).toBe("tok");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("refreshes a near-expiry token and persists the new one", async () => {
    const fetchImpl = vi.fn(async (input: Parameters<typeof fetch>[0]) => {
      const url = String(input);
      expect(url).toContain("graph.threads.net/refresh_access_token");
      expect(url).toContain("grant_type=th_refresh_token");
      return jsonResponse({
        access_token: "new-threads-token",
        expires_in: 5184000,
      });
    });
    const { store, calls, updateCredentials } = fakeStore();
    const credentials = { accessToken: "old-token" }; // no expiry → refresh

    const token = await resolveThreadsAccessToken(credentials, "conn1", {
      connectionsStore: store,
      fetchImpl,
    });

    expect(token).toBe("new-threads-token");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(updateCredentials).toHaveBeenCalledTimes(1);
    expect(calls[0].id).toBe("conn1");
    expect(calls[0].patch.accessToken).toBe("new-threads-token");
    expect(typeof calls[0].patch.expiresAt).toBe("number");
  });

  it("falls back to the current token when the refresh response is not ok (fail-safe)", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse({ error: { message: "expired" } }, false),
    );
    const { store, updateCredentials } = fakeStore();
    const credentials = { accessToken: "old-token" };

    const token = await resolveThreadsAccessToken(credentials, "conn1", {
      connectionsStore: store,
      fetchImpl,
    });

    expect(token).toBe("old-token"); // unchanged — no worse than before
    expect(updateCredentials).not.toHaveBeenCalled();
  });

  it("falls back to the current token when the refresh call throws (fail-safe)", async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error("network down");
    });
    const { store, updateCredentials } = fakeStore();
    const credentials = { accessToken: "old-token" };

    const token = await resolveThreadsAccessToken(credentials, "conn1", {
      connectionsStore: store,
      fetchImpl,
    });

    expect(token).toBe("old-token");
    expect(updateCredentials).not.toHaveBeenCalled();
  });
});
