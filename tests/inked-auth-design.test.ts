import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
const baselines = {"login": ["8de465e7e6a73936c0ba874ad168088e56626174ff510b4d62aa3922c650463b"], "signup": ["bcdaa13f501977763074a0fb91af1e940bb87324468bd043b63f85098680234b", "d9dd3b14cc0018ac27b95cf7a765515926da44abf11d90b6ca708c71d20c515c"]} as const;
const css = readFileSync("public/inked-auth.css", "utf8");
function contrast(a: string,b: string) {
 const l=(h:string)=>h.slice(1).match(/../g)!.map(v=>parseInt(v,16)/255).map(v=>v<=.04045?v/12.92:((v+.055)/1.055)**2.4).reduce((n,v,i)=>n+v*[.2126,.7152,.0722][i],0);
 const [lo,hi]=[l(a),l(b)].sort((x,y)=>x-y);return (hi+.05)/(lo+.05);
}
describe("Inked login and plan presentation",()=>{
 it.each(["login","signup"] as const)("preserves exact inline auth/payment scripts in %s",page=>{
  const html=readFileSync(`public/${page}.html`,"utf8");
  const scripts=[...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g)].map(m=>createHash("sha256").update(m[1]).digest("hex"));
  expect(scripts).toEqual(baselines[page]);
 });
 it.each(["login","signup"] as const)("uses the shared fixed dark identity on %s without the theme injector",page=>{
  const html=readFileSync(`public/${page}.html`,"utf8");
  expect(html).toMatch(/<body class="[^"]*inked-auth/);
  expect(html).toContain('href="/inked-auth.css"');
  expect(html.indexOf('href="/inked-auth.css"')).toBeGreaterThan(html.indexOf('href="/brand.css"'));
  expect(html).not.toContain('src="/theme.js"');
  expect(html).toContain('name="theme-color" content="#000000"');
  expect(html).toContain('aria-label="Social Fanout home"');
  expect(html).toContain('/assets/social-fanout-identity.svg#lockup');
  expect(html).toContain('href="/brand-identity.css"');
  expect(html).toContain('aria-hidden="true" focusable="false"');
  expect(html).toContain('family=Inter:wght@400;500;600');
 });
 it("overrides legacy selected-plan descendants and scopes consent presentation without hiding options",()=>{
  expect(css).toContain('html body.inked-auth .plan-opt.selected :is(.name,.price){color:var(--inked-white)!important}');
  expect(css).toContain('html body.inked-auth .plan-opt.selected :is(.price span,.perks){color:var(--inked-gray)!important}');
  expect(css).toContain('html body.inked-auth #sf-analytics-consent');
  expect(css).toContain('#sf-analytics-consent p{color:var(--inked-white)!important}');
  expect(css).toContain('#sf-analytics-consent>div>button:first-child{background:var(--inked-teal)!important;color:var(--inked-black)!important');
  expect(css).not.toMatch(/#sf-analytics-consent[^{}]*\{[^}]*(?:display:none|visibility:hidden|opacity:0)/);
 });
 it("retains readable statuses and selected plans without hiding script-owned state",()=>{
  for(const pair of [["#DFDEDC","#000000"],["#A6A7A2","#000000"],["#DFDEDC","#464545"],["#000000","#00ACAC"]])expect(contrast(pair[0],pair[1])).toBeGreaterThanOrEqual(4.5);
  expect(css).toContain('.plan-opt.selected{border:2px solid var(--inked-teal)!important');
  expect(css).toContain('[hidden]{display:none!important}');
  expect(css).not.toMatch(/\.panel[^{}]*\{[^}]*display:/);
  expect(css).not.toMatch(/\.alert[^{}]*\{[^}]*display:/);
  expect(css).toContain(':focus-visible');
  expect(css).toContain('prefers-reduced-motion:reduce');
  expect(css).toContain('@media(max-width:560px)');
  expect(css).toContain('min-height:44px');
  expect(readFileSync('public/login.html','utf8')).toContain('id="msg-error" role="alert"');
  expect(readFileSync('public/login.html','utf8')).toContain('id="msg-success" role="status" aria-live="polite"');
 });
});
