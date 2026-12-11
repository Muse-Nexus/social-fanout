import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
const read=(p:string)=>readFileSync(p,'utf8');
describe('Inked public entry',()=>{
 const home=read('public/index.html'),css=read('public/inked.css'),motion=read('public/inked-motion.js');
 it('uses the approved palette and light wordmark without legacy theme leakage',()=>{
  for(const color of ['#000000','#DFDEDC','#464545','#00ACAC','#A6A7A2'])expect(css).toContain(color);
  expect(home).toContain('<h1 id="hero-h1">');
  expect(read('public/publishing.html')).toContain('publishing.css');
  expect(home).toContain('href="/inked.css?v=20261129-trial-offer"');expect(home).not.toContain('href="/brand.css"');
  expect(css).toMatch(/\.wordmark\{[^}]*font-weight:400/);expect(home).not.toContain('Overview');
 });
 it('versions the matching homepage styles and behavior for returning browsers',()=>{
  expect(home).toContain('href="/inked.css?v=20261129-trial-offer"');
  expect(home).toContain('src="/publishing-turnstile.js?v=20261101-gentle-1"');
  expect(home).not.toContain('href="/inked.css"');
  expect(home).not.toContain('src="/publishing-turnstile.js"');
 });
 it('uses genuine owner assets and separates a published post from previews',()=>{
  expect(home).toContain('urn:li:share:7515704509579333632/');
  for(const name of ['social-demo-still-life.webp','social-demo-coast.webp','muse-nexus-linkedin-20261013.jpg','fractal-video-poster.jpg'])expect(home).toContain('/assets/'+name);
  expect(home).toContain('Original demo artwork, not customer posts');
  expect(home).toContain('DEMO POSTS · NOT PUBLISHED');expect(home).not.toMatch(/6 published|1\.4s|★★★★★/);
  expect(home).toContain('<video controls playsinline preload="none"');expect(home).not.toContain('autoplay');
 });
 it('keeps motion one-shot, progressive and optional',()=>{
  expect(motion).toContain('IntersectionObserver');expect(motion).toContain('observer.disconnect()');
  expect(motion).toContain('prefers-reduced-motion: reduce');expect(css).toContain('prefers-reduced-motion:reduce');
  expect(css).toContain('animation:fan-in 950ms');expect(css).toContain('animation:none!important');
  expect(motion).not.toContain('requestAnimationFrame');expect(()=>new Function(motion)).not.toThrow();
 });
 it('keeps engagement explicit and capabilities discoverable',()=>{
  expect(home).toContain('id="engagement"');expect(home).toContain('Instagram Professional');expect(home).toContain('customer-initiated messages');
  expect(home).toContain('Messages: text replies within 24 hours');expect(home).toContain('No automatic replies or cold outreach');
  expect(home).toContain('<details class="capability-disclosure">');
  expect(home).toContain('300 destination publishes');expect(home).toContain('href="/dashboard/setup"');
 });
 it('preserves opt-in analytics and lead form consent',()=>{
  expect(home).toContain('window.SFTelemetry.beacon("lp_view"');expect(home).toContain('window.SFTelemetry.beacon("lp_cta_click"');
  expect(home).toContain('var variant = "inked-v1"');expect(home).toContain('id="updates-consent"');
  expect(readFileSync("public/newsletter.js", "utf8")).toContain('consent_version: "2026-07-18.1"');expect(css).toContain('.honeypot-field{');
  expect(read('public/consented-ga4.js')).toContain('completeCopy.textContent = copy.textContent');
 });
 it('preserves legacy How it works links from existing public pages',()=>{
  for(const page of ['public/agents.html','public/privacy.html','public/terms.html'])expect(read(page)).toContain('href="/#how"');
  expect(home).toContain('id="how">From idea to the accounts you choose');
  expect(home.match(/id="how"/g)).toHaveLength(1);
 });

});
