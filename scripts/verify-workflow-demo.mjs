import {createServer} from 'node:http';
import {readFile,mkdir,writeFile} from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
const {chromium}=createRequire(path.join(process.env.SF_BROWSER_TOOLS,'package.json'))('playwright');
const root=path.resolve('public'),out=path.resolve('artifacts/workflow-player');await mkdir(out,{recursive:true});
const server=createServer(async(req,res)=>{const url=new URL(req.url,'http://localhost');if(url.pathname==='/v1/events'){res.writeHead(202);res.end();return;}const file=path.resolve(root,'.'+(url.pathname==='/'?'/index.html':url.pathname));if(!file.startsWith(root+path.sep)){res.writeHead(403);res.end();return;}try{const data=await readFile(file);const type={'.html':'text/html; charset=utf-8','.js':'text/javascript; charset=utf-8','.css':'text/css; charset=utf-8','.mp4':'video/mp4','.webm':'video/webm','.jpg':'image/jpeg','.webp':'image/webp','.svg':'image/svg+xml','.png':'image/png'}[path.extname(file)]||'application/octet-stream';if(/\/social-fanout-workflow\.(mp4|webm)$/.test(file)) {
 res.setHeader('Accept-Ranges','bytes');
 const match=/^bytes=(\d*)-(\d*)$/.exec(req.headers.range||'');
 if(match){let start=match[1]?Number(match[1]):Math.max(0,data.length-Number(match[2]));let end=match[1]&&match[2]?Math.min(Number(match[2]),data.length-1):data.length-1;
 if(start>=data.length||end<start){res.writeHead(416,{'content-range':`bytes */${data.length}`});res.end();return;}
 const bytes=data.subarray(start,end+1);res.writeHead(206,{'content-type':type,'content-range':`bytes ${start}-${end}/${data.length}`,'content-length':bytes.length});res.end(bytes);return;}
}res.writeHead(200,{'content-type':type,'content-length':data.length});res.end(data);}catch{res.writeHead(404);res.end();}});
await new Promise(r=>server.listen(0,'127.0.0.1',r));const base=`http://127.0.0.1:${server.address().port}`;const browser=await chromium.launch({chromiumSandbox:true});const results=[];
async function playVideo(video) {
  await video.evaluate(async v => {
    let timer;
    try {
      await Promise.race([v.play(), new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error(JSON.stringify({message:'Playback did not begin',readyState:v.readyState,networkState:v.networkState,visibility:document.visibilityState,error:v.error?.message,code:v.error?.code,currentSrc:v.currentSrc,mp4:v.canPlayType('video/mp4; codecs="avc1.64001f"'),webm:v.canPlayType('video/webm; codecs="vp9"')}))),15000);})]);
    } finally { clearTimeout(timer); }
  });
}

try{for(const [label,width,height,reducedMotion] of [['desktop',1440,1000,'no-preference'],['mobile',390,844,'no-preference'],['narrow',320,740,'reduce']]){
 console.log('Checking workflow player',label);const context=await browser.newContext({viewport:{width,height},reducedMotion});const unexpected=[];await context.route('**/*',route=>{const u=new URL(route.request().url());if(u.origin===base||['fonts.googleapis.com','fonts.gstatic.com'].includes(u.hostname))return route.continue();unexpected.push(u.origin+u.pathname);return route.abort();});const page=await context.newPage();const errors=[];page.on('pageerror',e=>errors.push(e.message));await page.goto(base);await page.evaluate(()=>document.fonts.ready);await page.getByRole('button',{name:'No thanks',exact:true}).click();
 const video=page.locator('#workflow-demo-video');assert.equal(await video.isVisible(),false);assert.equal(await video.evaluate(v=>v.paused),true);
 await page.locator('#workflow-demo>summary').click();await video.scrollIntoViewIfNeeded();assert.equal(await video.evaluate(v=>v.paused),true);
 await playVideo(video);await page.waitForFunction(()=>document.querySelector('#workflow-demo-video').currentTime>0.2);if(reducedMotion!=='reduce')assert.equal(await page.locator('#turnstile-toggle').getAttribute('aria-pressed'),'true');
 await video.evaluate(v=>{v.pause();v.currentTime=21;});await page.waitForFunction(()=>Math.abs(document.querySelector('#workflow-demo-video').currentTime-21)<.1 && !document.querySelector('#workflow-demo-video').seeking);await page.screenshot({path:path.join(out,`${label}.jpg`),type:'jpeg',quality:90});
 assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));const bounds=await video.boundingBox();assert.ok(bounds.x>=0&&bounds.x+bounds.width<=width+1);assert.ok(await video.evaluate(v=>v.duration>=22.9&&v.duration<=23.1));
 await playVideo(video);await page.locator('#workflow-demo>summary').click();await page.waitForFunction(()=>document.querySelector('#workflow-demo-video').paused);const saved=await video.evaluate(v=>v.currentTime);await page.locator('#workflow-demo>summary').focus();await page.keyboard.press('Enter');assert.equal(await video.evaluate(v=>v.paused),true);assert.ok(Math.abs(await video.evaluate(v=>v.currentTime)-saved)<.2);await playVideo(video);await page.locator('#workflow-demo>summary').click();await page.waitForFunction(()=>document.querySelector('#workflow-demo-video').paused);assert.deepEqual(errors,[]);assert.deepEqual(unexpected,[]);results.push({label,passed:true});await context.close();
}}finally{await browser.close();await new Promise(r=>server.close(r));}await writeFile(path.join(out,'receipt.json'),JSON.stringify(results,null,2));console.log(JSON.stringify(results));
