/** Unmounted v2 candidate: one shared lifecycle barrier, no historical bridge or runtime mount. */
import {entitlementsForBilling,billingHasGraceRemaining,isBillingStatusPublishable,type ApiKeyBillingMetadata} from './api-key-store.js';
import {parseFacebookEngagementConnectionCredentials} from '../providers/facebook-engagement.js';
import type {DurableCommentStore,DurableCommentBinding,DurableCommentAdmission} from './facebook-first-comment-durable.js';

export type FirstCommentSemanticBinding={ownerId:string;keyId:string;keyFingerprint:string;connectionId:string;lineageId:string;consentId:string;semanticRevision:number;appId:string;subjectId:string;lane:'comments';pageIds:string[];scopes:string[]};
export type FirstCommentAuthorityEnvelope={protocolVersion:2;barrier:'fb_lifecycle_private';semanticBinding?:FirstCommentSemanticBinding;credentialRevision?:number;lineageCredentialRevision?:number;customerOwnerId:string;providerFamily:'facebook';epoch:number;operationId:string;keyRecordId:string;keyFingerprint:string;connectionId:string;grantVersion:string;authoritySnapshotHash:string;admissionExpiresAt:number};

const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/iu;
const hash=/^[a-f0-9]{64}$/u;
const safeText=(v:unknown,max=256):v is string=>typeof v==='string'&&v.length>0&&v.length<=max&&!/[\x00-\x1f\x7f]/u.test(v);
const safeRevision=(v:unknown):v is number=>typeof v==='number'&&Number.isSafeInteger(v)&&v>=0;
function canonical(value:unknown):string{if(value===null||typeof value!=='object')return JSON.stringify(value);if(Array.isArray(value))return '['+value.map(canonical).join(',')+']';return '{'+Object.entries(value as Record<string,unknown>).sort(([a],[b])=>a.localeCompare(b)).map(([k,v])=>JSON.stringify(k)+':'+canonical(v)).join(',')+'}';}
function sameSet(a:readonly string[],b:readonly string[]):boolean{return canonical([...new Set(a)].sort())===canonical([...new Set(b)].sort());}
function validSemantic(value:unknown):value is FirstCommentSemanticBinding {
 if(!value||typeof value!=='object'||Array.isArray(value))return false;const s=value as FirstCommentSemanticBinding;
 return uuid.test(s.ownerId)&&uuid.test(s.lineageId)&&uuid.test(s.consentId)&&[s.keyId,s.keyFingerprint,s.connectionId,s.appId,s.subjectId].every(v=>safeText(v))&&safeRevision(s.semanticRevision)&&s.lane==='comments'&&[s.pageIds,s.scopes].every(v=>Array.isArray(v)&&v.length>0&&v.length<=5000&&v.every(x=>safeText(x))&&new Set(v).size===v.length);
}
function frozenCopy<T>(value:T):T{const copy=structuredClone(value);const seen=new WeakSet<object>();const freeze=(v:unknown):void=>{if(v&&typeof v==='object'&&!seen.has(v)){seen.add(v);for(const child of Object.values(v))freeze(child);Object.freeze(v);}};freeze(copy);return copy;}
function sharedProtocol(v:unknown):boolean{return !!v&&typeof v==='object'&&(v as Record<string,unknown>).protocolVersion===2&&(v as Record<string,unknown>).barrier==='fb_lifecycle_private';}
function finiteTime(local:number,db:unknown):number{if(!Number.isSafeInteger(local)||local<0||local>8640000000000000||typeof db!=='number'||!Number.isSafeInteger(db)||db<0||db>8640000000000000)throw Error('invalid_clock');return Math.max(local,db);}
export function entitlementDeadline(billing:ApiKeyBillingMetadata,deadline:number):number{if(billing.status==='past_due'&&billing.graceUntil)deadline=Math.min(deadline,Date.parse(billing.graceUntil));if(billing.plan==='free'&&billing.source!=='internal'&&billing.trialExpiresAt)deadline=Math.min(deadline,Date.parse(billing.trialExpiresAt));return deadline;}
/** Strict metadata boundary: never default malformed/missing data to a privileged legacy grant. */
export function firstCommentBillingAllowed(value:unknown,now:number):boolean {
 if(!Number.isSafeInteger(now)||now<0||now>8640000000000000||!value||typeof value!=='object'||Array.isArray(value))return false;
 const b=value as Record<string,unknown>;
 if(!['free','starter','builder','pro','scale'].includes(String(b.plan))||!['active','trialing','past_due','unpaid','canceled'].includes(String(b.status))||!['dashboard','stripe','internal','legacy'].includes(String(b.source))||typeof b.updatedAt!=='string'||!Number.isFinite(Date.parse(b.updatedAt)))return false;
 for(const f of ['trialExpiresAt','trialStartedAt','graceUntil'])if(b[f]!==undefined&&(typeof b[f]!=='string'||!Number.isFinite(Date.parse(b[f] as string))))return false;
 const billing=b as ApiKeyBillingMetadata,date=new Date(now);
 return (isBillingStatusPublishable(billing.status)||billingHasGraceRemaining(billing,date))&&entitlementsForBilling(billing,date).engagement;
}
/** Each query MUST be a committed standalone RPC, not part of an open caller transaction.
 * SQL resides only in tests/fixtures. The provider-wide writer fence remains an activation gate. */
