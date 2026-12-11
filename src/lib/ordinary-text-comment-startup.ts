import {createOrdinaryOwnedV2Store} from './ordinary-owned-v2-store.js';
import {createOrdinaryTextCommentFeature,type OrdinaryTextCommentFeature} from './ordinary-text-comment.js';
import type {ApiKeyStore} from './api-key-store.js';
import type {OrdinaryOwnedStore} from './ordinary-owned-store.js';
const actions=['readiness','config','lookup','admit','parent_settle','comment_begin','comment_settle','due','history','account_due','accounted'];
export function createOrdinaryTextCommentStore(input:{url:string;serviceRoleKey:string;fetchImpl?:typeof fetch}):OrdinaryOwnedStore{
 const origin=new URL(input.url);if(origin.protocol!=='https:'||origin.pathname!=='/'||origin.username||origin.password||origin.search||origin.hash||!input.serviceRoleKey.trim())throw Error('text_comment_configuration');
 return {durable:true,async call(action,params={}){if(!actions.includes(action)||Object.hasOwn(params,'action'))throw Error('text_comment_action');try{const body=JSON.stringify({p_input:{...params,action}});if(Buffer.byteLength(body)>131072)throw Error('size');const response=await(input.fetchImpl??fetch)(origin.origin+'/rest/v1/rpc/ordinary_first_comment_v1',{method:'POST',redirect:'error',signal:AbortSignal.timeout(15000),headers:{'content-type':'application/json',authorization:'Bearer '+input.serviceRoleKey,apikey:input.serviceRoleKey},body});if(!response.ok||!response.body){void response.body?.cancel().catch(()=>{});throw Error('response');}const reader=response.body.getReader(),decoder=new TextDecoder('utf-8',{fatal:true});let total=0,text='';try{for(;;){const part=await reader.read();if(part.done)break;total+=part.value.byteLength;if(total>262144)throw Error('size');text+=decoder.decode(part.value,{stream:true});}return JSON.parse(text+decoder.decode());}finally{void reader.cancel().catch(()=>{});reader.releaseLock();}}catch{throw Error('text_comment_store_unavailable');}}};
}
export async function initializeOrdinaryTextComments(input:{mode?:string;url?:string;serviceRoleKey?:string;apiKeyStore:ApiKeyStore;graphApiVersion:string;guardedEnabled?:boolean;fetchImpl?:typeof fetch}):Promise<OrdinaryTextCommentFeature|undefined>{
 const mode=input.mode?.trim()||'off';if(mode==='off')return;if(mode!=='active'||input.guardedEnabled||!input.url||!input.serviceRoleKey)throw Error('text_comment_configuration');
 const store=createOrdinaryTextCommentStore({url:input.url,serviceRoleKey:input.serviceRoleKey,fetchImpl:input.fetchImpl}),ready=await store.call('readiness') as {schemaVersion?:unknown;available?:unknown};if(ready?.schemaVersion!==1)throw Error('text_comment_readiness');
 if(!input.apiKeyStore.installOwnedUsageAccounting)throw Error('text_comment_atomic_accounting_unavailable');
 input.apiKeyStore.installOwnedUsageAccounting(createOrdinaryOwnedV2Store({url:input.url,serviceRoleKey:input.serviceRoleKey,fetchImpl:input.fetchImpl}));
 return createOrdinaryTextCommentFeature({store,graphApiVersion:input.graphApiVersion,fetchImpl:input.fetchImpl??fetch,canPublish:async keyId=>(await input.apiKeyStore.checkPublishAttempt(keyId,'facebook')).ok});
}
