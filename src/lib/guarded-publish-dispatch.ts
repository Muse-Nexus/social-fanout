/** Shared guarded orchestration. Authority/counters remain exclusively in PublishQuota. */
import type {PublishRequest,PublishResult} from '../adapters/types.js';
import type {PublishQuota,QuotaScope,QuotaReceipt,QuotaReserved,QuotaDispatch,QuotaNoSendReason} from './publish-quota.js';
import type {XUsageStore} from './x-usage-store.js';
import {writeOperationalLog} from './operational-log.js';
export type GuardedPublishOutcome={accepted:true;result:PublishResult;quota?:QuotaReceipt}|{accepted:false;code:string;quota?:QuotaReceipt;unknown:boolean};
export async function guardedPublishDispatch(input:{quota:PublishQuota;scope:QuotaScope;immutableRequest:unknown;request:PublishRequest;send:()=>Promise<PublishResult>;xUsageStore?:XUsageStore;beforeSend?:()=>boolean;now?:()=>number}):Promise<GuardedPublishOutcome>{
 const {quota,scope}=input;let admission:QuotaReserved;
 const dispatchAllowed=()=>quota.allowDispatch!==false&&(!input.beforeSend||input.beforeSend());
 if(!dispatchAllowed())return {accepted:false,code:'publish_guard_held',unknown:false};
 try {const a=await quota.admit(scope,input.immutableRequest);if(a.status!=='reserved'&&a.status!=='existing'&&['quota_billing_inactive','quota_capacity_exhausted'].includes(a.code))return rejectGuardedNoSend(quota,scope,input.immutableRequest,a.code);if(a.status!=='reserved')return {accepted:false,code:a.status==='existing'?'publish_quota_existing':a.code,...(a.status==='existing'?{quota:a.receipt}:{}),unknown:a.status==='existing'&&['dispatched','unknown'].includes(a.receipt.state)};admission=a;}
 catch{return {accepted:false,code:'publish_quota_admission_pending',unknown:false};}
 if(!dispatchAllowed()){await quota.cancel(admission).catch(()=>undefined);return {accepted:false,code:'publish_guard_held',unknown:false};}
 // One durable quota operation is also the exact X reservation identity.
 let xReserved=false;
 if(input.request.platform==='twitter'){
  if(!input.xUsageStore){await quota.cancel(admission).catch(()=>undefined);return {accepted:false,code:'x_usage_unavailable',unknown:false};}
  try {const x=await input.xUsageStore.reserve({apiKeyId:scope.keyId,reservationId:admission.operationId,text:input.request.text});if(!x.ok){if(['x_link_credits_required','x_text_limit_exceeded'].includes(x.code))return rejectGuardedNoSend(quota,scope,input.immutableRequest,x.code,admission.admissionToken);await quota.cancel(admission).catch(()=>undefined);return {accepted:false,code:x.code,unknown:false};}if(x.reservationId!==admission.operationId)throw Error('x_binding_mismatch');xReserved=true;}
  catch{await quota.cancel(admission).catch(()=>undefined);return {accepted:false,code:'x_usage_reservation_pending',unknown:false};}
 }
 if(xReserved){
  try{const bound=await quota.bindX(admission);if(bound.status!=='bound'||bound.operationId!==admission.operationId)return {accepted:false,code:'x_usage_binding_pending',unknown:false};}
  catch{return {accepted:false,code:'x_usage_binding_pending',unknown:false};}
 }
 const releaseBeforeSend=async()=>{const canceled=await quota.cancel(admission).catch(()=>undefined);if(xReserved&&canceled?.operationId===admission.operationId&&canceled.state==='released')await input.xUsageStore!.release(admission.operationId).catch(()=>undefined);};
 if(!dispatchAllowed()){await releaseBeforeSend();return {accepted:false,code:'publish_guard_disabled',unknown:false};}
 let dispatch:QuotaDispatch;
 try {const d=await quota.begin(admission);if(d.status!=='dispatch'){if(d.status!=='existing'&&['quota_billing_inactive','quota_capacity_exhausted'].includes(d.code))return rejectGuardedNoSend(quota,scope,input.immutableRequest,d.code,admission.admissionToken);if(d.status!=='existing')await releaseBeforeSend();return {accepted:false,code:d.status==='existing'?'publish_quota_existing':d.code,...(d.status==='existing'?{quota:d.receipt}:{}),unknown:d.status==='existing'&&['dispatched','unknown'].includes(d.receipt.state)};}dispatch=d;}
 catch{return {accepted:false,code:'publish_quota_dispatch_pending',unknown:true};} // Lost begin: do not release X or infer no dispatch.
 let result:PublishResult;
 try {
  const now=(input.now??Date.now)();if(!Number.isSafeInteger(now)||!Number.isSafeInteger(dispatch.expiresAt)||dispatch.expiresAt<=now||dispatch.expiresAt>now+120000||!dispatchAllowed())throw Error('dispatch_not_current');
  result=await input.send();
  if(result?.ok!==true||typeof result.provider!=='string'||!/^[A-Za-z0-9_-]{1,80}$/.test(result.provider)||typeof result.providerPostId!=='string'||!result.providerPostId||result.providerPostId.length>512||/[\x00-\x1f\x7f]/.test(result.providerPostId)||!['published','queued'].includes(result.status))throw Error('invalid_provider_receipt');
 }catch{let receipt:QuotaReceipt|undefined;try{receipt=await quota.unknown(dispatch);}catch{}return {accepted:false,code:'publish_outcome_pending',unknown:true,...(receipt?{quota:receipt}:{})};}
 // Provider acceptance is irreversible here. Accounting/credit errors never enter a post-failure catch.
 let receipt:QuotaReceipt|undefined;
 try {const settlement=await quota.accept(dispatch,{provider:result.provider,providerPostId:result.providerPostId,status:result.status});receipt=settlement.receipt;}
 catch{writeOperationalLog('error','guarded_publish_accounting_pending');}
 if(xReserved)await input.xUsageStore!.commit(admission.operationId).catch(()=>writeOperationalLog('error','guarded_publish_x_accounting_pending'));
 return {accepted:true,result,...(receipt?{quota:receipt}:{})};
}

/** Persist definitive no-send decisions before exposing them; uncertainty never implies retry. */
export async function rejectGuardedNoSend(quota:PublishQuota,scope:QuotaScope,immutableRequest:unknown,reason:string,admissionToken?:string):Promise<Extract<GuardedPublishOutcome,{accepted:false}>>{
 // Strict commands already have a permanent non-retryable key claim; they are not mapped intake.
 if(scope.kind==='strict')return {accepted:false,code:reason,unknown:false};
 if(!['quota_billing_inactive','quota_capacity_exhausted','owned_media_changed','x_link_credits_required','x_text_limit_exceeded','validation_failed'].includes(reason))return {accepted:false,code:'publish_no_send_decision_pending',unknown:false};
 try{const decision=await quota.rejectUndispatched(scope,immutableRequest,reason as QuotaNoSendReason,admissionToken);if(decision.status==='rejected'&&decision.jobId===scope.jobId)return {accepted:false,code:reason,unknown:false};}catch{}
 return {accepted:false,code:'publish_no_send_decision_pending',unknown:false};
}