export function createFirstCommentAuthorityStore(committedQuery:(sql:string,args:unknown[])=>Promise<{rows:Record<string,unknown>[]}>,now:()=>number=Date.now):DurableCommentStore {
 const rpc=async(op:'inspect_claim'|'claim'|'begin_dispatch'|'finish'|'cancel',b:DurableCommentBinding,extra:unknown[]=[])=>{
  try{
   if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(b.ownerId)||![b.keyId,b.intentId].every(s=>/^[A-Za-z0-9_-]{1,160}$/u.test(s))||!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(b.nonce))throw Error('invalid_binding');
   const args=[b.ownerId,b.keyId,b.intentId,...(op==='inspect_claim'?[]:[b.nonce]),...extra];
   const result=await committedQuery(`select first_comment_authority.${op}(${args.map((_,i)=>'$'+(i+1)).join(',')}) as result`,args);
   if(result.rows.length!==1)throw Error('invalid_result');return result.rows[0].result;
  }catch{throw Error('first_comment_authority_unavailable');}
 };
 const time=(db:unknown)=>{const local=now();if(!Number.isSafeInteger(local)||local<0||local>8640000000000000||typeof db!=='number'||!Number.isSafeInteger(db)||db<0||db>8640000000000000)throw Error('invalid_clock');return Math.max(local,db);};
 const boolean=(v:unknown)=>{if(typeof v!=='boolean')throw Error('invalid_result');return v;};
 return {durable:true,
  async claim(b){const v=await rpc('inspect_claim',b) as {protocolVersion?:unknown;barrier?:unknown;billing?:unknown;observedAt?:unknown;snapshotHash?:unknown}|null;if(v===null)return false;
   if(!sharedProtocol(v)||!v||typeof v!=='object'||typeof v.snapshotHash!=='string'||!/^[a-f0-9]{64}$/u.test(v.snapshotHash))throw Error('invalid_result');
   if(!firstCommentBillingAllowed(v.billing,time(v.observedAt)))return false;
   return boolean(await rpc('claim',b,[v.snapshotHash]));},
  async begin(b){const v=await rpc('begin_dispatch',b) as (DurableCommentAdmission&{observedAt:number;billing:unknown;authority:FirstCommentAuthorityEnvelope})|null;if(v===null)return null;
   if(!v||typeof v!=='object'||!v.context?.key||!Number.isSafeInteger(v.expiresAt)||v.expiresAt<=time(v.observedAt)||v.expiresAt>time(v.observedAt)+120000)throw Error('invalid_admission');
   const a=v.authority;
   if(!sharedProtocol(a)||!a||a.customerOwnerId!==b.ownerId||a.providerFamily!=='facebook'||!Number.isSafeInteger(a.epoch)||a.epoch<0||a.operationId!==b.nonce||a.keyRecordId!==b.keyId||a.keyFingerprint!==v.context.key.fingerprint||a.connectionId!==v.context.connection?.id||a.grantVersion!==v.context.connection?.updatedAt||!/^[a-f0-9]{64}$/u.test(a.authoritySnapshotHash)||a.admissionExpiresAt!==v.expiresAt)throw Error('invalid_authority');
   const semantic=a.semanticBinding,contextSemantic=(v.context as typeof v.context&{semanticBinding?:unknown}).semanticBinding;
   const credentials=parseFacebookEngagementConnectionCredentials(v.context.connection.credentials);
   if(!validSemantic(semantic)||canonical(semantic)!==canonical(contextSemantic)||semantic.ownerId!==b.ownerId||semantic.keyId!==b.keyId||semantic.keyFingerprint!==v.context.key.fingerprint||semantic.connectionId!==v.context.connection.id||!safeRevision(a.credentialRevision)||!safeRevision(a.lineageCredentialRevision)||!credentials||!Number.isFinite(Date.parse(credentials.expiresAt))||v.expiresAt>Date.parse(credentials.expiresAt)||semantic.subjectId!==credentials.userId||!sameSet(semantic.scopes,credentials.scopes)||!sameSet(semantic.pageIds,credentials.pages.map(p=>p.id))||!semantic.pageIds.includes(String(v.context.job.originalRequest?.pageId)))throw Error('invalid_semantic_authority');
   // Never honor a database/caller-provided entitlement boolean. Re-evaluate the locked billing snapshot.
   v.context.key.engagementAllowed=firstCommentBillingAllowed(v.billing,time(v.observedAt));
   let expiresAt=v.expiresAt;
   if(v.context.key.engagementAllowed){
    const billing=v.billing as ApiKeyBillingMetadata;
    if(billing.status==='past_due'&&billing.graceUntil)expiresAt=Math.min(expiresAt,Date.parse(billing.graceUntil));
    // Internal Free retains engagement after trial; paid plans ignore stale trial fields.
    if(billing.plan==='free'&&billing.source!=='internal'&&billing.trialExpiresAt)expiresAt=Math.min(expiresAt,Date.parse(billing.trialExpiresAt));
   }
   return {context:frozenCopy(v.context),expiresAt};},
  finish:async(b,h)=>{if(h!==null&&!/^[a-f0-9]{64}$/u.test(h))throw Error('invalid_receipt');return boolean(await rpc('finish',b,[h]));},
  cancel:async b=>boolean(await rpc('cancel',b)),
 };
}

