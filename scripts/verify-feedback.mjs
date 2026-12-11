// Synthetic fixture only: no real authentication, production requests or feedback rows.
import { createServer } from 'node:http';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
const require=createRequire(path.join(process.env.SF_BROWSER_TOOLS,'package.json'));
const {chromium}=require('playwright');
const out=path.resolve('artifacts/feedback');await mkdir(out,{recursive:true});
const server=createServer(async(req,res)=>{
 const file=new URL(req.url,'http://localhost').pathname;
 if(file==='/'){res.setHeader('Content-Type','text/html; charset=utf-8');res.end('<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><link rel="stylesheet" href="/feedback.css"><body style="background:#000;color:#dfdedc"><h1>Synthetic feedback fixture</h1><button id="background">Background control</button><script src="/feedback.js"></script></body>');return;}
 if(['/feedback.js','/feedback.css'].includes(file)){res.setHeader('Content-Type',file.endsWith('.js')?'text/javascript; charset=utf-8':'text/css; charset=utf-8');res.end(await readFile(path.join('public',file)));return;}
 res.writeHead(404);res.end();
});
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
const base=`http://127.0.0.1:${server.address().port}`;
const token=(sub,revision=1)=>'synthetic.'+Buffer.from(JSON.stringify({sub,revision})).toString('base64url')+'.not-a-signature';
const browser=await chromium.launch({chromiumSandbox:true});
try {
 for(const [name,width,height,reducedMotion] of [['desktop',1440,1000,'no-preference'],['mobile',390,844,'no-preference'],['narrow',320,568,'reduce']]){
 const context=await browser.newContext({viewport:{width,height},reducedMotion});
 let requests=[];let outcome='success';let held;
 await context.route('**/*',async route=>{
  const url=new URL(route.request().url());assert.equal(url.origin,base,'No external traffic');
  if(url.pathname==='/v1/feedback'){
   const body=route.request().postDataJSON();requests.push(body);
   if(outcome==='hold'){held=route;return;}
   await route.fulfill({status:outcome==='success'?201:503,contentType:'application/json',body:JSON.stringify(outcome==='success'?{ok:true,id:body.id}:{ok:false,error:{code:'feedback_unavailable'}})});return;
  }return route.continue();
 });
 const page=await context.newPage();const errors=[];page.on('pageerror',e=>errors.push(e.message));await page.goto(base);
 const waitRequests=async count=>{const deadline=Date.now()+5000;while(requests.length<count&&Date.now()<deadline)await page.waitForTimeout(10);assert.equal(requests.length,count,'expected synthetic feedback request');};
 const tab=page.getByRole('button',{name:'Feedback',exact:true});await tab.click();
 const dialog=page.getByRole('dialog');await dialog.waitFor({state:'visible'});
 await page.getByLabel('Your feedback').fill('Synthetic fixture — no real tester data');
 await page.getByRole('button',{name:'Send feedback',exact:true}).click();assert.equal(requests.length,0);assert.match(await page.locator('.sf-feedback-status').innerText(),/Sign in first/);
 await page.keyboard.press('Escape');assert.equal(await dialog.isVisible(),false);assert.equal(await tab.evaluate(e=>e===document.activeElement),true);
 await tab.click();assert.match(await page.getByLabel('Your feedback').inputValue(),/Synthetic/);
 assert.equal(await dialog.evaluate(e=>e.matches(':modal')),true,'native modal makes background inert');
 await page.locator('#background').evaluate(e=>e.focus());
 assert.equal(await page.locator('#background').evaluate(e=>e===document.activeElement),false,'background cannot receive focus');
 for(let i=0;i<12;i++){await page.keyboard.press('Tab');const focus=await page.evaluate(()=>({inside:document.querySelector('#sf-feedback').contains(document.activeElement),tag:document.activeElement?.tagName,id:document.activeElement?.id,cls:document.activeElement?.className}));assert.equal(focus.inside,true,`Modal traps focus: ${JSON.stringify(focus)}`);}
 await page.locator('.sf-feedback-close').focus();await page.keyboard.press('Shift+Tab');
 assert.equal(await dialog.evaluate(e=>e.contains(document.activeElement)),true,'reverse Tab wraps within modal');
 await page.evaluate(value=>localStorage.setItem('spa_sb_token',value),token('fixture-user-a'));
 outcome='failure';await page.getByRole('button',{name:'Send feedback',exact:true}).click();try{await page.waitForFunction(()=>document.querySelector('.sf-feedback-status').textContent.includes('couldn’t confirm'),undefined,{timeout:5000});}catch(error){console.log('FEEDBACK_FAILURE_DIAGNOSTIC',JSON.stringify({name,status:await page.locator('.sf-feedback-status').innerText(),errors,requestCount:requests.length}));throw error;}
 const originalId=requests[0].id;assert.equal(Object.hasOwn(requests[0],'contactEmail'),false);assert.equal(Object.hasOwn(requests[0],'page'),false);
 assert.equal(await page.getByLabel('Your feedback').inputValue(),'Synthetic fixture — no real tester data');
 await page.screenshot({path:path.join(out,`drawer-${name}.jpg`),quality:85,animations:'disabled'});
 assert.equal(await dialog.evaluate(el=>el.getBoundingClientRect().right<=innerWidth+1),true);
 await page.evaluate(value=>localStorage.setItem('spa_sb_token',value),token('fixture-user-a',2));
 outcome='hold';await page.getByRole('button',{name:'Send feedback',exact:true}).click();await page.waitForFunction(()=>document.querySelector('.sf-feedback-send').disabled);
 assert.equal(await page.getByRole('button',{name:'Send feedback',exact:true}).isDisabled(),true);await waitRequests(2);assert.equal(requests[1].id,originalId);
 await page.getByRole('button',{name:'Close feedback'}).click();await tab.click();assert.equal(await page.getByRole('button',{name:'Send feedback',exact:true}).isDisabled(),true);
 await held.fulfill({status:201,contentType:'application/json',body:JSON.stringify({ok:true,id:originalId})});
 await page.waitForFunction(()=>document.querySelector('.sf-feedback-status').textContent.includes('feedback is saved'));
 assert.equal(await page.getByLabel('Your feedback').inputValue(),'');assert.equal(requests.length,2);
 // A same-subject refresh retains the idempotency receipt and draft.
 await page.getByLabel('Your feedback').fill('Synthetic account change test');
 await page.getByRole('button',{name:'Send feedback',exact:true}).click();
 await page.waitForFunction(()=>document.querySelector('.sf-feedback-send').disabled);
 await waitRequests(3);
 await page.evaluate(value=>localStorage.setItem('spa_sb_token',value),token('fixture-user-b'));
 await held.fulfill({status:201,contentType:'application/json',body:JSON.stringify({ok:true,id:requests[2].id})});
 await page.waitForFunction(()=>document.querySelector('#sf-feedback-message').value==='');
 assert.equal(await page.locator('.sf-feedback-status').innerText(),'','old account response cannot display a receipt');
 assert.equal(await page.getByRole('button',{name:'Send feedback',exact:true}).isEnabled(),true);
 // Logging out in flight similarly clears local content and suppresses the stale receipt.
 await page.getByLabel('Your feedback').fill('Synthetic logout test');
 await page.getByRole('button',{name:'Send feedback',exact:true}).click();
 await waitRequests(4);
 await page.evaluate(()=>localStorage.removeItem('spa_sb_token'));
 await held.fulfill({status:201,contentType:'application/json',body:JSON.stringify({ok:true,id:requests[3].id})});
 await page.waitForFunction(()=>document.querySelector('#sf-feedback-message').value==='');
 assert.equal(await page.locator('.sf-feedback-status').innerText(),'');
 assert.equal(await page.locator('.sf-feedback-auth').isVisible(),true);
 assert.deepEqual(errors,[]);await context.close();console.log(`PASS feedback ${name}: guest guard, focus, close/Escape, retained draft, safe retry, exact receipt, JWT refresh, account change and logout`);
 }
 await writeFile(path.join(out,'result.json'),JSON.stringify({ok:true,synthetic:true,widths:[1440,390,320]},null,2));
}finally{await browser.close();await new Promise(resolve=>server.close(resolve));}
