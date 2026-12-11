import {firstCommentBillingAllowed,entitlementDeadline} from './facebook-first-comment-authority.js';
import type {ApiKeyBillingMetadata} from './api-key-store.js';
import type {MediaDispatchClaim,MediaDispatchStore,MediaDispatchSnapshot,MediaSignReceipt} from './media-asset-dispatch.js';
import {parseMediaOperationBinding,parseMediaReceiptState} from './media-operation-receipt.js';
import {validateOwnedMediaForProvider} from './media-asset-provider-policy.js';
/** Uninstantiated default-off runtime preparation; no credentials discovered. */
export function createSupabaseMediaDispatchStore(options:{url:string;serviceRoleKey:string;fetchImpl?:typeof fetch;firstComment?:boolean;now?:()=>number}):MediaDispatchStore{
 const origin=new URL(options.url),transport=options.fetchImpl??fetch;
 if(origin.protocol!=='https:'||origin.pathname!=='/'||origin.username||origin.password||origin.search||origin.hash||!options.serviceRoleKey.trim()||/[\x00-\x1f\x7f]/u.test(options.serviceRoleKey))throw Error('Invalid dispatch store configuration');
 const rpc=async(name:string,owner:string,job:string,claim:string,extra:Record<string,unknown>={})=>{
  if(!/^[A-Za-z0-9_-]{1,128}$/.test(owner)||!/^[A-Za-z0-9_-]{1,160}$/.test(job)||!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(claim))throw Error('Invalid dispatch binding');
  try{
   const response=await transport(`${origin.origin}/rest/v1/rpc/${name}`,{method:'POST',redirect:'error',signal:AbortSignal.timeout(10000),headers:{apikey:options.serviceRoleKey,authorization:`Bearer ${options.serviceRoleKey}`,'content-type':'application/json'},body:JSON.stringify({p_owner:owner,p_job:job,...(name==='inspect_owned_image_comment'?{}:{p_claim:claim}),...extra})});
   if(!response.ok||!response.body){await response.body?.cancel();throw Error('Unavailable');}
   const reader=response.body.getReader();let bytes=0,text='';const decoder=new TextDecoder('utf-8',{fatal:true});
   try{while(true){const part=await reader.read();if(part.done)break;bytes+=part.value.length;if(bytes>131072)throw Error('Oversized response');text+=decoder.decode(part.value,{stream:true});}text+=decoder.decode();}finally{await reader.cancel().catch(()=>{});reader.releaseLock();}
   return JSON.parse(text);
  }catch{throw Error('Media dispatch store unavailable');}
 };
 const bool=async(name:string,owner:string,job:string,claim:string,extra:Record<string,unknown>={})=>{const result=await rpc(name,owner,job,claim,extra);if(typeof result!=='boolean')throw Error('Invalid dispatch response');return result;};
 const snapshotResult=(result:MediaDispatchSnapshot,owner:string,job:string,claim:string,deadline?:number):MediaDispatchSnapshot=>{const binding=parseMediaOperationBinding(result);
  if(binding.ownerKeyId!==owner||binding.jobId!==job||binding.claim!==claim||(deadline!==undefined&&binding.expiresAt>deadline)||!result.credentials||typeof result.credentials!=='object'||Array.isArray(result.credentials)||JSON.stringify(result.credentials).length>65536||!result.request||typeof result.request!=='object'||Array.isArray(result.request))throw Error('Invalid dispatch snapshot');
  return {...binding,credentials:structuredClone(result.credentials),request:structuredClone(result.request)};
 };
 return {durable:true,
  async recordSign(owner,job,claim,evidence):Promise<MediaSignReceipt>{const result=await rpc('record_media_read_sign',owner,job,claim,{p_evidence:evidence});if(!result||typeof result!=='object'||Array.isArray(result))throw Error('Invalid signing receipt');if(result.state==='issued'&&Object.keys(result).length===2&&Number.isSafeInteger(result.expiresAt)&&result.expiresAt>0)return{state:'issued',expiresAt:result.expiresAt};if(['unknown','conflict'].includes(result.state)&&Object.keys(result).length===1)return{state:result.state};throw Error('Invalid signing receipt');},
  async claim(owner,job,nonce){const result=await rpc('claim_media_dispatch',owner,job,nonce) as MediaDispatchClaim|null;if(result===null)return;
   const binding=parseMediaOperationBinding(result);
   if(binding.ownerKeyId!==owner||binding.jobId!==job||binding.claim!==nonce||!validateOwnedMediaForProvider({ownerKeyId:owner,provider:binding.provider,platform:binding.platform,assets:result!.assets}).ok||result!.assets.length!==1||result!.assets[0].id!==binding.assetIds[0]||result!.assets[0].mime==='video/mp4')throw Error('Invalid dispatch response');
   return {...binding,assets:result!.assets.map(a=>({id:a.id,ownerKeyId:a.ownerKeyId,objectPath:a.objectPath,mime:a.mime,bytes:a.bytes,status:a.status,authorizationExpiresAt:a.authorizationExpiresAt,reservedBytes:a.reservedBytes}))};
  },
  async begin(owner,job,claim){let deadline:number|undefined;
   if(options.firstComment){const snapshot=await rpc('inspect_owned_image_comment',owner,job,claim),clock=(options.now??Date.now)();
    if(!Number.isSafeInteger(clock)||clock<0||!snapshot||snapshot.protocolVersion!==2||!Number.isSafeInteger(snapshot.observedAt)||snapshot.observedAt<0||typeof snapshot.snapshotHash!=='string'||!/^[a-f0-9]{64}$/u.test(snapshot.snapshotHash)||!firstCommentBillingAllowed(snapshot.billing,Math.max(clock,snapshot.observedAt)))return false;
    deadline=entitlementDeadline(snapshot.billing as ApiKeyBillingMetadata,clock+120000);if(!Number.isSafeInteger(deadline)||deadline<=clock)return false;
    const result=await rpc('begin_owned_image_comment',owner,job,claim,{p_snapshot_hash:snapshot.snapshotHash,p_entitlement_expires_at:deadline}) as MediaDispatchSnapshot|null;
    if(result===null)return false;return snapshotResult(result,owner,job,claim,deadline);
   }
   const result=await rpc('begin_media_dispatch',owner,job,claim) as MediaDispatchSnapshot|null;if(result===null)return false;return snapshotResult(result,owner,job,claim);
  },
  finish:async(owner,job,claim,receipt)=>parseMediaReceiptState(await rpc('finish_media_dispatch',owner,job,claim,{p_receipt:receipt})),
  abort:(owner,job,claim)=>bool('abort_media_dispatch',owner,job,claim),
 };
}