export type CapturedFacebookPublication={jobId:string;authority:FirstCommentAuthorityEnvelope;request:Readonly<Record<string,unknown>>;pageId:string;pageAccessToken:string};
/** Future caller must validate immediately before its ONE native call and use ONLY this frozen result.
 * No default transport, provider lookup, refresh, persistence or runtime registration. */
export function validateCapturedFacebookPublication(value:unknown,expected:{ownerId:string;keyId:string;keyFingerprint:string;jobId:string;connectionId:string;pageId:string;nonce:string},now:number):Readonly<CapturedFacebookPublication> {
 if(!Number.isSafeInteger(now)||now<0||now>8640000000000000||!value||typeof value!=='object')throw Error('invalid_publication_admission');
 const v=value as CapturedFacebookPublication,a=v.authority,r=v.request;
 if(!sharedProtocol(a)||!a||a.customerOwnerId!==expected.ownerId||a.providerFamily!=='facebook'||!Number.isSafeInteger(a.epoch)||a.epoch<0||a.operationId!==expected.nonce||a.keyRecordId!==expected.keyId||a.keyFingerprint!==expected.keyFingerprint||a.connectionId!==expected.connectionId||typeof a.grantVersion!=='string'||!Number.isFinite(Date.parse(a.grantVersion))||!/^[a-f0-9]{64}$/u.test(a.authoritySnapshotHash)||!Number.isSafeInteger(a.admissionExpiresAt)||a.admissionExpiresAt<=now||a.admissionExpiresAt>now+120000||v.jobId!==expected.jobId||v.pageId!==expected.pageId||!/^\d+$/u.test(v.pageId)||typeof v.pageAccessToken!=='string'||!v.pageAccessToken.trim()||/[\r\n]/u.test(v.pageAccessToken)||!r||typeof r!=='object'||Array.isArray(r)||r.connectionId!==expected.connectionId||r.accountId!==expected.connectionId||r.pageId!==expected.pageId||r.platform!=='facebook'||typeof r.text!=='string')throw Error('invalid_publication_admission');
 const snapshot=structuredClone(v);
 const seen=new WeakSet<object>();
 const freeze=(item:unknown):void=>{if(item&&typeof item==='object'&&!seen.has(item)){seen.add(item);for(const child of Object.values(item))freeze(child);Object.freeze(item);}};
 freeze(snapshot);return snapshot;
}

