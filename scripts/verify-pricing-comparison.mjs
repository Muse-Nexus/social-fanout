import {createServer} from 'node:http';
import {readFile,mkdir,writeFile} from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
const {chromium}=createRequire(path.join(process.env.SF_BROWSER_TOOLS,'package.json'))('playwright');
const root=path.resolve('public'),out=path.resolve('artifacts/pricing-comparison');await mkdir(out,{recursive:true});
const server=createServer(async(req,res)=>{const url=new URL(req.url,'http://localhost');if(url.pathname==='/v1/events'){res.writeHead(202);res.end();return;}const file=path.resolve(root,'.'+(url.pathname==='/'?'/index.html':url.pathname));if(!file.startsWith(root+path.sep)){res.writeHead(403);res.end();return;}try{const data=await readFile(file);const type={'.html':'text/html; charset=utf-8','.js':'text/javascript; charset=utf-8','.css':'text/css; charset=utf-8','.mp4':'video/mp4','.webm':'video/webm','.jpg':'image/jpeg','.webp':'image/webp','.svg':'image/svg+xml','.png':'image/png'}[path.extname(file)]||'application/octet-stream';if(/\/social-fanout-workflow\.(mp4|webm)$/.test(file)) {
 res.setHeader('Accept-Ranges','bytes');
 const match=/^bytes=(\d*)-(\d*)$/.exec(req.headers.range||'');
 if(match){let start=match[1]?Number(match[1]):Math.max(0,data.length-Number(match[2]));let end=match[1]&&match[2]?Math.min(Number(match[2]),data.length-1):data.length-1;
 if(start>=data.length||end<start){res.writeHead(416,{'content-range':`bytes */${data.length}`});res.end();return;}
 const bytes=data.subarray(start,end+1);res.writeHead(206,{'content-type':type,'content-range':`bytes ${start}-${end}/${data.length}`,'content-length':bytes.length});res.end(bytes);return;}
}res.writeHead(200,{'content-type':type,'content-length':data.length});res.end(data);}catch{res.writeHead(404);res.end();}});
await new Promise(r=>server.listen(0,'127.0.0.1',r));const base=`http://127.0.0.1:${server.address().port}`;const browser=await chromium.launch({chromiumSandbox:true});const results=[];
try{for(const [label,width,height] of [['desktop',1440,1000],['mobile',390,844],['narrow',320,740]]){
 const context=await browser.newContext({viewport:{width,height},reducedMotion:'reduce'});const unexpected=[];
 await context.route('**/*',route=>{const u=new URL(route.request().url());if(u.origin===base||['fonts.googleapis.com','fonts.gstatic.com'].includes(u.hostname))return route.continue();unexpected.push(u.origin+u.pathname);return route.abort();});
 const page=await context.newPage();const errors=[];page.on('pageerror',e=>errors.push(e.message));await page.goto(base);await page.evaluate(()=>document.fonts.ready);await page.getByRole('button',{name:'No thanks',exact:true}).click();
 const disclosure=page.locator('#price-comparison'),summary=disclosure.locator('summary');
 assert.equal(await disclosure.getAttribute('open'),null);await summary.focus();await page.keyboard.press('Enter');assert.equal(await disclosure.getAttribute('open'),'');
 await summary.scrollIntoViewIfNeeded();assert.equal(await disclosure.locator('dt').count(),3);assert.match(await disclosure.innerText(),/3,000 destination publishes\/month/);assert.match(await disclosure.innerText(),/5 connected channels/);
 assert.equal(await disclosure.getByRole('link',{name:'Try your workflow free for 7 days'}).getAttribute('href'),'/dashboard/setup');
 assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
 await page.screenshot({path:path.join(out,`${label}.jpg`),type:'jpeg',quality:90,fullPage:false});
 await summary.focus();await page.keyboard.press('Space');assert.equal(await disclosure.getAttribute('open'),null);assert.deepEqual(errors,[]);assert.deepEqual(unexpected,[]);results.push({label,passed:true});await context.close();
}}finally{await browser.close();await new Promise(r=>server.close(r));}await writeFile(path.join(out,'receipt.json'),JSON.stringify(results,null,2));console.log(JSON.stringify(results));
