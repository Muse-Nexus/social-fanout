import { verifyOrdinaryOwnedMultitarget } from './verify-ordinary-owned-multitarget-fixture.mjs';
import { verifyOrdinaryOwnedUpload } from './verify-ordinary-owned-ui-fixture.mjs';
// Actual dashboard/auth markup, synthetic-only data on loopback. NOT live auth E2E.
import { createServer } from 'node:http';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';
import {mediaUploadDestinationRules} from '../dist/src/lib/media-upload-destination-rules.js';
import { createRequire } from 'node:module';
import { fixtureDashboardGate, fixtureGuestSetup, fixtureHasSession, FIXTURE_SESSION } from './fixture-dashboard-gate.mjs';
const require = createRequire(path.join(process.env.SF_BROWSER_TOOLS, 'package.json'));
const { chromium } = require('playwright');
const root = path.resolve('public'), out = path.resolve('artifacts/media-upload-synthetic');
await mkdir(out,{recursive:true});
const server = createServer(async(req,res)=>{
  const p = new URL(req.url,'http://localhost').pathname;
  if(p==='/config.js'){res.setHeader('content-type','text/javascript');res.end('window.__ENV__ = {SUPABASE_URL: location.origin+"/fixture-auth", SUPABASE_ANON_KEY:"synthetic-not-a-key"};');return;}
  if(['/start','/start.html','/publishing.html'].includes(p)){res.writeHead(p.endsWith('.html')?308:302,{location:'/dashboard/setup'});res.end();return;}
  if(p==='/dashboard/publishing'&&!fixtureHasSession(req)){res.writeHead(302,{location:'/dashboard/setup'});res.end();return;}
  if(p==='/dashboard/setup'&&!fixtureHasSession(req)){res.writeHead(200,{'content-type':'text/html','cache-control':'no-store'});res.end(await fixtureGuestSetup());return;}
  if(['/dashboard','/dashboard/setup','/dashboard/publishing'].includes(p)&&!fixtureHasSession(req)){res.writeHead(401,{'content-type':'text/html','cache-control':'no-store'});res.end(fixtureDashboardGate(p));return;}
  const aliases={'/dashboard':'../src/dashboard/ui.html','/dashboard/setup':'../src/dashboard/ui.html','/dashboard/publishing':'../src/dashboard/ui.html','/login':'login.html','/signup':'signup.html'};
  let file=aliases[p] ? path.resolve(root,aliases[p]) : path.resolve(root,'.'+p);
  if(!file.startsWith(root+path.sep) && file!==path.resolve('src/dashboard/ui.html')){res.writeHead(403);res.end();return;}
  try {const bytes=await readFile(file);const ext=path.extname(file);res.setHeader('content-type',({'.html':'text/html','.css':'text/css','.js':'text/javascript','.svg':'image/svg+xml','.webp':'image/webp','.png':'image/png','.jpg':'image/jpeg','.mp4':'video/mp4'})[ext]||'application/octet-stream');res.end(bytes);}
  catch {res.writeHead(404);res.end();}
});
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
const base=`http://127.0.0.1:${server.address().port}`;
const now=new Date().toISOString();
const key={id:'fixture-key',name:'Synthetic workspace',keyPrefix:'fixture_never_valid',selectionReady:true,createdAt:now,billing:{plan:'pro',status:'active'},usage:{publishAttempts:3,platformTypes:['instagram','meta']},entitlements:{monthlyPublishLimit:3000}};
const accounts=['bluesky','facebook_comments','facebook_messages','meta','instagram','threads','discord','twitter'].map((platform,i)=>({
 id:'fixture-account-'+i,platform,provider:platform,displayName:'Synthetic Studio',handle:'synthetic-studio',status:'active',connectedAt:now,
 ...(platform==='facebook_comments'?{capabilities:{comments:true,reconnectRequired:false}}:platform==='facebook_messages'?{capabilities:{messages:true,reconnectRequired:false}}:platform==='instagram'?{capabilities:{publish:true,comments:false,reconnectRequired:false}}:{}),
 profile:{title:'Synthetic Studio',details:platform==='facebook_comments'?[{label:'Comments Pages',value:'Synthetic Page'}]:platform==='facebook_messages'?[{label:'Messenger Pages',value:'Synthetic Page'}]:[]}
}));
const providers=[['bluesky','Bluesky'],['instagram','Instagram'],['meta','Facebook Pages'],['facebook_comments','Facebook Comments'],['facebook_messages','Facebook Messenger'],['twitter','X'],['linkedin','LinkedIn members'],['reddit','Reddit'],['discord','Discord'],['tiktok','TikTok'],['threads','Threads']].map(([id,name])=>({
 id,name,kind:'native',configured:true,
 readiness:{status:'production',label:'Available',sellableToday:true,note:'Synthetic fixture descriptor, not a production account check.'},
 capabilities:{platforms:id==='meta'?['facebook']:id.startsWith('facebook_')?['facebook']:[id],supportsPublishText:!['facebook_comments','facebook_messages','instagram','tiktok'].includes(id),supportsMedia:!id.startsWith('facebook_'),supportsSchedule:!id.startsWith('facebook_')}
}));
// Synthetic configuration deliberately exercises implemented allow/deny paths;
// it is NOT evidence of production upload activation or provider permissions.
const storageOrigin='https://fixture.supabase.co',bucket='private-pilot';
const destinations=mediaUploadDestinationRules();
const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=','base64');
const videoFile={name:'synthetic.mp4',mimeType:'video/mp4',buffer:Buffer.from('AAAAIGZ0eXBpc29tAAACAGlzb21pc28yYXZjMW1wNDEAAAN0bW9vdgAAAGxtdmhkAAAAAAAAAAAAAAAAAAAD6AAAAMgAAQAAAQAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAgAAAp90cmFrAAAAXHRraGQAAAADAAAAAAAAAAAAAAABAAAAAAAAAMgAAAAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAACAAAAAgAAAAAAAkZWR0cwAAABxlbHN0AAAAAAAAAAEAAADIAAAEAAABAAAAAAIXbWRpYQAAACBtZGhkAAAAAAAAAAAAAAAAAAAyAAAACgBVxAAAAAAALWhkbHIAAAAAAAAAAHZpZGUAAAAAAAAAAAAAAABWaWRlb0hhbmRsZXIAAAABwm1pbmYAAAAUdm1oZAAAAAEAAAAAAAAAAAAAACRkaW5mAAAAHGRyZWYAAAAAAAAAAQAAAAx1cmwgAAAAAQAAAYJzdGJsAAAAvnN0c2QAAAAAAAAAAQAAAK5hdmMxAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAACAAIABIAAAASAAAAAAAAAABFUxhdmM2MS4xOS4xMDEgbGlieDI2NAAAAAAAAAAAAAAAGP//AAAANGF2Y0MBZAAK/+EAF2dkAAqs2UlsBEAAAAMAQAAADIPEiWWAAQAGaOvjyyLA/fj4AAAAABBwYXNwAAAAAQAAAAEAAAAUYnRydAAAAAAAAHfYAAAAAAAAABhzdHRzAAAAAAAAAAEAAAAFAAACAAAAABRzdHNzAAAAAAAAAAEAAAABAAAAOGN0dHMAAAAAAAAABQAAAAEAAAQAAAAAAQAACgAAAAABAAAEAAAAAAEAAAAAAAAAAQAAAgAAAAAcc3RzYwAAAAAAAAABAAAAAQAAAAUAAAABAAAAKHN0c3oAAAAAAAAAAAAAAAUAAALPAAAADAAAAAwAAAAMAAAADAAAABRzdGNvAAAAAAAAAAEAAAOkAAAAYXVkdGEAAABZbWV0YQAAAAAAAAAhaGRscgAAAAAAAAAAbWRpcmFwcGwAAAAAAAAAAAAAAAAsaWxzdAAAACSpdG9vAAAAHGRhdGEAAAABAAAAAExhdmY2MS43LjEwMwAAAAhmcmVlAAADB21kYXQAAAKuBgX//6rcRem95tlIt5Ys2CDZI+7veDI2NCAtIGNvcmUgMTY0IHIzMTA4IDMxZTE5ZjkgLSBILjI2NC9NUEVHLTQgQVZDIGNvZGVjIC0gQ29weWxlZnQgMjAwMy0yMDIzIC0gaHR0cDovL3d3dy52aWRlb2xhbi5vcmcveDI2NC5odG1sIC0gb3B0aW9uczogY2FiYWM9MSByZWY9MyBkZWJsb2NrPTE6MDowIGFuYWx5c2U9MHgzOjB4MTEzIG1lPWhleCBzdWJtZT03IHBzeT0xIHBzeV9yZD0xLjAwOjAuMDAgbWl4ZWRfcmVmPTEgbWVfcmFuZ2U9MTYgY2hyb21hX21lPTEgdHJlbGxpcz0xIDh4OGRjdD0xIGNxbT0wIGRlYWR6b25lPTIxLDExIGZhc3RfcHNraXA9MSBjaHJvbWFfcXBfb2Zmc2V0PS0yIHRocmVhZHM9MSBsb29rYWhlYWRfdGhyZWFkcz0xIHNsaWNlZF90aHJlYWRzPTAgbnI9MCBkZWNpbWF0ZT0xIGludGVybGFjZWQ9MCBibHVyYXlfY29tcGF0PTAgY29uc3RyYWluZWRfaW50cmE9MCBiZnJhbWVzPTMgYl9weXJhbWlkPTIgYl9hZGFwdD0xIGJfYmlhcz0wIGRpcmVjdD0xIHdlaWdodGI9MSBvcGVuX2dvcD0wIHdlaWdodHA9MiBrZXlpbnQ9MjUwIGtleWludF9taW49MjUgc2NlbmVjdXQ9NDAgaW50cmFfcmVmcmVzaD0wIHJjX2xvb2thaGVhZD00MCByYz1jcmYgbWJ0cmVlPTEgY3JmPTIzLjAgcWNvbXA9MC42MCBxcG1pbj0wIHFwbWF4PTY5IHFwc3RlcD00IGlwX3JhdGlvPTEuNDAgYXE9MToxLjAwAIAAAAAZZYiEADP//t8y+BTH2WcsjyWOCzCWpSSP4QAAAAhBmiRsQr/+VgAAAAhBnkJ4hf9VwQAAAAgBnmF0Qr9awAAAAAgBnmNqQr9awQ==','base64')};
const imageFile={name:'synthetic.png',mimeType:'image/png',buffer:png};
// Branded Chrome carries the H264 decoder required by the actual accepted MP4 contract.
// Keep normal browser sandboxing; never substitute an unsupported upload format.
const browser=await chromium.launch({chromiumSandbox:true,...(process.env.SF_CHROMIUM_EXECUTABLE?{executablePath:process.env.SF_CHROMIUM_EXECUTABLE}:{channel:'chrome'})});
const results=[];
try{
 for(const [label,width,height,reducedMotion] of [['desktop',1440,1000,'no-preference'],['mobile',390,844,'no-preference'],['narrow',320,740,'reduce']]){
  const context=await browser.newContext({viewport:{width,height},reducedMotion,serviceWorkers:'block'});
  const unexpected=[],errors=[],requests=[],assets=new Map();let serial=0,hold=null,pending=null,publishCalls=0;
  await context.addCookies([{name:'pf_sb_token',value:FIXTURE_SESSION,url:base}]);
  await context.addInitScript(()=>{
   localStorage.setItem('spa_sb_token','synthetic-fixture-not-a-credential');localStorage.setItem('spa_sb_email','synthetic@example.invalid');localStorage.setItem('spa_sb_exp',String(Math.floor(Date.now()/1000)+3600));localStorage.setItem('spa_key','id:fixture-key');
   const create=URL.createObjectURL.bind(URL),revoke=URL.revokeObjectURL.bind(URL);window.fixtureObjectURLs={created:[],revoked:[]};
   URL.createObjectURL=value=>{const url=create(value);window.fixtureObjectURLs.created.push(url);return url;};URL.revokeObjectURL=url=>{window.fixtureObjectURLs.revoked.push(url);revoke(url);};
  });
  await context.route('**/*',async route=>{
   const req=route.request(),u=new URL(req.url()),p=u.pathname,method=req.method();
   const json=(data,status=200)=>route.fulfill({status,contentType:'application/json',body:JSON.stringify(data)});
   // Fulfill the SDK locally; never fetch scripts, fonts, analytics or providers.
   if(req.url()==='https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm')return route.fulfill({contentType:'text/javascript',headers:{'access-control-allow-origin':'*'},body:'export function createClient(){return {auth:{getSession:async()=>({data:{session:null}})}};}'});
   if(u.origin===storageOrigin){
    assert.equal(req.headers().authorization,undefined,'storage PUT must never carry owner auth');assert.equal(req.headers().cookie,undefined,'storage PUT has no session cookie');
    const headers={'access-control-allow-origin':base,'access-control-allow-methods':'PUT,OPTIONS','access-control-allow-headers':'content-type,x-upsert'};
    if(method==='OPTIONS')return route.fulfill({status:204,headers});
    assert.equal(method,'PUT');assert.ok(/^\/storage\/v1\/object\/upload\/sign\/private-pilot\/assets\/[0-9a-f-]+\.(png|mp4)$/.test(p));
    requests.push({method,p,storage:true});return route.fulfill({status:200,headers,body:'{}'});
   }
   if(u.origin!==base){if(!['fonts.googleapis.com','fonts.gstatic.com'].includes(u.hostname))unexpected.push(method+' '+u.origin+p);return route.abort();}
   if(p==='/health')return json({ok:true,synthetic:true});
   if(p.startsWith('/dashboard/api/')||p.startsWith('/v1/')||p.startsWith('/oauth/')){
    requests.push({method,p,owner:req.headers()['x-api-key']||req.headers().authorization});
    if(['/dashboard/api/activation/events','/v1/events'].includes(p))return json({ok:true});
    if(p==='/v1/publish/command-capability'&&method==='GET')return json({available:false});
    if(p==='/v1/publish/strict-comment/capabilities'&&method==='GET')return json({available:false});
    if(p==='/v1/publish/first-comment-capability'&&method==='GET')return json({available:false});
    if(p==='/v1/owned-media/config')return json({available:false});
    if(p==='/v1/media-assets/config')return json({ok:true,available:true,storageOrigin,bucket,destinations});
    if(p==='/v1/media-assets'&&method==='POST'){
     const intent=req.postDataJSON(),id=`00000000-0000-4000-8000-${String(++serial).padStart(12,'0')}`;const asset={id,status:'reserved',...intent};assets.set(id,asset);
     const finish=()=>json({ok:true,asset,upload:{url:`${storageOrigin}/storage/v1/object/upload/sign/${bucket}/assets/${id}.${intent.mime==='video/mp4'?'mp4':'png'}?token=synthetic`,token:'synthetic'},authorizationExpiresAt:Date.now()+7200000},201);
     if(hold==='reserve'){pending={id,finish};return;}return finish();
    }
    const match=p.match(/^\/v1\/media-assets\/([0-9a-f-]+)(\/finalize)?$/);
    if(match){const asset=assets.get(match[1]);assert.ok(asset);if(method==='DELETE'){asset.status='canceled';return json({ok:true,asset});}assert.equal(method,'POST');const finish=()=>json({ok:true,asset:{...asset,status:'verified'}});if(hold==='finalize'){pending={id:asset.id,finish};return;}return finish();}
    if(p==='/v1/publish'&&method==='POST'){assert.match(req.headers()['idempotency-key']||'',/^sf-ui-[0-9a-f]{64}$/);assert.equal(req.postDataJSON().mediaAssetIds?.length,1);assert.deepEqual(req.postDataJSON().mediaUrls,[]);publishCalls++;return json({ok:true,jobId:'synthetic-unsent-'+publishCalls,status:'published'});}
    if(method!=='GET'){unexpected.push(method+' '+p);return json({error:'fixture blocks mutation'},403);}
    if(p==='/dashboard/api/api-keys')return json({keys:[key,{...key,id:'fixture-key-2',name:'Second synthetic workspace'}],keyLimit:5});
    if(p==='/dashboard/api/summary')return json({billing:{billing:{plan:'pro',status:'active'},usage:{publishAttempts:3,platformTypes:['bluesky','threads']},entitlements:{monthlyPublishLimit:3000,platformTypeLimit:20},xUsage:{textPublishesUsed:0,textPublishesLimit:100,linkCreditsAvailable:0}}});
    if(p==='/dashboard/api/connections'||p==='/v1/connections')return json({accounts,connections:accounts});
    if(p==='/dashboard/api/connections/available')return json({accounts:[],connections:[]});
    if(p==='/dashboard/api/posts')return json({posts:[]});
    if(p==='/dashboard/api/config')return json({});
    if(p==='/oauth/grants')return json({grants:[]});
    if(p==='/v1/providers')return json({providers});
    if(p==='/v1/posts/metrics')return json({metrics:[],unavailable:[]});
    unexpected.push(method+' '+p);return json({error:'unmocked fixture route'},404);
   }
   return route.continue();
  });
  const page=await context.newPage();page.on('pageerror',e=>errors.push(e.message));
  const snap=async name=>{await page.evaluate(()=>document.fonts.ready);await page.locator('.toast.show').waitFor({state:'hidden'});await page.locator('#quick-upload-panel').scrollIntoViewIfNeeded();assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),'no horizontal overflow');await page.screenshot({path:path.join(out,`${name}-${label}.png`),fullPage:true,animations:'disabled'});await page.screenshot({path:path.join(out,`${name}-${label}.jpg`),quality:75,animations:'disabled'});};
  await page.goto(base+'/dashboard/publishing');await page.locator('#quick-upload-panel').waitFor();assert.equal(await page.locator('#quick-upload-heading').textContent(),'Upload images or video');assert.equal(await page.locator('#quick-upload-files').getAttribute('accept'),'image/jpeg,image/png,video/mp4');assert.equal(await page.locator('#quick-upload-cancel').isVisible(),false,'idle cancel is hidden');
  const choose=async id=>{await page.locator(`#quick-publish-connection option[value="${id}"]`).waitFor({state:'attached'});await page.locator('#quick-publish-connection').selectOption(id);};
  const upload=()=>page.locator('#quick-upload-files').setInputFiles(imageFile);
  await choose('fixture-account-0');await page.locator('#quick-publish-text').fill('Synthetic upload review draft — never sent to a provider.');
  await upload();await page.locator('#quick-upload-attachments img').waitFor();
  assert.ok(await page.locator('#quick-upload-attachments img').evaluate(e=>e.complete&&e.naturalWidth>0),'actual local image preview decodes');
  assert.equal(await page.locator('#quick-upload-cancel').isVisible(),false,'ready cancel is hidden');await snap('verified-image');assert.equal(publishCalls,0,'upload never publishes');
  const preview=await page.locator('#quick-upload-attachments img').getAttribute('src');await page.locator('#quick-upload-attachments button').click();assert.equal(await page.locator('#quick-upload-attachments img').count(),0);assert.ok(await page.evaluate(url=>window.fixtureObjectURLs.revoked.includes(url),preview),'remove revokes object URL');
  // Explicit incompatible destination prevents the entire batch, not a silent subset.
  await page.locator('#quick-publish-batch-add').click();await choose('fixture-account-6');await page.locator('#quick-publish-batch-add').click();const before=serial;
  await upload();await page.waitForFunction(()=>document.querySelector('#quick-upload-status').textContent.includes('expiring private uploads'));assert.equal(serial,before,'no reservation for incompatible batch');assert.equal(publishCalls,0);assert.equal(await page.locator('#quick-upload-cancel').isVisible(),false,'rejected preflight has no active cancel');await snap('incompatible-destination');await page.locator('#quick-publish-batch-clear').click();
  await choose('fixture-account-7');await page.locator('#quick-upload-files').setInputFiles(videoFile);await page.locator('#quick-upload-attachments video').waitFor();
  const video=page.locator('#quick-upload-attachments video');
  assert.ok(await video.evaluate(e=>e.canPlayType('video/mp4; codecs="avc1.64000A"')),'test browser must support the actual H264 MP4 fixture');
  try { await page.waitForFunction(()=>document.querySelector('#quick-upload-attachments video')?.readyState>=1,{},{timeout:10000}); }
  catch(error){
   const diagnostic=await video.evaluate(e=>({readyState:e.readyState,networkState:e.networkState,error:e.error?{code:e.error.code,message:e.error.message}:null,sourceProtocol:new URL(e.currentSrc||e.src).protocol,codec:e.canPlayType('video/mp4; codecs="avc1.64000A"')}));
   await writeFile(path.join(out,`video-failure-${label}.json`),JSON.stringify({diagnostic,unexpected,errors},null,2));
   await page.screenshot({path:path.join(out,`video-failure-${label}.png`),fullPage:true});
   throw new Error('Actual MP4 preview failed: '+JSON.stringify(diagnostic),{cause:error});
  }
  assert.ok(await video.evaluate(e=>Number.isFinite(e.duration)&&e.duration>0&&e.videoWidth>0),'actual video metadata decodes');await snap('verified-video');await page.locator('#quick-upload-attachments button').click();await choose('fixture-account-0');
  // Cancel while server reservation is delayed, then return that old response.
  hold='reserve';pending=null;await upload();await page.waitForFunction(()=>!document.querySelector('#quick-upload-cancel').hidden);assert.equal(await page.locator('#quick-upload-cancel').isVisible(),true,'active upload has a visible cancel');await page.locator('#quick-publish-submit').click();assert.equal(publishCalls,0,'publishing blocked while upload is pending');await page.locator('#quick-upload-cancel').click();assert.equal(await page.locator('#quick-upload-cancel').isVisible(),false,'canceled upload hides cancel');assert.ok(pending,'reservation held');const canceled=pending;hold=null;await canceled.finish();await page.waitForFunction(()=>!document.querySelector('#quick-upload-files').disabled);assert.equal(await page.locator('#quick-upload-attachments img').count(),0);assert.equal(assets.get(canceled.id).status,'canceled','late reservation cleaned');
  // Owner changes while finalize is delayed: old response cannot attach to new owner.
  hold='finalize';pending=null;await upload();await page.waitForFunction(()=>document.querySelector('#quick-upload-status').textContent.includes('Checking'));assert.ok(pending);const stale=pending;
  await page.locator('.nav-item[data-section="accounts"]').click();await page.locator('#publishing-key-select').selectOption('fixture-key-2');await page.waitForFunction(()=>localStorage.getItem('spa_key')==='id:fixture-key-2');hold=null;await stale.finish();await page.locator('.nav-item[data-section="publish"]').click();await page.locator('#quick-upload-panel').waitFor();assert.equal(await page.locator('#quick-upload-attachments img').count(),0,'stale owner result cannot attach');
  await choose('fixture-account-0');await upload();await page.locator('#quick-upload-attachments img').waitFor();await page.locator('#quick-publish-batch-add').click();
  page.on('dialog',dialog=>dialog.accept());await page.locator('#quick-publish-submit').click();await page.waitForFunction(()=>document.querySelector('#quick-publish-batch-results').textContent&&!document.querySelector('#quick-publish-submit').disabled);assert.equal(publishCalls,1);
  await page.locator('#quick-publish-submit').click();await page.waitForTimeout(100);assert.equal(publishCalls,1,'unchanged explicit retry cannot duplicate dispatched request');
  await snap('attached-draft');assert.deepEqual(unexpected,[]);assert.deepEqual(errors,[]);
  assert.ok(requests.some(r=>r.method==='DELETE'&&r.p===`/v1/media-assets/${stale.id}`&&r.owner==='id:fixture-key'),'old-owner cleanup retains captured authorization');
  const urls=await page.evaluate(()=>window.fixtureObjectURLs);assert.ok(urls.revoked.length>=3,'cancel/reset/remove clean previews');
  results.push({label,syntheticOnly:true,externalNetworkAllowed:false,passed:true,requests,previewCleanup:{created:urls.created.length,revoked:urls.revoked.length}});await context.close();
 }
 results.push(...await verifyOrdinaryOwnedUpload({browser,base,out,key,providers,imageFile,videoFile,session:FIXTURE_SESSION}));
 results.push(...await verifyOrdinaryOwnedMultitarget({browser,base,out,key,providers,imageFile,videoFile,session:FIXTURE_SESSION}));
 await writeFile(path.join(out,'results.json'),JSON.stringify(results,null,2));console.log(JSON.stringify(results));
}finally{await browser.close();await new Promise(resolve=>server.close(resolve));}
