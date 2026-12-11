/* Optional first-comment command helpers. No automatic dispatch or retry.
 * Persist only a random command ID and receipt metadata, never draft text,
 * Page labels, access tokens, or plaintext key identity. */
(function(root){'use strict';
 const ordinaryProtocol='ordinary-first-comment-v1';
 const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
 function capability(value){
  const unavailable={available:false,targets:[]};
  if(value?.protocol===ordinaryProtocol){
   if(value.available!==true||value.requestKeyPrefix!=='strict-v1:'||value.immediateOnly!==true||!Array.isArray(value.media)||value.media.join(',')!=='text,single_image_url'||!Array.isArray(value.targets)||value.targets.length>100||!value.targets.every(t=>uuid.test(t?.publishingConnectionId)&&uuid.test(t?.commentsConnectionId)&&/^\d{1,40}$/.test(t?.pageId)))return unavailable;
   return {available:true,protocol:ordinaryProtocol,media:['text','single_image'],targets:value.targets.map(t=>({...t,label:'Page '+t.pageId+' · Comments '+t.commentsConnectionId}))};
  }
  if(value?.available!==true||!Array.isArray(value.targets)||value.targets.length>500||!Array.isArray(value.media)||value.media.length<2||value.media.length>3||new Set(value.media).size!==value.media.length||value.media.some(m=>!['text','single_image','owned_image'].includes(m))||!value.media.includes('text')||!value.media.includes('single_image'))return unavailable;
  const connectionId=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  const valid=t=>t&&typeof t.publishingConnectionId==='string'&&connectionId.test(t.publishingConnectionId)&&typeof t.pageId==='string'&&/^\d{1,40}$/.test(t.pageId)&&typeof t.commentsConnectionId==='string'&&connectionId.test(t.commentsConnectionId)&&typeof t.label==='string'&&t.label.trim().length>0&&t.label.length<=160;
  if(!value.targets.every(valid))return unavailable;
  return {available:true,media:[...value.media],targets:value.targets.map(t=>({publishingConnectionId:t.publishingConnectionId,pageId:t.pageId,commentsConnectionId:t.commentsConnectionId,label:t.label,...(t.ownedImage===true?{ownedImage:true}:{})}))};
 }
 function validate(body,option,available){
  if(!option?.enabled)return null;
  if(available?.available!==true)throw Error('First comments are unavailable. Nothing was sent.');
  if(body.platform!=='facebook'||!body.pageId||!available.targets.some(t=>t.publishingConnectionId===body.connectionId&&t.pageId===body.pageId&&t.commentsConnectionId===option.commentsConnectionId))throw Error('Choose the exact eligible Facebook Page and comments connection. Nothing was sent.');
  if(available.protocol===ordinaryProtocol&&(body.scheduledAt!=null||body.mediaAssetIds!==undefined))throw Error('This text or image URL first comment publishes now only, without uploaded files. Your comment is kept.');
  const text=available.protocol===ordinaryProtocol?String(option.text||''):String(option.text||'').trim();if(!text.trim()||text.length>2000||/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(text))throw Error('Enter a first comment between 1 and 2,000 characters.');
  if(body.mediaAssetIds!==undefined){if(!available.media?.includes('owned_image')||!available.targets.some(t=>t.publishingConnectionId===body.connectionId&&t.pageId===body.pageId&&t.commentsConnectionId===option.commentsConnectionId&&t.ownedImage===true)||!Array.isArray(body.mediaAssetIds)||body.mediaAssetIds.length!==1||!uuid.test(body.mediaAssetIds[0])||(body.mediaUrls?.length??0)>0)throw Error('Choose one eligible uploaded image for this first-comment post. Nothing was sent.');if(body.scheduledAt!==undefined&&body.scheduledAt!==null)throw Error('Uploaded-image first comments currently publish now only. Remove the schedule before continuing.');}
  const media=body.mediaUrls||[];if(media.length>1)throw Error('First comments support one image URL only.');
  if(media.length){let url;try{url=new URL(media[0]);}catch{throw Error('Use an ordinary HTTPS image URL for this first-comment post.');}if(url.protocol!=='https:'||url.username||url.password||url.hash||! /\.(jpe?g|png|webp|gif)$/i.test(url.pathname))throw Error('First comments currently support text or one HTTPS image URL, not video.');}
  return {text,commentsConnectionId:option.commentsConnectionId};
 }
 function description(available,targets){
  const owned=available?.available===true&&available.media?.includes('owned_image')&&Array.isArray(targets)&&targets.some(body=>available.targets.some(t=>t.ownedImage===true&&t.publishingConnectionId===body.connectionId&&t.pageId===body.pageId));
  return 'Facebook Pages only. Add text after the post is confirmed. '+(owned?'Text posts, one HTTPS image URL, or one eligible uploaded image. Uploaded images publish now only; no videos.':'Text posts or one HTTPS image URL; no videos or uploaded files for this selection.');
 }
 function result(value){
  if(value?.protocol===ordinaryProtocol){
   if(value.parentOutcome==='erased')return 'Parent receipt removed. No comment instruction remains visible. Nothing was resent.';
   const parent=value.parentOutcome==='published'?'Post published.':'Post outcome unconfirmed; do not resend.';
   const messages={pending:'First comment pending; parent receipt is separate.',confirmed:'First comment confirmed.',unknown:'First comment unconfirmed; do not resend.',blocked:'First comment blocked; do not repost the parent to retry it.'};
   return parent+' '+(messages[value.firstComment?.state]||'No retained first-comment status.')+' Check status; nothing is retried automatically.';
  }
  if(value?.parentOutcome==='accepted')return 'Post accepted; publication confirmation pending. First comment has not been sent. Check status; do not publish again.';
  if(value?.parentOutcome==='confirmed'){
   if(value.firstComment?.status==='confirmed'&&value.accounting==='confirmed')return 'Post published; first comment confirmed.';
   return 'Post published; comment '+(value.firstComment?.status==='pending'?'pending':'needs attention')+(value.accounting==='pending'?'; accounting pending.':'.')+' Check first-comment status. Do not publish the post again.';
  }
  if(value?.status==='scheduled')return 'Post and first comment scheduled. Check first-comment status; nothing is retried from this screen.';
  if(value?.parentOutcome==='not_sent'&&value.status==='blocked')return 'Post not sent; first-comment command blocked. Check first-comment status before starting another command.';
  return 'Post outcome is not confirmed. Check first-comment status and the native Page before any new command. Nothing will be retried automatically.';
 }
 async function storageKey(scope){if(!root.crypto?.subtle||!root.navigator?.locks)throw Error('A current browser with durable local storage is required.');const digest=await root.crypto.subtle.digest('SHA-256',new TextEncoder().encode(scope));return 'sf-first-comment-command:'+Array.from(new Uint8Array(digest),b=>b.toString(16).padStart(2,'0')).join('');}
 const read=key=>{const raw=root.localStorage.getItem(key);if(!raw)return null;const value=JSON.parse(raw);if(!uuid.test(value.id)||!Array.isArray(value.receipts))throw Error('Existing command state needs review; do not resend.');return value;};
 async function get(scope){return read(await storageKey(scope));}
 async function begin(scope,isCurrent){const key=await storageKey(scope);return root.navigator.locks.request(key,()=>{if(!isCurrent())throw Error('Publishing key changed. Nothing sent.');if(read(key))throw Error('A previous first-comment command is recorded. Check its status or explicitly start a new command; it was not sent again.');const record={id:root.crypto.randomUUID(),receipts:[]};root.localStorage.setItem(key,JSON.stringify(record));return record;});}
 async function record(scope,id,value){
  const key=await storageKey(scope);return root.navigator.locks.request(key,()=>{
   const current=read(key);if(current?.id!==id)throw Error('The command changed before its receipt was saved.');
   const requestKey=typeof value?.requestKey==='string'&&(/^(?:sf-ui-[0-9a-f]{64}|strict-v1:[A-Za-z0-9._:-]{1,118})$/.test(value.requestKey))?value.requestKey:undefined;
   const jobId=typeof value?.jobId==='string'&&value.jobId.length<=128?value.jobId:undefined;
   const allowed=(input,values,fallback)=>values.includes(input)?input:fallback;
   const entry=value?.protocol===ordinaryProtocol?{protocol:ordinaryProtocol,...(requestKey?{requestKey}:{}),...(jobId?{jobId}:{}),parentOutcome:allowed(value.parentOutcome,['published','unknown','erased'],'unknown'),firstComment:undefined,...(value.firstComment&&['pending','confirmed','unknown','blocked'].includes(value.firstComment.state)?{firstComment:{state:value.firstComment.state}}:{})}: {...(requestKey?{requestKey}:{}),...(jobId?{jobId}:{}),status:allowed(value?.status,['scheduled','published','pending','blocked','conflict','unknown'],'unknown'),parentOutcome:allowed(value?.parentOutcome,['not_sent','accepted','confirmed','unknown'],'unknown'),firstComment:{status:allowed(value?.firstComment?.status,['pending','confirmed','blocked','unknown'],'unknown')},accounting:allowed(value?.accounting,['pending','confirmed'],'pending')};
   const index=current.receipts.findIndex(r=>(requestKey&&r.requestKey===requestKey)||(jobId&&r.jobId===jobId));
   if(index>=0)current.receipts[index]={...current.receipts[index],...entry};else current.receipts.push(entry);
   if(current.receipts.length>20)throw Error('Too many command receipts.');root.localStorage.setItem(key,JSON.stringify(current));
  });
 }
 async function clear(scope,id,isCurrent){const key=await storageKey(scope);return root.navigator.locks.request(key,()=>{if(isCurrent()&&read(key)?.id===id){const previous=read(key);const history=JSON.parse(root.localStorage.getItem(key+':history')||'[]');if(!Array.isArray(history))throw Error('Command history needs review.');root.localStorage.setItem(key+':history',JSON.stringify([...history,previous].slice(-20)));root.localStorage.removeItem(key);}});}
 async function sendOrdinary({scope,body,available,isCurrent,request}){
  const comment=validate({...body,platform:'facebook'}, {...body.firstComment,enabled:true},available);
  if(typeof body.text!=='string'||body.text.length>63206||body.text.includes('\0')||(!body.text.trim()&&!body.mediaUrls?.length))throw Error('Enter post text or one HTTPS image URL.');
  const exact={connectionId:body.connectionId,pageId:body.pageId,text:body.text,mediaUrls:[...(body.mediaUrls||[])],firstComment:comment};
  const digest=Array.from(new Uint8Array(await root.crypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify(exact)))),b=>b.toString(16).padStart(2,'0')).join('');
  const key=await storageKey(scope);let admitted=false;
  const command=await root.navigator.locks.request(key,()=>{
   if(!isCurrent())throw Error('Publishing key changed. Nothing sent.');
   const previous=read(key);if(previous){if(previous.protocol!==ordinaryProtocol||previous.digest!==digest)throw Error('An earlier command is retained. Check its status or explicitly start a genuinely new post; nothing was sent.');return previous;}
   const id=root.crypto.randomUUID(),value={id,protocol:ordinaryProtocol,digest,receipts:[{protocol:ordinaryProtocol,requestKey:'strict-v1:'+id,parentOutcome:'unknown'}]};root.localStorage.setItem(key,JSON.stringify(value));admitted=true;return value;
  });
  const requestKey=command.receipts[0].requestKey;let value;
  if(!isCurrent())throw Error('Publishing key changed. Nothing sent.');
  try{const response=await request(admitted?'/v1/publish/strict-comment':'/v1/publish/strict-comment/requests/by-key',{...(admitted?{method:'POST',body:JSON.stringify(exact)}:{}),headers:{'content-type':'application/json','Idempotency-Key':requestKey},cache:'no-store'});if(!response.ok)throw Error('Outcome unavailable');value=await response.json();}
  catch{value={parentOutcome:'unknown'};}
  if(!isCurrent())return null;
  await record(scope,command.id,{...value,protocol:ordinaryProtocol,requestKey});
  return get(scope);
 }
 root.SFFirstComment=Object.freeze({capability,validate,description,result,get,begin,record,clear,sendOrdinary});
})(globalThis);
