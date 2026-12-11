// Actual dashboard/auth markup, synthetic-only data on loopback. NOT live auth E2E.
import { createServer } from 'node:http';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fixtureDashboardGate, fixtureGuestSetup, fixtureHasSession, FIXTURE_SESSION } from './fixture-dashboard-gate.mjs';
const require = createRequire(path.join(process.env.SF_BROWSER_TOOLS, 'package.json'));
const { chromium } = require('playwright');
const root = path.resolve('public'), out = path.resolve('artifacts/workflow-demo');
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
const posts=[];
const events={};
// This recording runs on loopback with sample data, not a live session.
const browser=await chromium.launch({chromiumSandbox:true});
let context;
const unexpected=[], errors=[], requests=[]; const emptyPosts=false;
try {
  context=await browser.newContext({viewport:{width:1440,height:1080},timezoneId:'Pacific/Honolulu',reducedMotion:'reduce',recordVideo:{dir:out,size:{width:1440,height:1080}}});
  await context.addCookies([{name:'pf_sb_token',value:FIXTURE_SESSION,url:base}]);
  await context.addInitScript(()=>{if(location.pathname.startsWith('/dashboard')){localStorage.setItem('spa_sb_token','synthetic-fixture-not-a-credential');localStorage.setItem('spa_sb_email','demo@example.invalid');localStorage.setItem('spa_sb_exp',String(Math.floor(Date.now()/1000)+3600));localStorage.setItem('spa_key','id:fixture-key');}});
  await context.route('**/*',async route=>{
   const req=route.request(),u=new URL(req.url()),p=u.pathname,method=req.method();
   const json=data=>route.fulfill({status:200,contentType:'application/json',body:JSON.stringify(data)});
   if(req.url()==='https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm')return route.fulfill({status:200,contentType:'text/javascript; charset=utf-8',headers:{'access-control-allow-origin':'*'},body:'export function createClient(){return {auth:{getSession:async()=>({data:{session:null}})}};}'});
   if(req.url()==='https://socialfanout.com/assets/social-demo-still-life.webp')return route.fulfill({status:200,contentType:'image/webp',body:await readFile(path.join(root,'assets/social-demo-still-life.webp'))});
   if(u.origin!==base){if(['fonts.googleapis.com','fonts.gstatic.com'].includes(u.hostname))return route.continue();unexpected.push(method+' '+u.origin+p);return route.abort();}
   if(p==='/health')return json({ok:true,synthetic:true});
   if(p.startsWith('/dashboard/api/')||p.startsWith('/v1/')||p.startsWith('/oauth/')){
    requests.push(method+' '+p);
    if(p==='/dashboard/api/activation/events' && method==='POST')return json({ok:true});
    if(p==='/v1/events' && method==='POST')return json({ok:true});
    if(p==='/v1/inbox/sync' && method==='POST')return json({ok:true,ingested:0,scanned:0});
    if(method!=='GET'){unexpected.push(method+' '+p);return route.fulfill({status:403,body:'Fixture forbids mutations'});}
    if(p==='/dashboard/api/api-keys')return json({keys:[key],keyLimit:5});
    if(p==='/dashboard/api/summary')return json({billing:{billing:{plan:'pro',status:'active'},usage:{publishAttempts:3,platformTypes:['instagram','meta']},entitlements:{monthlyPublishLimit:3000,platformTypeLimit:20},xUsage:{textPublishesUsed:0,textPublishesLimit:100,linkCreditsAvailable:0}}});
    if(p==='/dashboard/api/connections'||p==='/v1/connections')return json({accounts,connections:accounts});
    if(p==='/dashboard/api/connections/available')return json({accounts:[],connections:[]});
    if(p==='/dashboard/api/posts')return json({posts:emptyPosts?[]:posts});
    if(p==='/dashboard/api/config')return json({});
    // Uploads are default-off; this is the server's disabled response.
    if(p==='/v1/publish/command-capability'&&method==='GET')return json({available:false});
    if(p==='/v1/publish/strict-comment/capabilities'&&method==='GET')return json({available:false});
    if(p==='/v1/publish/first-comment-capability'&&method==='GET')return json({available:false});
    if(p==='/v1/media-assets/config')return json({ok:true,available:false});
    if(p==='/v1/owned-media/config'&&method==='GET')return json({available:false});
    if(p==='/oauth/grants')return json({grants:[]});
    if(p==='/v1/providers')return json({providers});
    if(p==='/v1/posts/metrics')return json({metrics:[],unavailable:[]});
    if(p==='/v1/inbox')return json({events:events[u.searchParams.get('provider')]||[]});
    if(p==='/v1/inbox/fixture-comment/post')return json({ok:true,post:{platform:'facebook',url:'https://www.facebook.com/100/posts/200'}});
    unexpected.push(method+' '+p);return route.fulfill({status:404,contentType:'application/json',body:'{"error":"unmocked fixture route"}'});
   }
   return route.continue();
  });

  const recordingStarted=Date.now();
  const page=await context.newPage();
  page.on('pageerror',e=>errors.push(e.message));
  // Unexpected dialogs are dismissed; the demo deliberately ends BEFORE submitting.
  page.on('dialog',async dialog=>{errors.push('Unexpected dialog: '+dialog.type());await dialog.dismiss();});
  const video=page.video();
  await page.goto(base+'/dashboard/publishing');
  await page.waitForFunction(()=>document.querySelector('#stat-keys')?.textContent==='1');
  await page.locator('#quick-publish-connection option[value="fixture-account-0"]').waitFor({state:'attached'});
  await page.evaluate(()=>document.fonts.ready);
  // A recording-only annotation, not a fabricated application component.
  await page.evaluate(()=>{
    const label=document.createElement('aside');label.id='recording-disclosure';
    label.textContent='Product demo · Sample accounts · No posts sent';
    Object.assign(label.style,{position:'fixed',left:'24px',bottom:'18px',zIndex:'2147483647',padding:'10px 14px',border:'1px solid #698181',borderRadius:'8px',background:'#101919',color:'#dfdedc',font:'16px Arial,sans-serif',pointerEvents:'none'});
    document.body.append(label);
  });
  const start=Date.now();const beats=[];
  const recordingLeadInMs=start-recordingStarted;
  const beat=async(label,seconds)=>{beats.push({label,atMs:Date.now()-start});await page.waitForTimeout(seconds*1000);};
  await page.locator('#quick-publish-text').scrollIntoViewIfNeeded();
  await beat('Create a post',2);
  await page.locator('#quick-publish-text').fill('A little sunshine for your feed. Coffee, citrus, and a fresh start. — Demo post');
  await beat('Write once',3);
  await page.locator('#quick-publish-media-url').fill('https://socialfanout.com/assets/social-demo-still-life.webp');
  await beat('Add your image URL',3);
  await page.locator('#quick-publish-connection').selectOption('fixture-account-0');
  await page.locator('#quick-publish-batch-add').click();
  await beat('Choose Bluesky',3);
  await page.locator('#quick-publish-connection').selectOption('fixture-account-5');
  await page.locator('#quick-publish-batch-add').click();
  assert.equal(await page.locator('#quick-publish-destinations input[type=checkbox]:checked').count(),2);
  await beat('Add Threads',3);
  await page.locator('#quick-publish-timing').selectOption('schedule');
  const future=new Date(Date.now()+7*86400000);
  const parts=new Intl.DateTimeFormat('sv-SE',{timeZone:'Pacific/Honolulu',year:'numeric',month:'2-digit',day:'2-digit'}).format(future);
  const scheduledValue=parts+'T10:30';
  await page.locator('#quick-publish-scheduled-at').fill(scheduledValue);
  await beat('Choose a future time',4);
  await page.locator('#quick-publish-submit').scrollIntoViewIfNeeded();
  await page.locator('#quick-publish-submit').focus();
  assert.match(await page.locator('#quick-publish-submit').innerText(),/^Schedule for /);
  assert.equal(await page.locator('#quick-publish-scheduled-at').inputValue(),scheduledValue);
  await page.screenshot({path:path.join(out,'workflow-review.png')});
  await page.screenshot({path:path.join(out,'workflow-poster.png')});
  await beat('Ready to review. Nothing sent.',7);
  assert.equal(requests.some(r=>r==='POST /v1/publish'),false,'demo never submits even to the local fixture');
  assert.deepEqual(unexpected,[],'no unexpected external requests');assert.deepEqual(errors,[],'no page errors');
  await writeFile(path.join(out,'receipt.json'),JSON.stringify({syntheticOnly:true,noPostsSent:true,source:'src/dashboard/ui.html',durationMs:Date.now()-start,recordingLeadInMs,beats,scheduledValue,timezone:'Pacific/Honolulu',requests,unexpected,errors},null,2));
  const stamp=ms=>{const s=Math.floor(ms/1000);return `${String(Math.floor(s/3600)).padStart(2,'0')}:${String(Math.floor(s/60)%60).padStart(2,'0')}:${String(s%60).padStart(2,'0')}.${String(ms%1000).padStart(3,'0')}`;};
  const endMs=Date.now()-start;
  const vtt='WEBVTT\n\n'+beats.map((b,i)=>`${stamp(b.atMs)} --> ${stamp(beats[i+1]?.atMs ?? endMs)}\n${b.label}\n`).join('\n');
  await writeFile(path.join(out,'workflow-captions.vtt'),vtt);
  await context.close();context=null;
  await video.saveAs(path.join(out,'social-fanout-workflow.webm'));
} finally {
  if(context)await context.close();await browser.close();await new Promise(resolve=>server.close(resolve));
}