export type FacebookPublicationSettlement={status:'provenance_eligible'|'provenance_ineligible'|'already_settled'|'receipt_conflict'|'outcome_unknown'|'unavailable';publishOutcome:'confirmed'|'unknown'|'unconfirmed';retryAllowed:false;receiptPersistence?:'recorded'|'separate_historical_path_required'};
export type FacebookParentRequest={accountId:string;connectionId:string;pageId:string;platform:'facebook';provider?:'meta';text:string;mediaUrls?:string[];mediaAssetIds?:string[];scheduledAt?:string|null;connectorRetryPolicy?:'single-attempt';firstComment:{text:string;commentsConnectionId:string}};
export type ExplicitFacebookCommentCommand={parentRequest:FacebookParentRequest;intentId:string;jobId:string;publishingConnectionId:string;pageId:string;firstComment:{text:string;commentsConnectionId:string}};
/** Produced by a trusted server authorization callback, never from request JSON reviewed:true. */
export type AuthorizedFacebookCommentActor={ownerId:string;keyId:string;keyFingerprint:string};
type CommittedAuthorityQuery=(sql:string,args:unknown[])=>Promise<{rows:Record<string,unknown>[]}>;
function exactCommand(value:unknown):Readonly<ExplicitFacebookCommentCommand>{
 if(!value||typeof value!=='object'||Array.isArray(value))throw Error('invalid_explicit_comment_command');const v=value as ExplicitFacebookCommentCommand;
 if(Object.keys(v).sort().join(',')!==['firstComment','intentId','jobId','pageId','parentRequest','publishingConnectionId'].sort().join(',')||![v.intentId,v.jobId].every(x=>typeof x==='string'&&/^[A-Za-z0-9_-]{1,160}$/u.test(x))||!uuid.test(v.publishingConnectionId)||typeof v.pageId!=='string'||!/^\d+$/u.test(v.pageId)||!v.firstComment||typeof v.firstComment!=='object'||Array.isArray(v.firstComment)||Object.keys(v.firstComment).sort().join(',')!=='commentsConnectionId,text'||!uuid.test(v.firstComment.commentsConnectionId)||typeof v.firstComment.text!=='string'||!v.firstComment.text.trim()||v.firstComment.text.length>2000||/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/u.test(v.firstComment.text))throw Error('invalid_explicit_comment_command');
 const r=v.parentRequest;
 if(!r||typeof r!=='object'||Array.isArray(r)||Object.keys(r).some(k=>!['accountId','connectionId','pageId','platform','provider','text','mediaUrls','mediaAssetIds','scheduledAt','connectorRetryPolicy','firstComment'].includes(k))||r.accountId!==v.publishingConnectionId||r.connectionId!==v.publishingConnectionId||r.pageId!==v.pageId||r.platform!=='facebook'||(r.provider!==undefined&&r.provider!=='meta')||typeof r.text!=='string'||r.text.length>63206||r.text.includes('\u0000')||canonical(r.firstComment)!==canonical(v.firstComment)||(r.connectorRetryPolicy!==undefined&&r.connectorRetryPolicy!=='single-attempt')||(r.scheduledAt!==undefined&&r.scheduledAt!==null&&(typeof r.scheduledAt!=='string'||!Number.isFinite(Date.parse(r.scheduledAt))))||[r.mediaUrls,r.mediaAssetIds].some(x=>x!==undefined&&(!Array.isArray(x)||x.length>20||x.some(y=>!safeText(y,4096))))||JSON.stringify(r).length>100000)throw Error('invalid_explicit_parent_request');
 return frozenCopy(v);
}
/** One authorized API/MCP/UI publish command is sufficient; the two internal DB calls
 * prevent entitlement/authority races, not a second user confirmation or HTTP ritual.
 * No default authorization, database connection, native send or runtime registration. */
