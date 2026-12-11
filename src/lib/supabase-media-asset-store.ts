/** Preparation only. No instance is created by production app/index. */
import type { MediaAsset, MediaAssetStore, MediaCapacity } from "./media-asset-store.js";
import { MAX_UPLOAD_BYTES, uploadIntent } from "./media-upload-policy.js";
export type DurableMediaAssetStore = MediaAssetStore & {
  recoverVerification(owner: string,id: string): Promise<MediaAsset | undefined>;
  pinJob(owner: string,id: string,jobId: string): Promise<boolean>;
  releaseJob(owner: string,id: string,jobId: string): Promise<boolean>;
  claimCleanup(owner: string,id: string,claim: string): Promise<MediaAsset | undefined>;
  finishCleanup(owner: string,id: string,claim: string,physicalDeleteConfirmed: boolean): Promise<boolean>;
};
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
function binding(owner: string,id: string) {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(owner) || !uuid.test(id)) throw Error("Invalid media asset binding");
  return {p_owner:owner,p_id:id};
}
function parseAsset(value: unknown,owner: string,id: string): MediaAsset | undefined {
  if (value === null) return;
  if (!value || typeof value !== "object" || Array.isArray(value)) throw Error("Invalid media asset response");
  const a=value as MediaAsset;
  const intent=uploadIntent({mime:a.mime,bytes:a.bytes});
  const extension=a.mime==='image/jpeg'?'jpg':a.mime==='image/png'?'png':'mp4';
  if (a.ownerKeyId!==owner || a.id!==id || !intent || a.objectPath!==`assets/${id}.${extension}` ||
    !["reserved","verifying","verified","canceled","rejected"].includes(a.status) ||
    !Number.isSafeInteger(a.authorizationExpiresAt) || a.authorizationExpiresAt<0 || a.reservedBytes!==MAX_UPLOAD_BYTES ||
    (a.verificationClaim!=null && !uuid.test(a.verificationClaim))) throw Error("Invalid media asset response");
  return {id,ownerKeyId:owner,objectPath:a.objectPath,...intent,status:a.status,authorizationExpiresAt:a.authorizationExpiresAt,reservedBytes:a.reservedBytes,
    ...(a.verificationClaim?{verificationClaim:a.verificationClaim}:{})};
}
export function createSupabaseMediaAssetStore(options:{url:string;serviceRoleKey:string;fetchImpl?:typeof fetch;operationsPolicy?:{policyVersion:string;bucket:string}}): DurableMediaAssetStore {
  const url=new URL(options.url);
  if(url.protocol!=="https:" || url.username || url.password || url.search || url.hash || url.pathname!=="/" || !options.serviceRoleKey.trim()) throw Error("Invalid media store configuration");
  const fetchImpl=options.fetchImpl??fetch;
  const rpc=async(name:string,body:Record<string,unknown>):Promise<unknown>=>{
    try {
      const response=await fetchImpl(`${url.origin}/rest/v1/rpc/${name}`,{method:"POST",redirect:"error",headers:{apikey:options.serviceRoleKey,Authorization:`Bearer ${options.serviceRoleKey}`,"content-type":"application/json"},body:JSON.stringify(body),signal:AbortSignal.timeout(10000)});
      if(!response.ok) throw Error("RPC failed");
      return await response.json();
    } catch {throw Error("Media asset storage unavailable");}
  };
  const asset=async(name:string,owner:string,id:string,extra:Record<string,unknown>={})=>parseAsset(await rpc(name,{...binding(owner,id),...extra}),owner,id);
  const bool=async(name:string,body:Record<string,unknown>)=>{const value=await rpc(name,body);if(typeof value!=="boolean")throw Error("Invalid media asset response");return value;};
  const claim=(value:string)=>{if(!uuid.test(value))throw Error("Invalid media claim");return value;};
  return {
    durable:true,
    async recordUploadSign(owner,id,evidence){
      if(!options.operationsPolicy)throw Error("Guarded upload signing unavailable");
      const value=await rpc("record_media_upload_sign",{...binding(owner,id),p_evidence:evidence});
      if(!value||typeof value!=="object"||Array.isArray(value))throw Error("Invalid upload signing receipt");
      const v=value as Record<string,unknown>;
      if(v.state==='issued'&&Object.keys(v).length===2&&Number.isSafeInteger(v.expiresAt)&&Number(v.expiresAt)>0)return{state:'issued',expiresAt:v.expiresAt as number};
      if((v.state==='unknown'||v.state==='conflict')&&Object.keys(v).length===1)return{state:v.state};
      throw Error("Invalid upload signing receipt");
    },
    async reserve(a:MediaAsset,capacity:MediaCapacity) {
      binding(a.ownerKeyId,a.id);parseAsset(a,a.ownerKeyId,a.id);
      if(a.status!=="reserved" || ![capacity.ownerBytes,capacity.globalBytes,capacity.pendingPerOwner].every(Number.isSafeInteger) || capacity.ownerBytes<MAX_UPLOAD_BYTES || capacity.globalBytes<capacity.ownerBytes || capacity.pendingPerOwner<1) throw Error("Invalid media reservation");
      return bool("reserve_media_asset",{p_asset:a,p_owner_bytes:capacity.ownerBytes,p_global_bytes:capacity.globalBytes,p_pending:capacity.pendingPerOwner,...(options.operationsPolicy?{p_policy:options.operationsPolicy}:{})});
    },
    getOwned:(owner,id)=>asset("get_media_asset",owner,id),
    claimVerification:(owner,id,nonce,_clientNow)=>asset("claim_media_verification",owner,id,{p_claim:claim(nonce)}), // DB clock is authoritative.
    finishVerification:(owner,id,nonce,verified)=>asset("finish_media_verification",owner,id,{p_claim:claim(nonce),p_verified:verified}),
    cancel:(owner,id)=>asset("cancel_media_asset",owner,id),
    recoverVerification:(owner,id)=>asset("recover_media_verification",owner,id),
    pinJob:(owner,id,jobId)=>bool("pin_media_asset_job",{...binding(owner,id),p_job:jobId}),
    releaseJob:(owner,id,jobId)=>bool("release_media_asset_job",{...binding(owner,id),p_job:jobId}),
    claimCleanup:(owner,id,nonce)=>{if(options.operationsPolicy)throw Error("Use guarded cleanup protocol");return asset("claim_media_cleanup",owner,id,{p_claim:claim(nonce)});},
    finishCleanup:(owner,id,nonce,confirmed)=>{if(options.operationsPolicy)throw Error("Use guarded cleanup protocol");return bool("finish_media_cleanup",{...binding(owner,id),p_claim:claim(nonce),p_deleted:confirmed});},
  };
}
