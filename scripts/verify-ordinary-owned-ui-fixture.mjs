// Imported by the EXISTING normal-Chrome media fixture. Every API/storage/provider
// result below is synthetic; this is not native acceptance or production activation.
import assert from 'node:assert/strict';
import path from 'node:path';
import {writeFile} from 'node:fs/promises';

export async function verifyOrdinaryOwnedUpload({browser,base,out,key,providers,imageFile,videoFile,session}){
 const results=[],connectionId='10000000-0000-4000-8000-000000000001',commentsId='20000000-0000-4000-8000-000000000002';
 const storageOrigin='https://fixture.supabase.co',bucket='private-pilot';
 for(const [label,width,height] of [['desktop',1440,1000],['mobile',390,844]]){
  const context=await browser.newContext({viewport:{width,height},serviceWorkers:'block'});
  const assets=new Map(),requests=[],sends=[],statusKeys=[],errors=[],unexpected=[];
  let enabled=false,serial=0,outcome='published',failUpload=false,holdFinalize=false,pendingFinalize=null;
  const accounts=[{id:connectionId,platform:'meta',provider:'meta',displayName:'Synthetic Studio',handle:'synthetic-studio',status:'active',pages:[{id:'123',name:'Synthetic Page A'},{id:'456',name:'Synthetic Page B'}],profile:{title:'Synthetic Studio',details:[]}}];
  await context.addCookies([{name:'pf_sb_token',value:session,url:base}]);
  await context.addInitScript(()=>{localStorage.setItem('spa_sb_token','synthetic-fixture-not-a-credential');localStorage.setItem('spa_sb_email','synthetic@example.invalid');localStorage.setItem('spa_sb_exp',String(Math.floor(Date.now()/1000)+3600));if(!localStorage.getItem('spa_key'))localStorage.setItem('spa_key','id:fixture-key');});
  await context.route('**/*',async route=>{
   const req=route.request(),u=new URL(req.url()),p=u.pathname,method=req.method();
   const json=(value,status=200)=>route.fulfill({status,contentType:'application/json; charset=utf-8',body:JSON.stringify(value)});
   if(req.url()==='https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm')return route.fulfill({contentType:'text/javascript',headers:{'access-control-allow-origin':'*'},body:'export function createClient(){return {auth:{getSession:async()=>({data:{session:null}})}};}'});
   if(u.origin===storageOrigin){
    assert.equal(req.headers().authorization,undefined);assert.equal(req.headers().cookie,undefined);
    const headers={'access-control-allow-origin':base,'access-control-allow-methods':'PUT,OPTIONS','access-control-allow-headers':'content-type,x-upsert'};
    if(method==='OPTIONS')return route.fulfill({status:204,headers});
    assert.equal(method,'PUT');assert.equal(req.headers()['x-upsert'],'false');assert.match(p,/^\/storage\/v1\/object\/upload\/sign\/private-pilot\/assets\/[a-f0-9-]+\.(png|mp4)$/);
    const id=p.match(/\/assets\/([a-f0-9-]+)\.(?:png|mp4)$/)[1],asset=assets.get(id);assert.ok(asset,'PUT requires reserved asset');assert.equal(asset.status,'reserved');assert.equal(asset.uploadCompleted,false,'no replacement PUT');
    assert.equal(p,`/storage/v1/object/upload/sign/${bucket}/assets/${id}.${asset.mime==='video/mp4'?'mp4':'png'}`);assert.equal(req.headers()['content-type'],asset.mime,'PUT MIME matches reservation');assert.equal(req.postDataBuffer()?.length,asset.bytes,'PUT bytes match reservation');
    if(!failUpload)asset.uploadCompleted=true;
    requests.push({method,p,storage:true});return route.fulfill({status:failUpload?503:200,headers,body:'{}'});
   }
   if(u.origin!==base){if(!['fonts.googleapis.com','fonts.gstatic.com'].includes(u.hostname))unexpected.push(method+' '+u.origin+p);return route.abort();}
   if(p==='/health')return json({ok:true,synthetic:true});
   if(!p.startsWith('/dashboard/api/')&&!p.startsWith('/v1/')&&!p.startsWith('/oauth/'))return route.continue();
   requests.push({method,p,owner:req.headers()['x-api-key']});
   if(['/dashboard/api/activation/events','/v1/events'].includes(p))return json({ok:true});
   if(p==='/v1/owned-media/config')return json({available:enabled,protocol:'ordinary-owned-v1',requestKeyPrefix:'owned-v1:',immediateOnly:true,maxAssets:1,mimes:['image/jpeg','image/png','video/mp4'],storageOrigin,bucket});
   if(p==='/v1/media-assets/config'||p==='/v1/publish/command-capability'||p==='/v1/publish/replay-capability')return json({available:false});
   if(p==='/v1/publish/first-comment-capability')return json({available:true,media:['text','single_image','owned_image'],targets:[{publishingConnectionId:connectionId,pageId:'123',commentsConnectionId:commentsId,label:'Synthetic Page A',ownedImage:true}]});
   if(p==='/v1/owned-media'&&method==='POST'){
    assert.ok(enabled);const intent=req.postDataJSON();assert.equal(intent.connectionId,connectionId);assert.ok(['123','456'].includes(intent.pageId));assert.deepEqual(Object.keys(intent).sort(),['bytes','connectionId','mime','pageId']);
    const id=`30000000-0000-4000-8000-${String(++serial).padStart(12,'0')}`,asset={id,status:'reserved',mime:intent.mime,bytes:intent.bytes};assets.set(id,{...asset,uploadCompleted:false,owner:req.headers()['x-api-key'],pageId:intent.pageId});
    return json({ok:true,asset,upload:{url:`${storageOrigin}/storage/v1/object/upload/sign/${bucket}/assets/${id}.${intent.mime==='video/mp4'?'mp4':'png'}?token=synthetic`,authorizationExpiresAt:Date.now()+120000}},201);
   }
   if(p==='/v1/owned-media/command-status'){
    const requestKey=req.headers()['idempotency-key'];assert.match(requestKey,/^owned-v1:[a-f0-9]{64}$/);statusKeys.push(requestKey);
    const prior=sends.find(s=>s.key===requestKey);return prior?json(prior.result):json({ok:false},404);
   }
   const match=p.match(/^\/v1\/owned-media\/([a-f0-9-]+)(\/finalize)?$/);
   if(match){
    const asset=assets.get(match[1]);assert.ok(asset);assert.equal(asset.owner,req.headers()['x-api-key'],'exact captured owner');if(method==='DELETE'){asset.status='canceled';return json({ok:true,asset});}
    assert.equal(method,'POST');assert.equal(match[2],'/finalize');assert.equal(asset.uploadCompleted,true,'finalize requires completed PUT');assert.equal(asset.status,'reserved');asset.status='verifying';
    // Capture a successful verification reply that may become stale while held.
    // A canceled asset never becomes verified again when that late reply arrives.
    const verifiedReply={ok:true,asset:{id:asset.id,status:'verified',mime:asset.mime,bytes:asset.bytes}};
    const finish=()=>{if(asset.status==='verifying')asset.status='verified';else assert.equal(asset.status,'canceled','only canceled late finalize is tolerated');return json(verifiedReply);};
    if(holdFinalize){pendingFinalize={finish,id:asset.id};return;}return finish();
   }
   if(p==='/v1/publish'&&method==='POST'){
    const body=req.postDataJSON(),requestKey=req.headers()['idempotency-key'];assert.match(requestKey,/^owned-v1:[a-f0-9]{64}$/);assert.equal(body.provider,'meta');assert.equal(body.connectionId,connectionId);assert.equal(body.pageId,assets.get(body.mediaAssetIds[0]).pageId);assert.equal(body.mediaAssetIds.length,1);assert.deepEqual(body.mediaUrls,[]);assert.equal(body.firstComment,undefined);assert.equal(body.targets,undefined);assert.equal(body.scheduledAt,undefined);
    const asset=assets.get(body.mediaAssetIds[0]);assert.ok(asset);assert.equal(asset.uploadCompleted,true);assert.equal(asset.status,'verified','publish requires verified asset');assert.equal(asset.owner,req.headers()['x-api-key'],'publish requires exact asset owner');
    assert.ok(!sends.some(s=>s.key===requestKey),'browser never repeats a native admission POST');const result={ok:outcome!=='unknown',jobId:'oow1_synthetic_'+(sends.length+1),status:outcome==='published'?'published':outcome==='accepted'?'queued':'action_required',outcome,retryAllowed:false};sends.push({key:requestKey,result});if(outcome==='unknown')return route.abort('failed');return json(result);
   }
   if(method!=='GET'){unexpected.push(method+' '+p);return json({error:'synthetic mutation denied'},403);}
   if(p==='/dashboard/api/api-keys')return json({keys:[key,{...key,id:'fixture-key-2',name:'Second synthetic workspace'}],keyLimit:5});
   if(p==='/dashboard/api/summary')return json({billing:{billing:{plan:'pro',status:'active'},usage:{publishAttempts:3,platformTypes:['meta']},entitlements:{monthlyPublishLimit:3000,platformTypeLimit:20},xUsage:{textPublishesUsed:0,textPublishesLimit:100,linkCreditsAvailable:0}}});
   if(p==='/dashboard/api/connections'||p==='/v1/connections')return json({accounts,connections:accounts});
   if(p==='/dashboard/api/connections/available')return json({accounts:[],connections:[]});
   if(p==='/dashboard/api/posts')return json({posts:[]});
   if(p==='/dashboard/api/config')return json({});
   if(p==='/oauth/grants')return json({grants:[]});
   if(p==='/v1/providers')return json({providers});
   if(p==='/v1/posts/metrics')return json({metrics:[],unavailable:[]});
   unexpected.push(method+' '+p);return json({error:'unmocked synthetic route'},404);
  });
  const page=await context.newPage();page.on('pageerror',e=>errors.push(e.message));page.on('dialog',dialog=>dialog.accept());
  const snap=async(name,keepToast=false)=>{await page.evaluate(()=>document.fonts.ready);if(!keepToast)await page.locator('.toast.show').waitFor({state:'hidden'});assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),'no horizontal overflow');await page.screenshot({path:path.join(out,`owned-${name}-${label}.png`),fullPage:true,animations:'disabled'});};
  const choose=async(pageId='123')=>{await page.locator(`#quick-publish-connection option[value="${connectionId}"]`).waitFor({state:'attached'});await page.locator('#quick-publish-connection').selectOption(connectionId);await page.locator('#quick-publish-page').selectOption(pageId);await page.locator('#quick-publish-text').fill('Synthetic owned upload — never sent to a provider.');};
  const observeUploads=()=>page.evaluate(()=>{
   const original=window.uploadQuickPublishFiles;window.fixtureUploadCompletion={started:0,settled:[]};
   window.uploadQuickPublishFiles=async function(...args){const id=++window.fixtureUploadCompletion.started;try{return await original.apply(this,args);}finally{window.fixtureUploadCompletion.settled.push(id);}};
  });
  const nextUploadId=()=>page.evaluate(()=>window.fixtureUploadCompletion.started+1);
  const waitUploadSettled=id=>page.waitForFunction(id=>window.fixtureUploadCompletion.settled.includes(id),id);
  const upload=async(file=imageFile)=>{await page.locator('#quick-upload-files').setInputFiles(file);await page.locator(file.mimeType==='video/mp4'?'#quick-upload-attachments video':'#quick-upload-attachments img').waitFor();if(file.mimeType!=='video/mp4')await page.waitForFunction(()=>{const image=document.querySelector('#quick-upload-attachments img');return image?.complete&&image.naturalWidth>0;});};
  const remove=()=>page.locator('#quick-upload-attachments button').click();
  const publish=async()=>{await page.locator('#quick-publish-submit').click();await page.waitForFunction(()=>!document.querySelector('#quick-publish-submit').disabled);};
  const result=()=>page.locator('#quick-publish-result').textContent();
  const waitAssetCanceled=async id=>{for(let i=0;assets.get(id)?.status!=='canceled'&&i<100;i++)await new Promise(resolve=>setTimeout(resolve,20));assert.equal(assets.get(id)?.status,'canceled','fixture observed owner-bound cleanup');};
  const waitPendingFinalize=async()=>{for(let i=0;!pendingFinalize&&i<100;i++)await new Promise(resolve=>setTimeout(resolve,20));assert.ok(pendingFinalize,'fixture captured held finalize route');return pendingFinalize;};
  try{
   await page.goto(base+'/dashboard/publishing');await choose();assert.equal(await page.locator('#quick-upload-panel').isVisible(),false,'OFF never advertises uploads');assert.equal(serial,0);await snap('off');
   enabled=true;await page.reload();await page.locator('#quick-upload-panel').waitFor();assert.equal(await page.locator('#quick-publish-handoff-copy').textContent(),'Review your text and publishing options before continuing.');await observeUploads();await choose();assert.equal(await page.locator('#quick-upload-files').getAttribute('accept'),'image/jpeg,image/png,video/mp4');assert.equal(await page.locator('#quick-upload-files').evaluate(e=>e.multiple),false,'one-file native picker');
   // Deliberately supplied multi-file/unsupported selections still fail preflight,
   // even though the ordinary native picker itself has multiple=false.
   await page.evaluate(()=>{const input=document.querySelector('#quick-upload-files'),dt=new DataTransfer();for(let i=0;i<2;i++)dt.items.add(new File([new Uint8Array([137,80,78,71])],'synthetic-'+i+'.png',{type:'image/png'}));input.files=dt.files;input.dispatchEvent(new Event('change',{bubbles:true}));});
   assert.equal(serial,0,'two selected files never reserve');
   await page.locator('#quick-upload-files').setInputFiles({name:'synthetic.svg',mimeType:'image/svg+xml',buffer:Buffer.from('<svg/>')});assert.equal(serial,0,'unsupported MIME never reserves');
   // Type an explicit comment before attaching: changing media mode must preserve
   // the draft visibly and require turning it off, never silently discard it.
   await page.locator('#quick-first-comment-targets input[type=checkbox]').check();await page.locator('#quick-first-comment-targets select').selectOption(commentsId);await page.locator('#quick-first-comment-targets textarea').fill('Synthetic unsupported comment');
   // Real browser File selection, signed-capability XHR and finalize, all mocked.
   await upload();assert.ok(await page.locator('#quick-upload-attachments img').evaluate(e=>e.complete&&e.naturalWidth>0));assert.equal(sends.length,0);await snap('verified-image');
   // Selecting a different Page must not reuse this upload.
   await page.locator('#quick-publish-page').selectOption('456');await publish();assert.equal(sends.length,0);await page.locator('#quick-publish-page').selectOption('123');
   // Scheduling and comments must be rejected before admission.
   await page.locator('#quick-publish-timing').selectOption('schedule');await page.locator('#quick-publish-scheduled-at').fill('2099-01-01T12:00');await publish();assert.equal(sends.length,0);await page.locator('#quick-publish-timing').selectOption('now');
   assert.equal(await page.locator('#quick-first-comment-targets input[type=checkbox]').isChecked(),true);assert.equal(await page.locator('#quick-first-comment-targets textarea').inputValue(),'Synthetic unsupported comment');assert.match(await page.locator('#quick-first-comment-help').textContent(),/not supported with this uploaded file/);await publish();assert.equal(sends.length,0);await page.locator('#quick-first-comment-targets input[type=checkbox]').uncheck();assert.equal(await page.locator('#quick-first-comment-targets input[type=checkbox]').isDisabled(),true);
   await page.locator('#quick-publish-batch-add').click();await page.locator('#quick-publish-page').selectOption('456');await page.locator('#quick-publish-batch-add').click();await publish();assert.equal(sends.length,0);await snap('unsupported-selection',true);await page.locator('#quick-publish-batch-clear').click();await choose();
   await publish();assert.equal(sends.length,1);assert.match(await result(),/Published to the selected Facebook Page/);await publish();assert.equal(sends.length,1);assert.ok(statusKeys.includes(sends[0].key));await snap('image-published');await remove();
   outcome='accepted';await upload(videoFile);const video=page.locator('#quick-upload-attachments video');await page.waitForFunction(()=>document.querySelector('#quick-upload-attachments video')?.readyState>=1);assert.ok(await video.evaluate(e=>e.videoWidth>0&&e.duration>0));await publish();assert.equal(sends.length,2);assert.match(await result(),/Publication is not confirmed/);await snap('video-accepted');await remove();
   // Unknown response retains key; repeat click and reload recover only by GET.
   outcome='unknown';await upload();await publish();assert.equal(sends.length,3);const retained=sends.at(-1).key;assert.match(await result(),/unconfirmed/);await publish();assert.equal(sends.length,3);assert.equal(statusKeys.at(-1),retained);await snap('unknown-retained');await page.reload();await page.locator('#quick-owned-receipt').waitFor();assert.match(await page.locator('#quick-owned-receipt-message').textContent(),/unconfirmed/);assert.equal(sends.length,3);assert.equal(statusKeys.at(-1),retained);await page.locator('#quick-owned-receipt').getByRole('button',{name:'Check previous upload post',exact:true}).click();assert.equal(sends.length,3);await snap('reload-read-only');await observeUploads();
   // Upload failure cannot attach or send; server cleanup uses captured owner.
   await choose();failUpload=true;await page.locator('#quick-upload-files').setInputFiles(imageFile);await page.waitForFunction(()=>document.querySelector('#quick-upload-status').textContent.includes('Upload failed'));assert.equal(await page.locator('#quick-upload-attachments img').count(),0);assert.equal(sends.length,3);await snap('upload-error');failUpload=false;
   // Cancel while verification is pending; its late response cannot attach.
   holdFinalize=true;pendingFinalize=null;const cancelUploadId=await nextUploadId();await page.locator('#quick-upload-files').setInputFiles(imageFile);await page.waitForFunction(()=>document.querySelector('#quick-upload-status').textContent.includes('Checking'));const canceled=await waitPendingFinalize();await page.locator('#quick-upload-cancel').click();holdFinalize=false;await waitAssetCanceled(canceled.id);await canceled.finish();await waitUploadSettled(cancelUploadId);assert.equal(assets.get(canceled.id).status,'canceled');await page.waitForFunction(()=>!document.querySelector('#quick-upload-files').disabled);assert.equal(await page.locator('#quick-upload-attachments img').count(),0);assert.equal(sends.length,3);
   // Pending finalize followed by key/owner switch cannot attach stale bytes.
   holdFinalize=true;pendingFinalize=null;const staleUploadId=await nextUploadId();await page.locator('#quick-upload-files').setInputFiles(imageFile);await page.waitForFunction(()=>document.querySelector('#quick-upload-status').textContent.includes('Checking'));const stale=await waitPendingFinalize();
   await page.locator('.nav-item[data-section="accounts"]').click();await page.locator('#publishing-key-select').selectOption('fixture-key-2');await page.waitForFunction(()=>localStorage.getItem('spa_key')==='id:fixture-key-2');holdFinalize=false;await waitAssetCanceled(stale.id);await stale.finish();await waitUploadSettled(staleUploadId);assert.equal(assets.get(stale.id).status,'canceled');await page.locator('.nav-item[data-section="publish"]').click();await page.locator('#quick-upload-panel').waitFor();assert.equal(await page.locator('#quick-upload-attachments img').count(),0);assert.equal(sends.length,3);assert.ok(requests.some(r=>r.method==='DELETE'&&r.p===`/v1/owned-media/${stale.id}`&&r.owner==='id:fixture-key'));await snap('owner-switch');
   const stored=await page.evaluate(()=>Object.entries(localStorage).filter(([k])=>k.startsWith('sf-owned-')));assert.ok(!JSON.stringify(stored).includes('synthetic.png'));assert.ok(!JSON.stringify(stored).includes('token='));assert.deepEqual(unexpected,[]);assert.deepEqual(errors,[]);
   results.push({label,passed:true,syntheticOnly:true,nativeAcceptance:false,storageProviderMocked:true,externalNetworkAllowed:false,admissionPosts:sends.length,readOnlyStatusChecks:statusKeys.length,requests});
  }catch(error){await page.screenshot({path:path.join(out,`owned-failure-${label}.png`),fullPage:true});await writeFile(path.join(out,`owned-failure-${label}.json`),JSON.stringify({message:String(error),requests,unexpected,errors},null,2));throw error;}finally{await context.close();}
 }
 await writeFile(path.join(out,'ordinary-owned-results.json'),JSON.stringify(results,null,2));return results;
}
