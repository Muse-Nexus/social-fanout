import type {OwnedFirstCommentPublisher} from './facebook-first-comment-runtime.js';
import {mediaUploadDestinationRules} from './media-upload-destination-rules.js';
import {createCapturedFacebookMediaAdapter} from '../providers/facebook-owned-media.js';
import {createSupabaseMediaReceiptStore} from './supabase-media-receipt-store.js';
import {createMediaReceiptReconciler,type MediaReceiptReconciler} from './media-receipt-reconciliation.js';
import {createMediaCleanupWorker} from './media-cleanup-worker.js';
import {createSupabaseMediaCleanupStore} from './supabase-media-cleanup-store.js';
import {createSupabaseMediaCleanupStorage} from './supabase-media-cleanup-storage.js';
import type {MediaOperationsAdmission} from './media-operations-readiness.js';
import {createSupabaseMediaAssetStore} from './supabase-media-asset-store.js';
import {createSupabaseMediaUploadStorage} from './supabase-media-upload-storage.js';
import {createSupabaseMediaReadStorage} from './supabase-media-read-storage.js';
import {createSupabaseMediaDispatchStore} from './supabase-media-dispatch-store.js';
import {createMediaPublishingFeature,type MediaPublishingFeature} from './media-publishing-feature.js';
import type {MediaAssetsOptions} from '../routes/media-assets.js';
export type MediaUploadFeature={ownedFirstComment?:OwnedFirstCommentPublisher;route:MediaAssetsOptions;publishing:MediaPublishingFeature;receipts?:MediaReceiptReconciler;cleanup?:ReturnType<typeof createMediaCleanupWorker>};
/** No new infrastructure/credentials. All inputs are explicitly injected after
 * billing, bucket and retention approval. Missing config ALWAYS returns disabled.
 * Initial activation is an allowlisted existing-key pilot, not a public rollout. */
export function createMediaUploadFeature(options:{enabled?:boolean;operationsAdmission?:MediaOperationsAdmission;graphApiVersion?:string;url?:string;serviceRoleKey?:string;bucket?:string;ownerBytes?:number;globalBytes?:number;pendingPerOwner?:number;readLifetimeSeconds?:number;allowedOwnerKeyIds?:readonly string[];fetchImpl?:typeof fetch}):MediaUploadFeature|undefined{
 if(options.enabled!==true)return;
 if(!options.operationsAdmission||options.operationsAdmission.protocolVersion!==2||options.operationsAdmission.bucket!==options.bucket||options.operationsAdmission.readLifetimeSeconds!==options.readLifetimeSeconds||!/^[-a-zA-Z0-9_.]{1,64}$/.test(options.operationsAdmission.policyVersion)||!options.graphApiVersion||!/^v\d+\.\d+$/.test(options.graphApiVersion)||!options.url||!options.serviceRoleKey||!options.bucket||options.allowedOwnerKeyIds?.length!==1||options.allowedOwnerKeyIds.some(id=>!/^[A-Za-z0-9_-]{1,128}$/.test(id))||![options.ownerBytes,options.globalBytes,options.pendingPerOwner,options.readLifetimeSeconds].every(v=>typeof v==='number'&&Number.isSafeInteger(v)&&v>0)||options.ownerBytes!<52428800||options.globalBytes!<options.ownerBytes!||options.readLifetimeSeconds!<120||options.readLifetimeSeconds!>86400)return;
 const allowed=new Set(options.allowedOwnerKeyIds),common={url:options.url,serviceRoleKey:options.serviceRoleKey,fetchImpl:options.fetchImpl};
 const assets=createSupabaseMediaAssetStore({...common,operationsPolicy:{policyVersion:options.operationsAdmission.policyVersion,bucket:options.bucket}}),storage=createSupabaseMediaUploadStorage({...common,bucket:options.bucket,enabled:true,requireBoundTokenClaims:true});
 const reads=createSupabaseMediaReadStorage({...common,bucket:options.bucket,enabled:true,readLifetimeSeconds:options.readLifetimeSeconds!});
 const dispatch=createSupabaseMediaDispatchStore(common);
 const captured=createCapturedFacebookMediaAdapter({graphApiVersion:options.graphApiVersion,fetchImpl:options.fetchImpl??fetch});
 const receiptStore=createSupabaseMediaReceiptStore(common),cleanupStore=createSupabaseMediaCleanupStore(common);
 // Preserve the original cursor while filtering a bounded page: other owners
 // cannot be touched, and a page of non-pilot rows does not reset/starve the scan.
 const receipts=createMediaReceiptReconciler({enabled:true,allowedOwnerKeyIds:options.allowedOwnerKeyIds,store:{...receiptStore,
  due:async(after,limit)=>{const page=await receiptStore.due(after,limit);return{...page,items:page.items.filter(item=>allowed.has(item.ownerKeyId))};},
  claim:async(owner,job,nonce)=>allowed.has(owner)?receiptStore.claim(owner,job,nonce):undefined},verify:captured.verify});
 const cleanup=createMediaCleanupWorker({store:{...cleanupStore,
  due:async(after,limit)=>{const page=await cleanupStore.due(after,limit);return{...page,items:page.items.filter(item=>allowed.has(item.ownerKeyId))};},
  claim:async(owner,id,nonce)=>allowed.has(owner)?cleanupStore.claim(owner,id,nonce):null},storage:createSupabaseMediaCleanupStorage({...common,bucket:options.bucket,enabled:true})});
 const composed=createMediaPublishingFeature({enabled:true,assets,reads,dispatch:createSupabaseMediaDispatchStore({...common,firstComment:true}),sendCaptured:captured.send});
 const inner=createMediaPublishingFeature({enabled:true,assets,reads,dispatch,sendCaptured:captured.send});
 const permit=(owner:string)=>{if(!allowed.has(owner))throw Error('Uploads are not enabled for this key.');};
 const publishing:MediaPublishingFeature={atomicReceipts:true,admitRequest:async(o,k,b)=>{permit(o);return inner.admitRequest(o,k,b);},validate:async(o,r)=>{permit(o);return inner.validate(o,r);},pin:async(o,j,r)=>{permit(o);return inner.pin(o,j,r);},publish:async(o,j,r,s)=>{permit(o);return inner.publish(o,j,r,s);}};
 const destinationRules=mediaUploadDestinationRules().map(rule=>rule.provider==='meta'&&rule.platform==='facebook'?{...rule,imageMimes:['image/jpeg','image/png'],imageMaxCount:1,videoMaxCount:0,reason:undefined}:{...rule,imageMimes:[],imageMaxCount:0,videoMaxCount:0,reason:'This destination is held until its shared media authority and receipt integration is verified.'});
 const ownedFirstComment:OwnedFirstCommentPublisher={protocolVersion:2,eligible:owner=>allowed.has(owner),publish:async(owner,job,request)=>{permit(owner);return composed.publishFirstComment!(owner,job,request);}};
 return {ownedFirstComment,route:{enabled:true,requireUploadSignReceipt:true,store:assets,storage,destinationRules,allowedUploadMimes:['image/jpeg','image/png'],capacity:{ownerBytes:options.ownerBytes!,globalBytes:options.globalBytes!,pendingPerOwner:options.pendingPerOwner!},allowedOwnerKeyIds:allowed,browserConfiguration:{storageOrigin:new URL(options.url).origin,bucket:options.bucket}},publishing,receipts,cleanup};
}
