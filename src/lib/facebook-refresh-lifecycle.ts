import {createFacebookRefreshSemanticValidator,type FacebookSemanticAuthority,type FacebookRefreshChildBinding,type FacebookRefreshSemanticEvidence} from './facebook-refresh-semantics.js';
import {randomUUID} from 'node:crypto';
import type {LifecycleRpc} from './facebook-lifecycle-coordinator.js';
export type FacebookRefreshCapture={operationId:string;ownerId:string;keyId:string;keyFingerprint:string;connectionId:string;epoch:number;connectionVersion:string;credentials:Record<string,unknown>;expiresAt:string;semanticAuthority?:FacebookSemanticAuthority};
export type FacebookRefreshRequestScope={keyId:string;keyFingerprint:string;ownerId:string};
export interface FacebookRefreshLifecycle {
 capture(connectionId:string,lane:'comments'|'messages',scope:FacebookRefreshRequestScope):Promise<FacebookRefreshCapture|undefined>;
 beginChild(operationId:string,childId:string,binding?:FacebookRefreshChildBinding):Promise<{allowed:boolean;expiresAt?:string}>;
 settleChild(operationId:string,childId:string,outcome:'received'|'unknown'):Promise<{status:'received'|'unknown'|'blocked'}>;
 recordSemanticChild?(operationId:string,childId:string,evidence:FacebookRefreshSemanticEvidence):Promise<{status:'validated_success'|'blocked'|'unknown'}>;
 sealChildren?(operationId:string,childIds:string[]):Promise<{sealed:boolean}>;
 finish(operationId:string,patch:Record<string,unknown>|null,outcome:'commit'|'failed'):Promise<{status:'committed'|'blocked'|'unknown'|'failed'|'obsolete_known';credentials?:Record<string,unknown>}>;
}
const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
function record(v:unknown):Record<string,unknown>{if(!v||typeof v!=='object'||Array.isArray(v))throw Error('facebook_refresh_invalid_result');return v as Record<string,unknown>;}
function text(v:unknown,max=256):string{if(typeof v!=='string'||!v.length||v.length>max||/[\x00-\x1f\x7f]/u.test(v))throw Error('facebook_refresh_invalid_result');return v;}
function id(v:unknown):string{const s=text(v);if(!uuid.test(s))throw Error('facebook_refresh_invalid_result');return s;}
function date(v:unknown):string{const s=text(v,40);if(!Number.isFinite(Date.parse(s)))throw Error('facebook_refresh_invalid_result');return s;}
function credentials(v:unknown):Record<string,unknown>{const r=record(v);if(JSON.stringify(r).length>48000)throw Error('facebook_refresh_invalid_result');return JSON.parse(JSON.stringify(r)) as Record<string,unknown>;}
function freeze<T>(v:T):T{if(v&&typeof v==='object'){for(const x of Object.values(v))freeze(x);Object.freeze(v);}return v;}
function semanticAuthority(value:unknown):FacebookSemanticAuthority {
 const r=record(value);const sets=(v:unknown)=>{if(!Array.isArray(v)||v.length>5000||v.some(x=>typeof x!=='string'||!x.length||x.length>256)||new Set(v).size!==v.length)throw Error('facebook_refresh_invalid_result');return [...v] as string[];};
 const revision=(v:unknown)=>{if(!Number.isSafeInteger(v)||(v as number)<0)throw Error('facebook_refresh_invalid_result');return v as number;};
 if(r.lane!=='comments'&&r.lane!=='messages')throw Error('facebook_refresh_invalid_result');
 return {lineageId:id(r.lineageId),consentId:id(r.consentId),semanticRevision:revision(r.semanticRevision),credentialRevision:revision(r.credentialRevision),keyRevision:revision(r.keyRevision),lineageCredentialRevision:revision(r.lineageCredentialRevision),appId:text(r.appId),subjectId:text(r.subjectId),pageIds:sets(r.pageIds),scopes:sets(r.scopes),lane:r.lane};
}
export function createFacebookRefreshLifecycle(rpc:LifecycleRpc):FacebookRefreshLifecycle {
 const call=async(name:string,args:Record<string,unknown>)=>{try{return await rpc(name,args);}catch{throw Error('facebook_refresh_unavailable');}};
 return {
  async capture(connectionId,lane,scope){id(scope.ownerId);text(scope.keyId);text(scope.keyFingerprint);const raw=await call('fb_refresh_capture',{p_connection_id:connectionId,p_lane:lane,p_expected_key_id:scope.keyId,p_expected_fingerprint:scope.keyFingerprint,p_expected_owner_id:scope.ownerId});if(raw===null)return undefined;const r=record(raw);if(!Number.isSafeInteger(r.epoch)||(r.epoch as number)<0)throw Error('facebook_refresh_invalid_result');const result={operationId:id(r.operationId),ownerId:id(r.ownerId),keyId:text(r.keyId),keyFingerprint:text(r.keyFingerprint),connectionId:id(r.connectionId),epoch:r.epoch as number,connectionVersion:date(r.connectionVersion),credentials:credentials(r.credentials),expiresAt:date(r.expiresAt),...(r.semanticAuthority===undefined?{}:{semanticAuthority:semanticAuthority(r.semanticAuthority)})};if(result.semanticAuthority&&result.semanticAuthority.lane!==lane)throw Error('facebook_refresh_invalid_result');if(result.connectionId!==connectionId||result.ownerId!==scope.ownerId||result.keyId!==scope.keyId||result.keyFingerprint!==scope.keyFingerprint)throw Error('facebook_refresh_invalid_result');return freeze(result);},
  async beginChild(operationId,childId,binding){const r=record(await call('fb_refresh_begin_child',{p_operation_id:operationId,p_child_id:childId,...(binding?{p_kind:binding.kind,p_binding_hash:binding.requestDigest,p_ordinal:binding.ordinal}:{})}));if(r.allowed===false)return {allowed:false};if(r.allowed!==true)throw Error('facebook_refresh_invalid_result');return {allowed:true,expiresAt:date(r.expiresAt)};},
  async settleChild(operationId,childId,outcome){const r=record(await call('fb_refresh_settle_child',{p_operation_id:operationId,p_child_id:childId,p_outcome:outcome}));if(!['received','unknown','blocked'].includes(String(r.status)))throw Error('facebook_refresh_invalid_result');return {status:r.status as 'received'|'unknown'|'blocked'};},
  async recordSemanticChild(operationId,childId,evidence){const r=record(await call('fb_refresh_record_semantic_child',{p_operation_id:operationId,p_child_id:childId,p_kind:evidence.kind,p_binding_hash:evidence.requestDigest,p_ordinal:evidence.ordinal,p_evidence:evidence}));if(!['validated_success','blocked','unknown'].includes(String(r.status)))throw Error('facebook_refresh_invalid_result');return {status:r.status as 'validated_success'|'blocked'|'unknown'};},
  async sealChildren(operationId,childIds){const r=record(await call('fb_refresh_seal_children',{p_operation_id:operationId,p_child_ids:childIds}));if(typeof r.sealed!=='boolean')throw Error('facebook_refresh_invalid_result');return {sealed:r.sealed};},
  async finish(operationId,patch,outcome){const r=record(await call('fb_refresh_finish',{p_operation_id:operationId,p_patch:patch,p_outcome:outcome}));if(!['committed','blocked','unknown','failed','obsolete_known'].includes(String(r.status)))throw Error('facebook_refresh_invalid_result');if(r.status==='committed'&&r.credentials!==undefined)return {status:'committed',credentials:credentials(r.credentials)};if('credentials' in r)throw Error('facebook_refresh_invalid_result');return {status:r.status as 'committed'|'blocked'|'unknown'|'failed'|'obsolete_known'};},
 };
}
/** A received child means a bounded HTTP body arrived, NOT semantic provider success. */
export function createCapturedFacebookRefreshTransport(authority:FacebookRefreshLifecycle,capture:FacebookRefreshCapture,transport:typeof fetch,now:()=>number=Date.now,expiryBase:number=now()):{fetchImpl:typeof fetch;seal:()=>Promise<void>;close:()=>Promise<void>} {
 let dispatched=0,sealed=false,failed=false;const childIds:string[]=[];const pending=new Set<Promise<unknown>>();
 const validator=capture.semanticAuthority?createFacebookRefreshSemanticValidator(capture.semanticAuthority,String(capture.credentials.userAccessToken),()=>expiryBase):undefined;
 const perform:typeof fetch=async(resource,init)=>{
  if(sealed||failed)throw Error('facebook_refresh_children_sealed');
  if((init?.method??'GET').toUpperCase()!=='GET'||init?.body!=null||(resource instanceof Request&&(resource.method.toUpperCase()!=='GET'||resource.body!==null)))throw Error('facebook_refresh_invalid_method');
  const url=new URL(resource instanceof Request?resource.url:String(resource));
  // Every pagination/fallback child must retain the same trusted Graph origin.
  if(url.protocol!=='https:'||url.hostname!=='graph.facebook.com'||url.port||url.username||url.password||url.hash)throw Error('facebook_refresh_invalid_destination');
  const time=now(),deadline=Date.parse(capture.expiresAt);
  if(!Number.isFinite(time)||!Number.isFinite(deadline)||deadline<=time||deadline-time>120000||++dispatched>128)throw Error('facebook_refresh_expired');
  const binding=validator?.bind(url);
  const childId=randomUUID();childIds.push(childId);const admission=await authority.beginChild(capture.operationId,childId,binding);
  const remaining=Math.min(deadline,Date.parse(admission.expiresAt??''))-now();
  if(!admission.allowed||!Number.isFinite(remaining)||remaining<=0||remaining>120000)throw Error('facebook_refresh_child_blocked');
  try{
   const signal=AbortSignal.any([AbortSignal.timeout(Math.max(1,Math.min(10000,Math.floor(remaining)))),...(init?.signal?[init.signal]:[])]);
   const response=await transport(resource,{...init,redirect:'error',signal});
   if(response.redirected||response.status>=300&&response.status<400){await response.body?.cancel();throw Error('facebook_refresh_redirect_rejected');}
   const chunks:Uint8Array[]=[];let count=0;
   if(response.body){const reader=response.body.getReader();try{while(true){const part=await reader.read();if(part.done)break;count+=part.value.byteLength;if(count>1048576)throw Error('facebook_refresh_response_too_large');chunks.push(part.value);}}finally{await reader.cancel().catch(()=>{});reader.releaseLock();}}
   const bytes=new Uint8Array(count);let offset=0;for(const chunk of chunks){bytes.set(chunk,offset);offset+=chunk.byteLength;}
   if((await authority.settleChild(capture.operationId,childId,'received')).status!=='received')throw Error('facebook_refresh_child_unsettled');
   if(validator&&binding){const evidence=validator.validate(binding,bytes,response.status);if(!authority.recordSemanticChild||(await authority.recordSemanticChild(capture.operationId,childId,evidence)).status!=='validated_success')throw Error('facebook_refresh_semantic_unsettled');}
   return new Response(count?bytes:null,{status:response.status,headers:response.headers});
  }catch{await authority.settleChild(capture.operationId,childId,'unknown').catch(()=>{});throw Error('facebook_refresh_child_unknown');}
 };
 return {
  fetchImpl:(resource,init)=>{const promise=perform(resource,init);pending.add(promise);void promise.catch(()=>{failed=true;}).finally(()=>pending.delete(promise));return promise;},
  async close(){sealed=true;await Promise.allSettled([...pending]);},
  async seal(){sealed=true;if(failed)throw Error('facebook_refresh_child_unknown');const outcomes=await Promise.allSettled([...pending]);if(failed||outcomes.some(x=>x.status==='rejected'))throw Error('facebook_refresh_child_unknown');if(validator){validator.assertComplete();if(!authority.sealChildren||(await authority.sealChildren(capture.operationId,childIds)).sealed!==true)throw Error('facebook_refresh_children_unsealed');}},
 };
}
/** Legacy transport-only compatibility; semantic callers must use and seal the session. */
export function capturedFacebookRefreshFetch(authority:FacebookRefreshLifecycle,capture:FacebookRefreshCapture,transport:typeof fetch,now:()=>number=Date.now):typeof fetch{return createCapturedFacebookRefreshTransport(authority,capture,transport,now).fetchImpl;}
