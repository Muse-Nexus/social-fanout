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
const root = path.resolve('public'), out = path.resolve('artifacts/first-comment-synthetic');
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
const storageOrigin='https://fixture.supabase.co',bucket='private-pilot';
const destinations=mediaUploadDestinationRules().filter(rule=>rule.provider==='meta'&&rule.platform==='facebook').map(rule=>({...rule,imageMaxCount:1,videoMaxCount:0,videoMaxBytes:0}));
const imageFile={name:'synthetic.png',mimeType:'image/png',buffer:Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=','base64')};
const assetId='30000000-0000-4000-8000-000000000003';
const browser=await chromium.launch({chromiumSandbox:true});const results=[];
try{
 for(const [label,width,height,reducedMotion,enabled]of[['desktop',1440,1000,'no-preference',true],['mobile',390,844,'no-preference',true],['narrow',320,740,'reduce',true],['disabled',390,844,'reduce',false],['ordinary-desktop',1440,1000,'no-preference',false],['ordinary-mobile',390,844,'no-preference',false]]){
  const ordinaryEnabled=label.startsWith('ordinary-');let ordinaryAvailable=ordinaryEnabled,ordinaryState='pending';
  const context=await browser.newContext({viewport:{width,height},reducedMotion,serviceWorkers:'block'}),unexpected=[],errors=[],requests=[],commands=new Map();let publishCount=0,requestLookups=0,statusRefreshes=0,uploadCount=0,asset=null;
  await context.addCookies([{name:'pf_sb_token',value:FIXTURE_SESSION,url:base}]);
  await context.addInitScript(()=>{localStorage.setItem('spa_sb_token','synthetic-fixture-not-a-credential');localStorage.setItem('spa_sb_email','synthetic@example.invalid');localStorage.setItem('spa_sb_exp',String(Math.floor(Date.now()/1000)+3600));localStorage.setItem('spa_key','id:fixture-key');});
  const receipt=(jobId,confirmed=false)=>({ok:true,jobId,status:'published',parentOutcome:'confirmed',firstComment:{status:confirmed?'confirmed':'unknown'},accounting:'confirmed'});
  await context.route('**/*',async route=>{
   const req=route.request(),u=new URL(req.url()),p=u.pathname,method=req.method(),json=data=>route.fulfill({status:200,contentType:'application/json; charset=utf-8',body:JSON.stringify(data)});
   if(req.url()==='https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm')return route.fulfill({contentType:'text/javascript; charset=utf-8',headers:{'access-control-allow-origin':'*'},body:'export function createClient(){return {auth:{getSession:async()=>({data:{session:null}})}};}'});
   if(u.origin===storageOrigin){
    assert.equal(req.headers().authorization,undefined);assert.equal(req.headers().cookie,undefined);
    const headers={'access-control-allow-origin':base,'access-control-allow-methods':'PUT,OPTIONS','access-control-allow-headers':'content-type,x-upsert'};
    if(method==='OPTIONS')return route.fulfill({status:204,headers});
    assert.equal(method,'PUT');assert.equal(p,`/storage/v1/object/upload/sign/${bucket}/assets/${assetId}.png`);uploadCount++;
    return route.fulfill({status:200,headers,body:'{}'});
   }
   if(u.origin!==base){if(!['fonts.googleapis.com','fonts.gstatic.com'].includes(u.hostname))unexpected.push(method+' '+u.origin+p);return route.abort();}
   if(p==='/health')return json({ok:true,synthetic:true});
   if(p.startsWith('/dashboard/api/')||p.startsWith('/v1/')||p.startsWith('/oauth/')){
    requests.push(method+' '+p);
    if(['/dashboard/api/activation/events','/v1/events'].includes(p)&&method==='POST')return json({ok:true});
    if(p==='/v1/publish/command-capability'&&method==='GET')return json({available:false});
    if(p==='/v1/publish/strict-comment/capabilities'&&method==='GET')return json(ordinaryAvailable?{available:true,protocol:'ordinary-first-comment-v1',requestKeyPrefix:'strict-v1:',immediateOnly:true,media:['text','single_image_url'],targets:[{publishingConnectionId:publishingId,commentsConnectionId:commentsId,pageId:'123'}]}:{available:false});
    if(p==='/v1/publish/strict-comment'&&method==='POST'){
     assert.ok(ordinaryAvailable);assert.equal(req.headers()['x-api-key'],'id:fixture-key');const requestKey=req.headers()['idempotency-key'];assert.match(requestKey,/^strict-v1:/);assert.equal(commands.has(requestKey),false);
     const body=req.postDataJSON();assert.deepEqual(Object.keys(body).sort(),['connectionId','firstComment','mediaUrls','pageId','text']);assert.equal(body.connectionId,publishingId);assert.equal(body.pageId,'123');assert.deepEqual(body.firstComment,{commentsConnectionId:commentsId,text:' Exact ordinary comment — never sent. '});assert.equal(body.text,'Ordinary synthetic parent — never sent.');assert.deepEqual(body.mediaUrls,publishCount?['https://example.invalid/image.png']:[]);
     publishCount++;const value={jobId:'job_30000000-0000-4000-8000-00000000000'+publishCount,parentOutcome:'published',retryAllowed:false,firstComment:{state:ordinaryState}};commands.set(requestKey,value);if(publishCount===2)return route.abort('failed');return json(value);
    }
    if(p==='/v1/publish/strict-comment/requests/by-key'&&method==='GET'){assert.equal(req.headers()['x-api-key'],'id:fixture-key');requestLookups++;const value=commands.get(req.headers()['idempotency-key']);assert.ok(value);return json({...value,firstComment:{state:ordinaryState}});}

    if(p==='/v1/publish/first-comment-capability'&&method==='GET')return json(enabled?{available:true,media:['text','single_image','owned_image'],targets:[{publishingConnectionId:publishingId,pageId:'123',commentsConnectionId:commentsId,label:'Synthetic Page',ownedImage:true}]}:{available:false});
    if(p==='/v1/publish'&&method==='POST'){
     assert.ok(enabled);publishCount++;const requestKey=req.headers()['idempotency-key'];assert.match(requestKey,/^sf-ui-[a-f0-9]{64}$/);assert.equal(commands.has(requestKey),false,'no duplicate dispatch');
     const body=req.postDataJSON();assert.equal(body.platform,'facebook');assert.equal(body.pageId,'123');assert.equal(body.firstComment.commentsConnectionId,commentsId);assert.equal(body.firstComment.text,'Synthetic optional comment — never sent to Facebook.');
     const jobId='synthetic-comment-job-'+publishCount;commands.set(requestKey,jobId);
     if(publishCount===2)return route.abort('failed'); // Lost response AFTER synthetic durable admission.
     if(publishCount===3){assert.deepEqual(body.mediaAssetIds,[assetId]);assert.deepEqual(body.mediaUrls,[]);assert.equal(uploadCount,1);return json({ok:true,jobId,status:'pending',parentOutcome:'accepted',firstComment:{status:'pending'},accounting:'confirmed'});}
     return json(receipt(jobId));
    }
    if(p==='/v1/publish/first-comment-request-status'&&method==='GET'){requestLookups++;const job=commands.get(req.headers()['idempotency-key']);assert.ok(job,'lookup uses original request identity');return json(receipt(job,true));}
    if(p.startsWith('/v1/publish/first-comment-status/')&&method==='GET')return json(receipt(decodeURIComponent(p.split('/').pop()),++statusRefreshes>1));
    if(p==='/v1/media-assets'&&method==='POST'){
     assert.ok(enabled);const intent=req.postDataJSON();assert.equal(intent.mime,'image/png');assert.equal(intent.bytes,imageFile.buffer.length);asset={id:assetId,status:'reserved',...intent};
     return json({ok:true,asset,upload:{url:`${storageOrigin}/storage/v1/object/upload/sign/${bucket}/assets/${assetId}.png?token=synthetic`,token:'synthetic'},authorizationExpiresAt:Date.now()+7200000});
    }
    if(p===`/v1/media-assets/${assetId}/finalize`&&method==='POST'){assert.ok(asset);assert.equal(uploadCount,1);asset={...asset,status:'verified'};return json({ok:true,asset});}
    if(p===`/v1/media-assets/${assetId}`&&method==='DELETE'){assert.ok(asset);return json({ok:true,asset:{...asset,status:'canceled'}});}
    if(method!=='GET'){unexpected.push(method+' '+p);return route.fulfill({status:403,body:'fixture forbids mutation'});}
    if(p==='/dashboard/api/api-keys')return json({keys:[key,{...key,id:'fixture-second',name:'Second synthetic workspace'}],keyLimit:5});
    if(p==='/dashboard/api/summary')return json({billing:{billing:{plan:'pro',status:'active'},usage:{publishAttempts:3,platformTypes:['facebook','meta']},entitlements:{monthlyPublishLimit:3000,platformTypeLimit:20},xUsage:{textPublishesUsed:0,textPublishesLimit:100,linkCreditsAvailable:0}}});
    if(p==='/dashboard/api/connections'||p==='/v1/connections')return json({accounts,connections:accounts});
    if(p==='/dashboard/api/connections/available')return json({accounts:[],connections:[]});
    if(p==='/dashboard/api/posts')return json({posts:[]});
    if(p==='/dashboard/api/config')return json({});
    if(p==='/v1/owned-media/config')return json({available:false});
    if(p==='/v1/media-assets/config')return json(enabled?{ok:true,available:true,storageOrigin,bucket,destinations}:{ok:true,available:false});
    if(p==='/v1/billing/annual-availability')return json({ok:true,annual:{available:false}});
    if(p==='/oauth/grants')return json({grants:[]});
    if(p==='/v1/providers')return json({providers});
    if(p==='/v1/posts/metrics')return json({metrics:[],unavailable:[]});
    unexpected.push(method+' '+p);return route.fulfill({status:404,body:'unmocked fixture request'});
   }
   return route.continue();
  });
  const page=await context.newPage();page.on('pageerror',e=>errors.push(e.message));
  const snap=async name=>{await page.evaluate(()=>document.fonts.ready);await page.locator('.toast.show').waitFor({state:'hidden'});await page.locator(enabled?'#quick-first-comment':'#quick-publish-text').scrollIntoViewIfNeeded();assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),'no horizontal overflow');await page.screenshot({path:path.join(out,`${name}-${label}.png`),fullPage:true,animations:'disabled'});await page.screenshot({path:path.join(out,`${name}-${label}.jpg`),quality:78,animations:'disabled'});};
  const assertStatusSync=async (name,severity='ok')=>{assert.equal(await page.locator('#quick-publish-result').getAttribute('class'),'publish-result show '+severity,'result styling follows structured confirmation, not mere parent success');assert.equal(await page.locator('#quick-publish-result').textContent(),await page.locator('#quick-first-comment-status').textContent(),'bottom result matches the same command status');await page.locator('#quick-publish-result').screenshot({path:path.join(out,`${name}-bottom-result-${label}.png`)});};
  const choose=async()=>{await page.locator(`#quick-publish-connection option[value="${publishingId}"]`).waitFor({state:'attached'});await page.locator('#quick-publish-connection').selectOption(publishingId);await page.locator('#quick-publish-page').selectOption('123');};
  await page.goto(base+'/dashboard/publishing');await choose();
  if(ordinaryEnabled){
   await page.locator('#quick-first-comment fieldset').waitFor();assert.match(await page.locator('#quick-first-comment-help').textContent(),/publish now only/);
   const edit=async()=>{await page.locator('#quick-publish-text').fill('Ordinary synthetic parent — never sent.');await page.locator('#quick-first-comment input[type=checkbox]').check();assert.equal(await page.locator('#quick-first-comment select').inputValue(),'');await page.locator('#quick-first-comment select').selectOption(commentsId);await page.locator('#quick-first-comment textarea').fill(' Exact ordinary comment — never sent. ');};
   await edit();await snap('ordinary-explicit-review');
   await page.locator('#quick-publish-connection').selectOption(accounts[0].id);await page.locator('#quick-publish-submit').click();assert.equal(publishCount,0,'changing target never silently loses selected comment');await page.locator('#quick-first-comment').getByRole('button',{name:'Turn off first comments (keep text)',exact:true}).waitFor();await choose();assert.equal(await page.locator('#quick-first-comment textarea').inputValue(),' Exact ordinary comment — never sent. ');
   await page.locator('#quick-first-comment').getByRole('button',{name:'Turn off first comments (keep text)',exact:true}).click();assert.equal(await page.locator('#quick-first-comment input[type=checkbox]').isChecked(),false);await page.locator('#quick-first-comment input[type=checkbox]').check();assert.equal(await page.locator('#quick-first-comment textarea').inputValue(),' Exact ordinary comment — never sent. ');
   await page.locator('#quick-publish-media-url').fill('https://example.invalid/video.mp4');await page.locator('#quick-publish-submit').click();assert.equal(publishCount,0);await page.locator('#quick-publish-media-url').fill('');
   await page.locator('#quick-publish-timing').selectOption('schedule');await page.locator('#quick-publish-scheduled-at').fill('2026-11-03T12:00');await page.locator('#quick-publish-submit').click();assert.equal(publishCount,0);await page.locator('#quick-publish-timing').selectOption('now');
   const accept=()=>page.waitForEvent('dialog').then(async d=>{assert.ok(d.message().includes('Page: 123'));assert.ok(d.message().includes(publishingId));assert.ok(d.message().includes(commentsId));assert.ok(d.message().includes(' Exact ordinary comment — never sent. '));await d.accept();});
   let dialog=accept();await page.locator('#quick-publish-submit').click();await dialog;await page.waitForFunction(()=>document.querySelector('#quick-first-comment-status').textContent.includes('First comment pending'));assert.equal(publishCount,1);await snap('ordinary-parent-published-comment-pending');
   ordinaryState='unknown';await page.locator('#quick-first-comment-refresh').click();await page.waitForFunction(()=>document.querySelector('#quick-first-comment-status').textContent.includes('First comment unconfirmed'));assert.equal(publishCount,1);await assertStatusSync('ordinary-unknown','info');
   await page.locator('#quick-first-comment textarea').fill('Changed retained draft');dialog=acceptChanged();await page.locator('#quick-publish-submit').click();await dialog;assert.equal(publishCount,1,'editing admitted comment never changes parent or resends');
   function acceptChanged(){return page.waitForEvent('dialog').then(d=>d.accept());}
   await page.reload();await choose();await page.locator('#quick-first-comment-refresh').waitFor();await page.locator('#quick-first-comment-refresh').click();await page.waitForFunction(()=>document.querySelector('#quick-first-comment-status').textContent.includes('First comment unconfirmed'));assert.equal(publishCount,1);await snap('ordinary-unknown-reload');
   const fresh=page.waitForEvent('dialog').then(d=>{assert.ok(d.message().includes('ALREADY PUBLISHED'));return d.accept();});await page.locator('#quick-first-comment-new').click();await fresh;await edit();await page.locator('#quick-publish-media-url').fill('https://example.invalid/image.png');dialog=accept();await page.locator('#quick-publish-submit').click();await dialog;await page.waitForFunction(()=>document.querySelector('#quick-first-comment-status').textContent.includes('Post outcome unconfirmed'));assert.equal(publishCount,2);
   ordinaryState='confirmed';await page.reload();await choose();await page.locator('#quick-first-comment-refresh').waitFor();await page.locator('#quick-first-comment-refresh').click();await page.waitForFunction(()=>document.querySelector('#quick-first-comment-status').textContent.includes('First comment confirmed'));assert.equal(publishCount,2);await snap('ordinary-url-response-loss-recovered');
   ordinaryAvailable=false;await page.reload();await choose();assert.equal(await page.locator('#quick-first-comment').isVisible(),false);await page.locator('#quick-first-comment-refresh').click();await page.waitForFunction(()=>!document.querySelector('#quick-first-comment-refresh').disabled);assert.equal(publishCount,2,'OFF does not disable read-only receipt recovery');
   await page.locator('.nav-item[data-section="accounts"]').click();await page.locator('#publishing-key-select').selectOption('fixture-second');await page.waitForFunction(()=>localStorage.getItem('spa_key')==='id:fixture-second');await page.locator('.nav-item[data-section="publish"]').click();await choose();assert.equal(await page.locator('#quick-first-comment-command').isVisible(),false);
  }
  else if(!enabled){await page.waitForFunction(()=>document.querySelector('#quick-publish-connection').disabled===false);assert.equal(await page.locator('#quick-first-comment').isVisible(),false);assert.equal(publishCount,0);await snap('feature-off');}
  else{
   await page.locator('#quick-first-comment fieldset').waitFor();assert.match(await page.locator('#quick-first-comment-help').textContent(),/one eligible uploaded image/);assert.equal(await page.locator('#quick-first-comment-new').textContent(),'Create another post');assert.equal(await page.locator('#quick-first-comment input[type=checkbox]').isChecked(),false,'never opt in by default');
   await page.locator('#quick-publish-text').fill('Synthetic Facebook Page post — never sent to Facebook.');await page.locator('#quick-first-comment input[type=checkbox]').check();assert.equal(await page.locator('#quick-first-comment select').inputValue(),'','no inferred comments connection');await page.locator('#quick-first-comment select').selectOption(commentsId);await page.locator('#quick-first-comment textarea').fill('Synthetic optional comment — never sent to Facebook.');await snap('explicit-option');
   await page.locator('#quick-publish-media-url').fill('https://example.invalid/video.mp4');await page.locator('#quick-publish-submit').click();assert.equal(publishCount,0,'unsupported video rejected before effect');await page.locator('#quick-publish-media-url').fill('');
   const confirmSend=()=>page.waitForEvent('dialog').then(async d=>{assert.ok(d.message().includes('Page: 123'));assert.ok(d.message().includes('Synthetic Facebook Page post'));assert.ok(d.message().includes('Synthetic optional comment'));await d.accept();});
   let confirming=confirmSend();await page.locator('#quick-publish-submit').click();await confirming;await page.waitForFunction(()=>document.querySelector('#quick-first-comment-status').textContent.includes('Post published; comment needs attention'));assert.equal(publishCount,1);assert.equal(await page.locator('#quick-publish-result').getAttribute('class'),'publish-result show info');await snap('parent-confirmed-comment-unknown');
   await page.locator('#quick-first-comment-refresh').click();await page.waitForFunction(()=>!document.querySelector('#quick-first-comment-refresh').disabled);assert.equal(statusRefreshes,1);assert.match(await page.locator('#quick-first-comment-status').textContent(),/Post published; comment needs attention/);await assertStatusSync('refreshed-comment-unknown','info');assert.equal(publishCount,1,'unknown status refresh is read-only');
   await page.locator('#quick-first-comment-refresh').click();await page.waitForFunction(()=>document.querySelector('#quick-first-comment-status').textContent.includes('first comment confirmed'));await assertStatusSync('refreshed-comment-confirmed');assert.equal(publishCount,1,'refresh is read-only');
   const newDialog=page.waitForEvent('dialog').then(async d=>{assert.ok(d.message().includes('ALREADY PUBLISHED'));await d.accept();});await page.locator('#quick-first-comment-new').click();await newDialog;
   confirming=confirmSend();await page.locator('#quick-publish-submit').click();await confirming;await page.waitForFunction(()=>document.querySelector('#quick-first-comment-status').textContent.includes('not confirmed'));assert.equal(publishCount,2);assert.equal(await page.locator('#quick-publish-result').getAttribute('class'),'publish-result show info');
   await page.reload();await choose();await page.locator('#quick-first-comment-refresh').waitFor();await page.locator('#quick-first-comment-refresh').click();await page.waitForFunction(()=>document.querySelector('#quick-first-comment-status').textContent.includes('first comment confirmed'));assert.equal(requestLookups,1);assert.equal(publishCount,2,'lost response recovers original command without repost');await snap('lost-response-recovered');
   const ownedNew=page.waitForEvent('dialog').then(async d=>{assert.ok(d.message().includes('ALREADY PUBLISHED'));await d.accept();});await page.locator('#quick-first-comment-new').click();await ownedNew;
   await page.locator('#quick-publish-text').fill('Synthetic Facebook Page post — never sent to Facebook.');await page.locator('#quick-first-comment input[type=checkbox]').check();await page.locator('#quick-first-comment select').selectOption(commentsId);await page.locator('#quick-first-comment textarea').fill('Synthetic optional comment — never sent to Facebook.');
   assert.equal(await page.locator('#quick-upload-heading').textContent(),'Upload images');assert.equal(await page.locator('#quick-upload-files').getAttribute('accept'),'image/jpeg,image/png');await page.locator('#quick-upload-files').setInputFiles(imageFile);await page.locator('#quick-upload-attachments img').waitFor();await page.waitForFunction(()=>{const image=document.querySelector('#quick-upload-attachments img');return image&&image.complete&&image.naturalWidth>0;});
   const ownedConfirm=page.waitForEvent('dialog').then(async d=>{assert.ok(d.message().includes('Uploaded image: image/png'));assert.ok(d.message().includes('Synthetic optional comment'));assert.ok(d.message().includes('Comments connection: Synthetic Page'));assert.equal(d.message().includes(commentsId),false);await d.accept();});
   await page.locator('#quick-publish-submit').click();await ownedConfirm;await page.waitForFunction(()=>document.querySelector('#quick-first-comment-status').textContent.includes('Post accepted; publication confirmation pending'));assert.equal(publishCount,3);assert.equal(await page.locator('#quick-publish-result').getAttribute('class'),'publish-result show info');await snap('owned-image-accepted');
   await page.locator('#quick-first-comment-refresh').click();await page.waitForFunction(()=>document.querySelector('#quick-first-comment-status').textContent.includes('first comment confirmed'));await assertStatusSync('owned-image-comment-confirmed');assert.equal(publishCount,3,'accepted image recovers by GET, never resends');assert.equal(uploadCount,1);await snap('owned-image-comment-confirmed');
   await page.locator('.nav-item[data-section="accounts"]').click();await page.locator('#publishing-key-select').selectOption('fixture-second');await page.waitForFunction(()=>localStorage.getItem('spa_key')==='id:fixture-second');await page.locator('.nav-item[data-section="publish"]').click();await choose();assert.equal(await page.locator('#quick-first-comment input[type=checkbox]').isChecked(),false,'key change clears optional draft');assert.equal(await page.locator('#quick-first-comment-command').isVisible(),false,'key change cannot expose prior command');
  }
  assert.deepEqual(unexpected,[]);assert.deepEqual(errors,[]);results.push({label,passed:true,syntheticOnly:true,publishCount,requestLookups,uploadCount,requests});await context.close();
 }
 await writeFile(path.join(out,'results.json'),JSON.stringify(results,null,2));console.log(JSON.stringify(results));
}finally{await browser.close();await new Promise(resolve=>server.close(resolve));}
