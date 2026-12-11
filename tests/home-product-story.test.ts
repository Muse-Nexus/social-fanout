import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
const home = readFileSync('public/index.html','utf8');
const script = readFileSync('public/home-product.js','utf8');
const css = readFileSync('public/inked.css','utf8');
describe('Direct product story and network carousel', () => {
 it('leads with creating, scheduling and publishing, retaining AI discovery', () => {
  expect(home).toContain('Approve one post.<br><em>Publish to the accounts you choose.</em>');
  expect(home).toContain('Social publishing for AI tools and apps.');
  expect(home).toContain('class="hero-copy hero-tools"');
  expect(home.match(/class="ai-tools ai-tool-marks"/g)).toHaveLength(1);
  expect(home.indexOf('Start your free 7-day trial')).toBeLessThan(home.indexOf('ai-tool-marks'));
  expect(home).not.toContain('Choose your accounts, approve your posts, and schedule them to publish automatically.');
  expect(home).toContain('Social Publishing for AI Agents &amp; Apps');
  expect(home).toContain('Social posting for Claude and AI agents');
  expect(home).not.toContain('publishing house');
 });
 it('shows actual product UI without inventing a posting receipt', () => {
  expect(home).toContain('/assets/publishing-schedule-walkthrough.jpg');
  expect(home).toContain('demonstration draft, not a scheduled or published post');
  expect(home).toContain('Choose “Schedule for later”');
  expect(home).toContain('300 destination publishes');
  expect(home).toContain('urn:li:share:7515704509579333632');
 });
 it('provides a keyboard-readable static network list with progressive rotation', () => {
  expect(home.match(/class="turnstile-card"/g)).toHaveLength(12);
  for(const destination of ['facebook','instagram','twitter','threads','linkedin','linkedin-pages','youtube','tiktok','bluesky','discord','reddit','pinterest']) expect(home).toContain('data-destination="'+destination+'"');
  expect(home.match(/class="destination-logo"/g)).toHaveLength(12);
  expect(css).toContain('width:56px;height:56px');
  expect(home).toContain('tabindex="0" role="region"');
  expect(home).toContain('aria-controls="publishing-turnstile" hidden');
  expect(script).toContain("duplicate.setAttribute('aria-hidden', 'true')");
  expect(script).toContain("duplicate.setAttribute('inert', '')");
  expect(script).toContain("['ArrowLeft', 'ArrowRight', 'Home', 'End']");
  expect(script).toContain("viewport.addEventListener('pointerdown'");
  expect(script).toContain("viewport.addEventListener('focusin'");
  expect(script).toContain("prefers-reduced-motion: reduce");
  expect(css).toContain('.platform-group[aria-hidden=true]{display:none}');
  expect(script).toContain('document.hidden');
  expect(script).toContain('IntersectionObserver');
  expect(()=>new Function(script)).not.toThrow();
  expect(script).not.toMatch(/fetch\(|localStorage|sessionStorage|setInterval|innerHTML/);
 });
 it('keeps availability caveats and counts direct publishing CTA clicks', () => {
  for(const term of ['Original demo artwork, not customer posts','Actual LinkedIn post','DEMO POSTS · NOT PUBLISHED','Limited/testing · not general availability','Public Boards you choose · publishes immediately']) expect(home).toContain(term);
  expect(home).toContain('a[href="/dashboard/setup"]');
  expect(home).toContain('Account permissions and provider limits apply');
 });
});

// Deterministic state tests; visual/layout assertions live in the browser fixture.
import vm from 'node:vm';
function carouselFixture(reduce=false) {
 const listeners = new Map<string,Map<string,Function>>();
 const on=(name:string)=>(event:string,fn:Function)=>{if(!listeners.has(name))listeners.set(name,new Map());listeners.get(name)!.set(event,fn);};
 const clone={setAttribute:()=>{}};
 const group={offsetWidth:2142,cloneNode:()=>clone};
 const viewport={scrollLeft:0,clientWidth:390,addEventListener:on('viewport')};
 const track={querySelector:()=>group,append:()=>{}};
 const toggle={hidden:true,textContent:'',addEventListener:on('toggle')};
 const media={matches:reduce,addEventListener:on('media')};
 const doc={hidden:false,getElementById:(id:string)=>({'platform-rail':viewport,'platform-track':track,'rotation-toggle':toggle}[id]),addEventListener:on('document')};
 let observer:Function=()=>{}; let serial=0;
 const frames=new Map<number,Function>();
 vm.runInNewContext(script,{document:doc,window:{matchMedia:()=>media,IntersectionObserver:true},IntersectionObserver:class{constructor(fn:Function){observer=fn;}observe(){}},requestAnimationFrame:(fn:Function)=>{frames.set(++serial,fn);return serial;},cancelAnimationFrame:(id:number)=>frames.delete(id)});
 const event=(name:string,type:string,arg:any={})=>listeners.get(name)?.get(type)?.(arg);
 const step=(now:number)=>{const all=[...frames.values()];frames.clear();all.forEach(fn=>fn(now));};
 return {viewport,toggle,media,doc,frames,event,step,visible:(value:boolean)=>observer([{isIntersecting:value}])};
}
describe('Network carousel behavior',()=>{
 it('starts only in view and advances even at high refresh rates',()=>{
  const f=carouselFixture();expect(f.frames.size).toBe(0);f.visible(true);
  for(let n=1;n<=120;n++)f.step(n*8);
  expect(f.viewport.scrollLeft).toBeGreaterThan(25);
  f.visible(false);expect(f.frames.size).toBe(0);
 });
 it('pauses explicitly and on focus/hover without losing position',()=>{
  const f=carouselFixture();f.visible(true);f.step(10);f.step(60);
  const x=f.viewport.scrollLeft;f.event('toggle','click');f.step(100);
  expect(f.viewport.scrollLeft).toBe(x);expect(f.toggle.textContent).toBe('Resume rotation');
  f.event('toggle','click');f.event('viewport','mouseenter');expect(f.frames.size).toBe(0);
  f.event('viewport','mouseleave');expect(f.frames.size).toBe(1);
  f.event('viewport','focusin');expect(f.frames.size).toBe(0);
 });
 it('supports keyboard browsing and reduced motion without automated movement',()=>{
  const f=carouselFixture(true);f.visible(true);expect(f.toggle.hidden).toBe(true);expect(f.frames.size).toBe(0);
  let prevented=false;f.event('viewport','keydown',{key:'ArrowRight',preventDefault:()=>{prevented=true;}});
  expect(prevented).toBe(true);expect(f.viewport.scrollLeft).toBe(238);expect(f.frames.size).toBe(0);
  f.event('viewport','keydown',{key:'Home',preventDefault:()=>{}});expect(f.viewport.scrollLeft).toBe(0);
 });
 it('stops in hidden documents and loops the duplicated group seamlessly',()=>{
  const f=carouselFixture();f.visible(true);f.viewport.scrollLeft=2141;f.step(10);f.step(60);expect(f.viewport.scrollLeft).toBe(0);
  f.doc.hidden=true;f.event('document','visibilitychange');expect(f.frames.size).toBe(0);
 });
});
