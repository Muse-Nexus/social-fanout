import type {CapturedOwnedMediaSend} from '../providers/facebook-owned-media.js';
import type {MediaNativeReceipt} from './media-operation-receipt.js';
import type {Provider} from '../providers/types.js';
import {type MediaRequestAdmission} from './media-request-admission.js';
import type {PublishRequest,PublishResult} from '../adapters/types.js';
import type {DurableMediaAssetStore} from './supabase-media-asset-store.js';
import type {MediaDispatchStore,MediaReadCapability} from './media-asset-dispatch.js';
import type {MediaAsset} from './media-asset-store.js';
import {dispatchOwnedMedia} from './media-asset-dispatch.js';
import {validateOwnedMediaForProvider} from './media-asset-provider-policy.js';
export class OwnedMediaPublishError extends Error {
 constructor(readonly outcomeUnknown:boolean){super(outcomeUnknown?'Publishing outcome is pending. Check Posts and the native account; do not retry.':'Owned media could not be admitted. Nothing was sent.');this.name='OwnedMediaPublishError';}
}
export type OwnedMediaRequest=PublishRequest&{mediaAssetIds?:string[]};
export type MediaPublishingFeature={
 readonly atomicReceipts?:true;
 admitRequest(owner:string,key:unknown,body:unknown):Promise<boolean>;
 validate(owner:string,request:OwnedMediaRequest):Promise<void>;
 pin(owner:string,job:string,request:OwnedMediaRequest):Promise<void>;
 publishFirstComment?(owner:string,job:string,request:OwnedMediaRequest):Promise<PublishResult>;
 publish(owner:string,job:string,request:OwnedMediaRequest,send:(request:PublishRequest,credentials:Record<string,unknown>)=>Promise<PublishResult>):Promise<PublishResult>;
};
export function createMediaPublishingFeature(options:{enabled?:boolean;admissions?:MediaRequestAdmission;assets:DurableMediaAssetStore;dispatch:MediaDispatchStore;
 sendCaptured?:(context:CapturedOwnedMediaSend)=>Promise<MediaNativeReceipt>;
 reads:{sign(asset:MediaAsset):Promise<MediaReadCapability>;validate(asset:MediaAsset,capability:MediaReadCapability):boolean};now?:()=>number;
}):MediaPublishingFeature{
 const ids=(request:OwnedMediaRequest)=>{const list=request.mediaAssetIds;if(options.enabled!==true||!Array.isArray(list)||!list.length||list.length>9||new Set(list).size!==list.length||list.some(id=>typeof id!=='string'||!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id))||(request.mediaUrls?.length??0)>0||!request.provider)throw new OwnedMediaPublishError(false);return list;};
 const validate=async(owner:string,request:OwnedMediaRequest,composed=false)=>{
  if(request.provider!=='meta'||request.platform!=='facebook'||!request.pageId||!request.connectionId||request.connectionId!==request.accountId||(Object.hasOwn(request,'firstComment')&&!composed))throw new OwnedMediaPublishError(false);
  if(composed&&(!request.firstComment||typeof request.firstComment.text!=='string'||!request.firstComment.text.trim()||request.firstComment.text.length>2000||typeof request.firstComment.commentsConnectionId!=='string'||!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(request.firstComment.commentsConnectionId)||request.scheduledAt!==null&&request.scheduledAt!==undefined))throw new OwnedMediaPublishError(false);
  const assets=[];for(const id of ids(request)){const asset=await options.assets.getOwned(owner,id);if(!asset)throw new OwnedMediaPublishError(false);assets.push(asset);}
  if(assets.length!==1||assets[0].mime==='video/mp4')throw new OwnedMediaPublishError(false);
  if(!validateOwnedMediaForProvider({ownerKeyId:owner,provider:request.provider!,platform:request.platform,assets}).ok)throw new OwnedMediaPublishError(false);
 };
 const publish=async(owner:string,job:string,request:OwnedMediaRequest,composed=false):Promise<PublishResult>=>{ids(request);if(!options.sendCaptured)throw new OwnedMediaPublishError(false);
  if(composed)await validate(owner,request,true);
  const outcome=await dispatchOwnedMedia({enabled:options.enabled,allowFirstComment:composed,store:options.dispatch,ownerKeyId:owner,jobId:job,now:options.now,sign:a=>options.reads.sign(a),validateRead:(a,c)=>options.reads.validate(a,c),send:options.sendCaptured});
  if(outcome.outcome==='accepted'||outcome.outcome==='published')return{ok:true,provider:'meta',providerPostId:outcome.receipt.nativeReceiptId!,status:outcome.outcome==='published'?'published':'queued'};
  throw new OwnedMediaPublishError(outcome.outcome==='uncertain');
 };
 return {atomicReceipts:true,validate,
  publishFirstComment:(owner,job,request)=>publish(owner,job,request,true),
  // Only the shared guarded quota command mapping may admit SF01 publication.
  async admitRequest(){throw new OwnedMediaPublishError(false);},
  async pin(owner,job,request){await validate(owner,request);for(const id of ids(request))if(!await options.assets.pinJob(owner,id,job))throw new OwnedMediaPublishError(false);},
  publish:(owner,job,request,_legacySend)=>publish(owner,job,request),
 };
}

/** Frozen credential adapters may require an authoritative native identity.
 * Never accept a browser-supplied reviewedTarget for this path. */
export async function publishFrozenOwnedMedia(provider:Provider,request:PublishRequest,credentials:Record<string,unknown>):Promise<PublishResult>{
 if(!provider.publishStrictPost)throw new OwnedMediaPublishError(false);
 const {reviewedTarget:_untrusted,...native}=request;
 if(request.provider==='bluesky'){
  const targets=await provider.listStrictPublishTargets?.(structuredClone(credentials),request.connectionId??request.accountId);
  if(!targets||targets.length!==1||targets[0].platform!=='bluesky'||targets[0].kind!=='account'||!targets[0].id.startsWith('did:'))throw Error('Frozen Bluesky identity unavailable');
  return provider.publishStrictPost({...native,reviewedTarget:{kind:'account',id:targets[0].id}},structuredClone(credentials));
 }
 return provider.publishStrictPost(native,structuredClone(credentials));
}
