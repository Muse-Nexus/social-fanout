/* Ordinary owned media only. No file bytes, names, credentials or signed URLs are persisted. */
(function(root){
  'use strict';
  const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  function canonicalGroup(body){
    const fail=()=>{throw Error('Choose one uploaded file and 1–12 explicit supported destinations. Unsupported comment selections and extra options are rejected. Nothing sent.');};
    const kinds={meta:['facebook',['page']],instagram:['instagram',['account']],threads:['threads',['account']],linkedin:['linkedin',['member','organization']],'linkedin-pages':['linkedin',['organization']],bluesky:['bluesky',['account']]};
    if(!body||Object.keys(body).some(k=>!['protocol','mediaAssetIds','text','targets','scheduledAt','firstComment'].includes(k))||body.protocol!=='ordinary-owned-v2'||typeof body.text!=='string'||body.text.includes('\0')||body.text.length>63206||!Array.isArray(body.mediaAssetIds)||body.mediaAssetIds.length!==1||!uuid.test(body.mediaAssetIds[0])||!Array.isArray(body.targets)||body.targets.length<1||body.targets.length>12)fail();
    if(body.scheduledAt!==undefined&&(typeof body.scheduledAt!=='string'||!Number.isFinite(Date.parse(body.scheduledAt))||new Date(body.scheduledAt).toISOString()!==body.scheduledAt))fail();
    const seen=new Set();
    const targets=body.targets.map(t=>{
      const rule=kinds[t?.provider];
      if(!t||Object.keys(t).some(k=>!['provider','platform','connectionId','targetKind','targetId'].includes(k))||!rule||t.platform!==rule[0]||!rule[1].includes(t.targetKind)||typeof t.connectionId!=='string'||!uuid.test(t.connectionId)||typeof t.targetId!=='string'||!t.targetId.trim()||t.targetId!==t.targetId.trim()||t.targetId.length>512||/[\x00-\x20]/.test(t.targetId)||['me','default'].includes(t.targetId.toLowerCase()))fail();
      const native=JSON.stringify([t.platform,t.targetKind,t.targetId]);if(seen.has(native))fail();seen.add(native);
      return {provider:t.provider,platform:t.platform,connectionId:t.connectionId,targetKind:t.targetKind,targetId:t.targetId};
    }).sort((a,b)=>JSON.stringify(a).localeCompare(JSON.stringify(b)));
    if(body.firstComment!==undefined){const c=body.firstComment,t=targets[0];if(!c||typeof c!=='object'||Array.isArray(c)||Object.keys(c).sort().join(',')!=='commentsConnectionId,text'||!uuid.test(c.commentsConnectionId)||typeof c.text!=='string'||!c.text.trim()||c.text.length>2000||/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(c.text)||targets.length!==1||t.provider!=='meta'||t.platform!=='facebook'||t.targetKind!=='page')throw Error('First comments require one Facebook Page and valid comment text. Nothing sent.');}
    return {protocol:'ordinary-owned-v2',mediaAssetIds:[body.mediaAssetIds[0]],text:body.text,targets,...(body.scheduledAt!==undefined?{scheduledAt:body.scheduledAt}:{}),...(body.firstComment?{firstComment:{commentsConnectionId:body.firstComment.commentsConnectionId,text:body.firstComment.text}}:{})};
  }
  function canonical(body){
    if(body?.protocol==='ordinary-owned-v2')return canonicalGroup(body);
    if(!body||Object.keys(body).some(k=>!['provider','platform','accountId','connectionId','pageId','text','mediaAssetIds','mediaUrls','scheduledAt','dryRun'].includes(k))||body.provider!=='meta'||body.platform!=='facebook'||body.accountId!==body.connectionId||typeof body.connectionId!=='string'||!uuid.test(body.connectionId)||typeof body.pageId!=='string'||!/^\d{1,40}$/.test(body.pageId)||typeof body.text!=='string'||body.text.length>63206||body.text.includes('\0')||!Array.isArray(body.mediaAssetIds)||body.mediaAssetIds.length!==1||!uuid.test(body.mediaAssetIds[0])||!Array.isArray(body.mediaUrls)||body.mediaUrls.length||body.scheduledAt!=null||(body.dryRun!==undefined&&body.dryRun!==false))throw Error('Uploaded files support one Facebook Page, one JPEG, PNG or MP4, and Publish now only. Remove comments, scheduling and additional destinations. Nothing sent.');
    return {provider:'meta',platform:'facebook',accountId:body.connectionId,connectionId:body.connectionId,pageId:body.pageId,text:body.text,mediaAssetIds:[body.mediaAssetIds[0]],mediaUrls:[]};
  }
  function validateFirstComment(body,config,asset){
    if(!body.firstComment)return;
    if(config.firstCommentAvailable!==true||!['image/jpeg','image/png'].includes(asset?.mime)||body.targets.length!==1||!Array.isArray(config.firstCommentTargets)||!config.firstCommentTargets.some(t=>t.pageId===body.targets[0].targetId&&t.commentsConnectionId===body.firstComment.commentsConnectionId))throw Error('This first comment is unavailable for the selected uploaded file and Page. Turn off the selected first comment or restore a supported selection. Nothing sent.');
  }
  function validateSchedule(body,config,asset,now=Date.now()){
    if(body.scheduledAt===undefined)return;
    const at=Date.parse(body.scheduledAt);
    if(config.schedulingSupported!==true||config.immediateOnly!==false||!Number.isSafeInteger(config.minScheduleLeadSeconds)||config.minScheduleLeadSeconds<60||!Number.isSafeInteger(config.maxScheduleDays)||config.maxScheduleDays<1||config.maxScheduleDays>30||!Number.isSafeInteger(config.readLifetimeSeconds)||config.readLifetimeSeconds<1||!Number.isSafeInteger(asset?.retentionExpiresAt)||!Number.isFinite(at)||at<now+config.minScheduleLeadSeconds*1000||at>now+config.maxScheduleDays*86400000||at>asset.retentionExpiresAt-(config.readLifetimeSeconds+90)*1000)throw Error('Choose a supported future time before this uploaded file expires. Nothing sent.');
  }
  async function hash(value){return [...new Uint8Array(await root.crypto.subtle.digest('SHA-256',new TextEncoder().encode(value)))].map(x=>x.toString(16).padStart(2,'0')).join('');}
  function message(value){
    if(value?.aggregate){
      const labels={scheduled:'Scheduled; no destination has been sent yet.',published:'Provider-reported published.',processing:'Processing. Accepted uploads are not confirmed published.',partial:'Some destinations were not sent or did not publish. Review each destination.',not_published:'Not published.',not_sent:'Not sent.',unconfirmed:'Publication is unconfirmed. Check each destination before creating another post.',erased:'No retained destination history remains.'};
      return (value.history_partial?'Remaining history only: ':'')+(labels[value.aggregate]||'Outcome unconfirmed.')+(value.aggregate==='scheduled'&&value.scheduledAt?' Scheduled time: '+value.scheduledAt+'.':'')+' Nothing will be resent automatically.';
    }
    if(value?.outcome==='published'&&value?.status==='published')return 'Published to the selected Facebook Page.';
    if(value?.outcome==='accepted')return 'Facebook accepted the upload and may still be processing it. Publication is not confirmed. Nothing will be resent automatically.';
    return 'Publication outcome is unconfirmed. Check status and the selected destinations before creating another post. Nothing was resent.';
  }
  async function send({scope,body,request,isCurrent=()=>true,storage=root.localStorage}){
    const exact=canonical(body);
    // Asset IDs are fresh server-issued random UUIDs. Their key-scoped digest is
    // stable across tabs/reloads without persisting the key, content or file.
    const prefix=exact.protocol==='ordinary-owned-v2'?'owned-v2:':'owned-v1:';
    const requestKey=prefix+await hash(JSON.stringify([scope,exact.mediaAssetIds[0]]));
    const slot='sf-'+prefix+requestKey.slice(9),digest=await hash(JSON.stringify(exact));
    if(!isCurrent())throw Error('Publishing key changed. Nothing sent.');
    let previous;try{previous=JSON.parse(storage.getItem(slot)||'null');}catch{throw Error('Cannot retain the publishing receipt safely. Nothing sent.');}
    if(previous&&previous.digest!==digest)throw Error('This file already belongs to an earlier publishing command. Check its status; the edited draft was not sent.');
    const retain=value=>{if(exact.protocol==='ordinary-owned-v2'&&uuid.test(value?.commandId||'')){try{storage.setItem(slot,JSON.stringify({digest,started:true,commandId:value.commandId}));}catch{/* Admission cannot be undone; retained request key remains read-only. */}}};
    const headers={'content-type':'application/json','Idempotency-Key':requestKey};
    if(!previous){
      try{storage.setItem(slot,JSON.stringify({digest,started:true}));storage.setItem('sf-owned-last:'+await hash(scope),requestKey);if(JSON.parse(storage.getItem(slot)||'null')?.digest!==digest)throw Error();}catch{throw Error('Cannot retain the publishing receipt safely. Nothing sent.');}
      if(!isCurrent())return null;
      try{const response=await request('/v1/publish',{method:'POST',headers,body:JSON.stringify(exact)});const value=await response.json();if(response.ok){retain(value);return {value,message:message(value),requestKey};}}catch{/* Unknown is read-only from here, never another POST. */}
    }
    if(!isCurrent())return null;
    try{const response=await request('/v1/owned-media/command-status'+(uuid.test(previous?.commandId||'')?'?commandId='+encodeURIComponent(previous.commandId):''),{headers,cache:'no-store'});const value=await response.json();if(response.ok){retain(value);return {value,message:message(value),requestKey};}}catch{/* Do not surface network URLs or server errors. */}
    return {value:null,message:message(null),requestKey};
  }
  async function status({scope,request,storage=root.localStorage}){
    const key=storage.getItem('sf-owned-last:'+await hash(scope));if(!key||!/^owned-v[12]:[0-9a-f]{64}$/.test(key))return null;
    let retained;try{retained=JSON.parse(storage.getItem('sf-'+key)||'null');}catch{/* Request identity is still safe to read. */}
    try{const response=await request('/v1/owned-media/command-status'+(uuid.test(retained?.commandId||'')?'?commandId='+encodeURIComponent(retained.commandId):''),{headers:{'Idempotency-Key':key},cache:'no-store'});const value=await response.json();if(response.ok&&/^owned-v2:/.test(key)&&uuid.test(value?.commandId||'')){try{const current=JSON.parse(storage.getItem('sf-'+key)||'null');storage.setItem('sf-'+key,JSON.stringify({...current,commandId:value.commandId}));}catch{/* Read-only receipt remains useful even if storage fails. */}}return {value:response.ok?value:null,message:message(response.ok?value:null)};}catch{return {message:message(null)};}
  }
  root.SFOwnedMedia=Object.freeze({canonical,validateSchedule,validateFirstComment,send,message,status});
})(globalThis);
