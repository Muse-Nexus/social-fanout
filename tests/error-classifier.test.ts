import { describe, expect, it } from "vitest";
import { classifyPublishError } from "../src/lib/error-classifier.js";

describe("classifyPublishError", () => {
  it("human — invalid Bluesky credentials", () => {
    expect(classifyPublishError("Invalid identifier or password")).toMatchObject({
      severity: "human",
      retryable: false,
    });
  });

  it("human — App Password guidance", () => {
    expect(
      classifyPublishError("Bluesky needs an App Password, not your account password."),
    ).toMatchObject({ severity: "human", retryable: false });
  });

  it("human — 401 Unauthorized", () => {
    expect(
      classifyPublishError("Twitter tweet post failed: 401 (Unauthorized)", { status: 401 }),
    ).toMatchObject({ severity: "human" });
  });

  it("human — Meta missing connectionId", () => {
    expect(
      classifyPublishError("Meta facebook publish requires a connectionId"),
    ).toMatchObject({ severity: "human" });
  });

  it("external — Pinterest trial access", () => {
    expect(
      classifyPublishError("Apps with Trial access may not create Pins in production"),
    ).toMatchObject({ severity: "external", retryable: false });
  });

  it("external — 429 rate limit", () => {
    expect(classifyPublishError("rate limited", { status: 429 })).toMatchObject({
      severity: "external",
    });
  });

  it("recoverable — 5xx upstream", () => {
    expect(classifyPublishError("upstream exploded", { status: 503 })).toMatchObject({
      severity: "recoverable",
      retryable: true,
    });
  });

  it("recoverable — Threads session expired (beats the access-token human rule via ordering)", () => {
    expect(
      classifyPublishError("Error validating access token: Session has expired"),
    ).toMatchObject({ severity: "recoverable", retryable: true });
  });

  it("recoverable — TikTok spam risk (transient)", () => {
    expect(classifyPublishError("spam_risk_too_many_pending_share")).toMatchObject({
      severity: "recoverable",
      retryable: true,
    });
  });

  it("defaults to human for an unrecognized error", () => {
    expect(classifyPublishError("weird unexpected thing")).toMatchObject({
      severity: "human",
      retryable: false,
    });
  });
});
