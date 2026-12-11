import { describe, expect, it } from "vitest";
import {
  createBlueskyProvider,
  isBlueskyAppPasswordFormat,
  parseBlueskyCredentials,
} from "../../src/providers/bluesky.js";

describe("Bluesky credentials", () => {
  it("accepts legacy password credentials", () => {
    expect(
      parseBlueskyCredentials({
        identifier: "musenexus",
        password: "app-password",
      }),
    ).toEqual({
      identifier: "musenexus",
      appPassword: "app-password",
      service: undefined,
    });
  });
});

describe("isBlueskyAppPasswordFormat", () => {
  it("accepts the canonical xxxx-xxxx-xxxx-xxxx app password", () => {
    expect(isBlueskyAppPasswordFormat("abcd-efgh-ijkl-mnop")).toBe(true);
    expect(isBlueskyAppPasswordFormat("a1b2-c3d4-e5f6-g7h8")).toBe(true);
  });

  it("rejects a plain account password", () => {
    expect(isBlueskyAppPasswordFormat("hunter2")).toBe(false);
    expect(isBlueskyAppPasswordFormat("my-real-password")).toBe(false);
    // 14-char plain password like a seeded test row
    expect(isBlueskyAppPasswordFormat("Sup3rSecret!23")).toBe(false);
  });
});

describe("Bluesky connect-time validation", () => {
  it("rejects credentials missing an identifier", async () => {
    const provider = createBlueskyProvider();
    const verdict = await provider.validateConnectionCredentials!({
      appPassword: "abcd-efgh-ijkl-mnop",
    });
    expect(verdict.ok).toBe(false);
    if (!verdict.ok) expect(verdict.code).toBe("invalid_credentials");
  });

  it("rejects a plain account password with a helpful message", async () => {
    const provider = createBlueskyProvider();
    const verdict = await provider.validateConnectionCredentials!({
      identifier: "reviewer@example.com",
      password: "Sup3rSecret!23",
    });
    expect(verdict.ok).toBe(false);
    if (!verdict.ok) {
      expect(verdict.code).toBe("invalid_app_password");
      expect(verdict.message).toMatch(/App Password/i);
    }
  });

  it("accepts a correctly formatted app password (format-only, no verifier)", async () => {
    const provider = createBlueskyProvider();
    const verdict = await provider.validateConnectionCredentials!({
      identifier: "musenexus.bsky.social",
      appPassword: "abcd-efgh-ijkl-mnop",
    });
    expect(verdict.ok).toBe(true);
  });

  it("runs the live verifier when provided and surfaces an auth failure", async () => {
    const provider = createBlueskyProvider({
      verifyCredentials: async () => ({
        ok: false,
        message: "Bluesky rejected these credentials.",
      }),
    });
    const verdict = await provider.validateConnectionCredentials!({
      identifier: "musenexus.bsky.social",
      appPassword: "abcd-efgh-ijkl-mnop",
    });
    expect(verdict.ok).toBe(false);
    if (!verdict.ok) expect(verdict.code).toBe("bluesky_auth_failed");
  });

  it("passes when the live verifier accepts the credentials", async () => {
    const provider = createBlueskyProvider({
      verifyCredentials: async () => ({ ok: true }),
    });
    const verdict = await provider.validateConnectionCredentials!({
      identifier: "musenexus.bsky.social",
      appPassword: "abcd-efgh-ijkl-mnop",
    });
    expect(verdict.ok).toBe(true);
  });
});
