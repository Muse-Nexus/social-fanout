import type {OrdinaryOwnedStore} from './ordinary-owned-store.js';
/** Fixed server-only marker RPC. No generic SQL/table writes or mutation retry. */
export function createOrdinaryOwnedMarkerStore(options:{url:string;serviceRoleKey:string;fetchImpl?:typeof fetch}):OrdinaryOwnedStore{
 const origin=new URL(options.url),transport=options.fetchImpl??fetch;
 if(origin.protocol!=='https:'||origin.pathname!=='/'||origin.port||origin.username||origin.password||origin.search||origin.hash||!options.serviceRoleKey.trim())throw Error('owned_marker_configuration');
 return {durable:true,async call(action,input={}){
  if(!['readiness','due','begin','finish'].includes(action)||Object.hasOwn(input,'action'))throw Error('owned_marker_action');
  try{const body=JSON.stringify({p_input:{...input,action}});if(Buffer.byteLength(body)>16384)throw Error('bound');
   const response=await transport(origin.origin+'/rest/v1/rpc/ordinary_owned_marker_v1',{method:'POST',redirect:'error',signal:AbortSignal.timeout(15000),headers:{authorization:`Bearer ${options.serviceRoleKey}`,apikey:options.serviceRoleKey,'content-type':'application/json'},body});
   if(!response.ok||!response.body){await response.body?.cancel();throw Error('unavailable');}
   const reader=response.body.getReader(),decoder=new TextDecoder('utf-8',{fatal:true});let length=0,text='',chunks=0;
   try{for(;;){const part=await reader.read();if(part.done)break;length+=part.value.byteLength;if(++chunks>1024||length>65536)throw Error('bound');text+=decoder.decode(part.value,{stream:true});}return JSON.parse(text+decoder.decode());}
   finally{await reader.cancel().catch(()=>{});reader.releaseLock();}
  }catch{throw Error('owned_marker_store_unavailable');}
 }};
}
