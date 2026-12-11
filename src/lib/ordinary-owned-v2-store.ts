/** The sole database entrypoint for the isolated ordinary-owned protocol.
 * No table writes, retries, schema installation or automatic enrollment. */
export type OrdinaryOwnedActor = {ownerId:string;keyId:string;keyFingerprint:string};
export type OrdinaryOwnedStore = {readonly durable:true; call(action:string,input?:Record<string,unknown>):Promise<unknown>};
export const ORDINARY_OWNED_ACTIONS = ['readiness','reserve','get','cancel','sign_upload','finish_upload_sign','claim_verify','finish_verify','lookup','status','admit','sign_read','begin','settle','cleanup_due','cleanup_begin','cleanup_finish','claim','preview','refresh','accounted','ordinary_accounted','account_due','history_media','refresh_capture','comment_inventory','comment_due','comment_begin','comment_settle'] as const;
export function createOrdinaryOwnedV2Store(options:{url:string;serviceRoleKey:string;fetchImpl?:typeof fetch}):OrdinaryOwnedStore {
 const origin=new URL(options.url), transport=options.fetchImpl??fetch;
 if(origin.protocol!=='https:'||origin.pathname!=='/'||origin.username||origin.password||origin.search||origin.hash||!options.serviceRoleKey.trim())throw Error('ordinary_owned_configuration_invalid');
 return {durable:true,async call(action,input={}){
  if(!(ORDINARY_OWNED_ACTIONS as readonly string[]).includes(action)||Object.hasOwn(input,'action'))throw Error('ordinary_owned_action_invalid');
  try {
   const body=JSON.stringify({p_input:{...input,action}});if(Buffer.byteLength(body)>131072)throw Error('oversized');
   const response=await transport(origin.origin+'/rest/v1/rpc/ordinary_owned_media_v2',{method:'POST',redirect:'error',signal:AbortSignal.timeout(15000),headers:{'content-type':'application/json',authorization:`Bearer ${options.serviceRoleKey}`,apikey:options.serviceRoleKey},body});
   if(!response.ok||!response.body){await response.body?.cancel();throw Error('unavailable');}
   const reader=response.body.getReader(),decoder=new TextDecoder('utf-8',{fatal:true});let bytes=0,text='';
   try{for(;;){const part=await reader.read();if(part.done)break;bytes+=part.value.byteLength;if(bytes>262144)throw Error('oversized');text+=decoder.decode(part.value,{stream:true});}return JSON.parse(text+decoder.decode());}
   finally{await reader.cancel().catch(()=>{});reader.releaseLock();}
  }catch{throw Error('ordinary_owned_store_unavailable');}
 }};
}
export function isOrdinaryOwnedJob(value:{id?:string}):boolean{return typeof value.id==='string'&&/^oow[12]_/.test(value.id);}
