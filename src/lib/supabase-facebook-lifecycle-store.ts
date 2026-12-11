import type {LifecycleRpc} from './facebook-lifecycle-coordinator.js';
const allowed=new Set(['fb_oauth_create_transaction','fb_oauth_consume_admit','fb_oauth_lookup','fb_oauth_begin_child','fb_oauth_record_child','fb_oauth_attach_identity','fb_oauth_seal','fb_oauth_finish','fb_lifecycle_fulfill_checkout','fb_erase_readiness','fb_erase_begin','fb_erase_finalize','fb_erase_status','fb_refresh_record_semantic_child','fb_refresh_seal_children','fb_refresh_capture','fb_refresh_begin_child','fb_refresh_settle_child','fb_refresh_finish','fb_lifecycle_readiness','fb_lifecycle_create_connection','fb_lifecycle_move_connection','fb_lifecycle_claim_connection','fb_lifecycle_delete_connection','fb_lifecycle_delete_provider_user','fb_lifecycle_delete_connection_ids','fb_lifecycle_merge_credentials','fb_lifecycle_compare_credentials','fb_lifecycle_replace_oauth','fb_lifecycle_revoke_key','fb_lifecycle_compare_billing']);
export function createSupabaseFacebookLifecycleRpc(options:{url:string;serviceRoleKey:string;fetchImpl?:typeof fetch}):LifecycleRpc {
 const origin=new URL(options.url),transport=options.fetchImpl??fetch;
 if(origin.protocol!=='https:'||origin.pathname!=='/'||origin.username||origin.password||origin.search||origin.hash||!options.serviceRoleKey.trim()||/[\x00-\x1f\x7f]/u.test(options.serviceRoleKey))throw Error('facebook_lifecycle_invalid_configuration');
 return async(name,args)=>{
  if(!allowed.has(name))throw Error('facebook_lifecycle_invalid_operation');
  try{
   const response=await transport(`${origin.origin}/rest/v1/rpc/${name}`,{method:'POST',redirect:'error',signal:AbortSignal.timeout(10000),headers:{apikey:options.serviceRoleKey,authorization:`Bearer ${options.serviceRoleKey}`,'content-type':'application/json'},body:JSON.stringify(args)});
   if(!response.ok||!response.body){await response.body?.cancel();throw Error('unavailable');}
   const reader=response.body.getReader(),decoder=new TextDecoder('utf-8',{fatal:true});let count=0,text='';
   try{while(true){const part=await reader.read();if(part.done)break;count+=part.value.byteLength;if(count>65536)throw Error('oversize');text+=decoder.decode(part.value,{stream:true});}text+=decoder.decode();}
   finally{await reader.cancel().catch(()=>{});reader.releaseLock();}
   return JSON.parse(text);
  }catch{throw Error('facebook_lifecycle_rpc_unavailable');}
 };
}
