// Normal Chrome fixture only: authenticated content and provider history are mocked.
import assert from 'node:assert/strict';
import path from 'node:path';
export async function verifyOwnedPostsPreview({page,base,out,label,imageFile,videoFile,imageAssetId,videoAssetId,connectionId}){
 assert.ok(imageAssetId&&videoAssetId,'reuse IDs from actual synthetic uploads, not a new user upload');
 const key=await page.evaluate(()=>localStorage.getItem('spa_key'));
 const reads=[];let expired=false;
 const asset=(assetId,file)=>({assetId,mime:file.mimeType,bytes:file.buffer.length,state:'retained'});
 const now='2026-11-02T08:00:00.000Z';
 const posts=[
  {jobId:'owned-preview-image-a',provider:'meta',platform:'facebook',accountId:connectionId,status:'published',text:'One uploaded image, retained for two destination receipts.',createdAt:now,updatedAt:now,mediaUrls:[],ownedMedia:[asset(imageAssetId,imageFile)]},
  {jobId:'owned-preview-image-b',provider:'threads',platform:'threads',accountId:connectionId,status:'action_required',text:'Unconfirmed destination — the same uploaded image.',createdAt:now,updatedAt:now,mediaUrls:[],ownedMedia:[asset(imageAssetId,imageFile)]},
  {jobId:'owned-preview-video',provider:'meta',platform:'facebook',accountId:connectionId,status:'queued',text:'Video accepted; publication not confirmed.',createdAt:now,updatedAt:now,mediaUrls:[],ownedMedia:[asset(videoAssetId,videoFile)]},
 ];
 const history=async route=>route.fulfill({contentType:'application/json',body:JSON.stringify({posts})});
 const content=async route=>{
  const req=route.request(),id=new URL(req.url()).pathname.split('/').at(-2);reads.push({id,owner:req.headers()['x-api-key']});
  if(req.headers()['x-api-key']!==key||![imageAssetId,videoAssetId].includes(id))return route.fulfill({status:404,contentType:'application/json',body:'{"error":"not_found"}'});
  if(expired)return route.fulfill({status:410,contentType:'application/json',body:'{"error":"media_expired"}'});
  const file=id===imageAssetId?imageFile:videoFile;
  return route.fulfill({status:200,contentType:file.mimeType,headers:{'content-length':String(file.buffer.length),'cache-control':'private, no-store','x-content-type-options':'nosniff'},body:file.buffer});
 };
 await page.route('**/dashboard/api/posts*',history);await page.route('**/v1/owned-media/assets/*/content',content);
 try{
  await page.locator('.nav-item[data-section="posts"]').click();
  // Navigation starts its own history load; await that render, not a pre-navigation load.
  await page.waitForFunction(id=>document.querySelectorAll('#posts-list [data-owned-preview="'+id+'"]').length===2,imageAssetId);
  const images=page.locator('#posts-list [data-owned-preview="'+imageAssetId+'"]');assert.equal(await images.count(),2);
  for(let i=0;i<2;i++){await images.nth(i).scrollIntoViewIfNeeded();await page.waitForFunction(({id,index})=>{const img=document.querySelectorAll('[data-owned-preview="'+id+'"]')[index]?.querySelector('img');return img?.complete&&img.naturalWidth>0&&img.naturalWidth<=1024&&img.naturalHeight<=1024;},{id:imageAssetId,index:i});}
  assert.equal(reads.filter(r=>r.id===videoAssetId).length,0,'video bytes are not eagerly fetched');
  const video=page.locator('#posts-list [data-owned-preview="'+videoAssetId+'"]');await video.getByRole('button',{name:'Load video preview'}).click();
  await page.waitForFunction(id=>{const v=document.querySelector('[data-owned-preview="'+id+'"] video');return v?.readyState>=1&&v.videoWidth>0&&v.duration>0;},videoAssetId);
  assert.ok(await video.locator('video').evaluate(v=>v.controls));await page.screenshot({path:path.join(out,`owned-posts-retained-${label}.png`),fullPage:true,animations:'disabled'});
  await page.reload();await page.locator('.nav-item[data-section="posts"]').click();await images.first().scrollIntoViewIfNeeded();await page.waitForFunction(id=>{const img=document.querySelector('[data-owned-preview="'+id+'"] img');return img?.complete&&img.naturalWidth>0;},imageAssetId);
  assert.ok(reads.every(r=>r.owner===key));
  // Same real handler, original metadata and newly expired authenticated bytes.
  expired=true;await page.evaluate(()=>loadPosts());await images.first().scrollIntoViewIfNeeded();await images.first().getByText('Uploaded file expired',{exact:true}).waitFor();
  assert.equal(await images.first().locator('img').count(),0);await page.screenshot({path:path.join(out,`owned-posts-expired-${label}.png`),fullPage:true,animations:'disabled'});
  return {passed:true,syntheticOnly:true,nativeAcceptance:false,retainedImageDecoded:true,normal12MPResized:true,retainedVideoDecoded:true,sharedImageCards:2,reloadImageDecoded:true,expiredLabel:true,authenticatedReads:reads.length};
 }finally{await page.unroute('**/dashboard/api/posts*',history);await page.unroute('**/v1/owned-media/assets/*/content',content);await page.locator('.nav-item[data-section="publish"]').click();}
}

