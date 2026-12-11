// Actual signup markup; synthetic offers only. No auth, checkout or provider mutation.
import {createServer} from 'node:http';
import {readFile,mkdir,writeFile} from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
const {chromium}=createRequire(path.join(process.env.SF_BROWSER_TOOLS,'package.json'))('playwright');
const root=path.resolve('public'),out=path.resolve('artifacts/annual-signup-synthetic');
await mkdir(out,{recursive:true});
const server=createServer(async(req,res)=>{
 const u=new URL(req.url,'http://localhost');
 const file=path.resolve(root,'.'+u.pathname);
 if(!file.startsWith(root+path.sep)){res.writeHead(403);res.end();return;}
 try{const bytes=await readFile(file);const type={'.html':'text/html; charset=utf-8','.js':'text/javascript; charset=utf-8','.css':'text/css; charset=utf-8','.svg':'image/svg+xml','.png':'image/png','.webp':'image/webp'}[path.extname(file)]||'application/octet-stream';res.writeHead(200,{'content-type':type});res.end(bytes);}
 catch{res.writeHead(404);res.end();}
});
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
const base=`http://127.0.0.1:${server.address().port}`;
const browser=await chromium.launch({chromiumSandbox:true});
const offer={available:true,currency:'usd',plans:{builder:{amount:10001,offerId:'a'.repeat(64)},pro:{amount:20002,offerId:'b'.repeat(64)}},policy:{version:'synthetic-preview',renewal:'year',termsPath:'/terms',cancellation:'Synthetic preview only: approved cancellation policy would appear here.',refunds:'Synthetic preview only: approved refund policy would appear here.'}};
const results=[];
try{for(const [label,width,height] of [['desktop',1440,1000],['mobile',390,844],['narrow',320,740]]){
 const context=await browser.newContext({viewport:{width,height},reducedMotion:'reduce'});
 let available=false;const unexpected=[],errors=[];
 await context.route('**/*',route=>{
  const request=route.request(),u=new URL(request.url());
  if(u.origin!==base){if(['fonts.googleapis.com','fonts.gstatic.com'].includes(u.hostname)&&request.method()==='GET')return route.continue();unexpected.push(request.method()+' '+u.origin+u.pathname);return route.abort();}
  if(u.pathname==='/v1/billing/annual-availability'&&request.method()==='GET')return route.fulfill({json:{ok:true,annual:available?offer:{available:false}}});
  if(u.pathname==='/v1/events'&&request.method()==='POST')return route.fulfill({status:202,body:''});
  if(request.method()!=='GET'||u.pathname.startsWith('/v1/')||u.pathname.startsWith('/dashboard/api/')){unexpected.push(request.method()+' '+u.pathname);return route.fulfill({status:403,body:'Fixture forbids this operation'});}
  return route.continue();
 });
 const page=await context.newPage();page.on('pageerror',error=>errors.push(error.message));
 const settled=async()=>{await page.waitForFunction(()=>typeof refreshAnnualAvailability==='function'&&annualRequestVersion>0);await page.evaluate(()=>refreshAnnualAvailability());await page.evaluate(()=>document.fonts.ready);};
 const snapshot=async name=>{assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),name+' overflow');await page.screenshot({path:path.join(out,`${name}-${label}.png`),fullPage:true});await page.screenshot({path:path.join(out,`${name}-${label}.jpg`),type:'jpeg',quality:85});};
 await page.goto(base+'/signup.html?plan=pro');await settled();
 assert.equal(await page.locator('#annual-cadence').isVisible(),false);await snapshot('off');
 await page.goto(base+'/signup.html?plan=pro&cadence=year');await settled();
 assert.equal(await page.locator('#annual-cadence').isVisible(),false);
 await page.locator('#annual-use-monthly').click();assert.equal(await page.evaluate(()=>selectedCadence),'month');
 available=true;await page.goto(base+'/signup.html?plan=pro&cadence=year');await settled();
 assert.equal(await page.locator('#annual-cadence').isVisible(),true);
 assert.match(await page.locator('#annual-details').innerText(),/\$200\.02/);
 assert.match(await page.locator('#annual-policy').innerText(),/Synthetic preview only/);
 await snapshot('synthetic-yearly');
 await page.locator('#cadence-month').focus();await page.keyboard.press('Enter');assert.equal(await page.evaluate(()=>selectedCadence),'month');
 await page.locator('#cadence-year').focus();await page.keyboard.press('Space');assert.equal(await page.evaluate(()=>selectedCadence),'year');
 await page.locator('#plan-builder').click();assert.match(await page.locator('#annual-details').innerText(),/\$100\.01/);
 await page.locator('#plan-pro').click();assert.match(await page.locator('#annual-details').innerText(),/\$200\.02/);
 assert.deepEqual(unexpected,[]);assert.deepEqual(errors,[]);results.push({label,passed:true,synthetic:true,realCheckoutRequests:0});await context.close();
}}finally{await browser.close();await new Promise(resolve=>server.close(resolve));}
await writeFile(path.join(out,'receipt.json'),JSON.stringify(results,null,2));console.log(JSON.stringify(results));
