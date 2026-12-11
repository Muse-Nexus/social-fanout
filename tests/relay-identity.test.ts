import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
const read = (name: string) => readFileSync(name, 'utf8');
const pins: Record<string, string[]> = {
  "public/404.html": [],
  "public/agents.html": [
    "7cfff5aa843fac0f4aa90faa5f70a6c50798d54acbd9cbdd3b5b28da55b7bc72"
  ],
  "public/changelog.html": [],
  "public/compare.html": [
    "7691b92ee94fe18b80cd7079a4cfd56ef2f0248fa1d9dbccdec62b0309a75eaa",
    "fd80b98a7b714591b34143c28987be25612cd1b2167dcb340769700b8f46dc3a"
  ],
  "public/connectors.html": [],
  "public/faq.html": [
    "fd77319563e42bbdbc61fbc64722b724d630567bb58ce4b80dddfa3839a4362b"
  ],
  "public/index.html": [
    "b0ba3db00839caf6fec0b3204b439fab4156b319b9cd3f1ab34f9cdaec4df5e5",
    "f7df3c531c8e5a9db45408d7ea4bcffd4aa4c59b3cfe617c754610d901f2a32f"
  ],
  "public/login.html": [
    "8de465e7e6a73936c0ba874ad168088e56626174ff510b4d62aa3922c650463b"
  ],
  "public/oauth/consent.html": [
    "ced4d62f4bb7dfcfb69bda4fbe966683a7bffa3a14370de9cb1d550d14476697"
  ],
  "public/privacy.html": [
    "30e0f13641fcf3719f8a2bb266396e51a54051e9fee97722f8a7d108508d5d63"
  ],
  "public/publishing.html": [],
  "public/quickstart.html": [],
  "public/security.html": [],
  "public/setup.html": [
    "422142f26202ab29ad87991b0dcccdade6663214b87cd703b0977f71c20b7a55"
  ],
  "public/signup.html": [
    "bcdaa13f501977763074a0fb91af1e940bb87324468bd043b63f85098680234b",
    "d9dd3b14cc0018ac27b95cf7a765515926da44abf11d90b6ca708c71d20c515c"
  ],
  "public/social-fanout-vs-ayrshare.html": [
    "fafe098b2f398555e534aa466f228c518b5ce007a65d578afdbc773aba68b962",
    "fc32ecc68dea11beeb1f778223bf23a4e0524fea5c0dff01a672c85e3e7dd7b1"
  ],
  "public/social-fanout-vs-blotato.html": [
    "4ac9cfd39e151b302a07b1c3e7584bdf9b5aa9a0bbd67d7b245936ea24765332",
    "d00cc6fbf9c02ccacd71732e5f7d8e00b514f6e0f34a8b1c7977fe738ec8f554"
  ],
  "public/social-fanout-vs-buffer.html": [
    "f3352ea4ec9dd019f0ac908035757ddb02848d6897df7856d4b583456ee0b037",
    "6e3ccb583f5d9b4bfd716108003a0e6f77f6e1bdcb47efd82b7f2b4fffd59513"
  ],
  "public/social-fanout-vs-hootsuite.html": [
    "b2796c77e057ccc061ddf80f09bfef933d7a10941bec6e4de73e7f1d2f926822",
    "1fc6d1881122af526087f1f182b40b2421ebba91518aeff9538c6e5299ca1dcf"
  ],
  "public/social-fanout-vs-postiz.html": [
    "1eacb2f3698e994a6a31fe88fabd43e43ec69fe94bc2f88618a7dc9ff187f7cb",
    "78184b6cbfa09bfa5af3df592a908c58e80c38cb3afbe01ef67fc4517f0372fe"
  ],
  "public/social-publishing-api.html": [
    "ef9c93cefa4dd8ad4b04fe87662825f89bb8cac856dfe07096dc20d5214e0bf9",
    "6a31de3711e65d434cd57db2fc6da5ff65cbdd5cc1a3ed6ce5921d6379026bbe",
    "2e29c37e7a11afc10e7fa3e9d667368999b5b1f9011779df7dabac5be778be71"
  ],
  "public/status.html": [],
  "public/terms.html": [
    "a1f5379bd66c8b65ee16e1d8a8add8456f5df9241e33dd4b872935493a2e58b0"
  ],
  "src/dashboard/ui.html": [
    "f9551a25d126c42c1b0ecd302ee4ac626e72cf086e497c0b511c43249fc4a7e5"
  ]
};
const asset = read('public/assets/social-fanout-identity.svg');
describe('Relay identity integration', () => {
  it.each(Object.keys(pins))('preserves all inline scripts and names the brand exactly once in %s', path => {
    const html = read(path);
    const scripts = [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g)].map(m => createHash('sha256').update(m[1]).digest('hex'));
    expect(scripts).toEqual(pins[path]);
    expect(html).toContain('href="/brand-identity.css"');
    expect(html).toContain('/assets/social-fanout-identity.svg#lockup');
    for (const m of html.matchAll(/<a[^>]*class="[^"]*\bsf-brand\b[^>]*>[\s\S]*?<\/a>/g)) {
      expect(m[0]).toContain('href="/"');
      expect(m[0]).toContain('aria-label="Social Fanout home"');
      expect(m[0]).toContain('aria-hidden="true" focusable="false"');
      expect(m[0]).not.toMatch(/<span|<text|<img/);
    }
    expect(html).not.toContain('M5 13 23 4M5 13h18M5 13l18 9');
    expect(html).not.toContain('M196 256 Q286 168 356 150');
  });
  it('revises only first-party icon/share/download references and explicitly names homepage icons', () => {
    const targets = /(?:https:\/\/socialfanout\.com)?\/(?:favicon[^"'\s)]*|apple-touch-icon\.png[^"'\s)]*|site\.webmanifest[^"'\s)]*|og\/(?:social-publishing-api|compare-[a-z]+)\.png[^"'\s)]*|downloads\/socialfanout\.mcpb[^"'\s)]*)/g;
    for(const path of [...Object.keys(pins), 'public/docs/quickstart.md']) {
      for(const url of read(path).match(targets) ?? []) expect(new URL(url, 'https://socialfanout.com').search).toBe('?v=relay-20261102');
    }
    const home = read('public/index.html');
    for(const [rel, path] of [['icon','favicon.svg'],['icon','favicon.ico'],['apple-touch-icon','apple-touch-icon.png'],['manifest','site.webmanifest']]) expect(home).toContain(`rel="${rel}" href="/${path}?v=relay-20261102"`);
    for(const path of ['public/agents.html','public/quickstart.html','public/docs/quickstart.md']) expect(read(path)).toContain('/downloads/socialfanout.mcpb?v=relay-20261102');
  });
  it('reuses the original paths without script, remote assets or text-font dependencies', () => {
    expect(asset).toContain('<symbol id="relay" viewBox="0 0 48 48">');
    expect(asset).toContain('<symbol id="lockup" viewBox="0 0 234 48">');
    expect(asset).toContain('M13 24h7c5 0 6-13 12-13h3');
    expect(asset).not.toMatch(/<script|<text|<image|foreignObject|https?:\/\/(?!www.w3.org)/);
    for (const shape of ['symbol','lockup']) for (const tone of ['ink','reverse','teal']) {
      const variant = read(`public/assets/social-fanout-${shape}-${tone}.svg`);
      expect(variant).toContain('aria-label="Social Fanout"');
      expect(variant).toContain('M13 24h7c5 0 6-13 12-13h3');
    }
    expect(read('public/assets/social-fanout-font-license.txt')).toContain('SIL OPEN FONT LICENSE Version 1.1');
  });
  it('inlines the exact canonical lockup in strict-CSP OAuth templates', () => {
    const geometry = asset.match(/<symbol id="lockup"[^>]*>([\s\S]*?)<\/symbol>/)![1];
    for (const path of ['src/lib/oauth-popup.ts','src/routes/oauth-handoff.ts']) {
      const source = read(path);
      for (const m of source.matchAll(/<div class="inked-handoff-wordmark"[^>]*>([\s\S]*?)<\/div>/g)) expect(m[1]).toContain(geometry);
      expect(source).toContain("default-src 'none'");
      expect(source).not.toContain('img-src');
    }
  });
  it('provides crisp 24px-plus lockups, 16px-plus symbols, ink/reverse contrast and visible focus', () => {
    const css = read('public/brand-identity.css');
    expect(css).toContain('aspect-ratio: 234 / 48');
    expect(css).toContain('html body .sf-brand svg.sf-brand-lockup * { color: inherit !important; }');
    expect(css).toContain('html body .sf-brand svg.sf-brand-lockup'); // overrides legacy auth svg width/height
    expect(css).toContain('html:not([data-theme="dark"]) body.sf-dark footer .sf-brand { color: var(--sf-logo-ink) !important; }');
    expect(css).toContain('.sf-brand-mark .sf-brand-symbol { display: block; width: 100%; height: 100%;');
    expect(css).toContain('width: 141.375px'); // 29px tall at the narrow desktop sidebar
    expect(css).toContain('min-height: 44px');
    expect(css).toContain('nav:has(> .nav-logo.sf-brand) { flex-wrap: wrap; gap: 12px; }');
    expect(css).toContain('nav > .nav-logo.sf-brand { min-width: 117px; }');
    expect(css).toContain('nav:has(> .nav-logo.sf-brand) ~ .content :is(code, a) { overflow-wrap: anywhere; }');
    expect(css).toContain('nav:has(> .nav-logo.sf-brand) > .nav-links { flex-wrap: wrap; gap: 12px; max-width: 100%; }');
    expect(css).toContain('color: var(--sf-logo-ink) !important');
    expect(css).toContain('color: var(--sf-logo-reverse) !important');
    expect(css).toContain(':focus-visible');
    expect(css).toContain('forced-colors: active');
    expect(css).not.toContain('@import');
  });
});
