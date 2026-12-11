import {randomUUID} from 'node:crypto';
import type {MediaAsset} from './media-asset-store.js';
import type {PublishRequest} from '../adapters/types.js';
import {parseMediaOperationBinding,parseMediaReceipt,sameMediaBinding,type MediaOperationBinding,type MediaNativeReceipt,type MediaReceiptState} from './media-operation-receipt.js';
import {validateOwnedMediaForProvider} from './media-asset-provider-policy.js';
export type MediaDispatchClaim=MediaOperationBinding&{assets:MediaAsset[]};
export type MediaDispatchSnapshot=MediaOperationBinding&{credentials:Record<string,unknown>;request:PublishRequest};
export type MediaSignEvidence={outcome:'issued';assetId:string;expiresAt:number}|{outcome:'unknown';assetId:string};
export type MediaSignReceipt={state:'issued';expiresAt:number}|{state:'unknown'|'conflict'};
export interface MediaDispatchStore {
 readonly durable:true;
 recordSign(owner:string,job:string,nonce:string,evidence:MediaSignEvidence):Promise<MediaSignReceipt>;
 claim(owner:string,job:string,nonce:string):Promise<MediaDispatchClaim|undefined>;
 begin(owner:string,job:string,nonce:string):Promise<MediaDispatchSnapshot|false>;
 finish(owner:string,job:string,nonce:string,receipt:MediaNativeReceipt):Promise<MediaReceiptState>;
 abort(owner:string,job:string,nonce:string):Promise<boolean>;
}
export type MediaReadCapability={url:string;expiresAt:number};
/** Unwired preparation. All signing completes BEFORE the one-use send transition.
 * A callback must invoke the provider immediately and never persist/log URLs.
 * Callback rejection is ambiguous; never retries or exposes provider error text. */
export async function dispatchOwnedMedia(options:{enabled?:boolean;store:MediaDispatchStore;ownerKeyId:string;jobId:string;now?:()=>number;
 allowFirstComment?:boolean;
 sign:(asset:MediaAsset)=>Promise<MediaReadCapability>;
 validateRead:(asset:MediaAsset,capability:MediaReadCapability)=>boolean;
 send:(context:{firstCommentAuthorized?:true;binding:MediaOperationBinding;request:PublishRequest;mediaUrls:readonly string[];credentials:Record<string,unknown>})=>Promise<MediaNativeReceipt>;
}):Promise<{outcome:'disabled'|'blocked'|'uncertain'}|{outcome:'accepted'|'published';receipt:MediaNativeReceipt}> {
 if(options.enabled!==true || options.store.durable!==true)return {outcome:'disabled'};
 const clock=options.now??Date.now;
 const now=()=>{const value=clock();if(!Number.isSafeInteger(value)||value<0)throw Error('Invalid clock');return value;};
 const nonce=randomUUID();let admitted=false, sending=false;let admittedBinding:MediaOperationBinding|undefined;
 try{
  const claim=await options.store.claim(options.ownerKeyId,options.jobId,nonce);
  if(!claim)return {outcome:'blocked'};admitted=true;admittedBinding=parseMediaOperationBinding(claim);
  if(claim.ownerKeyId!==options.ownerKeyId || claim.jobId!==options.jobId || claim.claim!==nonce || !Number.isSafeInteger(claim.expiresAt) || claim.expiresAt<=now() || claim.expiresAt>now()+120000 || claim.assets.length!==1 || claim.assetIds[0]!==claim.assets[0]?.id || claim.assets[0]?.mime==='video/mp4')throw Error('Invalid claim');
  const verdict=validateOwnedMediaForProvider({ownerKeyId:options.ownerKeyId,provider:claim.provider,platform:claim.platform,assets:claim.assets});
  if(!verdict.ok)throw Error('Unsupported media');
  const capabilities:MediaReadCapability[]=[];
  for(const asset of claim.assets){
   if(now()>=claim.expiresAt)throw Error('Expired claim');
   let signed:MediaReadCapability;
   try{signed=await options.sign(Object.freeze({...asset}));
    if(!options.validateRead(asset,signed)||!Number.isSafeInteger(signed.expiresAt)||signed.expiresAt<=now()+60000)throw Error('Invalid read capability');
   }catch{await options.store.recordSign(options.ownerKeyId,options.jobId,nonce,{outcome:'unknown',assetId:asset.id}).catch(()=>undefined);throw Error('Signing outcome uncertain');}
   // Claim already committed a signing-pending child. Preserve it on lost record
   // response; never re-sign or begin native dispatch without exact expiry proof.
   const recorded=await options.store.recordSign(options.ownerKeyId,options.jobId,nonce,{outcome:'issued',assetId:asset.id,expiresAt:signed.expiresAt});
   if(recorded.state!=='issued'||recorded.expiresAt!==signed.expiresAt)throw Error('Signing receipt unconfirmed');
   capabilities.push(signed);
  }
  if(now()>=claim.expiresAt || capabilities.some(c=>c.expiresAt<=now()+60000))throw Error('Expired claim');
  // A lost RPC response may conceal a committed transition. Treat admission
  // as potentially dispatched BEFORE awaiting; only explicit false is safe.
  sending=true;
  const frozen=await options.store.begin(options.ownerKeyId,options.jobId,nonce);
  if(frozen===false){sending=false;throw Error('Dispatch changed');}
  if(!frozen||!sameMediaBinding(admittedBinding,parseMediaOperationBinding(frozen))||!frozen.request||frozen.request.accountId!==frozen.connectionId||frozen.request.connectionId!==frozen.connectionId||frozen.request.pageId!==frozen.nativeTargetId||frozen.request.provider!=='meta'||frozen.request.platform!=='facebook'||typeof frozen.request.text!=='string'||JSON.stringify(frozen.request.mediaAssetIds)!==JSON.stringify(frozen.assetIds)||(frozen.request.mediaUrls?.length??0)>0||(Object.hasOwn(frozen.request,'firstComment')&&!options.allowFirstComment)||(options.allowFirstComment&&!frozen.request.firstComment)||!frozen.credentials||typeof frozen.credentials!=='object'||Array.isArray(frozen.credentials))throw Error('Invalid dispatch snapshot');
  // This is the durable commitment boundary: interruption now is uncertain.
  if(now()>=Math.min(claim.expiresAt,frozen.expiresAt))throw Error('Dispatch delayed');
  const result=parseMediaReceipt(await options.send({...(options.allowFirstComment?{firstCommentAuthorized:true as const}:{}),binding:parseMediaOperationBinding(frozen),request:structuredClone(frozen.request),mediaUrls:capabilities.map(c=>c.url),credentials:structuredClone(frozen.credentials)}),admittedBinding);
  const settled=await options.store.finish(options.ownerKeyId,options.jobId,nonce,result);
  if(result.outcome==='unknown'||settled.state!==result.outcome)return {outcome:'uncertain'};
  return {outcome:result.outcome,receipt:result};
 }catch{
  if(sending){admittedBinding&&await options.store.finish(options.ownerKeyId,options.jobId,nonce,{outcome:'unknown',provider:'meta',nativeTargetId:admittedBinding.nativeTargetId}).catch(()=>undefined);return {outcome:'uncertain'};}
  if(admitted)await options.store.abort(options.ownerKeyId,options.jobId,nonce).catch(()=>false);
  return {outcome:'blocked'};
 }
}
