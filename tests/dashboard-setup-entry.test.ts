import {readFileSync} from 'node:fs';
import {describe,it,expect} from 'vitest';
const html=readFileSync('src/dashboard/ui.html','utf8');
const css=readFileSync('public/setup-cards.css','utf8');
const presentation=html.slice(html.indexOf('      function applySetupEntryPresentation()'),html.indexOf('      let setupEntrancePlayed'));
function element(id:string,section?:string){
 const classes=new Set<string>(); const attrs=new Map<string,string>();
 return {id,dataset:{section},classes,attrs,classList:{toggle(c:string,on:boolean){if(on)classes.add(c);else classes.delete(c);},contains(c:string){return classes.has(c);},add(c:string){classes.add(c);}},setAttribute(k:string,v:string){attrs.set(k,v);},removeAttribute(k:string){attrs.delete(k);}};
}
describe('protected setup entry presentation',()=>{
 it.each(['/dashboard/setup','/dashboard/setup/'])('opens actual setup without requesting keys or starting a connection (%s)',path=>{
  const navs=[element('nav-publish','publish'),element('nav-accounts','accounts')];
  const sections=[element('section-publish'),element('section-accounts')];
  const apply=new Function('window','document',presentation+';return applySetupEntryPresentation;')({location:{pathname:path}},{querySelectorAll:(selector:string)=>selector==='.nav-item'?navs:sections});
  expect(apply()).toBe(true); expect(apply()).toBe(true);
  expect(navs[1].attrs.get('aria-current')).toBe('page');
  expect(sections[1].classes.has('active')).toBe(true);
  expect(sections[0].classes.has('active')).toBe(false);
  expect(presentation).not.toMatch(/loadKeys|fetch\(|connectPlatform|createKey/);
 });
 it('does not replace explicit Publishing or other dashboard entries',()=>{
  const apply=new Function('window','document',presentation+';return applySetupEntryPresentation;')({location:{pathname:'/dashboard/publishing'}},{querySelectorAll(){throw Error('unexpected DOM change');}});
  expect(apply()).toBe(false);
 });
 it('keeps all twelve existing destinations with truthful unavailability and disabled action',()=>{
  const definitions=html.slice(html.indexOf('      const PLATFORMS = ['),html.indexOf('      ];',html.indexOf('      const PLATFORMS = [')));
  const ids=[...definitions.matchAll(/id: "([a-z-]+)"/g)].map(m=>m[1]);
  expect(ids).toEqual(['meta','instagram','twitter','threads','linkedin','linkedin-pages','youtube','tiktok','bluesky','discord','reddit','pinterest']);
  const render=html.slice(html.indexOf('      function renderPlatformGrid'),html.indexOf('      async function connectPlatform'));
  expect(render).toContain('const platforms = PLATFORMS;');
  expect(render).toContain('providerReadinessById[p.id]?.status === "unconfigured"');
  expect(render).toContain('Not available for new connections');
  expect(render).toContain('unavailable ||');
  expect(render).toContain('? "Unavailable"');
 });
 it('uses bounded one-shot card entry, responsive twelve-card grids and reduced motion',()=>{
  const animation=html.slice(html.indexOf('      let setupEntrancePlayed'),html.indexOf('      let activeInboxLane'));
  expect(animation).toContain('setupEntrancePlayed = true');
  expect(animation).toContain('accountInventoryLoading');
  expect(animation).toContain('Math.min(index, 11) * 30');
  expect(animation).toContain('(prefers-reduced-motion: reduce)');
  expect(css).toContain('repeat(6,minmax(0,1fr))');
  expect(css).toContain('repeat(4,minmax(0,1fr))');
  expect(css).toContain('animation:none');
  expect(css).not.toContain('infinite');
 });
 it('preserves setup return context after OAuth and selects presentation before async session bootstrap',()=>{
  const returns=html.slice(html.indexOf('      function dashboardReturnToPath'),html.indexOf('      function safeComposeHttpUrl'));
  expect(returns).toContain('return "/dashboard/setup"');
  expect(html.indexOf('      applySetupEntryPresentation();')).toBeLessThan(html.indexOf('      validateDashboardSession()'));
 });
});

it('renders all twelve cards and disables an unavailable lane rather than offering Connect',()=>{
 const start=html.indexOf('      const PLATFORMS = [');
 const definitions=html.slice(start,html.indexOf('      ];',start)+8);
 const render=html.slice(html.indexOf('      function renderPlatformGrid'),html.indexOf('      async function connectPlatform'));
 const run=new Function(`
  ${definitions}
  const grid={innerHTML:''}; const document={getElementById:()=>grid};
  let connectedSet=new Set(); const accountInventoryLoading=false, activeKey='id:synthetic';
  const providerReadinessById={'linkedin-pages':{status:'unconfigured'}};
  const configuredProviderIds=new Set(PLATFORMS.filter(p=>p.id!=='linkedin-pages').map(p=>p.id));
  const pendingOAuthKey='',publishingKeySwitchPending=false,publishingKeyCreationPending=false,PLATFORM_SVGS={};
  function renderStartHandoff(){} function animateSetupCards(){} function focusRequestedSetupProvider(){} function connectionReconnectState(){return null;}
  function capabilityLanes(){return null;} function readinessBadgeHtml(){return '';} function readinessNudgeHtml(){return '';}
  function esc(v){return String(v);}
  ${render}
  renderPlatformGrid([]);return grid.innerHTML;
 `);
 const markup=run();
 expect(markup.match(/data-platform="/g)).toHaveLength(12);
 const page=markup.slice(markup.indexOf('data-platform="linkedin-pages"'),markup.indexOf('data-platform="youtube"'));
 expect(page).toContain('Not available for new connections');
 expect(page).toMatch(/button[^>]*disabled[^>]*>Unavailable/);
 expect(page).not.toContain('onclick=');
});

it('only animates ready visible setup cards once, and never in reduced motion',()=>{
 const animation=html.slice(html.indexOf('      let setupEntrancePlayed'),html.indexOf('      let activeInboxLane'));
 function harness(reduced:boolean){
  const classes:Array<string[]>=Array.from({length:12},()=>[]);
  const cards=classes.map(list=>({style:{setProperty(){}},classList:{add:(v:string)=>list.push(v)}}));
  const api=new Function('window','document',`let accountInventoryLoading=true;${animation};return {run:animateSetupCards,ready(){accountInventoryLoading=false}};`)({matchMedia:()=>({matches:reduced})},{getElementById:(id:string)=>id==='platform-grid'?{querySelectorAll:()=>cards}:{classList:{contains:()=>true}}});
  return {api,classes};
 }
 const normal=harness(false);normal.api.run();expect(normal.classes.flat()).toHaveLength(0);
 normal.api.ready();normal.api.run();normal.api.run();expect(normal.classes.flat()).toHaveLength(12);
 expect(normal.classes[0]).toEqual(['setup-enter-top']);expect(normal.classes[1]).toEqual(['setup-enter-bottom']);
 const reduced=harness(true);reduced.api.ready();reduced.api.run();expect(reduced.classes.flat()).toHaveLength(0);
});
