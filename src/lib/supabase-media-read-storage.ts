import type {MediaAsset} from './media-asset-store.js';
import type {MediaReadCapability} from './media-asset-dispatch.js';
import {UPLOAD_TYPES} from './media-upload-policy.js';
/** Default-off, injected server-only read signer. Caller must hold a current
 * owned job dispatch claim; this module is NOT an authorization boundary. */
export function createSupabaseMediaReadStorage(options:{enabled?:boolean;url:string;bucket:string;serviceRoleKey:string;readLifetimeSeconds:number;fetchImpl?:typeof fetch;now?:()=>number}){
 const origin=new URL(options.url),transport=options.fetchImpl??fetch,clock=options.now??Date.now;
 if(origin.protocol!=='https:'||origin.pathname!=='/'||origin.username||origin.password||origin.search||origin.hash||!/^[a-z0-9][a-z0-9-]{0,62}$/.test(options.bucket)||!options.serviceRoleKey.trim()||!Number.isSafeInteger(options.readLifetimeSeconds)||options.readLifetimeSeconds<120||options.readLifetimeSeconds>86400)throw Error('Invalid read storage configuration');
 const now=()=>{const n=clock();if(!Number.isSafeInteger(n)||n<0)throw Error('Invalid clock');return n;};
 const pathname=(asset:MediaAsset)=>{
  if(asset.status!=='verified'||!asset.ownerKeyId||!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(asset.id)||!Object.hasOwn(UPLOAD_TYPES,asset.mime)||asset.objectPath!==`assets/${asset.id}.${UPLOAD_TYPES[asset.mime].extension}`)throw Error('Invalid owned media');
  return `/storage/v1/object/sign/${options.bucket}/${asset.objectPath}`;
 };
 const validate=(asset:MediaAsset,capability:MediaReadCapability)=>{
  try{const url=new URL(capability.url);return url.origin===origin.origin&&url.pathname===pathname(asset)&&!url.username&&!url.password&&!url.hash&&url.searchParams.getAll('token').length===1&&Boolean(url.searchParams.get('token'))&&[...url.searchParams.keys()].every(k=>k==='token')&&Number.isSafeInteger(capability.expiresAt)&&capability.expiresAt>now();}catch{return false;}
 };
 return {validate,
  async sign(asset:MediaAsset):Promise<MediaReadCapability>{try{
   if(options.enabled!==true)throw Error('Disabled');const path=pathname(asset),started=now();
   const response=await transport(origin.origin+path,{method:'POST',redirect:'error',signal:AbortSignal.timeout(10000),headers:{authorization:`Bearer ${options.serviceRoleKey}`,apikey:options.serviceRoleKey,'content-type':'application/json'},body:JSON.stringify({expiresIn:options.readLifetimeSeconds})});
   if(!response.ok||!response.body){await response.body?.cancel();throw Error('Signing failed');}
   const reader=response.body.getReader();let bytes=0,text='';const decoder=new TextDecoder();
   try{while(true){const chunk=await reader.read();if(chunk.done)break;bytes+=chunk.value.length;if(bytes>16384)throw Error('Invalid metadata');text+=decoder.decode(chunk.value,{stream:true});}text+=decoder.decode();}finally{await reader.cancel().catch(()=>{});reader.releaseLock();}
   const body=JSON.parse(text);if(typeof body.signedURL!=='string')throw Error('Invalid response');
   const url=new URL(origin.origin+'/storage/v1'+body.signedURL),token=url.searchParams.get('token');
   if(!token||token.length>12000||token.split('.').length!==3)throw Error('Invalid response');
   // Expiry only; authenticated provider response is trusted, not decoded claims.
   const claims=JSON.parse(Buffer.from(token.split('.')[1],'base64url').toString('utf8'));
   const result={url:url.toString(),expiresAt:claims.exp*1000};
   if(!Number.isSafeInteger(claims.exp)||!validate(asset,result)||result.expiresAt>started+options.readLifetimeSeconds*1000+30000||result.expiresAt<=now()+60000)throw Error('Invalid expiry');
   return result;
  }catch{throw Error('Owned media read capability unavailable');}}
 };
}
