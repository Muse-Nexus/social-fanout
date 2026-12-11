// Actual dashboard/auth markup, synthetic-only data on loopback. NOT live auth E2E.
import { createServer } from 'node:http';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fixtureDashboardGate, fixtureGuestSetup, fixtureHasSession, FIXTURE_SESSION } from './fixture-dashboard-gate.mjs';
const require = createRequire(path.join(process.env.SF_BROWSER_TOOLS, 'package.json'));
const { chromium } = require('playwright');
const root = path.resolve('public'), out = path.resolve('artifacts/publish-command-synthetic');
await mkdir(out,{recursive:true});
const server = createServer(async(req,res)=>{
  const p = new URL(req.url,'http://localhost').pathname;
  if(p==='/config.js'){res.setHeader('content-type','text/javascript; charset=utf-8');res.end('window.__ENV__ = {SUPABASE_URL: location.origin+"/fixture-auth", SUPABASE_ANON_KEY:"synthetic-not-a-key"};');return;}
  if(['/start','/start.html','/publishing.html'].includes(p)){res.writeHead(p.endsWith('.html')?308:302,{location:'/dashboard/setup'});res.end();return;}
  if(p==='/dashboard/publishing'&&!fixtureHasSession(req)){res.writeHead(302,{location:'/dashboard/setup'});res.end();return;}
  if(p==='/dashboard/setup'&&!fixtureHasSession(req)){res.writeHead(200,{'content-type':'text/html; charset=utf-8','cache-control':'no-store'});res.end(await fixtureGuestSetup());return;}
  if(['/dashboard','/dashboard/setup','/dashboard/publishing'].includes(p)&&!fixtureHasSession(req)){res.writeHead(401,{'content-type':'text/html; charset=utf-8','cache-control':'no-store'});res.end(fixtureDashboardGate(p));return;}
  const aliases={'/dashboard':'../src/dashboard/ui.html','/dashboard/setup':'../src/dashboard/ui.html','/dashboard/publishing':'../src/dashboard/ui.html','/login':'login.html','/signup':'signup.html'};
  let file=aliases[p] ? path.resolve(root,aliases[p]) : path.resolve(root,'.'+p);
  if(!file.startsWith(root+path.sep) && file!==path.resolve('src/dashboard/ui.html')){res.writeHead(403);res.end();return;}
  try {const bytes=await readFile(file);const ext=path.extname(file);res.setHeader('content-type',({'.html':'text/html; charset=utf-8','.css':'text/css; charset=utf-8','.js':'text/javascript; charset=utf-8','.svg':'image/svg+xml','.webp':'image/webp','.png':'image/png','.jpg':'image/jpeg','.mp4':'video/mp4'})[ext]||'application/octet-stream');res.end(bytes);}
  catch {res.writeHead(404);res.end();}
});
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
const base=`http://127.0.0.1:${server.address().port}`;
// Real DOM geometry and keyboard checks; no styling overrides or synthetic clicks.
async function feedbackGeometry(page,width,label,selectors){
 if(width>600)return;
 const trigger=page.locator('.sf-feedback-tab');await trigger.waitFor();
 // brand.css uses smooth scrolling; measure the header only after reaching the requested top.
 await page.evaluate(()=>document.fonts.ready);
 await page.evaluate(()=>scrollTo(0,0));
 await page.waitForFunction(()=>Math.abs(window.scrollY)<1);
 assert.equal(await trigger.evaluate(e=>getComputedStyle(e).position),'static','narrow trigger participates in normal flow');
 const row=await page.locator('.sf-feedback-trigger-slot').boundingBox(),header=await page.locator('.topbar').boundingBox();
 assert.ok(row&&header&&row.y>=header.y+header.height-1,'reserved row follows header without collision');
 assert.ok((await trigger.boundingBox()).height>=44,'accessible trigger hit height');
 // Begin a real keyboard traversal at the document start without activating controls.
 await page.locator('.wordmark').focus();let reached=false;
 for(let i=0;i<30;i++){if(await trigger.evaluate(e=>e===document.activeElement)){reached=true;break;}await page.keyboard.press('Tab');}
 assert.ok(reached,'Feedback is reachable in normal keyboard order');
 await page.keyboard.press('Enter');await page.locator('#sf-feedback').waitFor({state:'visible'});
 assert.equal(await page.locator('#sf-feedback').evaluate(e=>e.matches(':modal')),true);
 await page.keyboard.press('Escape');assert.equal(await trigger.evaluate(e=>e===document.activeElement),true,'Escape restores trigger focus');
 await page.screenshot({path:path.join(out,`feedback-row-${label}.jpg`),quality:78,animations:'disabled'});
 for(const selector of selectors){const controls=page.locator(selector);for(let i=0;i<await controls.count();i++){const control=controls.nth(i);if(!await control.isVisible())continue;await control.scrollIntoViewIfNeeded();const a=await control.boundingBox(),b=await trigger.boundingBox();assert.ok(a&&b);assert.ok(a.x+a.width<=b.x||b.x+b.width<=a.x||a.y+a.height<=b.y||b.y+b.height<=a.y,`Feedback does not overlap ${selector}[${i}] at its scroll position`);if(await control.isEnabled())assert.equal(await control.evaluate(e=>{const r=e.getBoundingClientRect(),hit=document.elementFromPoint(r.x+r.width/2,r.y+r.height/2);return hit===e||e.contains(hit);}),true,`actual center hit target reachable: ${selector}[${i}]`);}}
}
const now=new Date().toISOString();
const key={id:'fixture-key',name:'Synthetic workspace',keyPrefix:'fixture_never_valid',selectionReady:true,createdAt:now,billing:{plan:'pro',status:'active'},usage:{publishAttempts:3,platformTypes:['instagram','meta']},entitlements:{monthlyPublishLimit:3000}};
const accounts=['bluesky','facebook_comments','facebook_messages','meta','instagram','threads'].map((platform,i)=>({
 id:'fixture-account-'+i,platform,provider:platform,displayName:'Synthetic Studio',handle:'synthetic-studio',status:'active',connectedAt:now,
 ...(platform==='facebook_comments'?{capabilities:{comments:true,reconnectRequired:false}}:platform==='facebook_messages'?{capabilities:{messages:true,reconnectRequired:false}}:platform==='instagram'?{capabilities:{publish:true,comments:false,reconnectRequired:false}}:{}),
 profile:{title:'Synthetic Studio',details:platform==='facebook_comments'?[{label:'Comments Pages',value:'Synthetic Page'}]:platform==='facebook_messages'?[{label:'Messenger Pages',value:'Synthetic Page'}]:[]}
}));
const providers=[['bluesky','Bluesky'],['instagram','Instagram'],['meta','Facebook Pages'],['facebook_comments','Facebook Comments'],['facebook_messages','Facebook Messenger'],['twitter','X'],['linkedin','LinkedIn members'],['reddit','Reddit'],['discord','Discord'],['tiktok','TikTok'],['threads','Threads']].map(([id,name])=>({
 id,name,kind:'native',configured:true,
 readiness:{status:'production',label:'Available',sellableToday:true,note:'Synthetic fixture descriptor, not a production account check.'},
 capabilities:{platforms:id==='meta'?['facebook']:id.startsWith('facebook_')?['facebook']:[id],supportsPublishText:!['facebook_comments','facebook_messages','instagram','tiktok'].includes(id),supportsMedia:!id.startsWith('facebook_'),supportsSchedule:!id.startsWith('facebook_')}
}));
const publishingId='10000000-0000-4000-8000-000000000001',commentsId='20000000-0000-4000-8000-000000000002';
accounts[3].id=publishingId;accounts[3].pages=[{id:'123',name:'Synthetic Page'}];accounts[1].id=commentsId;
const browser=await chromium.launch({chromiumSandbox:true});const results=[];
try{
 for(const [label,width,height,reducedMotion,mode]of[['desktop',1440,1000,'no-preference','guarded'],['mobile',390,844,'no-preference','guarded'],['narrow',320,740,'reduce','guarded'],['hold',390,844,'reduce','hold'],['off',390,844,'reduce','off']]){
  const context=await browser.newContext({viewport:{width,height},reducedMotion,serviceWorkers:'block'}),unexpected=[],errors=[],requests=[],commands=new Map(),dispatches=[];let loseResponse=false,missingStatus=false;
  await context.addCookies([{name:'pf_sb_token',value:FIXTURE_SESSION,url:base}]);
  await context.addInitScript(()=>{localStorage.setItem('spa_sb_token','synthetic-fixture-not-a-credential');localStorage.setItem('spa_sb_email','synthetic@example.invalid');localStorage.setItem('spa_sb_exp',String(Math.floor(Date.now()/1000)+3600));localStorage.setItem('spa_key','id:fixture-key');});
  await context.route('**/*',async route=>{
   const req=route.request(),u=new URL(req.url()),p=u.pathname,method=req.method();const json=(data,status=200)=>route.fulfill({status,contentType:'application/json; charset=utf-8',body:JSON.stringify(data)});
   if(req.url()==='https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm')return route.fulfill({contentType:'text/javascript; charset=utf-8',headers:{'access-control-allow-origin':'*'},body:'export function createClient(){return {auth:{getSession:async()=>({data:{session:null}})}};}'});
   if(u.origin!==base){if(!['fonts.googleapis.com','fonts.gstatic.com'].includes(u.hostname))unexpected.push(method+' '+u.origin+p);return route.abort();}
   if(p==='/health')return json({ok:true,synthetic:true});
   if(p.startsWith('/dashboard/api/')||p.startsWith('/v1/')||p.startsWith('/oauth/')){
    requests.push(method+' '+p);
    if(['/dashboard/api/activation/events','/v1/events'].includes(p)&&method==='POST')return json({ok:true});
    if(p==='/v1/publish/command-capability'&&method==='GET')return json(mode==='off'?{available:false}:{available:true,protocolVersion:1,mode});
    if(p==='/v1/publish/strict-comment/capabilities'&&method==='GET')return json({available:false});
    if(['/v1/publish/first-comment-capability','/v1/publish/replay-capability'].includes(p)&&method==='GET')return json({available:false});
    if(p==='/v1/publish'&&method==='POST'){
     assert.notEqual(mode,'hold','HOLD must never dispatch');const body=req.postDataJSON(),requestKey=req.headers()['idempotency-key'];dispatches.push({body,requestKey});
     if(mode==='off'){assert.equal(requestKey,undefined);return json({ok:true,jobId:'synthetic-legacy-job',status:'published',providerPostId:'synthetic-receipt'});}
     assert.match(requestKey,/^sf-command-[a-f0-9-]{36}$/);assert.equal(commands.has(requestKey),false,'same command is never POSTed twice');assert.equal(body.retryPolicy,undefined,'no unsupported fanout retry flag');
     const targets=(body.targets||[body]).map((target,index)=>({index,jobId:'synthetic_job_'+dispatches.length+'_'+index,platform:target.platform,status:'queued',quota:{protocolVersion:1,operationId:'synthetic_operation_'+dispatches.length+'_'+index,jobId:'synthetic_job_'+dispatches.length+'_'+index,kind:'initial',state:'accepted',accounting:'pending',periodStart:'2026-11-01T00:00:00Z',retryAllowed:false}}));
     commands.set(requestKey,{ok:true,protocolVersion:1,requestKey,targets});
     if(loseResponse)return route.abort('failed');return json({ok:true,synthetic:true},202);
    }
    if(p==='/v1/publish/command-status'&&method==='GET'){
     if(missingStatus)return json({ok:false},404);const value=commands.get(req.headers()['idempotency-key']);assert.ok(value,'GET retains exact original command key');return json(value);
    }
    if(method!=='GET'){unexpected.push(method+' '+p);return json({error:'fixture forbids mutation'},403);}
    if(p==='/dashboard/api/api-keys')return json({keys:[key],keyLimit:5});
    if(p==='/dashboard/api/summary')return json({billing:{billing:{plan:'pro',status:'active'},usage:{publishAttempts:3,platformTypes:['threads','bluesky']},entitlements:{monthlyPublishLimit:3000,platformTypeLimit:20},xUsage:{textPublishesUsed:0,textPublishesLimit:100,linkCreditsAvailable:0}}});
    if(p==='/dashboard/api/connections'||p==='/v1/connections')return json({accounts,connections:accounts});
    if(p==='/dashboard/api/connections/available')return json({accounts:[],connections:[]});
    if(p==='/dashboard/api/posts')return json({posts:[]});
    if(p==='/dashboard/api/config')return json({});
    if(p==='/v1/owned-media/config')return json({available:false});
    if(p==='/v1/media-assets/config')return json({ok:true,available:false});
    if(p==='/v1/billing/annual-availability')return json({ok:true,annual:{available:false}});
    if(p==='/oauth/grants')return json({grants:[]});
    if(p==='/v1/providers')return json({providers});
    if(p==='/v1/posts/metrics')return json({metrics:[],unavailable:[]});
    unexpected.push(method+' '+p);return json({error:'unmocked fixture request'},404);
   }
   return route.continue();
  });
  const page=await context.newPage();page.on('pageerror',e=>errors.push(e.message));
  const snap=async name=>{await page.evaluate(()=>document.fonts.ready);await page.locator('.toast.show').waitFor({state:'hidden'});await page.locator(mode==='off'?'#quick-publish-text':'#quick-publish-command').scrollIntoViewIfNeeded();assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),'no horizontal overflow');await page.screenshot({path:path.join(out,`${name}-${label}.png`),fullPage:true,animations:'disabled'});await page.screenshot({path:path.join(out,`${name}-${label}.jpg`),quality:78,animations:'disabled'});};
  const choose=async id=>{await page.locator(`#quick-publish-connection option[value="${id}"]`).waitFor({state:'attached'});await page.locator('#quick-publish-connection').selectOption(id);};
  await page.goto(base+'/dashboard/publishing');await choose('fixture-account-5');await page.locator('#quick-publish-text').fill('Synthetic publishing command — no provider request or real post.');
  if(mode==='off'){
   assert.equal(await page.locator('#quick-publish-command').isVisible(),false);await page.locator('#quick-publish-submit').click();await page.waitForFunction(()=>!document.querySelector('#quick-publish-submit').disabled);assert.equal(dispatches.length,1);assert.equal(dispatches[0].requestKey,undefined);assert.equal(await page.locator('#quick-publish-command').isVisible(),false);await snap('feature-off');assert.match(await page.locator('#quick-publish-batch-command-help').innerText(),/Identical attempts stay blocked/);await feedbackGeometry(page,width,label,['#section-publish button']);
  }else if(mode==='hold'){
   await page.locator('#quick-publish-submit').click();await page.waitForFunction(()=>!document.querySelector('#quick-publish-submit').disabled);await page.locator('#quick-publish-command').waitFor();assert.equal(dispatches.length,0);assert.ok(await page.locator('#quick-publish-command-new').isDisabled());await snap('held-no-dispatch');
  }else{
   await page.locator('#quick-publish-submit').click();await page.waitForFunction(()=>document.querySelector('#quick-publish-command-status').textContent.includes('final publication pending'));assert.equal(dispatches.length,1);assert.equal(dispatches[0].body.platform,'threads');await snap('single-accepted-not-published');await feedbackGeometry(page,width,label,['#section-publish button']);assert.match(await page.locator('#quick-publish-batch-command-help').innerText(),/identical content is allowed as a new command/);
   const createAnother=async()=>{const confirmation=page.waitForEvent('dialog').then(async d=>{assert.ok(d.message().includes('genuinely NEW'));assert.ok(d.message().includes('does not retry'));await d.accept();});await page.locator('#quick-publish-command-new').click();await confirmation;await page.waitForFunction(()=>document.querySelector('#quick-publish-command').hidden);};
   await createAnother();loseResponse=true;missingStatus=true;await page.locator('#quick-publish-submit').click();await page.waitForFunction(()=>document.querySelector('#quick-publish-command-status').textContent.includes('unconfirmed'));assert.equal(dispatches.length,2);assert.notEqual(dispatches[1].requestKey,dispatches[0].requestKey,'explicit identical-content command gets new identity');await snap('uncertain-retained');
   await page.locator('#quick-publish-submit').click();await page.waitForFunction(()=>!document.querySelector('#quick-publish-submit').disabled);assert.equal(dispatches.length,2,'uncertain command never resends');
   loseResponse=false;missingStatus=false;await page.reload();await choose('fixture-account-5');await page.locator('#quick-publish-command-refresh').click();await page.waitForFunction(()=>document.querySelector('#quick-publish-command-status').textContent.includes('final publication pending'));assert.equal(dispatches.length,2,'reload recovers only by GET');await snap('read-only-recovery');
   await createAnother();await page.locator('#quick-publish-text').fill('Synthetic publishing command — no provider request or real post.');await page.locator('#quick-publish-batch-add').click();await choose('fixture-account-0');await page.locator('#quick-publish-batch-add').click();
   const basketConfirmation=page.waitForEvent('dialog').then(async d=>{assert.ok(d.message().includes('2 destinations'));await d.accept();});await page.locator('#quick-publish-submit').click();await basketConfirmation;await page.waitForFunction(()=>document.querySelector('#quick-publish-command-status').textContent.includes('Destination 2'));assert.equal(dispatches.length,3);assert.deepEqual(dispatches[2].body.targets.map(t=>t.platform),['threads','bluesky']);assert.equal(dispatches[2].body.targets.length,2);await snap('ordered-basket-one-command');await feedbackGeometry(page,width,label+'-basket',['#section-publish button']);
  }
  if(width<=600){await context.clearCookies();await page.goto(base+'/dashboard/setup');await page.locator('[data-connect-provider=threads]:not([disabled])').waitFor();await feedbackGeometry(page,width,label+'-guest',['[data-connect-provider]']);}
  assert.deepEqual(unexpected,[]);assert.deepEqual(errors,[]);results.push({label,mode,passed:true,syntheticOnly:true,dispatchCount:dispatches.length,requests});await context.close();
 }
 await writeFile(path.join(out,'results.json'),JSON.stringify(results,null,2));console.log(JSON.stringify(results));
}finally{await browser.close();await new Promise(resolve=>server.close(resolve));}
