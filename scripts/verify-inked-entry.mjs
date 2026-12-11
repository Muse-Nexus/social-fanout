// Isolated public-file fixture. Never calls production auth, publishing, or billing.
import { createServer } from 'node:http';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fixtureDashboardGate, fixtureGuestSetup, FIXTURE_SESSION } from './fixture-dashboard-gate.mjs';
const require = createRequire(path.join(process.env.SF_BROWSER_TOOLS, 'package.json'));
const { chromium } = require('playwright');
const root = path.resolve('public');
const out = path.resolve('artifacts/inked-entry');
await mkdir(out, { recursive: true });
const server = createServer(async (req, res) => {
  const pathname = new URL(req.url, 'http://localhost').pathname;
  if (pathname === '/config.js') { res.writeHead(200, {'content-type':'text/javascript'}); res.end('window.__ENV__ = {SUPABASE_URL: location.origin+"/fixture-auth", SUPABASE_ANON_KEY:"synthetic-not-a-key"};'); return; }
  if (pathname === '/v1/events') { res.writeHead(202); res.end(); return; }
  if (pathname === '/dashboard/api/config') { res.writeHead(200, {'content-type':'application/json'}); res.end('{}'); return; }
  if (['/start','/start.html','/publishing.html','/dashboard/publishing'].includes(pathname)) {res.writeHead(pathname.endsWith('.html')?308:302,{location:'/dashboard/setup'});res.end();return;}
  if(pathname==='/dashboard/setup'){res.writeHead(200,{'content-type':'text/html','cache-control':'no-store'});res.end(await fixtureGuestSetup());return;}
  if(pathname==='/dashboard'){res.writeHead(401,{'content-type':'text/html','cache-control':'no-store'});res.end(fixtureDashboardGate(pathname));return;}
  if(pathname==='/v1/feedback'&&req.method==='POST'){let body='';for await(const part of req)body+=part;const payload=JSON.parse(body);res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({ok:true,id:payload.id}));return;}
  const file = path.resolve(root, '.' + (pathname === '/' ? '/index.html' : pathname === '/login' ? '/login.html' : pathname));
  if (!file.startsWith(root + path.sep)) { res.writeHead(403); res.end(); return; }
  try { const data = await readFile(file); res.setHeader('content-type', file.endsWith('.css') ? 'text/css' : file.endsWith('.js') ? 'text/javascript' : file.endsWith('.webp') ? 'image/webp' : file.endsWith('.png') ? 'image/png' : file.endsWith('.mp4') ? 'video/mp4' : file.endsWith('.jpg') ? 'image/jpeg' : file.endsWith('.svg') ? 'image/svg+xml' : 'text/html'); res.end(data); }
  catch { res.writeHead(404); res.end(); }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch({ chromiumSandbox: true });
const results = [];
try {
  for (const [label, width, height, reducedMotion] of [['desktop',1440,1000,'no-preference'],['mobile',390,844,'no-preference'],['tablet',700,1000,'reduce'],['narrow',320,740,'reduce'],['short',320,568,'reduce'],['reduced',390,844,'reduce']]) {
    const context = await browser.newContext({ viewport:{width,height}, reducedMotion });
    const forbiddenRequests = [];
    const observedRequests=[];
    context.on('request',request=>observedRequests.push({url:request.url(),method:request.method(),body:request.postData()}));
    // Permit only fixture and public font files. No production or auth calls.
    await context.route('**/*', route => {
      const u = new URL(route.request().url());
      if(u.href==='https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm')return route.fulfill({status:200,contentType:'text/javascript',headers:{'access-control-allow-origin':'*'},body:'export function createClient(){return {auth:{getSession:async()=>({data:{session:null}})}};}'});
      if (/\/(?:auth|v1\/(?:publish|connections)|dashboard\/api\/(?!config))/.test(u.pathname)) { forbiddenRequests.push(u.pathname); return route.abort(); }
      if (u.origin === base || ['fonts.googleapis.com','fonts.gstatic.com'].includes(u.hostname)) return route.continue();
      forbiddenRequests.push(u.origin + u.pathname);
      return route.abort();
    });
    const page = await context.newPage();
    const errors = []; page.on('pageerror', e => errors.push(e.message));
    await page.goto(base); await page.evaluate(() => document.fonts.ready);
    assert.equal(await page.locator('#sf-analytics-consent details').count(),1);
    await page.locator('#sf-analytics-consent summary').click();
    assert.ok(await page.locator('#sf-analytics-consent details').innerText().then(text=>text.includes('We do not send form values')));
    await page.locator('#sf-analytics-consent summary').click();
    await page.evaluate(() => window.scrollTo({top:0,behavior:"instant"}));
    if (width <= 360 && height >= 740) {
      const trial = await page.locator('.hero > a.button').boundingBox();
      const consent = await page.locator('#sf-analytics-consent').boundingBox();
      assert.ok(trial && consent && trial.y + trial.height <= consent.y, 'initial narrow trial CTA stays above consent');
    }
    await page.screenshot({path:path.join(out,`home-${label}.png`),fullPage:true,animations:'disabled'});
    await page.screenshot({path:path.join(out,`home-${label}-hero.jpg`),quality:80,animations:'disabled'});
    await page.getByRole('button',{name:'No thanks',exact:true}).click();
    await page.screenshot({path:path.join(out,`home-${label}-full.jpg`),quality:65,fullPage:true,animations:'disabled'});
    await page.locator('.capability-disclosure summary').click();
    await page.locator('#open').screenshot({path:path.join(out,`capabilities-${label}.jpg`),quality:65,animations:'disabled'});
    const overflow = await page.evaluate(() => [...document.querySelectorAll('body *')].filter(el=>el.getBoundingClientRect().right > innerWidth + 1 && getComputedStyle(el).position !== 'absolute').map(el=>({tag:el.tagName,cls:el.className,right:el.getBoundingClientRect().right,text:el.textContent?.slice(0,60)})));
    if (overflow.length) console.log('OVERFLOW',label,JSON.stringify(overflow));
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1),true,`home ${label} overflow`);
    await page.locator('#networks').scrollIntoViewIfNeeded();
    await page.waitForFunction(()=>{const img=document.querySelector('#networks img');return img?.complete&&img.naturalWidth===610;});
    assert.equal(await page.locator('video[autoplay]').count(),0);
    assert.equal(await page.locator('.wordmark').first().evaluate(e=>getComputedStyle(e).fontWeight),'400');
    assert.equal((await page.locator('#hero-h1').innerText()).replace(/\s+/g,' ').trim(),'Approve one post. Publish to the accounts you choose.');
    assert.equal((await page.locator('#hero-h1 em').innerText()).trim(),'Publish to the accounts you choose.');
    assert.equal(await page.getByRole('link',{name:'See the API & MCP quickstart',exact:true}).getAttribute('href'),'/quickstart');
    const workflow=page.locator('.ai-workflow');
    await workflow.scrollIntoViewIfNeeded();
    assert.equal(await workflow.locator('.workflow-card').count(),5);
    assert.match(await workflow.innerText(),/not a live AI conversation/i);
    if(reducedMotion==='reduce') {
      assert.equal(await page.locator('#workflow-toggle').isVisible(),false);
      assert.equal(await workflow.evaluate(e=>e.classList.contains('workflow-running')),false);
    } else {
      await page.waitForFunction(()=>document.querySelector('.ai-workflow').classList.contains('workflow-running'));
      await page.locator('#workflow-toggle').click();
      assert.equal(await workflow.evaluate(e=>e.classList.contains('workflow-running')),false);
      assert.equal(await page.locator('#workflow-toggle').innerText(),'Resume preview');
    }
    await workflow.screenshot({path:path.join(out,`ai-workflow-${label}.jpg`),quality:85,animations:'disabled'});
    const turnstile=page.locator('#publishing-turnstile');
    const stage=turnstile.locator('.turnstile-stage');
    const cards=turnstile.locator('.turnstile-card[data-destination]');
    await turnstile.scrollIntoViewIfNeeded();
    await page.mouse.move(0,0);
    assert.equal(await cards.count(),12);
    assert.equal(await cards.evaluateAll(items=>new Set(items.map(e=>e.dataset.destination)).size),12);
    assert.equal(await cards.locator('.destination-logo').count(),12);
    assert.equal(await cards.locator('.destination-logo').evaluateAll((logos,min)=>logos.every(e=>parseFloat(getComputedStyle(e).width)>=min&&parseFloat(getComputedStyle(e).height)>=min),width<=700?48:56),true,'large destination marks retain responsive layout size');
    assert.equal(await cards.locator('use[href^="/assets/full-color-platform-marks.svg#"]').count(),10);
    for(const name of ['reddit','tiktok'])assert.equal(await cards.locator(`img[src="/assets/${name}-official.png"]`).count(),1);
    assert.match(await turnstile.innerText(),/DEMO POSTS · NOT PUBLISHED/);
    assert.equal(await page.locator('#platform-rail').count(),0);
    assert.equal(await page.locator('.hero-tools .ai-tool-marks').count(),1);
    const claudeTool=page.locator('.hero-tools .ai-tool-marks li').filter({hasText:/^Claude$/});
    assert.equal(await claudeTool.count(),1);
    assert.equal(await claudeTool.isVisible(),true,'Claude remains a readable compatible-tool name');
    assert.equal(await claudeTool.locator('img,svg').count(),0,'Claude compatibility uses plain text, not a mark');
    assert.equal(await page.locator('img[src*="ai-claude"], [data-ai-mark="claude"]').count(),0);
    assert.equal(await page.locator('.workflow-claude header > span').first().innerText(),'Claude');
    assert.equal(await page.locator('.hero-tools .ai-tool-marks img').count(),4,'other compatible-tool marks are preserved');

    const tools=await page.locator('.hero-tools').boundingBox();
    const cta=await page.locator('.hero > a.button').boundingBox();
    assert.ok(tools.y+tools.height<=cta.y,'AI tools sit above the main CTA');
    if(width>=701){
      const rows=await page.locator('.hero-tools .ai-tool-marks li').evaluateAll(items=>items.map(e=>{const r=e.getBoundingClientRect();return Math.round(r.top+r.height/2);}));
      assert.ok(Math.max(...rows)-Math.min(...rows)<=2,'desktop AI marks form one row');
    }
    await cards.locator('img').evaluateAll(images=>Promise.all(images.map(img=>img.decode())));
    const transform=()=>cards.first().evaluate(e=>getComputedStyle(e).transform);
    if(reducedMotion==='reduce'){
      assert.equal(await turnstile.getAttribute('data-motion-state'),'reduced-motion');
      assert.equal(await turnstile.evaluate(e=>e.classList.contains('is-enhanced')),false);
      assert.equal(await cards.first().evaluate(e=>e.style.getPropertyValue('--card-x')),'');
      const before=await transform();await page.waitForTimeout(250);assert.equal(await transform(),before);
      await stage.focus();const left=await stage.evaluate(e=>e.scrollLeft);
      await page.keyboard.press('ArrowRight');
      await page.waitForFunction(x=>document.querySelector('.turnstile-stage').scrollLeft>x,left);
    }else{
      await page.locator('#workflow-toggle').evaluate(e=>e.blur());
      await page.waitForFunction(()=>document.querySelector('#publishing-turnstile').dataset.motionState==='running');
      const motionSample=()=>cards.first().evaluate(e=>({time:performance.now(),angle:Math.atan2(-parseFloat(e.style.getPropertyValue('--card-tilt'))/5,((parseFloat(e.style.getPropertyValue('--card-scale'))-.82)/.18)*2-1)}));
      const sampleBefore=await motionSample();
      const before=await transform();await page.waitForTimeout(500);assert.notEqual(await transform(),before,'turnstile visibly moves');
      const sampleAfter=await motionSample();
      const angleDelta=(sampleAfter.angle-sampleBefore.angle+Math.PI*2)%(Math.PI*2);
      assert.ok(angleDelta<=(sampleAfter.time-sampleBefore.time)*Math.PI*2/50000+.02,'live motion stays within gentle orbit speed, not the former16-second spin');
      await page.locator('#turnstile-toggle').click();
      assert.equal(await page.locator('#turnstile-toggle').getAttribute('aria-pressed'),'true');
      assert.equal(await page.locator('#turnstile-toggle').innerText(),'Resume motion');
      const paused=await transform();await page.waitForTimeout(250);assert.equal(await transform(),paused,'explicit pause freezes cards');
      const active=()=>cards.evaluateAll(items=>items.findIndex(e=>e.dataset.active==='true'));
      const first=await active();await page.locator('#turnstile-next').click();assert.equal(await active(),(first+1)%12);
      await page.locator('#turnstile-prev').click();assert.equal(await active(),first);
      await stage.focus();await page.keyboard.press('End');assert.equal(await active(),11);
      await page.keyboard.press('Home');assert.equal(await active(),0);
      await page.keyboard.press('ArrowRight');assert.equal(await active(),1);
      await page.keyboard.press('ArrowLeft');assert.equal(await active(),0);
      const bounds=await stage.boundingBox();
      for(let i=0;i<12;i++){
        const front=await cards.nth(i).boundingBox();
        assert.ok(front.y>=bounds.y-1&&front.y+front.height<=bounds.y+bounds.height+1,`front card ${i} including provider disclosure fits stage: ${JSON.stringify({front,bounds})}`);
        await page.keyboard.press('ArrowRight');
      }
    }
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),true,'turnstile does not overflow page');
    await turnstile.screenshot({path:path.join(out,`turnstile-${label}.jpg`),quality:85,animations:'disabled'});
    const walkthrough=page.locator('#publishing img[src="/assets/publishing-schedule-walkthrough.jpg"]').first();
    await walkthrough.scrollIntoViewIfNeeded();
    await page.waitForFunction(()=>{const img=document.querySelector('img[src="/assets/publishing-schedule-walkthrough.jpg"]');return img?.complete&&img.naturalWidth>0;});
    assert.equal(await walkthrough.evaluate(img=>img.complete&&img.naturalWidth>0),true,'real scheduling walkthrough asset loads');
    await page.locator('#publishing').screenshot({path:path.join(out,`schedule-story-${label}.jpg`),quality:85,animations:'disabled'});
    // Guests see public readiness cards, never a private inventory or composer.
    const requestsBeforeGuest=observedRequests.length;
    for (const entry of ['/dashboard/setup','/dashboard/publishing','/start','/start.html','/publishing.html']) {
      await page.goto(base+entry);
      await page.waitForURL(url=>url.pathname==='/dashboard/setup');
      assert.equal(await page.locator('.setup-card[data-provider]').count(),12);
      await page.waitForFunction(()=>document.querySelector('[data-connect-provider="bluesky"]')?.disabled===false);
      assert.equal(await page.locator('#quick-publish-text').count(),0,'no anonymous composer');
      assert.equal(await page.locator('#setup-auth').isVisible(),false,'no forced auth before Connect');
    }
    await page.evaluate(()=>Promise.all(document.getAnimations().filter(a=>a.effect?.getTiming().iterations!==Infinity).map(a=>a.finished)));
    assert.equal(await page.locator('[data-connect-provider]:enabled').count(),9);
    assert.equal(await page.locator('.provider-logo').evaluateAll((items,min)=>items.every(e=>parseFloat(getComputedStyle(e).width)>=min&&getComputedStyle(e).backgroundColor==='rgb(223, 222, 220)'),width<=700?48:56),true,'guest logos are large on readable light plates');
    for(const id of ['linkedin-pages','youtube','pinterest'])assert.equal(await page.locator(`[data-connect-provider="${id}"]`).isDisabled(),true);
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),true,'guest setup has no page overflow');
    if(width>=1400){
      const bounds=await page.locator('.setup-card').evaluateAll(items=>items.map(e=>{const r=e.getBoundingClientRect();return {top:r.top,bottom:r.bottom,left:r.left,right:r.right};}));
      assert.ok(bounds.every(r=>r.top>=0&&r.bottom<=height&&r.left>=0&&r.right<=width),`all twelve guest cards visible: ${JSON.stringify(bounds)}`);
    }
    if(reducedMotion==='reduce')assert.equal(await page.locator('.setup-card').first().evaluate(e=>getComputedStyle(e).animationName),'none');
    await page.screenshot({path:path.join(out,`guest-setup-${label}.png`),fullPage:true,animations:'disabled'});
    await page.screenshot({path:path.join(out,`guest-setup-${label}.jpg`),quality:85,animations:'disabled'});
    await page.locator('[data-connect-provider="bluesky"]').click();
    assert.equal(await page.locator('#setup-auth').isVisible(),true);
    assert.equal(new URL(page.url()).searchParams.get('provider'),'bluesky');
    assert.equal(await page.locator('#setup-google').isVisible(),true);
    assert.equal(await page.locator('#setup-email').isVisible(),true);
    assert.equal(await page.locator('#setup-email-submit').isVisible(),true);
    const password=new URL(await page.locator('#setup-password-link').getAttribute('href'),base);
    assert.equal(password.searchParams.get('next'),'/dashboard/setup?provider=bluesky');
    await page.screenshot({path:path.join(out,`setup-auth-${label}.jpg`),quality:85,animations:'disabled'});
    await page.locator('#setup-auth-close').click();
    assert.equal(await page.locator('#setup-auth').isVisible(),false);
    assert.equal(await page.locator('[data-provider="bluesky"]').evaluate(e=>e.classList.contains('selected')),true);
    await page.locator('[data-connect-provider="bluesky"]').click();await page.keyboard.press('Escape');
    assert.equal(await page.locator('#setup-auth').isVisible(),false);
    await page.reload();
    assert.equal(await page.locator('[data-provider="bluesky"]').evaluate(e=>e.classList.contains('selected')),true);
    await page.goto(base);await page.goBack();
    await page.waitForFunction(()=>document.querySelector('[data-provider="bluesky"]')?.classList.contains('selected'));
    assert.equal(new URL(page.url()).searchParams.get('provider'),'bluesky','Back restores selected public destination');
    await page.goForward();assert.equal(new URL(page.url()).pathname,'/');
    await page.goBack();
    await page.waitForFunction(()=>document.querySelector('[data-provider="bluesky"]')?.classList.contains('selected'));
    const guestRequests=observedRequests.slice(requestsBeforeGuest);
    assert.equal(guestRequests.some(r=>/\/dashboard\/api\/|\/v1\/(?:connections|providers|publish)|supabase|fixture-auth|cdn.jsdelivr/.test(r.url)),false,'guest does not request private inventory or initialize auth before action');
    // Feedback UI uses only a local synthetic receipt. No real inbox/table write.
    await page.locator('.sf-feedback-tab').click();
    await page.locator('#sf-feedback-message').fill('Synthetic UI feedback draft — do not send to production.');
    await page.locator('.sf-feedback-close').click();
    await page.locator('.sf-feedback-tab').click();
    assert.equal(await page.locator('#sf-feedback-message').inputValue(),'Synthetic UI feedback draft — do not send to production.');
    await page.screenshot({path:path.join(out,`feedback-${label}.jpg`),quality:85,animations:'disabled'});
    await page.locator('.sf-feedback-send').click();
    assert.match(await page.locator('.sf-feedback-status').innerText(),/Nothing has been sent/);
    assert.equal(observedRequests.some(r=>new URL(r.url).pathname==='/v1/feedback'),false);
    await page.evaluate(token=>localStorage.setItem('spa_sb_token',token),FIXTURE_SESSION);
    await page.locator('.sf-feedback-send').click();
    await page.waitForFunction(()=>document.querySelector('.sf-feedback-status').textContent.includes('feedback is saved'));
    const sent=observedRequests.filter(r=>new URL(r.url).pathname==='/v1/feedback');
    assert.equal(sent.length,1);assert.equal(sent[0].method,'POST');
    const payload=JSON.parse(sent[0].body);assert.deepEqual(Object.keys(payload).sort(),['category','id','message']);
    await page.locator('.sf-feedback-close').click();
    await page.evaluate(()=>localStorage.removeItem('spa_sb_token'));
    await page.goto(base+'/dashboard');
    await page.waitForURL(url=>url.pathname==='/login'&&url.searchParams.get('next')==='/dashboard');
    assert.equal(await page.locator('#email').isVisible(),true,'private dashboard remains gated');
    assert.deepEqual(forbiddenRequests,[],`${label}: no auth, provider, publishing or external media requests`);
    assert.deepEqual(errors,[],`${label} page errors`);
    results.push({label,passed:true});
    await context.close();
  }
  await writeFile(path.join(out,'results.json'),JSON.stringify(results,null,2));
  console.log(JSON.stringify(results));
} finally {
  // Bounded synthetic-only viewport previews for authenticated log readers.
  // Full-resolution/page captures remain in the private workflow artifact.
  for (const label of ['desktop','mobile']) {
    for (const name of [`home-${label}-hero.jpg`,`home-${label}-full.jpg`,`capabilities-${label}.jpg`,`turnstile-${label}.jpg`,`ai-workflow-${label}.jpg`,`schedule-story-${label}.jpg`,`guest-setup-${label}.jpg`,`setup-auth-${label}.jpg`,`feedback-${label}.jpg`]) {
      let bytes; try { bytes = await readFile(path.join(out,name)); } catch { continue; }
      if (bytes.length >= 600000) { console.log(`SF_PREVIEW_ARTIFACT_ONLY:${name}`); continue; }
      console.log(`SF_PREVIEW:${name}:${bytes.toString('base64')}`);
    }
  }
  for (const name of ['home-narrow-hero.jpg','guest-setup-narrow.jpg','setup-auth-short.jpg']) {
    let bytes; try { bytes = await readFile(path.join(out,name)); } catch { continue; }
    assert.ok(bytes.length < 300000, 'narrow preview log size cap');
    console.log(`SF_PREVIEW:${name}:${bytes.toString('base64')}`);
  }
  await browser.close(); await new Promise(resolve=>server.close(resolve));
}

