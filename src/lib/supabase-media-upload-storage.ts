import type { MediaUploadStorage } from '../routes/media-assets.js';
import type { MediaAsset } from './media-asset-store.js';
import { MAX_UPLOAD_BYTES, PROVIDER_UPLOAD_TOKEN_MS, UPLOAD_TYPES } from './media-upload-policy.js';
import { inspectMediaResponse } from './media-upload-inspection.js';

/** Unmounted/default-off. Credentials are injected server-side; never discovers
 * credentials, creates a bucket, changes policies, or enables paid services. */
export function createSupabaseMediaUploadStorage(options: {
  url: string; bucket: string; serviceRoleKey: string; enabled?: boolean; requireBoundTokenClaims?:boolean;
  fetchImpl?: typeof fetch; now?: () => number;
}): MediaUploadStorage {
  const origin = new URL(options.url);
  if(origin.protocol!=='https:' || origin.username || origin.password || origin.search || origin.hash || origin.pathname!=='/' || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(options.bucket) || !options.serviceRoleKey.trim()) throw Error('Invalid media storage configuration');
  const base=origin.origin+'/storage/v1', transport=options.fetchImpl??fetch, clock=options.now??Date.now;
  const now=()=>{const n=clock();if(!Number.isSafeInteger(n)||n<0)throw Error('Media clock unavailable');return n;};
  const request=async(path:string,init:RequestInit={})=>{
    if(options.enabled!==true)throw Error('Media storage disabled');
    const response=await transport(base+path,{...init,redirect:'error',signal:AbortSignal.timeout(30_000),headers:{authorization:`Bearer ${options.serviceRoleKey}`,apikey:options.serviceRoleKey,...init.headers}});
    if(!response.ok){await response.body?.cancel();throw Error('Media storage unavailable');}return response;
  };
  const path=(asset:MediaAsset)=>{
    if(!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(asset.id) || !Object.hasOwn(UPLOAD_TYPES,asset.mime) || asset.objectPath!==`assets/${asset.id}.${UPLOAD_TYPES[asset.mime].extension}` || !asset.ownerKeyId || !Number.isSafeInteger(asset.bytes) || asset.bytes<=0 || asset.bytes>UPLOAD_TYPES[asset.mime].maxBytes)throw Error('Invalid media binding');
    return `${options.bucket}/${asset.objectPath}`;
  };
  const json=async(response:Response)=>{
    // Bounded metadata responses; do not surface provider body/credentials.
    if(!response.body)throw Error('Invalid storage response');
    const reader=response.body.getReader();let text='',bytes=0;const decoder=new TextDecoder();
    try{while(true){const chunk=await reader.read();if(chunk.done)break;bytes+=chunk.value.length;if(bytes>16384)throw Error('Oversized storage response');text+=decoder.decode(chunk.value,{stream:true});}text+=decoder.decode();return JSON.parse(text);}
    finally{await reader.cancel().catch(()=>{});reader.releaseLock();}
  };
  return {
    async issue(asset){try {
      const object=path(asset);
      if(asset.status!=='reserved'||!Number.isSafeInteger(asset.authorizationExpiresAt)||now()>=asset.authorizationExpiresAt)throw Error('Invalid reservation');
      // Read-only admission ensures an existing private bucket actually enforces
      // the worst-case reservation and excludes active/document content types.
      const bucket=await json(await request(`/bucket/${options.bucket}`));
      if(bucket.id!==options.bucket || bucket.public!==false || !Number.isSafeInteger(bucket.file_size_limit) || bucket.file_size_limit<=0 || bucket.file_size_limit>MAX_UPLOAD_BYTES || !Array.isArray(bucket.allowed_mime_types) || bucket.allowed_mime_types.length!==3 || !Object.keys(UPLOAD_TYPES).every(m=>bucket.allowed_mime_types.includes(m)))throw Error('Unsafe media bucket');
      if(now()>=asset.authorizationExpiresAt-PROVIDER_UPLOAD_TOKEN_MS)throw Error('Late issuance');
      const issued=await json(await request(`/object/upload/sign/${object}`,{method:'POST',headers:{'content-type':'application/json','x-upsert':'false'},body:'{}'}));
      if(typeof issued.url!=='string')throw Error('Invalid upload response');
      const url=new URL(base+issued.url), token=url.searchParams.get('token');
      if(url.origin!==origin.origin || url.pathname!==`/storage/v1/object/upload/sign/${object}` || url.username || url.password || url.hash || [...url.searchParams.keys()].some(k=>k!=='token') || url.searchParams.getAll('token').length!==1 || !token || token.length>12000)throw Error('Invalid upload binding');
      // Not signature verification: trust only our authenticated issuance response.
      // exp is an extra cleanup-horizon guard, never an identity/auth decision.
      const parts=token.split('.');if(parts.length!==3)throw Error('Invalid token');
      const claims=JSON.parse(Buffer.from(parts[1],'base64url').toString('utf8'));
      if(!Number.isSafeInteger(claims.exp)||!Number.isSafeInteger(claims.exp*1000)||claims.exp*1000>asset.authorizationExpiresAt||claims.exp*1000<=now())throw Error('Unsafe token expiry');
      if(options.requireBoundTokenClaims&&(claims.url!==object||claims.upsert!==false||(claims.scope!==undefined&&claims.scope!=='upload')))throw Error('Invalid upload claims');
      return {url:url.toString(),token,...(options.requireBoundTokenClaims?{authorizationExpiresAt:claims.exp*1000}:{})};
    }catch{throw Error('Media upload authorization unavailable');}},
    async inspect(asset){try {
      const object=path(asset);if(asset.status!=='verifying')throw Error('Verification required');
      return await inspectMediaResponse(await request(`/object/authenticated/${object}`),asset.bytes);
    }catch{throw Error('Media inspection unavailable');}}
  };
}
