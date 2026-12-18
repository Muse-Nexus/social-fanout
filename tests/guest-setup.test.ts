import {readFileSync} from 'node:fs';
import request from 'supertest';
import {describe,it,expect} from 'vitest';
import {createApp} from '../src/app.js';
import {createTestAdapter} from './helpers.js';
import type {ProviderDescriptor,ProviderRegistry} from '../src/providers/types.js';
const source=readFileSync('public/setup.js','utf8');
const pure=source.slice(0,source.indexOf('export function initializeGuestSetup')).replaceAll('export ','');
const {setupReturnPath,readSetupAvailability,trustedOAuthRedirect}=new Function(pure+';return {setupReturnPath,readSetupAvailability,trustedOAuthRedirect};')();
function registry():ProviderRegistry {
 const descriptors:ProviderDescriptor[]=['meta','instagram','youtube','pinterest'].map(id=>({id,name:'internal secret note',kind:'native',configured:id!=='pinterest',capabilities:{platforms:[],supportsPublishText:true,supportsMedia:true,supportsSchedule:false}}));
 return {list:()=>descriptors,get:()=>undefined,resolve:()=>undefined};
}
function app(){return createApp({apiKeys:['private-test-key'],adapter:createTestAdapter(),providerRegistry:registry(),providerReadinessOverrides:{meta:'production',instagram:'sandbox',youtube:'limited'},providerReadinessNotes:{meta:'INTERNAL-DO-NOT-PUBLISH'}});}
function cookie(seconds:number){return 'pf_sb_token='+[Buffer.from('{"alg":"none"}').toString('base64url'),Buffer.from(JSON.stringify({exp:Math.floor(Date.now()/1000)+seconds,email:'fixture@example.invalid'})).toString('base64url'),'signature'].join('.');}
describe('guest setup boundary',()=>{
 it('shows all12 public cards with only safe server-projected readiness and no private account data',async()=>{
  const response=await request(app()).get('/dashboard/setup').expect(200);
  expect(response.headers['cache-control']).toBe('no-store');
  expect(response.text.match(/data-provider="/g)).toHaveLength(12);
  expect(response.text).toContain('Start your free 7-day trial');
  expect(response.text).not.toMatch(/section-keys|publishingKeyValue|quick-publish-text|private-test-key|INTERNAL-DO-NOT-PUBLISH|internal secret note/);
  const json=response.text.match(/id="setup-availability">([^<]+)</)![1];
  const rows=JSON.parse(json);
  expect(rows).toHaveLength(12);expect(rows.find((r:any)=>r.id==='meta')).toEqual({id:'meta',status:'production',available:true});
  expect(rows.find((r:any)=>r.id==='instagram')).toEqual({id:'instagram',status:'sandbox',available:false});
  expect(rows.find((r:any)=>r.id==='youtube').available).toBe(false);
  expect(rows.every((r:any)=>Object.keys(r).sort().join(',')==='available,id,status')).toBe(true);
  await request(app()).get('/dashboard').expect(401);
  await request(app()).get('/dashboard/api-keys').expect(401);
 });
 it('keeps authenticated setup real and clears stale cookies before guest rendering',async()=>{
  const signed=await request(app()).get('/dashboard/setup').set('Cookie',cookie(3600)).expect(200);
  expect(signed.text).toContain('section-accounts');expect(signed.text).not.toContain('id="setup-auth"');
  const expired=await request(app()).get('/dashboard/setup').set('Cookie',cookie(-60)).expect(200);
  expect(String(expired.headers['set-cookie'])).toContain('Max-Age=0');expect(expired.text).not.toContain('section-keys');
 });
 it('redirects direct template URL to the registry-rendered route',async()=>{
  expect((await request(app()).get('/setup.html').expect(308)).headers.location).toBe('/dashboard/setup');
 });
 it('rejects arbitrary provider return paths and unsafe OAuth destinations',()=>{
  expect(setupReturnPath('instagram')).toBe('/dashboard/setup?provider=instagram');
  for(const bad of ['https://evil.example','../api-keys','instagram&next=evil',null])expect(setupReturnPath(bad)).toBe('/dashboard/setup');
  expect(trustedOAuthRedirect('https://auth.example/auth/v1/authorize?provider=google','https://auth.example')).toBe('https://auth.example/auth/v1/authorize?provider=google');
  for(const url of ['https://evil.example/auth/v1/authorize?provider=google','http://auth.example/auth/v1/authorize?provider=google','https://auth.example/other?provider=google','https://auth.example/auth/v1/authorize?provider=github'])expect(trustedOAuthRedirect(url,'https://auth.example')).toBeNull();
 });
 it('fails closed on malformed or nonproduction availability',()=>{
  expect(readSetupAvailability('{bad')).toEqual([]);
  for(const status of ['sandbox','limited','unconfigured','invented'])expect(readSetupAvailability(JSON.stringify([{id:'meta',status,available:true}])).find((x:any)=>x.id==='meta').available).toBe(false);
 });
 it('has no account/private API requests or session parsing in the guest controller',()=>{
  expect(source).not.toMatch(/fetch\(|\/v1\/publish|\/dashboard\/api\/|getSession\(|access_token|refresh_token|localStorage/);
  expect(source).toContain('skipBrowserRedirect:true');expect(source).toContain("dialog.addEventListener('cancel',closeAttempt)");
 });
});

function guestHarness(search=''){
 const events:any[]=[];const navigations:string[]=[];const pending:Array<(result:any)=>void>=[];
 const classes=()=>{const values=new Set<string>();return {toggle:(key:string,on:boolean)=>on?values.add(key):values.delete(key),contains:(key:string)=>values.has(key)};};
 const nodes=new Map<string,any>();
 function node(id:string){const el:any=new EventTarget();Object.assign(el,{id,value:'',textContent:'',hidden:true,disabled:false,open:false,dataset:{},classList:classes(),setAttribute(){},focus(){events.push(['focus',id]);},click(){el.dispatchEvent(new Event('click'));}});nodes.set(id,el);return el;}
 for(const id of ['setup-create','setup-signin','setup-availability','setup-auth','setup-auth-message','setup-google','setup-email-submit','setup-email','setup-password-link','setup-signin-link','setup-auth-detail','setup-auth-close','setup-email-form'])node(id);
 const dialog=nodes.get('setup-auth');dialog.showModal=()=>{dialog.open=true;};dialog.close=()=>{dialog.open=false;dialog.dispatchEvent(new Event('close'));};
 const cards=['meta','instagram','youtube'].map(id=>{const card=node('card-'+id);card.dataset.provider=id;card.querySelector=()=>({textContent:id==='meta'?'Facebook Pages':id==='instagram'?'Instagram':'YouTube'});const button=node('button-'+id);button.dataset.connectProvider=id;button.closest=()=>card;node('status-'+id);return card;});
 nodes.get('setup-availability').textContent=JSON.stringify([{id:'meta',status:'production',available:true},{id:'instagram',status:'production',available:true},{id:'youtube',status:'limited',available:false}]);
 const doc={getElementById:(id:string)=>nodes.get(id),querySelectorAll:(selector:string)=>selector==='[data-provider]'?cards:cards.map(c=>nodes.get('button-'+c.dataset.provider)),querySelector:(selector:string)=>nodes.get('status-'+selector.match(/="([^"]+)"/)![1])};
 const environment:any={location:{origin:'https://socialfanout.com',search,assign:(url:string)=>navigations.push(url)},history:{replaceState:(_state:any,_title:string,url:string)=>{environment.location.search=new URL(url,'https://socialfanout.com').search;}},__ENV__:{SUPABASE_URL:'https://auth.example',SUPABASE_ANON_KEY:'public-anon-fixture'}};
 let imports=0,clients=0;
 const client={auth:{signInWithOAuth:(options:any)=>{events.push(['google',options]);return new Promise(resolve=>pending.push(resolve));},signInWithOtp:(options:any)=>{events.push(['email',options]);return new Promise(resolve=>pending.push(resolve));}}};
 const loadAuthModule=()=>{imports++;return Promise.resolve({createClient:()=>{clients++;return client;}});};
 const executable=source.slice(0,source.indexOf("if(typeof document!=='undefined'")).replaceAll('export ','').replace("import('https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm')",'loadAuthModule()');
 new Function('loadAuthModule',executable+';return initializeGuestSetup;')(loadAuthModule)(doc,environment);
 return {nodes,dialog,events,navigations,pending,environment,counts:()=>({imports,clients})};
}
const flush=async()=>{for(let i=0;i<8;i++)await Promise.resolve();};
describe('guest auth interrupted flows',()=>{
 it('loads no auth client on view/Connect and preserves selection on cancel/reopen',()=>{
  const h=guestHarness();expect(h.counts()).toEqual({imports:0,clients:0});expect(h.environment.location.search).toBe('');expect(h.dialog.open).toBe(false);
  h.nodes.get('button-instagram').click();expect(h.nodes.get('setup-auth-detail').textContent).toContain('connect Instagram.');expect(h.dialog.open).toBe(true);expect(h.environment.location.search).toBe('?provider=instagram');expect(h.counts().imports).toBe(0);
  h.nodes.get('setup-auth-close').click();expect(h.dialog.open).toBe(false);expect(h.events).toContainEqual(['focus','button-instagram']);
  h.nodes.get('button-instagram').click();expect(h.nodes.get('setup-password-link').href).toContain('provider%3Dinstagram');
  h.nodes.get('setup-auth-close').click();h.nodes.get('button-youtube').click();expect(h.dialog.open).toBe(false);
 });
 it('keeps the latest destination in new-account signup and returning-account sign-in',()=>{
  const h=guestHarness();
  for(const provider of ['meta','instagram']){
   h.nodes.get('button-'+provider).click();
   const next=encodeURIComponent('/dashboard/setup?provider='+provider);
   expect(h.nodes.get('setup-password-link').href).toBe('/login.html?mode=signup&next='+next);
   expect(h.nodes.get('setup-signin-link').href).toBe('/login.html?next='+next);
   h.nodes.get('setup-auth-close').click();
  }
  h.dialog.showModal=undefined;
  h.nodes.get('button-meta').click();
  expect(h.navigations).toEqual(['/login.html?mode=signup&next=%2Fdashboard%2Fsetup%3Fprovider%3Dmeta']);
 });
 it('fences repeated Google clicks and a canceled OAuth result before navigation',async()=>{
  const h=guestHarness();h.nodes.get('button-meta').click();h.nodes.get('setup-google').click();h.nodes.get('setup-google').click();await flush();
  expect(h.events.filter(row=>row[0]==='google')).toHaveLength(1);expect(h.events.find(row=>row[0]==='google')[1].options.skipBrowserRedirect).toBe(true);
  h.nodes.get('setup-auth-close').click();h.nodes.get('button-instagram').click();h.pending[0]({data:{url:'https://auth.example/auth/v1/authorize?provider=google'},error:null});await flush();
  expect(h.navigations).toEqual([]);expect(h.nodes.get('setup-auth-message').hidden).toBe(true);
  h.nodes.get('setup-google').click();await flush();h.pending[1]({data:{url:'https://auth.example/auth/v1/authorize?provider=google'},error:null});await flush();expect(h.navigations).toEqual(['https://auth.example/auth/v1/authorize?provider=google']);
 });
 it('does not let a completed email request overwrite a newer canceled/reopened dialog',async()=>{
  const h=guestHarness();h.nodes.get('button-meta').click();h.nodes.get('setup-email').value='fixture@example.invalid';
  h.nodes.get('setup-email-form').dispatchEvent(new Event('submit',{cancelable:true}));h.nodes.get('setup-email-form').dispatchEvent(new Event('submit',{cancelable:true}));await flush();
  expect(h.events.filter(row=>row[0]==='email')).toHaveLength(1);
  // A dispatched email cannot be unsent; closing only invalidates the pending UI result.
  h.dialog.dispatchEvent(new Event('cancel'));h.dialog.close();h.nodes.get('button-instagram').click();h.pending[0]({error:{message:'old attempt'}});await flush();
  expect(h.nodes.get('setup-auth-message').hidden).toBe(true);expect(h.nodes.get('setup-google').disabled).toBe(false);
 });
 it('rejects an unexpected OAuth destination without navigating',async()=>{
  const h=guestHarness();h.nodes.get('button-meta').click();h.nodes.get('setup-google').click();await flush();h.pending[0]({data:{url:'https://evil.example/auth/v1/authorize?provider=google'}});await flush();
  expect(h.navigations).toEqual([]);expect(h.nodes.get('setup-auth-message').textContent).toContain('could not be verified');
 });
});

it('highlights the chosen authenticated provider only after real key inventory without auto-connecting',()=>{
 const dashboard=readFileSync('src/dashboard/ui.html','utf8');
 const hook=dashboard.slice(dashboard.indexOf('      let setupProviderFocused'),dashboard.indexOf('      function animateSetupCards'));
 const calls:string[]=[];
 const card={classList:{contains:()=>false,add:(name:string)=>calls.push(name)},setAttribute(){},focus(){calls.push('focus');}};
 const run=new Function('document',`let activeKey='', accountInventoryLoading=false;const window={location:{pathname:'/dashboard/setup'}};const dashboardParams=new URLSearchParams('?provider=instagram');const PLATFORMS=[{id:'instagram'}];${hook};return {run:focusRequestedSetupProvider,selectKey(){activeKey='id:synthetic'}};`)({getElementById:()=>({querySelector:()=>card})});
 run.run();expect(calls).toEqual([]);run.selectKey();run.run();run.run();expect(calls.filter(x=>x==='focus')).toHaveLength(1);expect(calls).toContain('setup-selected-provider');
 expect(hook).not.toMatch(/connectPlatform\(|createKey\(|openOAuthPopup\(/);
});

it('preserves only campaign fields through start, selection and first-party account links',async()=>{
 const result=await request(app()).get('/start?ref=developer-api&utm_source=linkedin&next=bad&token=private&utm_medium=a&utm_medium=b&utm_term='+'x'.repeat(501));
 expect(result.status).toBe(302);
 expect(result.headers.location).toBe('/dashboard/setup?utm_source=linkedin&ref=developer-api');
 const h=guestHarness('?utm_source=linkedin&ref=developer-api&token=private');
 expect(h.nodes.get('setup-create').href).toBe('/login.html?mode=signup&next=%2Fdashboard%2Fsetup&utm_source=linkedin&ref=developer-api');
 h.nodes.get('button-instagram').click();
 expect(h.environment.location.search).toBe('?provider=instagram&utm_source=linkedin&ref=developer-api');
 expect(h.nodes.get('setup-signin').href).toBe('/login.html?next=%2Fdashboard%2Fsetup%3Fprovider%3Dinstagram&utm_source=linkedin&ref=developer-api');
 expect(h.nodes.get('setup-password-link').href).toBe(h.nodes.get('setup-create').href);
 h.nodes.get('setup-google').click();
 await flush();
 expect(h.events.find(row=>row[0]==='google')[1].options.redirectTo).toBe('https://socialfanout.com/login.html?next=%2Fdashboard%2Fsetup%3Fprovider%3Dinstagram');
});
