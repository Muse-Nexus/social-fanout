import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const html = readFileSync(new URL("../public/publishing.html", import.meta.url), "utf8");
const css = readFileSync(new URL("../public/publishing.css", import.meta.url), "utf8");
function contrast(a: string, b: string) {
  const luminance = (hex: string) => hex.slice(1).match(/../g)!.map(v => parseInt(v, 16) / 255)
    .map(v => v <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4)
    .reduce((n, v, i) => n + v * [.2126, .7152, .0722][i], 0);
  const [low, high] = [luminance(a), luminance(b)].sort((x, y) => x - y);
  return (high + .05) / (low + .05);
}

describe("Inked Publishing workspace design", () => {
  it("uses the approved palette with readable ordinary text and button labels", () => {
    const palette = ["#000000", "#464545", "#dfdedc", "#00acac", "#a6a7a2"];
    for (const color of css.match(/#[0-9a-f]{3,8}\b/gi) || []) expect(palette).toContain(color.toLowerCase());
    for (const pair of [["#DFDEDC", "#000000"], ["#A6A7A2", "#000000"], ["#DFDEDC", "#464545"], ["#000000", "#00ACAC"]]) {
      expect(contrast(pair[0], pair[1])).toBeGreaterThanOrEqual(4.5);
    }
    expect(css).toContain("font-weight:400");
    expect(css).toContain(":focus-visible");
  });

  it("opens directly onto a composer rather than a network-selection gate", () => {
    expect(html).toContain('href="https://socialfanout.com/dashboard/publishing"');
    expect(html).toContain('href="/dashboard/publishing" aria-current="page"');
    expect(html).toContain('<h1>Publishing</h1>');
    expect(html).toContain('<h2 id="composer-title">New post</h2>');
    for (const id of ["quick-publish-text", "quick-publish-media-url", "quick-publish-timing", "quick-publish-scheduled-wrap", "quick-publish-scheduled-at", "quick-publish-submit"]) {
      expect(html.match(new RegExp(`id="${id}"`, "g")), id).toHaveLength(1);
    }
    expect(html).not.toMatch(/Where do you post\?|Pick a network to start|Choose your networks/);
    expect(html).toMatch(/<button id="quick-publish-submit"[^>]*type="button"/);
    expect(html).not.toMatch(/id="quick-publish-submit"[^>]*disabled/);
    expect(html).toContain('value="now"');
    expect(html).toContain('value="schedule"');
    expect(html).toMatch(/id="quick-publish-scheduled-wrap" hidden/);
    expect(css).toContain("[hidden]{display:none!important}");
  });

  it("uses genuine optional network marks, honest connection copy and one-shot motion", () => {
    for (const id of ["instagram", "meta", "twitter"]) expect(html).toContain(`data-connect-network="${id}"`);
    const symbols = readFileSync(new URL("../public/assets/platform-marks.svg", import.meta.url), "utf8");
    for (const id of ["instagram", "facebook", "twitter"]) {
      expect(html).toContain(`/assets/platform-marks.svg#${id}`);
      expect(symbols).toContain(`id="${id}"`);
    }
    expect(html).toContain("Add an account whenever you’re ready.");
    expect(html).toContain("Instagram requires an eligible Professional account and media.");
    expect(html).toContain("Nothing is sent until you connect an account and confirm publishing.");
    expect(css).toContain("@keyframes connect-arrive");
    expect(css).not.toContain("infinite");
    expect(css).toContain("prefers-reduced-motion:reduce");
    expect(css).toContain("animation:none!important");
    expect(css).toContain("transition:none!important");
  });

  it("retains accessible auth controls and factual trial terms without an initial auth wall", () => {
    expect(html).toContain('aria-labelledby="account-h"');
    expect(html).not.toMatch(/<dialog[^>]*\sopen(?:\s|>)/);
    for (const id of ["account", "account-h", "google", "email", "email-link", "account-msg", "account-close"]) {
      expect(html.match(new RegExp(`id="${id}"`, "g")), id).toHaveLength(1);
    }
    expect(html).toContain("300 destination publishes");
    expect(html).toContain("No card");
    expect(html).toContain("$5.99");
    expect(html).toContain('href="/terms"');
    expect(html).toContain('href="/privacy"');
    expect(html).toContain('class="signin" type="button" data-connect-account');
    expect(html).not.toContain("next=%2Fdashboard%3Fstart%3D1");
    expect(html).toContain('src="/publishing-entry.js" type="module"');
    expect(html).toContain('src="/config.js"');
    expect(html).toContain('src="/attribution.js"');
    expect(html).not.toMatch(/<script(?![^>]*\bsrc=)/);
  });

  it("keeps the workspace responsive and keyboard feedback available", () => {
    expect(html).toContain('class="skip-link" href="#workspace"');
    expect(html).toContain('for="quick-publish-text"');
    expect(html).toContain('for="quick-publish-media-url"');
    expect(html).toContain('for="quick-publish-timing"');
    expect(html).toContain('for="quick-publish-scheduled-at"');
    expect(html).toContain('id="publishing-status" class="status" role="status" aria-live="polite"');
    expect(css).toContain("@media(max-width:480px)");
    expect(css).toContain("grid-template-columns:minmax(0,1fr)");
    expect(css).toContain("min-height:44px");
  });
  it("keeps all nine eligible publishing destinations reachable without another page", () => {
    for (const id of ["instagram","meta","twitter","linkedin","tiktok","threads","bluesky","reddit","discord"]) expect(html).toContain(`data-connect-network="${id}"`);
    expect(html).toContain('<details class="more-networks">');
    expect(html).toContain('Full capabilities and limits');
  });

});
