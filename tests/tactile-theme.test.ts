import {
  existsSync,
  readdirSync,
  readFileSync,
  statSync,
} from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

function repositoryFile(path: string): string {
  return readFileSync(join(process.cwd(), path), "utf8");
}

function contrastRatio(foreground: string, background: string): number {
  const luminance = (hex: string) => {
    const channels = hex.slice(1).match(/../g)!.map((channel) => {
      const value = parseInt(channel, 16) / 255;
      return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
    });
    return channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722;
  };
  const values = [luminance(foreground), luminance(background)].sort((a, b) => b - a);
  return (values[0] + 0.05) / (values[1] + 0.05);
}

describe("tactile theme system", () => {
  const css = repositoryFile("public/brand.css");
  const theme = repositoryFile("public/theme.js");

  it("ships optimized real material textures and uses them on shared surfaces", () => {
    const textures = [
      "public/textures/handmade-paper.jpg",
      "public/textures/plant-fiber-cork.jpg",
    ];

    for (const texture of textures) {
      const path = join(process.cwd(), texture);
      expect(existsSync(path)).toBe(true);
      expect(statSync(path).size).toBeLessThan(250_000);
    }

    expect(css).toContain('url("/textures/handmade-paper.jpg")');
    expect(css).toContain('url("/textures/plant-fiber-cork.jpg")');
  });

  it("supports persisted light, dark, and system-auto preferences", () => {
    expect(() => new Function(theme)).not.toThrow();
    expect(theme).toContain('["light", "auto", "dark"]');
    expect(theme).toContain('"sf_theme_preference"');
    expect(theme).toContain('matchMedia("(prefers-color-scheme: dark)")');
    expect(theme).toMatch(/setAttribute\(\s*"aria-pressed"/);
    expect(theme).toContain('setAttribute("aria-label", "Color theme")');
    expect(theme).toContain("window.socialFanoutTheme");

    expect(css).toContain('html[data-theme="light"]');
    expect(css).toContain('html[data-theme="dark"]');
  });

  it("keeps pinned dusk copy readable while preserving shared paper surfaces", () => {
    const dusk = repositoryFile("public/island-dusk.css");
    const shell = dusk.match(/body\.sf-dark,html\[data-theme\] body\.sf-dark\s*\{([^}]+)\}/)![1];
    const ground = shell.match(/background:\s*(#[\da-f]{6})/i)![1];
    for (const token of ["espresso", "paper", "text", "warm-brown", "tan", "muted"]) {
      const color = shell.match(new RegExp(`--${token}:\\s*(#[\\da-f]{6})`, "i"))![1];
      expect(contrastRatio(color, ground), token).toBeGreaterThanOrEqual(4.5);
    }

    expect(dusk).toContain("--sf-surface-ink: var(--espresso)");
    expect(dusk).toContain("--sf-surface-copy: var(--warm-brown)");
    expect(dusk).toContain("--sf-surface-muted: var(--tan)");
    expect(dusk).toMatch(/body\.sf-dark :is\([^)]*\.card[^)]*\.price-card[^)]*footer[^)]*\.btn-ghost[^)]*\)\s*\{[^}]*--espresso: var\(--sf-surface-ink\)/);
    const cream = dusk.match(/body\.sf-dark :is\(\.light,\.cream,\.destbar\)\s*\{([^}]+)\}/)![1];
    for (const color of cream.match(/#[\da-f]{6}/gi)!) {
      expect(contrastRatio(color, "#F7F1E6")).toBeGreaterThanOrEqual(4.5);
    }
    expect(dusk).toContain("body.sf-dark nav#nav,");
    expect(dusk).toMatch(/body\.sf-dark \.price-card li,\s*body\.sf-dark \.final-cta p\{color:var\(--sf-surface-copy\)!important\}/);
    const lightSyntax = [...dusk.matchAll(/html:not\(\[data-theme="dark"\]\) body\.sf-dark[^\n]+\{color:(#[\da-f]{6})\}/gi)];
    expect(lightSyntax).toHaveLength(3);
    for (const [, color] of lightSyntax) {
      expect(contrastRatio(color, "#F4F1EA")).toBeGreaterThanOrEqual(4.5);
    }
    expect(dusk).toMatch(/pre :is\(\.c,\.cm\)\{color:var\(--sf-surface-copy\)!important\}/);
  });

  it("keeps organic motion optional and lightweight", () => {
    expect(theme).toContain('matchMedia("(prefers-reduced-motion: reduce)")');
    expect(theme).toContain("requestAnimationFrame");
    expect(theme).not.toContain("canvas");
    expect(css).toContain("@keyframes sf-seed-drift");
    expect(css).toContain("@media (prefers-reduced-motion: reduce)");
    expect(css).toContain("animation: none !important");
  });

  it("keeps billing grace guidance readable in light and dark themes", () => {
    const html = repositoryFile("src/dashboard/ui.html");
    const banner = html.match(/id="billing-grace-banner"\s+style="([^"]+)"/)![1];
    expect(banner).toContain("color: var(--warm-brown)");
    const light = css.slice(css.indexOf(":root"), css.indexOf('html[data-theme="dark"]'));
    const lightCopy = light.match(/--warm-brown:\s*(#[\da-f]{6})/i)![1];
    const gold = light.match(/--signal-gold:\s*(#[\da-f]{6})/i)![1];
    const lightCard = light.match(/--cream-light:\s*(#[\da-f]{6})/i)![1];
    const dark = css.slice(css.indexOf('html[data-theme="dark"]'));
    const darkCopy = dark.match(/--warm-brown:\s*(#[\da-f]{6})/i)![1];
    const darkCard = dark.match(/--charcoal-raised:\s*(#[\da-f]{6})/i)![1];
    const alpha = Number(banner.match(/background:\s*rgba\(216, 179, 92, ([\d.]+)\)/)![1]);
    const washOver = (base: string) => "#" + base.slice(1).match(/../g)!.map((channel, i) =>
      Math.round(parseInt(channel, 16) * (1 - alpha) + parseInt(gold.slice(1 + i * 2, 3 + i * 2), 16) * alpha)
        .toString(16).padStart(2, "0"),
    ).join("");
    // Solid card fallback references; textured rendering is checked separately.
    expect(contrastRatio(lightCopy, washOver(lightCard))).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(darkCopy, washOver(darkCard))).toBeGreaterThanOrEqual(4.5);
  });

  it("keeps the header theme control usable without overlapping mobile CTAs", () => {
    expect(css).toMatch(
      /@media \(max-width: 880px\)[\s\S]*?\.nav-links \.sf-theme-switch \{[\s\S]*?position: static;/,
    );
    expect(css).toMatch(
      /@media \(max-width: 520px\)[\s\S]*?nav \.nav-cta \{[\s\S]*?display: none !important;/,
    );
  });

  it("keeps legacy surfaces themed while Inked entry pages own their palette", () => {
    // Entry pages, guides and comparisons own the Inked palette. Remaining
    // legacy surfaces still use the persisted tactile theme.
    const editorialPages = ["agents.html", "quickstart.html", "changelog.html", "compare.html",
      "social-fanout-vs-postiz.html", "social-fanout-vs-ayrshare.html", "social-fanout-vs-buffer.html",
      "social-fanout-vs-hootsuite.html", "social-fanout-vs-blotato.html",
      "affiliates.html", "security.html", "status.html", "connectors.html"];
    // These pages keep their own inline styles, recolored to the Inked palette.
    const inlineInkedPages = ["faq.html", "privacy.html", "terms.html", "404.html", "social-publishing-api.html"];
    for (const file of inlineInkedPages) {
      const html = repositoryFile(`public/${file}`);
      expect(html, file).toContain("html { background: #000000; }");
      expect(html, file).toContain("html:root { --sf-logo-ink: #DFDEDC; }");
      expect(html, file).not.toContain('src="/theme.js"');
      expect(html, file).not.toContain('href="/brand.css"');
      expect(html, file).not.toContain('href="/island-dusk.css"');
    }
    const publicHtml = readdirSync(join(process.cwd(), "public"))
      .filter((file) => file.endsWith(".html") && !["start.html", "publishing.html", "index.html", "login.html", "signup.html", "setup.html", ...editorialPages, ...inlineInkedPages].includes(file))
      .map((file) => `public/${file}`);
    const home = repositoryFile("public/index.html");
    const start = repositoryFile("public/start.html");
    const setup = repositoryFile("public/setup.html");
    expect(setup).toContain('href="/setup.css?v=20261216-guest-2"');
    expect(home).toContain('href="/inked.css?v=20261129-trial-offer"');
    for (const html of [home, start, setup]) {
      expect(html).not.toContain('src="/theme.js"');
      expect(html).not.toContain('href="/brand.css"');
    }
    for (const file of editorialPages) {
      const html = repositoryFile(`public/${file}`);
      expect(html, file).toContain('href="/inked-pages.css?v=20261104"');
      expect(html, file).not.toContain('src="/theme.js"');
      expect(html, file).not.toContain('href="/brand.css"');
      expect(html, file).toContain('href="/compare"');
    }
    for (const surface of ["public/login.html", "public/signup.html", "src/dashboard/ui.html"]) {
      const html = repositoryFile(surface);
      expect(html, surface).not.toContain('src="/theme.js"');
      expect(html, surface).toContain(surface.includes("dashboard") ? 'href="/inked-app.css?v=20261102-linkedin-consent"' : 'href="/inked-auth.css"');
    }
    const htmlSurfaces = publicHtml;
    // No public page is left on the legacy theme; a new page must join one of the lists above.
    expect(htmlSurfaces).toEqual([]);

    for (const surface of htmlSurfaces) {
      const html = repositoryFile(surface);
      expect(html, surface).toContain('<script src="/theme.js"></script>');
      expect(html, surface).toContain(
        '<link rel="stylesheet" href="/brand.css" />',
      );
    }
  });
});
