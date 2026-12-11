import {createHash, randomBytes, randomUUID} from 'node:crypto';
import type {LifecycleRpc} from './facebook-lifecycle-coordinator.js';
import {isOpaqueOAuthState, oauthStateHash, isOAuthTransaction, type OAuthTransaction} from './oauth-transaction-store.js';
import type {FacebookOAuthEnrollmentSession} from './facebook-oauth-enrollment-flow.js';
export type FacebookOAuthEnrollmentApps = {meta?:string;facebook_comments?:string;facebook_messages?:string};
export type FacebookOAuthEnrollmentCapture = {operationId:string;ownerId:string;keyId:string;keyFingerprint:string;lane:'publishing'|'comments'|'messages';appId:string;connectionId:string;expiresAt:string};
export interface FacebookOAuthEnrollment {
 createTransaction(transaction:OAuthTransaction):Promise<string>;
 consumeCallback(state:string,browserHash:string|undefined,expectedProvider?:string,code?:string):Promise<{handled:false}|{handled:true;transaction?:OAuthTransaction;capture?:FacebookOAuthEnrollmentCapture;outcome?:'pending'|'committed'|'blocked'}>;
 abandon(capture:FacebookOAuthEnrollmentCapture):Promise<void>;
 session(capture:FacebookOAuthEnrollmentCapture,transport:typeof fetch):FacebookOAuthEnrollmentSession;
}
const hash=(value:string|Uint8Array)=>createHash('sha256').update(value).digest('hex');
const hex=/^[a-f0-9]{64}$/;
const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const invalid=()=>new Error('facebook_oauth_invalid_result');
function obj(v:unknown):Record<string,unknown>{if(!v||typeof v!=='object'||Array.isArray(v))throw invalid();return v as Record<string,unknown>;}
function text(v:unknown,max=256):string{if(typeof v!=='string'||v.length<1||v.length>max||/[\x00-\x1f\x7f]/u.test(v))throw invalid();return v;}
function id(v:unknown):string{const s=text(v);if(!uuid.test(s))throw invalid();return s;}
function deadline(v:unknown,now:number):string{const s=text(v,40),ms=Date.parse(s);if(!Number.isFinite(now)||!Number.isFinite(ms)||ms<=now||ms-now>300000)throw invalid();return s;}
function capture(raw:unknown,t:OAuthTransaction,apps:FacebookOAuthEnrollmentApps,now:number):FacebookOAuthEnrollmentCapture {
 const r=obj(raw),lane=t.provider==='meta'?'publishing':t.provider==='facebook_comments'?'comments':'messages';
 const c={operationId:id(r.operationId),ownerId:id(r.ownerId),keyId:text(r.keyId),keyFingerprint:text(r.keyFingerprint),lane,appId:text(r.appId),connectionId:id(r.connectionId),expiresAt:deadline(r.expiresAt,now)} as FacebookOAuthEnrollmentCapture;
 if(r.lane!==lane||t.useCase!==lane||c.ownerId!==t.ownerUserId||c.keyId!==t.apiKeyRecordId||c.keyFingerprint!==t.apiKeyFingerprint||!hex.test(c.keyFingerprint)||c.appId!==apps[t.provider as keyof FacebookOAuthEnrollmentApps])throw invalid();
 return Object.freeze(c);
}
/** Only constructed under the existing independently attested lifecycle coordinator. */
export function createFacebookOAuthEnrollment(rpc:LifecycleRpc,configuredApps:FacebookOAuthEnrollmentApps,now:()=>number=Date.now):FacebookOAuthEnrollment {
 const apps=Object.freeze({...configuredApps});
 for(const app of Object.values(apps))if(app!==undefined&&!/^\d{1,40}$/.test(app))throw Error('facebook_oauth_invalid_app');
 const call=async(name:string,args:Record<string,unknown>)=>{try{return await rpc(name,args);}catch{throw Error('facebook_oauth_storage_unavailable');}};
 return {
  async createTransaction(t){
   if(!isOAuthTransaction(t)||!['meta','facebook_comments','facebook_messages'].includes(t.provider)||t.musaTenantId||t.handoffMode||t.linkedInReview||t.pkceCodeVerifier||!uuid.test(t.ownerUserId))throw Error('facebook_oauth_invalid_transaction');
   const appId=apps[t.provider as keyof FacebookOAuthEnrollmentApps];if(!appId||t.useCase!==(t.provider==='meta'?'publishing':t.provider.slice('facebook_'.length)))throw Error('facebook_oauth_unavailable');
   const state=`sfoauth_${randomBytes(32).toString('base64url')}`;
   if(await call('fb_oauth_create_transaction',{p_state_hash:oauthStateHash(state),p_payload:t,p_app_id:appId,p_replace_connection_id:t.replaceConnectionId??null})!==true)throw Error('facebook_oauth_start_blocked');
   return state;
  },
  async consumeCallback(state,browserHash,expectedProvider,code){
   if(!isOpaqueOAuthState(state)||!browserHash||!hex.test(browserHash))return {handled:true};
   const r=obj(await call('fb_oauth_consume_admit',{p_state_hash:oauthStateHash(state),p_browser_hash:browserHash,p_expected_provider:expectedProvider??null,p_apps:apps,p_code_digest:code===undefined?null:hash(text(code,4096))}));
   if(r.status==='not_applicable')return {handled:false};
   if(r.status!=='admitted')return {handled:true,outcome:r.status==='committed'?'committed':r.status==='pending'||r.status==='unknown'?'pending':'blocked'};
   if(!isOAuthTransaction(r.transaction)||!['meta','facebook_comments','facebook_messages'].includes(r.transaction.provider)||r.transaction.musaTenantId||r.transaction.handoffMode||(expectedProvider&&r.transaction.provider!==expectedProvider))throw invalid();
   return {handled:true,transaction:r.transaction,capture:capture(r,r.transaction,apps,now())};
  },
  async abandon(c){await call('fb_oauth_finish',{p_operation_id:c.operationId,p_credentials:null,p_handle:null,p_outcome:'failed'});},
  session(c,transport){
   // The provider separately compares configured app/lane/fingerprint to this immutable capture.
   let closed=false,failed=false;let graphVersion:string|undefined;const ids:string[]=[];const pending=new Set<Promise<unknown>>();
   const fail=async()=>{closed=true;await Promise.allSettled([...pending]);await call('fb_oauth_finish',{p_operation_id:c.operationId,p_credentials:null,p_handle:null,p_outcome:'failed'}).catch(()=>{});};
   async function request<T>(kind:string,ordinal:number,urlValue:string|URL,init:RequestInit|undefined,validate:(value:unknown)=>{value:T;evidence:Record<string,unknown>}):Promise<T>{
    if(closed||failed||ids.length>=128||!Number.isSafeInteger(ordinal)||ordinal<0)throw Error('facebook_oauth_child_blocked');
    const url=new URL(String(urlValue));const method=(init?.method??'GET').toUpperCase();
    if(url.protocol!=='https:'||url.hostname!=='graph.facebook.com'||url.port||url.username||url.password||url.hash||!['GET','POST'].includes(method)||(init?.body!=null&&typeof init.body!=='string'&&!(init.body instanceof URLSearchParams)))throw Error('facebook_oauth_invalid_request');
    const body=init?.body==null?'':String(init.body);if(body.length>32768||(method==='GET'&&body))throw Error('facebook_oauth_invalid_request');
    const match=/^\/(v\d{1,2}\.\d{1,2})\/(.+)$/.exec(url.pathname);
    const paths:Record<string,string>={code_exchange:'oauth/access_token',long_exchange:'oauth/access_token',inspect_short:'debug_token',inspect_long:'debug_token',granular_targets:'debug_token',identity:'me',permissions_page:'me/permissions',accounts_page:'me/accounts'};
    if(!match||(graphVersion!==undefined&&graphVersion!==match[1])||(kind==='granular_page'?c.lane!=='publishing'||method!=='GET'||!/^\d{1,100}$/.test(match[2]):kind==='subscription'?c.lane==='publishing'||method!=='POST'||!/^\d{1,100}\/subscribed_apps$/.test(match[2]):method!=='GET'||paths[kind]!==match[2]))throw Error('facebook_oauth_invalid_request');
    const queryKeys:Record<string,string[]>={code_exchange:['client_id','client_secret','redirect_uri','code'],long_exchange:['grant_type','client_id','client_secret','fb_exchange_token'],inspect_short:['input_token','access_token'],inspect_long:['input_token','access_token'],granular_targets:['input_token','access_token'],granular_page:['fields','access_token'],identity:['fields','access_token'],permissions_page:['access_token','after'],accounts_page:['fields','access_token','after'],subscription:[]};
    const seenKeys=new Set<string>();for(const [key,value]of url.searchParams){if(!queryKeys[kind]?.includes(key)||seenKeys.has(key)||!value||value.length>16384)throw Error('facebook_oauth_invalid_request');seenKeys.add(key);}
    if(url.searchParams.has('client_id')&&url.searchParams.get('client_id')!==c.appId||url.searchParams.has('grant_type')&&url.searchParams.get('grant_type')!=='fb_exchange_token'||kind==='identity'&&url.searchParams.has('fields')&&url.searchParams.get('fields')!=='id,name'||['accounts_page','granular_page'].includes(kind)&&url.searchParams.has('fields')&&url.searchParams.get('fields')!=='id,name,access_token')throw Error('facebook_oauth_invalid_request');
    if(kind==='granular_targets'&&c.lane!=='publishing')throw Error('facebook_oauth_invalid_request');
    const headers=new Headers(init?.headers);for(const [key,value]of headers){if(kind!=='subscription'||key!=='content-type'||value!=='application/x-www-form-urlencoded')throw Error('facebook_oauth_invalid_request');}
    if(kind==='subscription'){const form=new URLSearchParams(body);if([...form.keys()].length!==2||form.getAll('access_token').length!==1||!form.get('access_token')||form.getAll('subscribed_fields').length!==1||form.get('subscribed_fields')!==(c.lane==='comments'?'feed':'messages'))throw Error('facebook_oauth_invalid_request');}
    graphVersion=match[1];

    const requestDigest=hash(JSON.stringify([method,url.toString(),body])),childId=randomUUID();ids.push(childId);
    const time=now();deadline(c.expiresAt,time);
    const admitted=obj(await call('fb_oauth_begin_child',{p_operation_id:c.operationId,p_child_id:childId,p_kind:kind,p_binding_hash:requestDigest,p_ordinal:ordinal}));
    if(admitted.allowed!==true)throw Error('facebook_oauth_child_blocked');
    const childDeadline=Date.parse(deadline(admitted.expiresAt,now()));const remaining=Math.min(childDeadline,Date.parse(c.expiresAt))-now();
    if(!Number.isFinite(remaining)||remaining<=0)throw Error('facebook_oauth_child_expired');
    try{
     const signal=AbortSignal.any([AbortSignal.timeout(Math.max(1,Math.min(10000,Math.floor(remaining)))),...(init?.signal?[init.signal]:[])]);
     const response=await transport(url,{...init,method,redirect:'error',signal});
     if(response.redirected||response.status<200||response.status>=300){await response.body?.cancel();throw Error('facebook_oauth_provider_unknown');}
     const chunks:Uint8Array[]=[];let size=0;
     if(response.body){const reader=response.body.getReader();try{for(;;){const part=await reader.read();if(part.done)break;size+=part.value.byteLength;if(size>1048576)throw Error('facebook_oauth_response_too_large');chunks.push(part.value);}}finally{await reader.cancel().catch(()=>{});reader.releaseLock();}}
     const bytes=new Uint8Array(size);let offset=0;for(const chunk of chunks){bytes.set(chunk,offset);offset+=chunk.length;}
     const parsed=validate(JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes)));
     const evidence={...parsed.evidence,kind,ordinal,requestDigest,responseDigest:hash(bytes)};
     const recorded=obj(await call('fb_oauth_record_child',{p_operation_id:c.operationId,p_child_id:childId,p_outcome:'received',p_evidence:evidence}));
     if(recorded.status!=='received')throw Error('facebook_oauth_evidence_unsettled');
     return parsed.value;
    }catch{
     await call('fb_oauth_record_child',{p_operation_id:c.operationId,p_child_id:childId,p_outcome:'unknown',p_evidence:null}).catch(()=>{});
     throw Error('facebook_oauth_child_unknown');
    }
   }
   return {
    request:<T>(kind:string,ordinal:number,url:string|URL,init:RequestInit|undefined,validate:(value:unknown)=>{value:T;evidence:Record<string,unknown>})=>{const p=request(kind,ordinal,url,init,validate);pending.add(p);void p.then(()=>pending.delete(p),()=>{failed=true;pending.delete(p);});return p;},
    async attachIdentity(){if(closed||failed||pending.size)throw Error('facebook_oauth_identity_blocked');const r=obj(await call('fb_oauth_attach_identity',{p_operation_id:c.operationId}));if(r.status!=='attached')throw Error('facebook_oauth_identity_blocked');},
    async commit(credentials,handle){closed=true;await Promise.allSettled([...pending]);if(failed)throw Error('facebook_oauth_child_unknown');const sealed=obj(await call('fb_oauth_seal',{p_operation_id:c.operationId,p_child_ids:ids}));if(sealed.sealed!==true)throw Error('facebook_oauth_children_unsealed');const r=obj(await call('fb_oauth_finish',{p_operation_id:c.operationId,p_credentials:credentials,p_handle:handle,p_outcome:'commit'}));if(r.status!=='committed')throw Error('facebook_oauth_commit_unconfirmed');return {connectionId:id(r.connectionId)};},
    fail,
   };
  },
 };
}