// Separate immutable single-Page parent from the shared-asset preview scenario.
export async function verifyOwnedCommentHistory({page,out,label,assetId,imageFile,connectionId}){
 const owner=await page.evaluate(()=>localStorage.getItem('spa_key'));
 const parent={jobId:'oow2_50000000-0000-4000-8000-000000000001',provider:'meta',platform:'facebook',accountId:connectionId,status:'published',text:'Synthetic retained single-Page comment parent.',createdAt:'2026-11-02T08:00:00.000Z',updatedAt:'2026-11-02T08:00:00.000Z',mediaUrls:[],ownedMedia:[{assetId,mime:imageFile.mimeType,bytes:imageFile.buffer.length,state:'retained'}],firstComment:{state:'pending'}};
 const history=route=>route.fulfill({contentType:'application/json',body:JSON.stringify({posts:[parent]})});
 const content=route=>{assert.equal(route.request().headers()['x-api-key'],owner);return route.fulfill({contentType:imageFile.mimeType,headers:{'content-length':String(imageFile.buffer.length),'cache-control':'private, no-store'},body:imageFile.buffer});};
 await page.route('**/dashboard/api/posts*',history);await page.route('**/v1/owned-media/assets/'+assetId+'/content',content);
 try{
  await page.locator('.nav-item[data-section="posts"]').click();const card=page.locator('#posts-list .post-review-card');await card.getByText('First comment pending; parent receipt is separate',{exact:true}).waitFor();assert.equal(await card.locator('.post-status').textContent(),'published');await card.getByRole('button',{name:'Open receipt',exact:true}).click();assert.match(await page.locator('#post-flight-deck').textContent(),/First comment pending; parent receipt is separate/);await page.locator('#post-flight-deck').getByRole('button',{name:'Close receipt',exact:true}).click();await page.screenshot({path:path.join(out,`owned-comment-history-pending-${label}.png`),fullPage:true,animations:'disabled'});
  for(const state of ['confirmed','unknown','blocked']){parent.firstComment={state};await page.evaluate(()=>loadPosts());await page.waitForFunction(state=>document.querySelector('#posts-list .post-owned-comment-status')?.dataset.ownedCommentState===state,state);assert.equal(await card.locator('.post-status').textContent(),'published');}
  parent.firstComment={state:'unknown'};await page.reload();await page.locator('.nav-item[data-section="posts"]').click();await card.getByText('First comment unconfirmed; do not resend',{exact:true}).waitFor();assert.equal(await card.getByRole('button',{name:/retry.*comment/i}).count(),0);await page.screenshot({path:path.join(out,`owned-comment-history-unknown-${label}.png`),fullPage:true,animations:'disabled'});
  delete parent.firstComment;await page.evaluate(()=>loadPosts());assert.equal(await card.locator('.post-owned-comment-status').count(),0,'erased comment projection leaves no comment indicator');assert.equal(await card.locator('.post-status').textContent(),'published');
  return {passed:true,syntheticOnly:true,nativeAcceptance:false,separateParentAndComment:true,unknownReloadReadOnly:true,erasedCommentAbsent:true};
 }finally{
  // Keep the exact authenticated content mock until the old Posts document and
  // its queued lazy-preview observers are gone. Removing it first leaks a valid
  // final-render fetch into the outer fixture's unexpected-request guard.
  await page.unroute('**/dashboard/api/posts*',history);
  await page.reload();
  await page.locator('.nav-item[data-section="publish"]').click();
  await page.unroute('**/v1/owned-media/assets/'+assetId+'/content',content);
 }
}
