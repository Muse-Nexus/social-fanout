import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
const html=readFileSync(new URL('../src/dashboard/ui.html',import.meta.url),'utf8');
const homepage=readFileSync(new URL('../public/index.html',import.meta.url),'utf8');
describe('Inked authenticated workspace presentation',()=>{
  it('applies the scoped Inked stylesheet after the existing brand styles',()=>{
    expect(html).toContain('<body class="inked-app">');
    expect(html).toContain('<meta name="theme-color" content="#000000" />');
    expect(html).not.toContain('src="/theme.js"');
    expect(html.indexOf('href="/inked-app.css?v=20261102-linkedin-consent"')).toBeGreaterThan(html.indexOf('href="/brand.css"'));
    expect(html).toContain('family=Inter:wght@400;500;600');
  });
  it('uses the exact public homepage wordmark and accessible home destination',()=>{
    const wordmark=homepage.match(/<a class="wordmark sf-brand" href="\/" aria-label="Social Fanout home">.*?<\/a>/)?.[0];
    expect(wordmark).toBeTruthy();
    expect(html).toContain(wordmark!);
    expect(html).not.toContain('<div class="logo">Social<span>Fanout</span></div>');
  });
  it('keeps all workspace destinations and replaces decorative emoji with hidden SVG icons',()=>{
    const nav=html.match(/<nav class="sidebar"[^>]*>([\s\S]*?)<\/nav>/)?.[1] || '';
    expect(html).toContain('<nav class="sidebar" aria-label="Workspace">');
    expect([...nav.matchAll(/data-section="([a-z]+)"/g)].map(match=>match[1])).toEqual(['publish','accounts','keys','posts','inbox','help']);
    expect([...nav.matchAll(/class="nav-icon"/g)]).toHaveLength(6);
    expect([...nav.matchAll(/aria-hidden="true" focusable="false"/g)]).toHaveLength(6);
    expect(nav).not.toMatch(/🔗|⚙|📝|💬|❓|Overview/);
    expect(nav).toContain('data-section="publish" aria-current="page"');
  });
  it('retains functional account, key, publishing, posts and inbox controls',()=>{
    for(const id of ['signout-btn','user-chip','healthDot','healthText','section-publish','section-accounts','section-keys','section-posts','section-inbox','section-help','quick-publish-submit','quick-publish-text']) expect(html).toContain(`id="${id}"`);
    expect(html).toContain('onclick="signOut()"');
    expect(html).toContain('onclick="quickPublish()"');
  });
});
