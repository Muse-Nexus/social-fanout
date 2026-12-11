import { describe, expect, it, vi } from "vitest";
import {
  isTransientPublishError,
  publishWithRetry,
} from "../src/lib/publish-retry.js";

function httpError(status: number): Error {
  const err = new Error(`status ${status}`);
  (err as Error & { status: number }).status = status;
  return err;
}

const noSleep = async () => {};

describe("isTransientPublishError", () => {
  it("treats 5xx, 429, and 408 as transient via error.status", () => {
    for (const s of [500, 502, 503, 429, 408]) {
      expect(isTransientPublishError(httpError(s))).toBe(true);
    }
  });

  it("treats 4xx (incl. 401) and other client errors as terminal", () => {
    for (const s of [400, 401, 403, 404, 422]) {
      expect(isTransientPublishError(httpError(s))).toBe(false);
    }
  });

  it("treats network/timeout error messages as transient", () => {
    expect(isTransientPublishError(new Error("ECONNRESET"))).toBe(true);
    expect(isTransientPublishError(new Error("fetch failed"))).toBe(true);
    expect(isTransientPublishError(new Error("request timeout"))).toBe(true);
  });

  // Regression: most providers throw a plain Error with the HTTP status only
  // in the message (no .status property). Before the message fallback these
  // returned false and so never retried — the retry wrapper was a no-op for
  // 8 of 9 providers.
  it("recovers a transient status from the provider error message", () => {
    expect(isTransientPublishError(new Error("Reddit post submit failed: 500"))).toBe(true);
    expect(isTransientPublishError(new Error("Twitter tweet post failed: 429"))).toBe(true);
    expect(isTransientPublishError(new Error("TikTok publish failed: 503 (server error)"))).toBe(true);
    expect(isTransientPublishError(new Error("Pinterest token refresh failed: 408"))).toBe(true);
  });

  it("does not treat a terminal status in the message as transient", () => {
    expect(isTransientPublishError(new Error("Pinterest publish failed: 403"))).toBe(false);
    expect(isTransientPublishError(new Error("Reddit submit failed: 400 invalid"))).toBe(false);
  });

  it("does not match a status digit embedded in a larger number", () => {
    expect(isTransientPublishError(new Error("media must be under 5000 bytes"))).toBe(false);
  });

  it("treats validation errors and non-Errors as terminal", () => {
    expect(
      isTransientPublishError(new Error("Twitter publish text exceeds 280 characters")),
    ).toBe(false);
    expect(isTransientPublishError("nope")).toBe(false);
  });
});

describe("publishWithRetry", () => {
  it("returns the first successful result without retrying", async () => {
    const fn = vi.fn().mockResolvedValue("ok");
    await expect(publishWithRetry(fn, { sleep: noSleep })).resolves.toBe("ok");
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("retries a transient failure (status in message) then succeeds", async () => {
    const fn = vi
      .fn()
      .mockRejectedValueOnce(new Error("Reddit post submit failed: 503"))
      .mockResolvedValueOnce("ok");
    await expect(publishWithRetry(fn, { sleep: noSleep })).resolves.toBe("ok");
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it("does not retry a terminal (401) error", async () => {
    const fn = vi.fn().mockRejectedValue(httpError(401));
    await expect(publishWithRetry(fn, { sleep: noSleep })).rejects.toThrow(
      "status 401",
    );
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("exhausts attempts on persistent transient failure and throws the last error", async () => {
    const fn = vi.fn().mockRejectedValue(httpError(500));
    await expect(
      publishWithRetry(fn, { sleep: noSleep, maxAttempts: 3 }),
    ).rejects.toThrow("status 500");
    expect(fn).toHaveBeenCalledTimes(3);
  });

  it("backs off between retries via the injected sleep", async () => {
    const sleep = vi.fn(async () => {});
    const fn = vi
      .fn()
      .mockRejectedValueOnce(httpError(502))
      .mockRejectedValueOnce(httpError(502))
      .mockResolvedValueOnce("ok");
    await publishWithRetry(fn, { sleep });
    expect(sleep).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenNthCalledWith(1, 500);
    expect(sleep).toHaveBeenNthCalledWith(2, 1000);
  });
});
