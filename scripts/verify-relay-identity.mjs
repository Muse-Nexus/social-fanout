// Loopback-only identity QA. Static rendering is not production auth/publishing proof.
import { createServer } from 'node:http';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { renderOAuthPopupPage } from '../src/lib/oauth-popup.ts';
const require = createRequire(path.join(process.env.SF_BROWSER_TOOLS, 'package.json'));
const { chromium } = require('playwright');
const root = path.resolve('public');
const out = path.resolve(process.env.SF_IDENTITY_OUT || 'artifacts/relay-identity');
await mkdir(out, {recursive:true});
const pages = ['index','setup','publishing','login','signup','dashboard','oauth/consent','404','agents','quickstart','connectors','status','security','changelog','privacy','terms','faq','compare','social-publishing-api','social-fanout-vs-ayrshare','social-fanout-vs-buffer','social-fanout-vs-blotato','social-fanout-vs-hootsuite','social-fanout-vs-postiz','oauth-popup'];
const server=createServer(async(req,res)=>{
 const p=new URL(req.url,'http://localhost').pathname;
 if(p==='/oauth-popup.html'){res.setHeader('content-type','text/html');res.setHeader('content-security-policy',"default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'");res.end(renderOAuthPopupPage({ok:true,provider:'instagram',standalone:true}));return;}
 if(p==='/small-sizes.html'){
  res.setHeader('content-type','text/html');
  res.end(`<!doctype html><html><meta charset="utf-8"><title>Relay small-size proof</title><style>body{margin:0;background:#DFDEDC;color:#000;font:16px Arial}section{padding:40px;display:flex;align-items:center;gap:40px}.dark{background:#000;color:#DFDEDC}.sample{width:110px;display:grid;gap:12px}img{display:block}h1{font-weight:400;padding:0 40px}</style><h1>Relay · actual browser sizes</h1>${['ink','reverse'].map(t=>`<section class="${t==='reverse'?'dark':''}">${[16,24,32].map(s=>`<div class="sample"><img alt="Social Fanout ${s}px" src="/assets/social-fanout-symbol-${t}.svg" width="${s}" height="${s}"><span>${s} px</span></div>`).join('')}<img alt="Social Fanout" src="/assets/social-fanout-lockup-${t}.svg" width="195" height="40"></section>`).join('')}<section>${[16,32,48].map(s=>`<div class="sample"><img alt="Favicon ${s}px" src="/favicon-${s}.png" width="${s}" height="${s}"><span>${s}px icon</span></div>`).join('')}</section></html>`);return;
 }
 const file=p==='/dashboard.html'?path.resolve('src/dashboard/ui.html'):path.resolve(root,'.'+p);
 if(!file.startsWith(root+path.sep)&&file!==path.resolve('src/dashboard/ui.html')){res.writeHead(403);res.end();return;}
 try{const data=await readFile(file);res.setHeader('content-type',({'.html':'text/html','.svg':'image/svg+xml','.css':'text/css','.png':'image/png','.js':'text/javascript'})[path.extname(file)]||'application/octet-stream');res.end(data);}catch{res.writeHead(404);res.end();}
});
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
const base=`http://127.0.0.1:${server.address().port}`;
const browser=await chromium.launch({chromiumSandbox:true,executablePath:process.env.SF_BROWSER_EXECUTABLE || undefined});
const results=[];
try{
 for(const [label,width,height] of [['desktop',1440,1000],['narrow',320,740]]){
  const context=await browser.newContext({viewport:{width,height},javaScriptEnabled:false,reducedMotion:'reduce'});
  const assetErrors=[];
  await context.route('**/*',route=>new URL(route.request().url()).origin===base?route.continue():route.abort());
  const page=await context.newPage();page.on('response',r=>{if(r.url().includes('social-fanout-identity.svg')&&r.status()!==200)assetErrors.push(r.status());});
  for(const name of pages){
   await page.goto(`${base}/${name}.html`,{waitUntil:'load'});
   try{
   await page.waitForFunction(()=>[...document.querySelectorAll('.sf-brand svg,.inked-handoff-wordmark svg')].every(svg=>svg.getBBox().width>150));
   const brand=page.locator('.sf-brand,.inked-handoff-wordmark');
   assert.ok(await brand.count()>0,name+' has a brand');
   const details=await brand.evaluateAll(els=>els.map(el=>{const s=el.querySelector('svg'),r=s.getBoundingClientRect();return {name:el.getAttribute('aria-label'),role:el.getAttribute('role'),link:el.getAttribute('href'),width:r.width,height:r.height,x:r.x,right:r.right,color:getComputedStyle(el).color,ratio:r.width/r.height,viewBox:s.getAttribute('viewBox'),paintedWidth:s.getBBox().width,paintedHeight:s.getBBox().height};}));
   for(const d of details){assert.ok(d.height>=24-0.1,`${name} ${label}: logo too small ${d.height}`);assert.ok(d.x>=-1&&d.right<=width+1,`${name} ${label}: logo clipped`);assert.ok(Math.abs(d.ratio-234/48)<.02,`${name} ratio`);assert.equal(d.name,d.link?'Social Fanout home':'Social Fanout');assert.ok(d.paintedWidth>150&&d.paintedHeight>20,`${name} SVG geometry did not load`);}
   if(name!=='oauth-popup')assert.equal(await page.locator('svg.sf-brand-lockup use').first().getAttribute('href'),'/assets/social-fanout-identity.svg#lockup');
   for(let i=0;i<await page.getByRole('link',{name:'Social Fanout home',exact:true}).count();i++)assert.equal(await page.getByRole('link',{name:'Social Fanout home',exact:true}).nth(i).getAttribute('href'),'/');
   await brand.first().screenshot({path:path.join(out,`${name.replaceAll('/','-')}-${label}-logo.png`)});
   if(['index','setup','publishing','login','signup','dashboard','oauth/consent','oauth-popup','quickstart','compare'].includes(name))await page.screenshot({path:path.join(out,`${name.replaceAll('/','-')}-${label}.png`),animations:'disabled'});
   const marks=await page.locator('.sf-brand-mark').evaluateAll(els=>els.map(el=>{const r=el.getBoundingClientRect(),s=el.querySelector('svg').getBoundingClientRect();return {width:s.width,height:s.height,containerWidth:r.width,containerHeight:r.height};}));
   for(const m of marks){assert.ok(m.width>=16&&m.height>=16,`${name} symbol too small`);assert.ok(m.width<=m.containerWidth+.1&&m.height<=m.containerHeight+.1,`${name} symbol overflows its container`);}
   results.push({page:name,viewport:label,logos:details,marks,documentWidth:await page.evaluate(()=>document.documentElement.scrollWidth)});
   }catch(error){
    await page.screenshot({path:path.join(out,`${name.replaceAll('/','-')}-${label}-failure.png`),animations:'disabled'});
    await writeFile(path.join(out,'failure.json'),JSON.stringify({page:name,viewport:label,error:String(error),completed:results},null,2));
    throw error;
   }
  }
  assert.deepEqual(assetErrors,[]);
  // Verify inherited tint on themed legacy pages in both modes, without loading fonts.
  for(const theme of ['light','dark']){
   await page.goto(base+'/privacy.html');await page.evaluate(t=>document.documentElement.dataset.theme=t,theme);
   const color=await page.locator('.sf-brand').first().evaluate(el=>getComputedStyle(el).color);
   assert.equal(color,theme==='light'?'rgb(0, 0, 0)':'rgb(223, 222, 220)');
   await page.locator('.sf-brand').first().screenshot({path:path.join(out,`themed-${theme}-${label}-logo.png`)});
  }
  for(const theme of ['light','dark']){
   await page.goto(base+'/social-publishing-api.html');await page.evaluate(t=>document.documentElement.dataset.theme=t,theme);
   assert.equal(await page.locator('nav .sf-brand').evaluate(el=>getComputedStyle(el).color),'rgb(223, 222, 220)');
   assert.equal(await page.locator('footer .sf-brand').evaluate(el=>getComputedStyle(el).color),theme==='light'?'rgb(0, 0, 0)':'rgb(223, 222, 220)');
   await page.locator('footer .sf-brand').screenshot({path:path.join(out,`developer-footer-${theme}-${label}-logo.png`)});
  }
  await page.emulateMedia({forcedColors:'active'});
  await page.goto(base+'/login.html');
  await page.locator('.sf-brand').screenshot({path:path.join(out,`forced-colors-${label}-logo.png`)});
  const forced=await page.locator('.sf-brand').evaluate(el=>({ink:getComputedStyle(el).getPropertyValue('--sf-logo-ink').trim(),reverse:getComputedStyle(el).getPropertyValue('--sf-logo-reverse').trim()}));
  assert.deepEqual(forced,{ink:'LinkText',reverse:'LinkText'});
  const forcedPaint=await page.locator('.sf-brand').evaluate(el=>({link:getComputedStyle(el).color,svg:getComputedStyle(el.querySelector('svg')).color,use:getComputedStyle(el.querySelector('use')).color}));
  assert.equal(forcedPaint.svg,forcedPaint.link,'forced-color SVG must inherit the system link color');
  assert.equal(forcedPaint.use,forcedPaint.link,'forced-color referenced geometry must inherit the system link color');
  await page.emulateMedia({forcedColors:'none'});
  if(label==='desktop'){await page.goto(base+'/small-sizes.html');await page.screenshot({path:path.join(out,'small-sizes.png'),fullPage:true});}
  await context.close();
 }
 // The legal navigation also mounts an existing three-button theme switch at runtime.
 // Exercise only these two public pages with JS enabled; external traffic stays blocked.
 const runtimeNavigation=[];
 for(const width of [320,600,601]){
 const context=await browser.newContext({viewport:{width,height:740},reducedMotion:'reduce'});
 await context.route('**/*',route=>new URL(route.request().url()).origin===base?route.continue():route.abort());
 const page=await context.newPage();
 for(const name of ['privacy','terms']){
  await page.goto(`${base}/${name}.html`,{waitUntil:'load'});
  assert.equal(await page.locator('nav .sf-theme-option').count(),3,`${name}: theme switch mounted`);
  for(const theme of ['light','dark']){
   await page.getByRole('button',{name:`${theme==='light'?'Light':'Dark'} theme`,exact:true}).click();
   assert.equal(await page.locator('html').getAttribute('data-theme'),theme);
   await page.waitForFunction(()=>document.querySelector('nav .sf-brand svg').getBBox().width>150);
   const layout=await page.evaluate(()=>{
    const rect=el=>{const r=el.getBoundingClientRect();return {left:r.left,right:r.right,top:r.top,bottom:r.bottom,width:r.width,height:r.height};};
    const codeSamples=[...document.querySelectorAll('.content code')].filter(el=>el.textContent==='socialfanout_public_analytics_consent_v1').map(el=>{
     const range=document.createRange();range.selectNodeContents(el);
     const canvas=document.createElement('canvas').getContext('2d');canvas.font=getComputedStyle(el).font;
     const parent=el.parentElement,style=getComputedStyle(parent);
     return {text:el.textContent,unbrokenWidth:canvas.measureText(el.textContent).width,availableWidth:parent.clientWidth-parseFloat(style.paddingLeft)-parseFloat(style.paddingRight),fragments:[...range.getClientRects()].map(rect=>({left:rect.left,right:rect.right,width:rect.width,height:rect.height}))};
    });
    const linkSamples=[...document.querySelectorAll('.content a[href="https://security.google.com/settings/security/permissions"]')].map(el=>{
     const range=document.createRange();range.selectNodeContents(el);
     return {text:el.textContent,href:el.getAttribute('href'),fragments:[...range.getClientRects()].map(rect=>({left:rect.left,right:rect.right,width:rect.width,height:rect.height}))};
    });
    const overflowingElements=[...document.querySelectorAll('body *')].filter(el=>el.getBoundingClientRect().right>innerWidth+1).slice(0,12).map(el=>({tag:el.tagName,className:el.getAttribute('class'),text:el.textContent.slice(0,100),...rect(el)}));
    return {logo:rect(document.querySelector('nav .sf-brand svg')),items:[...document.querySelectorAll('nav > .sf-brand,nav .nav-links > *')].map(rect),color:getComputedStyle(document.querySelector('nav .sf-brand')).color,documentWidth:document.documentElement.scrollWidth,codeSamples,linkSamples,overflowingElements};
   });
   await page.locator('nav').screenshot({path:path.join(out,`${name}-runtime-${theme}-${width}-navigation.png`)});
   await page.screenshot({path:path.join(out,`${name}-runtime-${theme}-${width}.png`),animations:'disabled'});
   if(name==='privacy')await page.locator('.content code').filter({hasText:'socialfanout_public_analytics_consent_v1'}).first().screenshot({path:path.join(out,`privacy-code-${theme}-${width}.png`)});
   if(name==='privacy'){
    const permissionLink=page.locator('.content a[href="https://security.google.com/settings/security/permissions"]');
    await permissionLink.click({trial:true}); // actionability only; never navigate to the provider
    await permissionLink.screenshot({path:path.join(out,`privacy-permissions-link-${theme}-${width}.png`)});
   }
   runtimeNavigation.push({page:name,theme,width,...layout});
   await writeFile(path.join(out,'runtime-navigation-progress.json'),JSON.stringify(runtimeNavigation,null,2));
   assert.ok(layout.documentWidth<=width,`${name} runtime ${theme}: page width ${layout.documentWidth} overflows ${width}px`);
   for(const sample of layout.codeSamples)for(const fragment of sample.fragments)assert.ok(fragment.left>=-1&&fragment.right<=width+1,`${name} runtime ${theme}: legal identifier clipped`);
   assert.equal(layout.linkSamples.length,name==='privacy'?1:0);
   for(const sample of layout.linkSamples){
    assert.equal(sample.text,'security.google.com/settings/security/permissions');
    assert.equal(sample.href,'https://security.google.com/settings/security/permissions');
    for(const fragment of sample.fragments)assert.ok(fragment.left>=-1&&fragment.right<=width+1,`${name} runtime ${theme}: legal link clipped`);
   }
   assert.ok(layout.logo.height>=24-.1,`${name} runtime ${theme}: logo too small`);
   assert.equal(layout.color,theme==='light'?'rgb(0, 0, 0)':'rgb(223, 222, 220)');
   for(const item of layout.items)assert.ok(item.left>=-1&&item.right<=width+1,`${name} runtime ${theme}: navigation clipped`);
   for(let i=0;i<layout.items.length;i++)for(let j=i+1;j<layout.items.length;j++){
    const a=layout.items[i],b=layout.items[j];
    assert.ok(Math.min(a.right,b.right)-Math.max(a.left,b.left)<=.1||Math.min(a.bottom,b.bottom)-Math.max(a.top,b.top)<=.1,`${name} runtime ${theme}: navigation overlaps`);
   }
  }
 }
 await context.close();
 }
 await writeFile(path.join(out,'results.json'),JSON.stringify({scope:'Real-source loopback identity rendering; static pages plus two JS-enabled legal navigation probes. All external requests blocked; not live auth E2E.',results,runtimeNavigation},null,2));
 console.log(`PASS: ${results.length} actual page/viewport renders; shared asset, readable lockup size, ratio, accessible name, clipping and light/dark tint checked. ${out}`);
}finally{await browser.close();server.close();}
