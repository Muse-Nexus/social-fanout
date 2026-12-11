import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";

const home = readFileSync("public/index.html", "utf8");
const behavior = readFileSync("public/inked-motion.js", "utf8");

function page(hash: string, hasDisclosure = true) {
  const disclosure = { open: false };
  const listeners = new Map<string, () => void>();
  const links = [new Map<string, () => void>(), new Map<string, () => void>()];
  const window = {
    location: { hash },
    // Discovery must work with no IntersectionObserver, not just animation.
    addEventListener: (name: string, callback: () => void) => listeners.set(name, callback),
  };
  const document = {
    querySelector: (selector: string) => selector === "#open > .capability-disclosure" && hasDisclosure ? disclosure : null,
    querySelectorAll: (selector: string) => selector === 'a[href="#open"]'
      ? links.map(link => ({ addEventListener: (name: string, callback: () => void) => link.set(name, callback) }))
      : [],
  };
  runInNewContext(behavior, { window, document });
  return { disclosure, window, listeners, links };
}

describe("public capability discovery", () => {
  it("reveals the matrix on a direct quickstart deep link without motion support", () => {
    expect(page("#open").disclosure.open).toBe(true);
    expect(page("").disclosure.open).toBe(false);
  });

  it("handles hash navigation and repeated links after a visitor closes the disclosure", () => {
    const browser = page("#pricing");
    browser.window.location.hash = "#open";
    browser.listeners.get("hashchange")!();
    expect(browser.disclosure.open).toBe(true);
    for (const link of browser.links) {
      browser.disclosure.open = false;
      link.get("click")!();
      expect(browser.disclosure.open).toBe(true);
    }
  });

  it("leaves unrelated sections alone and tolerates pages without the matrix", () => {
    const browser = page("#faq");
    browser.listeners.get("hashchange")!();
    expect(browser.disclosure.open).toBe(false);
    expect(() => page("#open", false)).not.toThrow();
  });

  it("ships the changed behavior with a cache token", () => {
    expect(home).toContain('src="/inked-motion.js?v=20261104-discovery-1"');
    expect(home).not.toContain('src="/inked-motion.js"');
  });
});

describe("newsletter accessibility without weakening consent or spam protection", () => {
  it("keeps the bot trap out of accessibility and tab navigation while retaining its form identity", () => {
    expect(home).toMatch(/<label\b[^>]*for="updates-website"[^>]*aria-hidden="true"/);
    const trap = home.match(/<input\b[^>]*id="updates-website"[^>]*>/)![0];
    for (const attribute of ['name="website"', 'type="text"', 'aria-hidden="true"', 'tabindex="-1"', 'autocomplete="off"']) {
      expect(trap).toContain(attribute);
    }
    const formScript = readFileSync("public/newsletter.js", "utf8");
    expect(formScript.indexOf("if (website) return;")).toBeLessThan(formScript.indexOf("await fetch("));
    expect(formScript.indexOf("!consentEl.checked")).toBeLessThan(formScript.indexOf("await fetch("));
  });
});

it("uses the live dashboard navigation and current allowance explanation", () => {
  expect(readFileSync("public/quickstart.html", "utf8")).toContain("Publishing → Guided first publish");
  expect(readFileSync("public/docs/quickstart.md", "utf8")).toContain("Publishing → Guided first publish");
  const dashboard = readFileSync("src/dashboard/ui.html", "utf8");
  expect(dashboard).toContain("Each destination counts separately when its provider");
  expect(dashboard).not.toContain("to a platform type reserves that slot");
});
