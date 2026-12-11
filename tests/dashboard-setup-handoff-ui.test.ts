import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const html = readFileSync(new URL("../src/dashboard/ui.html", import.meta.url), "utf8");
const source = html.slice(html.indexOf("function applyConnectionSetupHandoff"), html.indexOf("function setPublishingReviewVisibility"));
describe("credential setup landing", () => {
  it.each(["bluesky", "discord", "tiktok", "https://untrusted.test", ""])("allows only explicit credential setup for %s", (provider) => {
    const sections: string[] = [], messages: string[] = [];
    const run = new Function("dashboardParams", "selectSection", "toast", source + "; return applyConnectionSetupHandoff();");
    const supported = ["bluesky", "discord"].includes(provider);
    expect(run(new URLSearchParams({ setup: provider }), (value: string) => sections.push(value), (value: string) => messages.push(value))).toBe(supported);
    expect(sections).toEqual(supported ? ["accounts"] : []);
    expect(messages).toHaveLength(supported ? 1 : 0);
  });
});