export function createIntegratedFacebookCommentIntake(input:{query:CommittedAuthorityQuery;authorizeCommand:(command:Readonly<ExplicitFacebookCommentCommand>)=>Promise<AuthorizedFacebookCommentActor>;now?:()=>number}){
 const now=input.now??Date.now;
 const call=async(name:'inspect_intent'|'admit_intent'|'inspect_publication'|'admit_publication'|'confirm_publication',args:unknown[])=>{try{const r=await input.query(`select first_comment_authority.${name}(${args.map((_,i)=>'$'+(i+1)).join(',')}) as result`,args);if(r.rows.length!==1)throw Error('invalid_result');return r.rows[0].result;}catch{throw Error('first_comment_authority_unavailable');}};
 const preflight=(raw:unknown):{snapshotHash:string;billing:ApiKeyBillingMetadata;observedAt:number}|undefined=>{if(raw===null)return undefined;if(!sharedProtocol(raw))throw Error('invalid_integrated_preflight');const r=raw as Record<string,unknown>;if(typeof r.snapshotHash!=='string'||!hash.test(r.snapshotHash))throw Error('invalid_integrated_preflight');const time=finiteTime(now(),r.observedAt);if(!firstCommentBillingAllowed(r.billing,time))return undefined;return {snapshotHash:r.snapshotHash,billing:r.billing as ApiKeyBillingMetadata,observedAt:time};};
 const authorized=async(command:Readonly<ExplicitFacebookCommentCommand>)=>{let a:AuthorizedFacebookCommentActor;try{a=await input.authorizeCommand(command);}catch{throw Error('first_comment_authorization_unavailable');}if(!a||!uuid.test(a.ownerId)||!safeText(a.keyId)||!safeText(a.keyFingerprint))throw Error('invalid_authorized_actor');return Object.freeze({...a});};
 return {
  /** Settlement accounts for an already admitted call; revocation cannot turn its success into retry permission. */
  async confirmPublication(binding:{ownerId:string;keyId:string;jobId:string;nonce:string},postId:string|null):Promise<FacebookPublicationSettlement>{
   if(!uuid.test(binding.ownerId)||!uuid.test(binding.nonce)||![binding.keyId,binding.jobId].every(v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,160}$/u.test(v))||(postId!==null&&(typeof postId!=='string'||!/^\d+_\d+$/u.test(postId))))throw Error('invalid_publication_settlement');
   const raw=await call('confirm_publication',[binding.ownerId,binding.keyId,binding.jobId,binding.nonce,postId]);if(!raw||typeof raw!=='object'||Array.isArray(raw))throw Error('invalid_publication_settlement');const r=raw as FacebookPublicationSettlement;
   if(!['provenance_eligible','provenance_ineligible','already_settled','receipt_conflict','outcome_unknown','unavailable'].includes(r.status)||!['confirmed','unknown','unconfirmed'].includes(r.publishOutcome)||r.retryAllowed!==false||(r.receiptPersistence!==undefined&&!['recorded','separate_historical_path_required'].includes(r.receiptPersistence)))throw Error('invalid_publication_settlement');
   const coherent=r.status==='provenance_eligible'?r.publishOutcome==='confirmed'&&r.receiptPersistence==='recorded':r.status==='provenance_ineligible'?r.publishOutcome==='confirmed'&&r.receiptPersistence==='separate_historical_path_required':r.status==='already_settled'?r.publishOutcome==='confirmed'&&r.receiptPersistence===undefined:r.status==='receipt_conflict'||r.status==='outcome_unknown'?r.publishOutcome==='unknown'&&r.receiptPersistence===undefined:r.publishOutcome==='unconfirmed'&&r.receiptPersistence===undefined;
   if(!coherent)throw Error('invalid_publication_settlement');
   return {status:r.status,publishOutcome:r.publishOutcome,retryAllowed:false,...(r.receiptPersistence?{receiptPersistence:r.receiptPersistence}:{})};
  },
  async admitIntent(value:unknown):Promise<boolean>{const command=exactCommand(value),a=await authorized(command);const args=[a.ownerId,a.keyId,a.keyFingerprint,command.intentId,command.jobId,command.publishingConnectionId,command.pageId,command.firstComment.commentsConnectionId,command.firstComment.text,command.parentRequest];const current=preflight(await call('inspect_intent',args));if(!current)return false;const result=await call('admit_intent',[...args,current.snapshotHash]);if(typeof result!=='boolean')throw Error('invalid_integrated_result');return result;},
  async admitPublication(value:unknown,nonce:string):Promise<Readonly<CapturedFacebookPublication>|undefined>{const command=exactCommand(value);if(!uuid.test(nonce))throw Error('invalid_publication_nonce');const a=await authorized(command);const args=[a.ownerId,a.keyId,command.intentId];const current=preflight(await call('inspect_publication',args));if(!current)return undefined;const raw=await call('admit_publication',[...args,nonce,current.snapshotHash]);if(raw===null)return undefined;const snapshot=validateCapturedFacebookPublication(raw,{...a,jobId:command.jobId,connectionId:command.publishingConnectionId,pageId:command.pageId,nonce},finiteTime(now(),current.observedAt));const requested=snapshot.request.firstComment as Record<string,unknown>|undefined;if(!requested||requested.text!==command.firstComment.text||requested.commentsConnectionId!==command.firstComment.commentsConnectionId||canonical(snapshot.request)!==canonical(command.parentRequest))throw Error('invalid_publication_intent');const deadline=entitlementDeadline(current.billing,snapshot.authority.admissionExpiresAt);if(deadline<=now())throw Error('expired_publication_admission');return validateCapturedFacebookPublication({...snapshot,authority:{...snapshot.authority,admissionExpiresAt:deadline}},{...a,jobId:command.jobId,connectionId:command.publishingConnectionId,pageId:command.pageId,nonce},now());},
 };
}
