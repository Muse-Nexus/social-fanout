import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';

const css = readFileSync('public/inked-app.css','utf8');
const html = readFileSync('src/dashboard/ui.html','utf8');
const luminance = (hex:string) => {
  const channels = hex.match(/[a-f\d]{2}/gi)!.map(x=>parseInt(x,16)/255).map(x=>x<=.04045?x/12.92:((x+.055)/1.055)**2.4);
  return channels[0]*.2126+channels[1]*.7152+channels[2]*.0722;
};
const contrast = (a:string,b:string) => { const x=luminance(a),y=luminance(b); return (Math.max(x,y)+.05)/(Math.min(x,y)+.05); };
describe('Inked app presentation safety',()=>{
  it('pins the independently reviewed setup and multi-target dashboard script',()=>{
    const scripts = [...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/g)].map(x=>x[1]).filter(x=>x.trim()).join('\n');
    expect(createHash('sha256').update(scripts).digest('hex')).toBe('f9551a25d126c42c1b0ecd302ee4ac626e72cf086e497c0b511c43249fc4a7e5');
  });
  it('keeps Inked color and typography scoped to the authenticated workspace',()=>{
    for (const color of ['#000000','#DFDEDC','#464545','#00ACAC','#A6A7A2']) expect(css).toContain(color);
    expect(css).toContain('body.inked-app');
    expect(css).toContain('font-family: Inter,');
    expect(css).toContain('.inked-app .wordmark');
    expect(css).not.toContain('url(');
  });
  it('retains readable text and action contrast',()=>{
    for(const background of ['#000000','#101111','#1a1b1b']) {
      expect(contrast('#DFDEDC',background)).toBeGreaterThanOrEqual(4.5);
      expect(contrast('#A6A7A2',background)).toBeGreaterThanOrEqual(4.5);
    }
    expect(contrast('#777774','#101111')).toBeGreaterThanOrEqual(3);
    expect(contrast('#000000','#00ACAC')).toBeGreaterThanOrEqual(4.5);
    expect(contrast('#f28b96','#301b20')).toBeGreaterThanOrEqual(4.5);
    expect(contrast('#dfc58e','#2b261b')).toBeGreaterThanOrEqual(4.5);
  });
  it('keeps visibility and authorization state script-owned',()=>{
    expect(css).not.toMatch(/\.section\s*\{[^}]*display\s*:/);
    expect(css).not.toMatch(/\[hidden\]\s*\{[^}]*display\s*:\s*(?:block|flex|grid)/);
    expect(css).not.toMatch(/#(?:signout-btn|instagram-comments-connect|instagram-messages-connect)\s*\{[^}]*display\s*:/);
    expect(css).toContain(':focus-visible');
    expect(css).toContain('@media(prefers-reduced-motion:reduce)');
    expect(css).toContain('@media(max-width:360px)');
  });
});
