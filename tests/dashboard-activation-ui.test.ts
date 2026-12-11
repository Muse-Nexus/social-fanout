import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const dashboardHtml = readFileSync(
  new URL("../src/dashboard/ui.html", import.meta.url),
  "utf8",
);

describe("dashboard guided activation UI", () => {
  it("guides private validation before an explicit real one-or-two-destination publish", () => {
    expect(dashboardHtml).toContain("Guided first publish");
    expect(dashboardHtml).toContain(
      "One request. One destination—or more. Native receipts.",
    );
    expect(dashboardHtml).toContain("Choose one or two text-first destinations");
    expect(dashboardHtml).toContain("Validate without posting");
    expect(dashboardHtml).toContain("Validate privately");
    expect(dashboardHtml).toContain("Validate first");
    expect(dashboardHtml).toContain("This creates ");
    expect(dashboardHtml).toContain("Publish to these connected destinations?");
    expect(dashboardHtml).toContain("Visibility follows each destination's settings.");
    expect(dashboardHtml).toContain("dryRun,");
    expect(dashboardHtml).toContain(
      "At least one target may already have published. Do not blind-retry",
    );
    expect(dashboardHtml).toContain(
      "Validate this exact post and destination selection first",
    );
    expect(dashboardHtml).toContain("activationValidationSignature");
    const activationPlatforms = dashboardHtml.slice(
      dashboardHtml.indexOf("const ACTIVATION_TEXT_PLATFORMS"),
      dashboardHtml.indexOf("function activationTargetForConnection"),
    );
    expect(activationPlatforms).not.toContain('"reddit"');
  });

  it("uses the joinable activation telemetry route and value-first plan upgrade", () => {
    expect(dashboardHtml).toContain(
      'API + "/dashboard/api/activation/events"',
    );
    expect(dashboardHtml).toContain("activation_validation_started");
    expect(dashboardHtml).toContain("activation_publish_started");
    expect(dashboardHtml).toContain("activation_upgrade_clicked");
    expect(dashboardHtml).toContain('location.href = "/signup?ref=activation&plan=builder"');
    expect(dashboardHtml).not.toContain("promo=RIDEORDIE");
    expect(dashboardHtml).not.toContain("openRideOrDie");
    const handler = dashboardHtml.slice(
      dashboardHtml.indexOf("function openActivationUpgrade()"),
      dashboardHtml.indexOf("let autoKeyAttempted"),
    );
    expect(handler).toContain('recordActivationEvent("activation_upgrade_clicked"');
    expect(handler.indexOf("recordActivationEvent")).toBeLessThan(
      handler.indexOf("location.href"),
    );
    const card = dashboardHtml.slice(
      dashboardHtml.indexOf('id="activation-upgrade"'),
      dashboardHtml.indexOf("Pick a plan", dashboardHtml.indexOf('id="activation-upgrade"')) + "Pick a plan".length,
    );
    expect(card).toContain("Keep posting after your trial from $5.99/month");
    expect(card).toContain("Pro adds comments, replies and");
    expect(card).toContain("$7.99/month");
    expect(card).toContain('onclick="openActivationUpgrade()"');
    expect(card).not.toContain("Ride or Die");
    expect(dashboardHtml.indexOf('id="activation-upgrade"')).toBeGreaterThan(
      dashboardHtml.indexOf('id="activation-result"'),
    );
  });

  it("keeps the inline dashboard JavaScript syntactically valid", () => {
    const scripts = Array.from(
      dashboardHtml.matchAll(/<script>([\s\S]*?)<\/script>/g),
      (match) => match[1],
    );
    expect(scripts.length).toBeGreaterThan(0);
    for (const script of scripts) {
      expect(() => new Function(script)).not.toThrow();
    }
  });
});
