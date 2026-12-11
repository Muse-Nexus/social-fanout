import {createHash,randomUUID} from 'node:crypto';
import type {PublishRequest} from '../adapters/types.js';
import type {MediaAsset} from './media-asset-store.js';
import type {MediaUploadStorage} from '../routes/media-assets.js';
import type {MediaReadCapability} from './media-asset-dispatch.js';
import {uploadIntent,verifyUpload,UPLOAD_TYPES} from './media-upload-policy.js';
import {facebookVideoCanonical} from './facebook-video-command-admission.js';
import type {OrdinaryOwnedActor,OrdinaryOwnedStore} from './ordinary-owned-store.js';
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const hex=/^[a-f0-9]{64}$/u;
const record=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==='object'&&!Array.isArray(v);
const hash=(v:string)=>createHash('sha256').update(v).digest('hex');
export type OrdinaryOwnedReceipt={outcome:'published'|'accepted';nativeReceiptId:string};
export type OrdinaryOwnedAttempt={id:string;jobId:string;assetId:string;status:'admitted'|'read_claimed'|'begun'|'accepted'|'published'|'unknown'|'erased';mediaKind:'image'|'video';receipt?:OrdinaryOwnedReceipt};
export type OrdinaryOwnedLookup={status:'absent'|'conflict'}|{status:'existing'|'admitted';attempt:OrdinaryOwnedAttempt};
export type OrdinaryOwnedSend={attempt:OrdinaryOwnedAttempt;asset:MediaAsset;request:PublishRequest;credentials:{pageAccessToken:string};expiresAt:number;url:string};
export type OrdinaryOwnedFeature=ReturnType<typeof createOrdinaryOwnedFeature>;
function actor(value:OrdinaryOwnedActor){if(!value||!uuid.test(value.ownerId)||!value.keyId||value.keyId.length>200||!hex.test(value.keyFingerprint))throw Error('ordinary_owned_actor_invalid');return {...value};}
function asset(value:unknown,keyId:string):MediaAsset{
 if(!record(value)||typeof value.id!=='string'||!uuid.test(value.id)||value.ownerKeyId!==keyId||typeof value.mime!=='string'||!Object.hasOwn(UPLOAD_TYPES,value.mime)||typeof value.bytes!=='number'||!uploadIntent({mime:value.mime,bytes:value.bytes})||value.objectPath!==`assets/${value.id}.${UPLOAD_TYPES[value.mime as keyof typeof UPLOAD_TYPES].extension}`||!['reserved','verifying','verified','canceled','rejected'].includes(String(value.status))||!Number.isSafeInteger(value.authorizationExpiresAt)||!Number.isSafeInteger(value.reservedBytes))throw Error('ordinary_owned_asset_invalid');
 return value as unknown as MediaAsset;
}
function attempt(value:unknown):OrdinaryOwnedAttempt{
 if(!record(value)||typeof value.id!=='string'||!uuid.test(value.id)||typeof value.jobId!=='string'||!/^oow1_[0-9a-f-]{36}$/iu.test(value.jobId)||typeof value.assetId!=='string'||!uuid.test(value.assetId)||!['admitted','read_claimed','begun','accepted','published','unknown','erased'].includes(String(value.status))||!['image','video'].includes(String(value.mediaKind)))throw Error('ordinary_owned_attempt_invalid');
 const result={id:value.id,jobId:value.jobId,assetId:value.assetId,status:value.status,mediaKind:value.mediaKind} as OrdinaryOwnedAttempt;
 if(value.receipt!=null){if(!record(value.receipt)||!['published','accepted'].includes(String(value.receipt.outcome))||typeof value.receipt.nativeReceiptId!=='string'||(result.mediaKind==='video'?(!/^\d{1,100}$/u.test(value.receipt.nativeReceiptId)||value.receipt.outcome!=='accepted'):!/^\d+_\d+$/u.test(value.receipt.nativeReceiptId)))throw Error('ordinary_owned_receipt_invalid');result.receipt=value.receipt as OrdinaryOwnedReceipt;}
 return result;
}
export function ordinaryOwnedRequest(body:unknown):PublishRequest{
 if(!record(body)||Object.keys(body).some(k=>!['accountId','connectionId','provider','platform','pageId','text','mediaAssetIds','mediaUrls','scheduledAt','dryRun'].includes(k))||body.platform!=='facebook'||body.provider!=='meta'||typeof body.connectionId!=='string'||!uuid.test(body.connectionId)||body.accountId!==body.connectionId||typeof body.pageId!=='string'||!/^\d{1,40}$/u.test(body.pageId)||typeof body.text!=='string'||body.text.length>63206||body.text.includes('\0')||!Array.isArray(body.mediaAssetIds)||body.mediaAssetIds.length!==1||typeof body.mediaAssetIds[0]!=='string'||!uuid.test(body.mediaAssetIds[0])||(body.mediaUrls!==undefined&&(!Array.isArray(body.mediaUrls)||body.mediaUrls.length!==0))||(body.scheduledAt!==undefined&&body.scheduledAt!==null)||(body.dryRun!==undefined&&body.dryRun!==false))throw Error('ordinary_owned_shape_unsupported');
 return structuredClone(body) as unknown as PublishRequest;
}
export function ordinaryOwnedBinding(who:OrdinaryOwnedActor,key:string,body:unknown){actor(who);if(typeof key!=='string'||! /^[\x21-\x7e]{1,200}$/u.test(key)||!key.startsWith('owned-v1:'))throw Error('ordinary_owned_request_key_required');const canonical=facebookVideoCanonical(body);if(Buffer.byteLength(canonical)>100000)throw Error('ordinary_owned_command_oversized');return {identityDigest:hash(JSON.stringify(['ordinary-owned-v1',who.keyId,who.keyFingerprint,key])),commandDigest:hash(canonical)};}
export function createOrdinaryOwnedFeature(options:{enabled?:boolean;browserConfiguration?:{storageOrigin:string;bucket:string};store:OrdinaryOwnedStore;uploads:MediaUploadStorage;reads:{sign(asset:MediaAsset):Promise<MediaReadCapability>;validate(asset:MediaAsset,value:MediaReadCapability):boolean};send:(context:OrdinaryOwnedSend)=>Promise<OrdinaryOwnedReceipt>;now?:()=>number}){
 const clock=options.now??Date.now;
 const enabled=options.enabled===true&&options.store.durable===true;
 const call=async(action:string,who:OrdinaryOwnedActor,input:Record<string,unknown>={})=>{if(!enabled)throw Error('ordinary_owned_disabled');const value=await options.store.call(action,{...input,actor:actor(who)});if(!record(value))throw Error('ordinary_owned_response_invalid');return value;};
 const readAsset=(v:Record<string,unknown>,who:OrdinaryOwnedActor)=>v.asset===null?null:asset(v.asset,who.keyId);
 const lookup=async(who:OrdinaryOwnedActor,key:string,body:unknown):Promise<OrdinaryOwnedLookup>=>{
  const value=await call('lookup',who,ordinaryOwnedBinding(who,key,body));if(value.status==='absent'||value.status==='conflict')return {status:value.status};if(value.status!=='existing')throw Error('ordinary_owned_lookup_unknown');return {status:'existing',attempt:attempt(value.attempt)};
 };
 return {enabled,lookup,browserConfiguration:options.browserConfiguration,
  async status(who:OrdinaryOwnedActor,key:string){const {identityDigest}=ordinaryOwnedBinding(who,key,{});const result=await call('status',who,{identityDigest});if(result.status==='absent')return null;if(result.status!=='existing')throw Error('ordinary_owned_status_unknown');return attempt(result.attempt);},
  async reserve(who:OrdinaryOwnedActor,target:{connectionId:string;pageId:string},intent:unknown){
   const valid=uploadIntent(intent);if(!valid||!uuid.test(target.connectionId)||!/^\d{1,40}$/u.test(target.pageId))throw Error('ordinary_owned_intent_invalid');
   const reserved=readAsset(await call('reserve',who,{target,...valid}),who);if(!reserved||reserved.status!=='reserved')throw Error('ordinary_owned_reserve_unknown');
   try{
    const claimed=readAsset(await call('sign_upload',who,{assetId:reserved.id}),who);if(!claimed||claimed.id!==reserved.id||claimed.status!=='reserved')throw Error('ordinary_owned_sign_held');
    const upload=await options.uploads.issue(claimed);const uploadUrl=new URL(upload.url);if(uploadUrl.protocol!=='https:'||uploadUrl.username||uploadUrl.password||uploadUrl.hash||typeof upload.token!=='string'||!upload.token.trim())throw Error('ordinary_owned_upload_capability_invalid');if(options.browserConfiguration&&(uploadUrl.origin!==options.browserConfiguration.storageOrigin||uploadUrl.pathname!==`/storage/v1/object/upload/sign/${options.browserConfiguration.bucket}/${claimed.objectPath}`||uploadUrl.searchParams.getAll('token').length!==1||uploadUrl.searchParams.get('token')!==upload.token||[...uploadUrl.searchParams.keys()].some(k=>k!=='token')))throw Error('ordinary_owned_upload_binding_invalid');if(!Number.isSafeInteger(upload.authorizationExpiresAt)||upload.authorizationExpiresAt!>claimed.authorizationExpiresAt||upload.authorizationExpiresAt!<=clock())throw Error('ordinary_owned_expiry_invalid');
    const issued=await call('finish_upload_sign',who,{assetId:reserved.id,outcome:'issued',expiresAt:upload.authorizationExpiresAt});if(issued.state!=='issued'||issued.expiresAt!==upload.authorizationExpiresAt)throw Error('ordinary_owned_sign_unknown');
    return {asset:reserved,upload};
   }catch{await call('finish_upload_sign',who,{assetId:reserved.id,outcome:'unknown'}).catch(()=>{});throw Error('ordinary_owned_upload_unavailable');}
  },
  async get(who:OrdinaryOwnedActor,assetId:string){if(!uuid.test(assetId))return null;return readAsset(await call('get',who,{assetId}),who);},
  async cancel(who:OrdinaryOwnedActor,assetId:string){if(!uuid.test(assetId))throw Error('ordinary_owned_asset_invalid');return readAsset(await call('cancel',who,{assetId}),who);},
  async finalize(who:OrdinaryOwnedActor,assetId:string){
   if(!uuid.test(assetId))throw Error('ordinary_owned_asset_invalid');const claim=randomUUID();const current=readAsset(await call('claim_verify',who,{assetId,claim}),who);if(!current||current.status!=='verifying')throw Error('ordinary_owned_verify_held');
   let verified=false;try{verified=verifyUpload(current,await options.uploads.inspect(current));}catch{/* Unknown inspection never promotes bytes. */}
   return readAsset(await call('finish_verify',who,{assetId,claim,verified}),who);
  },
  async publish(who:OrdinaryOwnedActor,key:string,body:unknown,publishUseReceipt:string):Promise<{attempt:OrdinaryOwnedAttempt;freshAcceptance:boolean}>{
   const binding=ordinaryOwnedBinding(who,key,body),prior=await lookup(who,key,body);if(prior.status==='conflict')throw Error('ordinary_owned_command_conflict');if(prior.status==='existing')return {attempt:prior.attempt,freshAcceptance:false};
   const request=ordinaryOwnedRequest(body);const admitted=await call('admit',who,{...binding,request,assetId:request.mediaAssetIds![0],publishUseReceipt});
   if(admitted.status==='conflict')throw Error('ordinary_owned_command_conflict');if(!['admitted','existing'].includes(String(admitted.status)))throw Error('ordinary_owned_admission_unknown');
   let current=attempt(admitted.attempt);if(admitted.status==='existing')return {attempt:current,freshAcceptance:false};
   try{
    const signed=await call('sign_read',who,{attemptId:current.id});const media=asset(signed.asset,who.keyId);if(media.id!==current.assetId||media.status!=='verified')throw Error('ordinary_owned_sign_binding');
    const capability=await options.reads.sign(media);if(!options.reads.validate(media,capability)||!Number.isSafeInteger(signed.expiresAt)||capability.expiresAt>Number(signed.expiresAt))throw Error('ordinary_owned_read_expiry');
    const begin=await call('begin',who,{attemptId:current.id,readExpiresAt:capability.expiresAt});if(begin.allowed!==true)throw Error('ordinary_owned_begin_held');
    const frozen=ordinaryOwnedRequest(begin.request),begun=attempt(begin.attempt);const captured=asset(begin.asset,who.keyId);
    if(begun.id!==current.id||begun.jobId!==current.jobId||begun.status!=='begun'||begun.mediaKind!==current.mediaKind||begun.assetId!==media.id||captured.id!==media.id||captured.objectPath!==media.objectPath||captured.mime!==media.mime||captured.bytes!==media.bytes||captured.status!=='verified'||facebookVideoCanonical(frozen)!==facebookVideoCanonical(request)||!record(begin.credentials)||typeof begin.credentials.pageAccessToken!=='string'||!begin.credentials.pageAccessToken.trim()||!Number.isSafeInteger(begin.expiresAt)||Number(begin.expiresAt)<=clock()||Number(begin.expiresAt)>clock()+120000)throw Error('ordinary_owned_begin_invalid');
    const receipt=await options.send({attempt:begun,asset:captured,request:frozen,credentials:{pageAccessToken:begin.credentials.pageAccessToken},expiresAt:Number(begin.expiresAt),url:capability.url});
    if((begun.mediaKind==='video'&&(receipt.outcome!=='accepted'||!/^\d{1,100}$/u.test(receipt.nativeReceiptId)))||(begun.mediaKind==='image'&&(!/^\d+_\d+$/u.test(receipt.nativeReceiptId)||receipt.nativeReceiptId.split('_')[0]!==frozen.pageId)))throw Error('ordinary_owned_native_receipt_invalid');
    const settled=await call('settle',who,{attemptId:current.id,...receipt});current=attempt(settled.attempt);return {attempt:current,freshAcceptance:true};
   }catch{try{const held=await call('settle',who,{attemptId:current.id,outcome:'unknown'});current=attempt(held.attempt);}catch{/* Durable begin/claim remains quarantined; never send again. */}return {attempt:{...current,status:current.status==='accepted'||current.status==='published'?current.status:'unknown'},freshAcceptance:false};}
  }
 };
}
