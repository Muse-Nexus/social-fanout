// Actual dashboard/auth markup, synthetic-only data on loopback. NOT live auth E2E.
import { createServer } from 'node:http';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fixtureDashboardGate, fixtureGuestSetup, fixtureHasSession } from './fixture-dashboard-gate.mjs';
const require = createRequire(path.join(process.env.SF_BROWSER_TOOLS, 'package.json'));
const { chromium } = require('playwright');
const fixtureOwner = {sub:'fixture-owner',email:'synthetic@example.invalid',exp:Math.floor(Date.now()/1000)+3600};
const session = 'fixture.'+Buffer.from(JSON.stringify(fixtureOwner)).toString('base64url')+'.fixture';
const root = path.resolve('public'), out = path.resolve('artifacts/inked-app-synthetic');
await mkdir(out,{recursive:true});
const server = createServer(async(req,res)=>{
  const p = new URL(req.url,'http://localhost').pathname;
  if(p==='/config.js'){res.setHeader('content-type','text/javascript');res.end('window.__ENV__ = {SUPABASE_URL: location.origin+"/fixture-auth", SUPABASE_ANON_KEY:"synthetic-not-a-key"};');return;}
  if(['/start','/start.html','/publishing.html'].includes(p)){res.writeHead(p.endsWith('.html')?308:302,{location:'/dashboard/setup'});res.end();return;}
  if(p==='/dashboard/publishing'&&!fixtureHasSession(req,session)){res.writeHead(302,{location:'/dashboard/setup'});res.end();return;}
  if(p==='/dashboard/setup'&&!fixtureHasSession(req,session)){res.writeHead(200,{'content-type':'text/html','cache-control':'no-store'});res.end(await fixtureGuestSetup());return;}
  if(['/dashboard','/dashboard/setup','/dashboard/publishing'].includes(p)&&!fixtureHasSession(req,session)){res.writeHead(401,{'content-type':'text/html','cache-control':'no-store'});res.end(fixtureDashboardGate(p));return;}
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
const posts=[
 ...[['unknown','queued',null],['accepted','queued','987654'],['held','action_required',null]].map(([name,status,providerPostId])=>({jobId:'fixture-facebook-'+name,platform:'facebook',provider:'meta',accountId:accounts[3].id,status,providerPostId,text:'Synthetic Facebook video '+name+' — no native request was made.',mediaUrls:[base+'/tiktok-review-demo.mp4'],createdAt:now,updatedAt:now,canReplay:false,canManualReplay:false})),
 {jobId:'fixture-image',platform:'instagram',provider:'instagram',accountId:accounts[4].id,status:'published',text:'Synthetic image post — fixture data, not an actual publication.',mediaUrls:[base+'/assets/choros-social-1.png'],createdAt:now,updatedAt:now},
 {jobId:'fixture-video',platform:'tiktok',provider:'tiktok',accountId:'fixture-account-video',status:'published',text:'Synthetic video receipt. No provider request was made.',mediaUrls:[base+'/tiktok-review-demo.mp4'],createdAt:now,updatedAt:now},
 {jobId:'fixture-scheduled',platform:'meta',provider:'meta',accountId:accounts[3].id,status:'scheduled',text:'Synthetic scheduled draft — not sent.',mediaUrls:[],createdAt:now,updatedAt:now,scheduledAt:new Date(Date.now()+86400000).toISOString()}
];
const validationPosts=Array.from({length:60},(_,i)=>({jobId:'fixture-validation-'+i,platform:'facebook',provider:'dry-run',accountId:accounts[3].id,status:'queued',text:'Synthetic private validation '+i,mediaUrls:[],createdAt:now,updatedAt:now}));
const events={facebook_comments:[{id:'fixture-comment',provider:'facebook_comments',platform:'facebook',eventType:'comment',authorName:'Synthetic reader',text:'A synthetic comment for layout review.',parentExternalId:'100_200',status:'new',receivedAt:now}],facebook_messages:[{id:'fixture-message',provider:'facebook_messages',platform:'facebook',eventType:'message',authorName:'Synthetic sender',text:'A synthetic customer-initiated message.',status:'new',providerOccurredAt:now,receivedAt:now}]};
const browser=await chromium.launch({chromiumSandbox:true});
const results=[];
try {
 for(const [label,width,height,reducedMotion] of [['desktop',1440,1000,'no-preference'],['mobile',390,844,'no-preference'],['narrow',320,740,'reduce'],['short',320,568,'reduce'],['reduced',390,844,'reduce']]){
  const context=await browser.newContext({viewport:{width,height},reducedMotion});
  const unexpected=[],errors=[],requests=[];let emptyPosts=false, holdNextHistory=false, heldHistory=null;
  let trialFixturesEnabled=false;
  const expiredAt=new Date(Date.now()-3600000).toISOString();
  const trialKey=(id,billing={},entitlements={})=>({...key,id,name:id,billing:{plan:'free',status:'active',source:'dashboard',trialExpiresAt:expiredAt,...billing},entitlements:{plan:'free',monthlyPublishLimit:0,...entitlements}});
  const trialKeys=[
   key,
   trialKey('fixture-expired-trial'),
   trialKey('fixture-internal-trial',{source:'internal'},{monthlyPublishLimit:100}),
   trialKey('fixture-grace-trial',{graceUntil:new Date(Date.now()+3600000).toISOString()}),
   trialKey('fixture-unconfirmed-expiry',{}, {monthlyPublishLimit:300}),
  ];
  await context.addCookies([{name:'pf_sb_token',value:session,url:base}]);
  await context.addInitScript(session=>{if(location.pathname.startsWith('/dashboard')){localStorage.setItem('spa_sb_token',session);localStorage.setItem('spa_sb_email','synthetic@example.invalid');localStorage.setItem('spa_sb_exp',String(Math.floor(Date.now()/1000)+3600));localStorage.setItem('spa_key','id:fixture-key');}},session);
  await context.route('**/*',async route=>{
   const req=route.request(),u=new URL(req.url()),p=u.pathname,method=req.method();
   const json=data=>route.fulfill({status:200,contentType:'application/json',body:JSON.stringify(data)});
   if(req.url()==='https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm')return route.fulfill({status:200,contentType:'text/javascript',headers:{'access-control-allow-origin':'*'},body:'export function createClient(){return {auth:{getSession:async()=>({data:{session:null}})}};}'});
   if(u.origin!==base){if(['fonts.googleapis.com','fonts.gstatic.com'].includes(u.hostname))return route.continue();unexpected.push(method+' '+u.origin+p);return route.abort();}
   if(p==='/health')return json({ok:true,synthetic:true});
   if(p.startsWith('/dashboard/api/')||p.startsWith('/v1/')||p.startsWith('/oauth/')){
    requests.push(method+' '+p);
    if(p==='/dashboard/api/activation/events' && method==='POST')return json({ok:true});
    if(p==='/v1/events' && method==='POST')return json({ok:true});
    if(p==='/v1/inbox/sync' && method==='POST')return json({ok:true,ingested:0,scanned:0});
    if(method!=='GET'){unexpected.push(method+' '+p);return route.fulfill({status:403,body:'Fixture forbids mutations'});}
    if(p==='/dashboard/api/api-keys')return json({keys:trialFixturesEnabled?trialKeys:[key],keyLimit:5});
    if(p==='/dashboard/api/summary'){
     const selected=trialFixturesEnabled?trialKeys.find(k=>'id:'+k.id===req.headers()['x-api-key'])||key:key;
     return json({billing:{billing:selected.billing,usage:selected.usage,entitlements:{...selected.entitlements,platformTypeLimit:20},xUsage:{textPublishesUsed:0,textPublishesLimit:100,linkCreditsAvailable:0}}});
    }
    if(p==='/dashboard/api/connections'||p==='/v1/connections')return json({accounts,connections:accounts});
    if(p==='/dashboard/api/connections/available')return json({accounts:[],connections:[]});
    if(p==='/dashboard/api/posts'){
     const inventory=[...validationPosts,...posts];
     const visible=u.searchParams.get('excludePrivateValidations')==='true'?inventory.filter(post=>post.provider!=='dry-run'):inventory;
     const payload={posts:emptyPosts?[]:visible.slice(0,50)};
     if(holdNextHistory){holdNextHistory=false;heldHistory=()=>json(payload);return;}
     return json(payload);
    }
    if(p==='/dashboard/api/config')return json({});
    if(p==='/v1/publish/command-capability'&&method==='GET')return json({available:false});
    if(p==='/v1/publish/replay-capability'&&method==='GET')return json({available:false});
    if(p==='/v1/publish/strict-comment/capabilities'&&method==='GET')return json({available:false});
    if(p==='/v1/publish/first-comment-capability'&&method==='GET')return json({available:false});
    if(p==='/v1/owned-media/config')return json({available:false});
    if(p==='/v1/media-assets/config')return json({ok:true,available:false});
    if(p==='/v1/billing/annual-availability')return json({ok:true,annual:{available:false}});
    if(p==='/oauth/grants')return json({grants:[]});
    if(p==='/v1/providers')return json({providers});
    if(p==='/v1/posts/metrics')return json({metrics:[],unavailable:[]});
    if(p==='/v1/inbox')return json({events:events[u.searchParams.get('provider')]||[]});
    if(p==='/v1/inbox/fixture-comment/post')return json({ok:true,post:{platform:'facebook',url:'https://www.facebook.com/100/posts/200'}});
    unexpected.push(method+' '+p);return route.fulfill({status:404,contentType:'application/json',body:'{"error":"unmocked fixture route"}'});
   }
   return route.continue();
  });
  const page=await context.newPage();page.on('pageerror',e=>errors.push(e.message));
  const snap=async name=>{
   await page.evaluate(()=>document.fonts.ready);await page.evaluate(()=>Promise.all(document.getAnimations().filter(a=>a.effect?.getTiming().iterations!==Infinity).map(a=>a.finished.catch(()=>{}))));
   const overflow=await page.evaluate(()=>({width:innerWidth,scroll:document.documentElement.scrollWidth,els:[...document.querySelectorAll('body *')].filter(e=>e.getBoundingClientRect().right>innerWidth+1&&getComputedStyle(e).position!=='fixed').slice(0,12).map(e=>({tag:e.tagName,id:e.id,cls:e.className}))}));
   if(overflow.scroll>width+1)console.log('OVERFLOW',name,label,JSON.stringify(overflow));
   assert.ok(overflow.scroll<=width+1,`${name} ${label} horizontal overflow`);
   await page.screenshot({path:path.join(out,`synthetic-${name}-${label}.png`),fullPage:true,animations:'disabled'});
   await page.screenshot({path:path.join(out,`synthetic-${name}-${label}.jpg`),quality:72,animations:'disabled'});
  };
  const nav=async section=>{await page.locator(`.nav-item[data-section="${section}"]`).click();await page.locator('#section-'+section+'.active').waitFor();await page.evaluate(()=>window.scrollTo({top:0,behavior:'instant'}));};
  await page.goto(base+'/dashboard/setup');
  await page.waitForFunction(()=>document.querySelector('#stat-keys')?.textContent==='1');
  assert.equal(await page.locator('#section-accounts.active').count(),1,'setup is the first authenticated workspace');
  await page.locator('#platform-grid .platform-card:not(.loading)').nth(11).waitFor();
  assert.equal(await page.locator('#platform-grid .platform-card').count(),12);
  await page.evaluate(()=>Promise.all(document.getAnimations().filter(a=>a.effect?.getTiming().iterations!==Infinity).map(a=>a.finished.catch(()=>{}))));
  if(width>=1400){
    const cards=await page.locator('#platform-grid .platform-card').evaluateAll(els=>els.map(e=>({top:e.getBoundingClientRect().top,bottom:e.getBoundingClientRect().bottom,left:e.getBoundingClientRect().left,right:e.getBoundingClientRect().right})));
    assert.ok(cards.every(c=>c.top>=0&&c.bottom<=height&&c.left>=0&&c.right<=width),`all 12 setup cards visible at desktop: ${JSON.stringify(cards)}`);
  }
  if(reducedMotion==='reduce')assert.ok(await page.locator('#platform-grid .platform-card').evaluateAll(els=>els.every(e=>getComputedStyle(e).animationName==='none')),'reduced-motion setup cards stay static');
  await snap('setup');
  const consent=page.getByRole('complementary',{name:'Cookie preferences'});
  if(width<=760){
   const firstButton=consent.getByRole('button',{name:'Accept optional',exact:true});
   const secondButton=consent.getByRole('button',{name:'Reject optional',exact:true});
   await page.locator('.nav-item[data-section="help"]').focus();
   await page.keyboard.press('Tab');
   assert.equal(await consent.locator('summary').evaluate(el=>el===document.activeElement),true);
   await page.keyboard.press('Enter');
   assert.equal(await consent.locator('details').evaluate(el=>el.open),true);
   await page.keyboard.press('Enter');
   for(const control of [firstButton,secondButton,consent.getByRole('link',{name:'Privacy policy'})]){
    await page.keyboard.press('Tab');
    assert.equal(await control.evaluate(el=>el===document.activeElement),true,'preferences follow document tab order');
   }
   const buttonStyle=el=>{const style=getComputedStyle(el);return [style.backgroundColor,style.color,style.border,style.padding,el.offsetHeight]};
   assert.deepEqual(await firstButton.evaluate(buttonStyle),await secondButton.evaluate(buttonStyle),'both choices have equal visual emphasis and height');
   assert.ok((await firstButton.boundingBox()).height>=44);
  }else await consent.getByRole('button',{name:'Reject optional',exact:true}).click();
  await nav('publish');
  await page.locator('#quick-publish-connection option[value="fixture-account-0"]').waitFor({state:'attached'});
  await page.locator('#quick-publish-connection').selectOption('fixture-account-0');
  await page.locator('#quick-publish-text').fill('Synthetic unsent draft 🌺');
  await page.locator('#quick-publish-batch-add').click();
  await page.locator('#quick-publish-connection').selectOption('fixture-account-5');
  await page.locator('#quick-publish-batch-add').click();
  assert.equal(await page.locator('#quick-publish-destinations input[type=checkbox]:checked').count(),2,'two explicit destinations selected');
  const cancelConfirmation=page.waitForEvent('dialog').then(async dialog=>{assert.equal(dialog.type(),'confirm');await dialog.dismiss();});
  await page.locator('#quick-publish-submit').click();
  await cancelConfirmation;
  assert.equal(await page.locator('#quick-publish-text').inputValue(),'Synthetic unsent draft 🌺');
  assert.equal(await page.locator('#quick-publish-destinations input[type=checkbox]:checked').count(),2,'cancel keeps explicit destination basket');
  assert.equal(requests.some(r=>r==='POST /v1/publish'),false,'canceling confirmation cannot publish');

  await snap('publishing');
  // Actual computed text/background contrast, not just token declarations.
  const contrasts=await page.evaluate(()=>{
   const rgb=s=>(s.match(/[\d.]+/g)||[]).map(Number);
   const luminance=c=>c.slice(0,3).map(v=>{v/=255;return v<=.04045?v/12.92:((v+.055)/1.055)**2.4;}).reduce((n,v,i)=>n+v*[.2126,.7152,.0722][i],0);
   return ['#quick-publish-text','#quick-publish-submit','.nav-item.active','.key-meta'].map(selector=>{
    const el=[...document.querySelectorAll(selector)].find(e=>e.getBoundingClientRect().width&&e.getBoundingClientRect().height);if(!el)return {selector,missing:true};
    const s=getComputedStyle(el),fg=rgb(s.color);let bg=[0,0,0],node=el;
    while(node){const candidate=rgb(getComputedStyle(node).backgroundColor);if(candidate.length===3||candidate[3]===1){bg=candidate;break;}node=node.parentElement;}
    const a=luminance(fg),b=luminance(bg);return {selector,foreground:s.color,background:bg,ratio:(Math.max(a,b)+.05)/(Math.min(a,b)+.05),disabled:el.disabled};
   });
  });
  await writeFile(path.join(out,`contrast-${label}.json`),JSON.stringify(contrasts,null,2));
  for(const c of contrasts){assert.equal(c.missing,undefined,`contrast target ${c.selector}`);if(!c.disabled)assert.ok(c.ratio>=4.5,`${c.selector} ${label} contrast ${c.ratio}`);}
  const fieldBoundary = await page.locator('#quick-publish-media-url').evaluate(el=>{
   const rgb=s=>(s.match(/[\d.]+/g)||[]).slice(0,3).map(Number);
   const lum=c=>c.map(v=>{v/=255;return v<=.04045?v/12.92:((v+.055)/1.055)**2.4;}).reduce((sum,v,i)=>sum+v*[.2126,.7152,.0722][i],0);
   const style=getComputedStyle(el),a=lum(rgb(style.borderTopColor)),b=lum(rgb(style.backgroundColor));
   return {border:style.borderTopColor,background:style.backgroundColor,ratio:(Math.max(a,b)+.05)/(Math.min(a,b)+.05)};
  });
  assert.ok(fieldBoundary.ratio>=3,`field boundary ${label} contrast ${fieldBoundary.ratio}`);
  await nav('posts');await page.locator('[data-post-status]').first().waitFor();await snap('posts');
  const includeValidations=page.locator('#posts-include-validations');
  assert.equal(await includeValidations.isChecked(),false,'private validations hidden by default');
  assert.equal(await page.locator('[data-post-status="private_validation"]').count(),0);
  const inventoryBefore=JSON.stringify([...validationPosts,...posts]);
  await includeValidations.check();
  await page.locator('[data-post-status="private_validation"]').first().waitFor();
  assert.equal(await page.locator('[data-post-status="published"]').count(),0,'latest50 validation window excludes older real posts when included');
  await snap('posts-validations-included');
  await includeValidations.uncheck();
  await page.locator('[data-post-status="published"]').first().waitFor();
  assert.equal(await page.locator('[data-post-status="private_validation"]').count(),0,'older real posts restored by pre-limit filter');
  holdNextHistory=true;
  await includeValidations.check();
  await page.waitForFunction(()=>document.querySelector('#posts-list .spinner')!==null);
  // Wait for the fixture to own the delayed response, then issue the newer view.
  for(let i=0;!heldHistory&&i<100;i++)await new Promise(resolve=>setTimeout(resolve,10));
  assert.ok(heldHistory,'held validation response captured');
  await includeValidations.uncheck();
  await page.locator('[data-post-status="published"]').first().waitFor();
  await heldHistory();heldHistory=null;
  await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
  assert.equal(await page.locator('[data-post-status="private_validation"]').count(),0,'stale validation response cannot override latest toggle');
  assert.equal(JSON.stringify([...validationPosts,...posts]),inventoryBefore,'visibility toggles do not mutate inventory');
  await snap('posts-validations-hidden');
  for(const outcome of ['unknown','accepted','held']){
   if(outcome==='held')await page.locator('details.posts-attention:not([open]) summary').click();
   const receiptButton=page.locator(`button[onclick="openPostFlightDeck('fixture-facebook-${outcome}')"]`);
   if(width<=760){
    assert.equal(await consent.getAttribute('data-expanded'),'true','the visitor has made no choice');
    const panel=await consent.boundingBox(),button=await receiptButton.boundingBox();
    assert.ok(panel && button && panel.y+panel.height<=button.y,'the notice is in flow before the receipt');
   }
   if(width<=760 && outcome==='unknown')await receiptButton.press('Enter');
   else await receiptButton.click();
   await page.locator('#post-flight-backdrop.open').waitFor();
   const deck=page.locator('.post-flight-deck');const receiptText=await deck.innerText();
   if(outcome==='accepted'){assert.ok(receiptText.includes('Provider accepted'));assert.ok(receiptText.includes('Publication is not confirmed'));}
   else {assert.ok(receiptText.includes('Outcome unconfirmed'));assert.equal(receiptText.includes('Provider accepted'),false);}
   assert.ok(receiptText.includes('NEW command—not recovery or a status check'));
   assert.ok(receiptText.includes('Check the native Page first'));
   assert.ok(receiptText.includes('Published MCP client 0.1.6 lacks this request-key control'));
   const example=await deck.locator('.post-flight-code').innerText();
   assert.ok(example.includes('Idempotency-Key: ${SOCIALFANOUT_REQUEST_KEY:?'));
   assert.ok(example.includes('original command key is not recovered'));
   assert.equal(await deck.locator('a[href^="https://www.facebook.com"]').count(),0,'unconfirmed video cannot invent a native post URL');
   assert.equal(await deck.getByRole('button',{name:/Retry safely|Retry after repair/}).count(),0,'video receipt cannot offer native replay');
   await snap('facebook-video-'+outcome);
   if(outcome==='unknown'){await deck.locator('.post-flight-code').scrollIntoViewIfNeeded();await snap('facebook-video-new-command-example');}
   await page.locator('.post-flight-close').click();await page.locator('#post-flight-backdrop.open').waitFor({state:'hidden'});
  }
  await nav('help');await snap('help');await nav('publish');assert.equal(await page.locator('#quick-publish-text').inputValue(),'Synthetic unsent draft 🌺');
  await nav('accounts');await snap('connections');
  if(width<=760)assert.ok(await page.locator('.publishing-key-select-wrap').evaluate(el=>el.getBoundingClientRect().height)<180,'mobile key selector must not retain desktop flex basis as height');
  assert.equal(await page.locator('#platform-grid .platform-logo').first().evaluate(el=>getComputedStyle(el).backgroundColor),'rgb(223, 222, 220)','provider marks have a high-contrast chip');
  const disconnect = page.locator('#section-accounts .btn-danger').first();
  await disconnect.waitFor({state:'visible'});
  assert.equal(await disconnect.evaluate(el=>getComputedStyle(el).color),'rgb(242, 139, 150)','danger action keeps semantic text color');
  const connected = page.locator('#platform-grid .platform-connect-btn.connected').first();
  await connected.waitFor({state:'visible'});
  const connectedStyle=await connected.evaluate(el=>({color:getComputedStyle(el).color,background:getComputedStyle(el).backgroundColor}));
  assert.deepEqual(connectedStyle,{color:'rgb(116, 215, 198)',background:'rgb(16, 35, 35)'},'connected state defeats legacy ID styles');
  await nav('keys');await snap('keys');
  await nav('inbox');await page.locator('[data-comment-post-id="fixture-comment"]').waitFor();await page.locator('[data-comment-post-id="fixture-comment"]').click();
  await page.locator('a[href="https://www.facebook.com/100/posts/200"]').waitFor();await snap('inbox-comments');
  await page.locator('#inbox-tab-messages').click();await page.locator('.facebook-message-reply').waitFor();await snap('inbox-messages');
  const selectedTabStyle=await page.locator('#inbox-tab-messages').evaluate(el=>({selected:el.getAttribute('aria-selected'),color:getComputedStyle(el).color,background:getComputedStyle(el).backgroundColor}));
  assert.deepEqual(selectedTabStyle,{selected:'true',color:'rgb(0, 0, 0)',background:'rgb(0, 172, 172)'},'selected Inbox lane is visually distinguishable');
  emptyPosts=true;await nav('posts');await page.getByText('No posts yet',{exact:false}).first().waitFor();await snap('posts-empty');
  await nav('publish');
  await page.locator('#publishing-advanced-tools > summary').click();
  const billing=page.locator('#billing-summary');await billing.scrollIntoViewIfNeeded();await snap('plan-tools');
  // Real browser, synthetic-only trial/upgrade states. No checkout or native request.
  trialFixturesEnabled=true;
  await nav('accounts');
  await page.evaluate(()=>loadKeys());
  const switchTrialKey=async id=>{
   await page.locator('#publishing-key-select').selectOption(id);
   await page.waitForFunction(id=>activeKey==='id:'+id&&!publishingKeySwitchPending,id);
  };
  await switchTrialKey('fixture-expired-trial');
  const trialBanner=page.locator('#trial-banner');
  assert.equal(await trialBanner.isVisible(),true,'expired trial shows plan prompt on setup');
  assert.equal(await page.locator('#trial-banner-title').innerText(),'Your 7-day trial has ended');
  assert.ok((await page.locator('#trial-banner-detail').innerText()).includes('No automatic charge.'));
  for(const section of ['publish','posts','accounts']){
   await nav(section);
   assert.equal(await trialBanner.isVisible(),true,'expired trial prompt persists on '+section);
   await snap('expired-trial-'+section);
  }
  // While the new key is loading, the old expired state must already be gone.
  holdNextHistory=true;
  await page.locator('#publishing-key-select').selectOption('fixture-key');
  await page.waitForFunction(()=>activeKey==='id:fixture-key'&&currentBilling===null);
  assert.equal(await trialBanner.isVisible(),false,'old expired state hidden during key switch');
  for(let i=0;!heldHistory&&i<100;i++)await new Promise(resolve=>setTimeout(resolve,10));
  assert.ok(heldHistory,'held key-switch history response captured');
  await heldHistory();heldHistory=null;
  await page.waitForFunction(()=>!publishingKeySwitchPending);
  assert.equal(await trialBanner.isVisible(),false,'paid key never shows expired trial');
  for(const id of ['fixture-internal-trial','fixture-grace-trial','fixture-unconfirmed-expiry']){
   await switchTrialKey(id);
   assert.equal(await trialBanner.isVisible(),false,id+' never shows expired trial');
  }
  await switchTrialKey('fixture-expired-trial');
  await Promise.all([
   page.waitForURL(base+'/signup?ref=g1-trial-banner&plan=builder'),
   trialBanner.getByRole('button',{name:'Pick a plan',exact:true}).click(),
  ]);
  assert.equal(await page.locator('#free-start-block').isVisible(),false);
  assert.equal(await page.locator('#plan-builder').isVisible(),true);
  assert.doesNotMatch(await page.locator('#signup-subhead').innerText(),/create your account/i);
  await snap('upgrade-plan');
  await page.locator('#plan-pro').click();
  assert.match(await page.locator('#signup-heading').innerText(),/Pro/);
  assert.equal(await page.evaluate(()=>localStorage.getItem('spa_key')),'id:fixture-expired-trial');
  assert.equal(requests.some(r=>/checkout/i.test(r)),false,'reviewing plans never opens checkout');
  await page.evaluate(()=>localStorage.clear());
  await context.clearCookies();
  for(const authPage of ['login','signup']){
   await page.goto(base+'/'+authPage);await page.evaluate(()=>document.fonts.ready);
   if(authPage==='signup') {
    const planContrast=await page.evaluate(()=>{
     const rgb=s=>(s.match(/[\d.]+/g)||[]).map(Number);
     const lum=c=>c.slice(0,3).map(v=>{v/=255;return v<=.04045?v/12.92:((v+.055)/1.055)**2.4;}).reduce((n,v,i)=>n+v*[.2126,.7152,.0722][i],0);
     return ['.name','.price','.price span','.perks'].map(part=>{
      const e=document.querySelector('.plan-opt.selected '+part);if(!e)return {part,missing:true};
      const fg=rgb(getComputedStyle(e).color);let bg=[0,0,0],n=e;
      while(n){const c=rgb(getComputedStyle(n).backgroundColor);if(c.length===3||c[3]===1){bg=c;break;}n=n.parentElement;}
      const a=lum(fg),b=lum(bg);return {part,foreground:fg,background:bg,ratio:(Math.max(a,b)+.05)/(Math.min(a,b)+.05)};
     });
    });
    await writeFile(path.join(out,`signup-contrast-${label}.json`),JSON.stringify(planContrast,null,2));
    for(const c of planContrast){assert.equal(c.missing,undefined);assert.ok(c.ratio>=4.5,`selected signup ${c.part} contrast ${c.ratio}`);}
    await page.locator('#sf-analytics-consent').waitFor();
    const consent=await page.locator('#sf-analytics-consent').evaluate(e=>({background:getComputedStyle(e).backgroundColor,color:getComputedStyle(e).color}));
    assert.deepEqual(consent,{background:'rgb(0, 0, 0)',color:'rgb(223, 222, 220)'},'signup consent uses dark Inked identity');
   }
   await snap(authPage);
  }
  assert.deepEqual(unexpected,[],`${label} unexpected requests`);assert.deepEqual(errors,[],`${label} page errors`);
  results.push({label,passed:true,syntheticOnly:true,requests});await context.close();
 }
 await writeFile(path.join(out,'results.json'),JSON.stringify(results,null,2));console.log(JSON.stringify(results));
}finally{
 for(const label of ['desktop','mobile'])for(const name of ['setup','publishing','posts','inbox-comments','inbox-messages','connections','keys','login','signup']){
  const file=`synthetic-${name}-${label}.jpg`;let bytes;try{bytes=await readFile(path.join(out,file));}catch{continue;}assert.ok(bytes.length<600000,'synthetic preview size cap');console.log(`SF_APP_PREVIEW:${file}:${bytes.toString('base64')}`);
 }
 await browser.close();await new Promise(resolve=>server.close(resolve));
}
