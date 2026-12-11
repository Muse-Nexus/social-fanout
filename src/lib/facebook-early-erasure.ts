import type {LifecycleRpc} from './facebook-lifecycle-coordinator.js';
export const FACEBOOK_ERASURE_PROVIDERS=new Set(['meta','facebook','facebook_comments','facebook_messages']);
export type FacebookEraseScope={kind:'disconnect';connectionId:string;keyFingerprint:string}|{kind:'provider_deletion';appId:string;providers:string[];providerUserId:string;includePlatformAccountIds:boolean;requestDigest:string};
export type FacebookEraseReceipt={protocolVersion:1;handled:true;operationId:string;policyStatus:'within_window'|'requires_resolution';state:'pending'|'completed';localErasureComplete:boolean;externalOutcomeUnknown:boolean;counts:{connections:number;jobs:number;engagementEvents:number}};
export type FacebookEraseResult={protocolVersion:1;handled:false}|FacebookEraseReceipt;
export interface FacebookEarlyErasure{erase(scope:FacebookEraseScope):Promise<FacebookEraseResult>;status(operationId:string,scope:FacebookEraseScope):Promise<FacebookEraseResult>;}
const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i,hex=/^[a-f0-9]{64}$/;
const safe=(v:unknown,max=256):v is string=>typeof v==='string'&&v.length>0&&v.length<=max&&!/[\x00-\x1f\x7f]/u.test(v);
function parse(raw:unknown):FacebookEraseResult{
 if(!raw||typeof raw!=='object'||Array.isArray(raw))throw Error('facebook_erase_invalid_receipt');const r=raw as FacebookEraseReceipt;
 if(r.protocolVersion!==1)throw Error('facebook_erase_invalid_receipt');
 if((raw as {handled:boolean}).handled===false&&Object.keys(raw).length===2)return{protocolVersion:1,handled:false};
 if(r.handled!==true||!['within_window','requires_resolution'].includes(r.policyStatus)||!uuid.test(r.operationId)||!['pending','completed'].includes(r.state)||typeof r.localErasureComplete!=='boolean'||typeof r.externalOutcomeUnknown!=='boolean'||!r.counts||typeof r.counts!=='object'||Object.keys(r.counts).sort().join(',')!=='connections,engagementEvents,jobs'||Object.values(r.counts).some(n=>!Number.isSafeInteger(n)||n<0)||r.state==='completed'&&(!r.localErasureComplete||r.externalOutcomeUnknown||r.policyStatus!=='within_window'))throw Error('facebook_erase_invalid_receipt');
 return {protocolVersion:1,handled:true,operationId:r.operationId,policyStatus:r.policyStatus,state:r.state,localErasureComplete:r.localErasureComplete,externalOutcomeUnknown:r.externalOutcomeUnknown,counts:{...r.counts}};
}
/** Always present behind guarded lifecycle. Missing policy holds, never falls through to legacy purge. */
export function createFacebookEarlyErasure(rpc:LifecycleRpc,policyVersion?:string):FacebookEarlyErasure{
 const input=(scope:FacebookEraseScope)=>{if(!safe(policyVersion,128))throw Error('facebook_erase_policy_unavailable');
  if(scope.kind==='disconnect'){if(!uuid.test(scope.connectionId)||!hex.test(scope.keyFingerprint))throw Error('facebook_erase_invalid_scope');return{kind:scope.kind,connectionId:scope.connectionId,keyFingerprint:scope.keyFingerprint,policyVersion};}
  if(scope.kind!=='provider_deletion'||typeof scope.appId!=='string'||!/^\d{1,40}$/.test(scope.appId)||!Array.isArray(scope.providers)||scope.providers.length<1||scope.providers.length>4||new Set(scope.providers).size!==scope.providers.length||scope.providers.some(p=>!FACEBOOK_ERASURE_PROVIDERS.has(p))||!safe(scope.providerUserId)||typeof scope.includePlatformAccountIds!=='boolean'||!hex.test(scope.requestDigest))throw Error('facebook_erase_invalid_scope');
  return{kind:scope.kind,appId:scope.appId,providers:[...scope.providers].sort(),providerUserId:scope.providerUserId,includePlatformAccountIds:scope.includePlatformAccountIds,requestDigest:scope.requestDigest,policyVersion};};
 const call=async(name:string,args:Record<string,unknown>)=>{try{return await rpc(name,args);}catch{throw Error('facebook_erase_outcome_unconfirmed');}};
 return{
  async erase(scope){const p=input(scope);const ready=await call('fb_erase_readiness',{p_policy_version:policyVersion}) as Record<string,unknown>;if(!ready||ready.protocolVersion!==1||ready.ready!==true||ready.policyVersion!==policyVersion)throw Error('facebook_erase_policy_unavailable');
   const begun=parse(await call('fb_erase_begin',{p_input:p}));if(!begun.handled||begun.state==='completed')return begun;
   const final=parse(await call('fb_erase_finalize',{p_operation_id:begun.operationId,p_input:p}));if(!final.handled||final.operationId!==begun.operationId)throw Error('facebook_erase_invalid_receipt');return final;
  },
  async status(operationId,scope){if(!uuid.test(operationId))throw Error('facebook_erase_invalid_scope');const r=parse(await call('fb_erase_status',{p_operation_id:operationId,p_input:input(scope)}));if(!r.handled||r.operationId!==operationId)throw Error('facebook_erase_invalid_receipt');return r;},
 };
}
