export type MediaOperationsAdmission=Readonly<{protocolVersion:2;policyVersion:string;bucket:string;readLifetimeSeconds:number}>;
/** Only internal startup uses this fixed read-only readiness RPC. Neither an env
 * boolean nor installed tables establish shared lifecycle/restore coverage. */
export async function readMediaOperationsAdmission(options:{enabled?:boolean;lifecycleReady:boolean;quotaReady:boolean;url?:string;serviceRoleKey?:string;policyVersion?:string;bucket?:string;readLifetimeSeconds?:number;fetchImpl?:typeof fetch}):Promise<MediaOperationsAdmission|undefined>{
 if(options.enabled!==true)return;
 if(!options.lifecycleReady||!options.quotaReady||!options.url||!options.serviceRoleKey||!options.policyVersion||!options.bucket||!Number.isSafeInteger(options.readLifetimeSeconds)||options.readLifetimeSeconds!<120||options.readLifetimeSeconds!>86400)return;
 const url=new URL(options.url);
 if(url.protocol!=='https:'||url.pathname!=='/'||url.username||url.password||url.search||url.hash||!/^[-a-zA-Z0-9_.]{1,64}$/.test(options.policyVersion)||!/^[a-z0-9][a-z0-9-]{0,62}$/.test(options.bucket)||options.serviceRoleKey.length>8192||/[\x00-\x20\x7f]/.test(options.serviceRoleKey))return;
 try{const response=await(options.fetchImpl??fetch)(`${url.origin}/rest/v1/rpc/media_operations_ready`,{method:'POST',redirect:'error',signal:AbortSignal.timeout(10000),headers:{authorization:`Bearer ${options.serviceRoleKey}`,apikey:options.serviceRoleKey,'content-type':'application/json'},body:JSON.stringify({p_policy_version:options.policyVersion,p_bucket:options.bucket,p_read_lifetime_seconds:options.readLifetimeSeconds})});
  if(!response.ok||!response.body){await response.body?.cancel();return;}
  const reader=response.body.getReader(),decoder=new TextDecoder('utf-8',{fatal:true});let bytes=0,text='';
  try{for(;;){const part=await reader.read();if(part.done)break;bytes+=part.value.length;if(bytes>4096)throw Error();text+=decoder.decode(part.value,{stream:true});}text+=decoder.decode();}finally{await reader.cancel().catch(()=>{});reader.releaseLock();}
  const value=JSON.parse(text);if(!value||value.protocolVersion!==2||value.ready!==true||value.policyVersion!==options.policyVersion||value.bucket!==options.bucket||value.readLifetimeSeconds!==options.readLifetimeSeconds)return;
  return Object.freeze({protocolVersion:2,policyVersion:options.policyVersion,bucket:options.bucket,readLifetimeSeconds:options.readLifetimeSeconds!});
 }catch{return;}
}
