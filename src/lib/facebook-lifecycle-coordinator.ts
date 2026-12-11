import {createFacebookLifecycleFulfillment,type FacebookFulfillmentRow} from './facebook-lifecycle-fulfillment.js';
import type {StripeCheckoutFulfillment} from './api-key-store.js';
import {createFacebookEarlyErasure,type FacebookEarlyErasure} from './facebook-early-erasure.js';
import {createFacebookOAuthEnrollment,type FacebookOAuthEnrollment,type FacebookOAuthEnrollmentApps} from './facebook-oauth-enrollment.js';
import {createFacebookRefreshLifecycle,type FacebookRefreshLifecycle} from './facebook-refresh-lifecycle.js';
import type {PublicConnection,CreateConnectionInput,CredentialCompareExpectation,CredentialCompareScope} from './connections-store.js';
export type FacebookConnectionMutation=
 |{kind:'create';input:CreateConnectionInput}
 |{kind:'move';id:string;sourceKey:string;targetKey:string;updatedAt:string}
 |{kind:'claim';id:string;apiKeyId:string;allowedFromFingerprints?:readonly string[]}
 |{kind:'delete';id:string;apiKeyId:string}
 |{kind:'deleteProviderUser';providers:string[];providerUserId:string}
 |{kind:'deleteIds';ids:readonly string[]}
 |{kind:'mergeCredentials';id:string;patch:Record<string,unknown>}
 |{kind:'compareCredentials';id:string;expected:CredentialCompareExpectation;patch:Record<string,unknown>;scope?:CredentialCompareScope}
 |{kind:'replaceOAuth';id:string;expectedApiKeyId:string;expectedProvider:string;credentials:Record<string,unknown>};
export type FacebookMutationDecision={handled:false}|{handled:true;changed:number;connection?:PublicConnection};
export interface FacebookLifecycleCoordinator {
 fulfillCheckout?:(input:StripeCheckoutFulfillment)=>Promise<FacebookFulfillmentRow[]>;
 earlyErase?:FacebookEarlyErasure;
 refresh?:FacebookRefreshLifecycle;
 oauthEnrollment?:FacebookOAuthEnrollment;
 connectionMutation(input:FacebookConnectionMutation):Promise<FacebookMutationDecision>;
 revokeKey(id:string,ownerId?:string):Promise<FacebookMutationDecision>;
 compareBilling(input:{id:string;ownerId:string|null;previousBilling:unknown;billing:Record<string,unknown>}):Promise<FacebookMutationDecision>;
}
export type FacebookLifecycleReadiness={schemaVersion:1;strictGuards:true;coverageComplete:true;databaseIncarnation:string;deploymentGeneration:string};
export type FacebookLifecycleAttestation={databaseIncarnation:string;deploymentGeneration:string;ledgerHighWatermark:string};
export type LifecycleRpc=(name:string,args:Record<string,unknown>)=>Promise<unknown>;
const names={create:'fb_lifecycle_create_connection',move:'fb_lifecycle_move_connection',claim:'fb_lifecycle_claim_connection',delete:'fb_lifecycle_delete_connection',deleteProviderUser:'fb_lifecycle_delete_provider_user',deleteIds:'fb_lifecycle_delete_connection_ids',mergeCredentials:'fb_lifecycle_merge_credentials',compareCredentials:'fb_lifecycle_compare_credentials',replaceOAuth:'fb_lifecycle_replace_oauth'} as const;
function decision(value:unknown):FacebookMutationDecision {
 if(!value||typeof value!=='object'||Array.isArray(value))throw Error('facebook_lifecycle_invalid_result');
 const v=value as Record<string,unknown>;
 if(v.handled===false&&Object.keys(v).length===1)return {handled:false};
 if(v.handled!==true||!Number.isSafeInteger(v.changed)||(v.changed as number)<0)throw Error('facebook_lifecycle_invalid_result');
 if(v.connection!==undefined){const c=v.connection as Record<string,unknown>;
  if(!c||typeof c!=='object'||'credentials' in c||!['id','apiKeyId','provider','handle','createdAt','updatedAt'].every(k=>typeof c[k]==='string')||!['active','revoked'].includes(String(c.status)))throw Error('facebook_lifecycle_invalid_result');
 }
 const c=v.connection as PublicConnection|undefined;
 const connection=c?{id:c.id,apiKeyId:c.apiKeyId,provider:c.provider,handle:c.handle,status:c.status,createdAt:c.createdAt,updatedAt:c.updatedAt,...(typeof c.brandLabel==='string'?{brandLabel:c.brandLabel}:{}),...(typeof c.brandColor==='string'?{brandColor:c.brandColor}:{}),...(c.brandMetadata&&typeof c.brandMetadata==='object'?{brandMetadata:c.brandMetadata}:{})}:undefined;
 return {handled:true,changed:v.changed as number,...(connection?{connection}:{})};
}
/** Internal constructor: no implicit RPC, transport, configuration or feature activation. */
export function createFacebookLifecycleCoordinator(rpc:LifecycleRpc,oauthApps?:FacebookOAuthEnrollmentApps,erasurePolicyVersion?:string):FacebookLifecycleCoordinator {
 const run=async(name:string,args:Record<string,unknown>)=>{try{return decision(await rpc(name,args));}catch{throw Error('facebook_lifecycle_mutation_unavailable');}};
 return {
  fulfillCheckout:createFacebookLifecycleFulfillment(rpc),
  earlyErase:createFacebookEarlyErasure(rpc,erasurePolicyVersion),
  refresh:createFacebookRefreshLifecycle(rpc),
  ...(oauthApps?{oauthEnrollment:createFacebookOAuthEnrollment(rpc,oauthApps)}:{}),
  connectionMutation:input=>{const {kind,...args}=input;return run(names[kind],{p_input:args});},
  revokeKey:(id,ownerId)=>run('fb_lifecycle_revoke_key',{p_key_id:id,p_owner_id:ownerId??null}),
  compareBilling:i=>run('fb_lifecycle_compare_billing',{p_key_id:i.id,p_owner_id:i.ownerId,p_previous_billing:i.previousBilling,p_billing:i.billing}),
 };
}
