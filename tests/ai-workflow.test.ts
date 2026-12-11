import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
const script=readFileSync('public/ai-workflow.js','utf8');
const home=readFileSync('public/index.html','utf8');
function fixture(reduce=false){
 const events=new Map<string,Function>();
 const classes=new Set<string>();
 const root={classList:{toggle:(name:string,value:boolean)=>value?classes.add(name):classes.delete(name)}};
 const button={hidden:true,textContent:'',addEventListener:(name:string,fn:Function)=>events.set('button:'+name,fn)};
 const media={matches:reduce,addEventListener:(name:string,fn:Function)=>events.set('media:'+name,fn)};
 const document={hidden:false,querySelector:()=>root,getElementById:()=>button,addEventListener:(name:string,fn:Function)=>events.set('document:'+name,fn)};
 let observer:Function=()=>{};
 vm.runInNewContext(script,{document,window:{IntersectionObserver:true},matchMedia:()=>media,IntersectionObserver:class{constructor(fn:Function){observer=fn;}observe(){}}});
 return {classes,button,media,document,event:(name:string)=>events.get(name)?.(),visible:(value:boolean)=>observer([{isIntersecting:value}])};
}
describe('Truthful optional AI workflow animation',()=>{
 it('distinguishes generated demo art and a real post from a workflow illustration',()=>{
  expect(home.match(/class="workflow-card /g)).toHaveLength(5);
  expect(home).toContain('not a live AI conversation or a completed send');
  expect(home).toContain('Real Muse Nexus copy, shown as a review step');
  expect(home).toContain('urn:li:share:7515704509579333632');
  expect(home).not.toContain('Choose your accounts, approve your posts, and schedule them to publish automatically.');
  expect(home).toContain('Publish to the accounts you choose.</em>');
 });
 it('names Claude in plain text without its icon and preserves other tool marks',()=>{
  const row=home.match(/<ul class="ai-tools ai-tool-marks"[^>]*>([\s\S]*?)<\/ul>/)?.[1];
  expect(row).toBeDefined();
  expect(row).toContain('<li><span>Claude</span></li>');
  const review=home.match(/<figure class="workflow-card workflow-claude">([\s\S]*?)<\/figure>/)?.[1];
  expect(review).toBeDefined();
  expect(review).toContain('<header><span>Claude</span>');
  expect(home).not.toContain('/assets/ai-claude.svg');
  expect(home).not.toContain('data-ai-mark="claude"');
  for(const asset of ['ai-openai.svg','ai-codex.png','ai-openclaw.svg','ai-hermes.png'])expect(home).toContain('/assets/'+asset);
  expect(home).toContain('aria-label="Compatible AI tools"');
 });
 it('only animates while visible and supports explicit pause',()=>{
  const f=fixture();expect(f.classes.has('workflow-running')).toBe(false);
  f.visible(true);expect(f.classes.has('workflow-running')).toBe(true);
  f.event('button:click');expect(f.classes.has('workflow-running')).toBe(false);expect(f.button.textContent).toBe('Resume preview');
  f.event('button:click');expect(f.classes.has('workflow-running')).toBe(true);
  f.visible(false);expect(f.classes.has('workflow-running')).toBe(false);
 });
 it('respects reduced motion and hidden documents without network actions',()=>{
  const f=fixture(true);f.visible(true);expect(f.classes.size).toBe(0);expect(f.button.hidden).toBe(true);
  f.media.matches=false;f.event('media:change');expect(f.classes.has('workflow-running')).toBe(true);
  f.document.hidden=true;f.event('document:visibilitychange');expect(f.classes.size).toBe(0);
  expect(script).not.toMatch(/fetch\(|XMLHttpRequest|localStorage|sessionStorage|innerHTML/);
 });
});
