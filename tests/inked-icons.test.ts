import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
describe('Inked browser and installed-app identity',()=>{
  it('uses the same vector mark and palette as the public wordmark',()=>{
    const svg=readFileSync('public/favicon.svg','utf8');
    expect(svg).toContain('M13 24h7c5 0 6-13 12-13h3');
    for(const color of ['#000000','#DFDEDC'])expect(svg).toContain(color);
    expect(svg).not.toMatch(/#ff6f61|#18201f/);
    expect(readFileSync('src/dashboard/ui.html','utf8')).toContain('href="/favicon.svg?v=relay-20261102"');
  });
  it('preserves manifest entry behavior and icon dimensions',()=>{
    const manifest=JSON.parse(readFileSync('public/site.webmanifest','utf8'));
    expect(manifest.start_url).toBe('/');expect(manifest.display).toBe('standalone');
    expect(manifest.theme_color).toBe('#000000');expect(manifest.background_color).toBe('#000000');
    for(const icon of manifest.icons)expect(new URL(icon.src,'https://socialfanout.com').search).toBe('?v=relay-20261102');
    const icons=[...manifest.icons,{src:'/apple-touch-icon.png',sizes:'180x180'},{src:'/favicon-16.png',sizes:'16x16'},{src:'/favicon-32.png',sizes:'32x32'},{src:'/favicon-48.png',sizes:'48x48'}];
    for(const icon of icons){const bytes=readFileSync('public'+new URL(icon.src,'https://socialfanout.com').pathname);expect(bytes.subarray(1,4).toString()).toBe('PNG');expect(`${bytes.readUInt32BE(16)}x${bytes.readUInt32BE(20)}`).toBe(icon.sizes);}
    const ico=readFileSync('public/favicon.ico');expect(ico.readUInt16LE(2)).toBe(1);expect(ico.readUInt16LE(4)).toBe(3);
  });
});
