import { describe, it, expect } from "vitest";
import {
  assertSafePublicUrl,
  isSafePublicUrl,
  BlockedUrlError,
} from "../src/lib/ssrf.js";

describe("ssrf guard", () => {
  it("allows public https URLs", () => {
    expect(isSafePublicUrl("https://example.com/hook")).toBe(true);
    expect(isSafePublicUrl("https://api.partner.io/v1/webhooks?x=1")).toBe(
      true,
    );
    expect(assertSafePublicUrl("https://hooks.example.com").hostname).toBe(
      "hooks.example.com",
    );
  });

  it("blocks loopback, localhost, and private ranges", () => {
    for (const url of [
      "https://localhost/x",
      "https://app.localhost/x",
      "https://127.0.0.1/x",
      "http://127.0.0.1:3000/x",
      "https://10.0.0.5/x",
      "https://172.16.0.1/x",
      "https://172.31.255.255/x",
      "https://192.168.1.1/x",
      "https://100.100.0.1/x",
      "https://0.0.0.0/x",
    ]) {
      expect(isSafePublicUrl(url, { protocols: ["http:", "https:"] })).toBe(
        false,
      );
    }
  });

  it("blocks the cloud metadata endpoint (v4, v6-mapped, and hostname)", () => {
    expect(isSafePublicUrl("http://169.254.169.254/latest/meta-data/")).toBe(
      false,
    );
    expect(
      isSafePublicUrl("https://[::ffff:169.254.169.254]/", {
        protocols: ["https:"],
      }),
    ).toBe(false);
    expect(isSafePublicUrl("https://metadata.google.internal/")).toBe(false);
  });

  it("blocks IPv6 loopback / link-local / unique-local", () => {
    for (const url of [
      "https://[::1]/x",
      "https://[fe80::1]/x",
      "https://[fc00::1]/x",
      "https://[fd12:3456::1]/x",
    ]) {
      expect(isSafePublicUrl(url)).toBe(false);
    }
  });

  it("rejects disallowed schemes and enforces https by default", () => {
    expect(isSafePublicUrl("http://example.com")).toBe(false); // default https-only
    expect(isSafePublicUrl("http://example.com", { protocols: ["http:"] })).toBe(
      true,
    );
    expect(isSafePublicUrl("ftp://example.com")).toBe(false);
    expect(isSafePublicUrl("file:///etc/passwd")).toBe(false);
    expect(isSafePublicUrl("not a url")).toBe(false);
  });

  it("throws BlockedUrlError from the asserting variant", () => {
    expect(() => assertSafePublicUrl("https://169.254.169.254/")).toThrow(
      BlockedUrlError,
    );
  });
});
