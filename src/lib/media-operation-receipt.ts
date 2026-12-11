/** SF01 v2: immutable enrolled authority, never reconstructed from a live connection. */
export type MediaOperationBinding={protocolVersion:2;operationId:string;ownerKeyId:string;customerOwnerId:string;keyFingerprint:string;jobId:string;claim:string;provider:'meta';platform:'facebook';connectionId:string;nativeTargetId:string;requestDigest:string;authorityDigest:string;assetIds:string[];expiresAt:number};
export type MediaNativeReceipt={outcome:'accepted'|'published'|'unknown';provider:'meta';nativeTargetId:string;nativeReceiptId?:string};
export type MediaReceiptState={state:'accepted'|'published'|'unknown'|'settled_erased'|'conflict';revision:number};
export const mediaUuid=(v:unknown):v is string=>typeof v==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(v);
const safe=(v:unknown,max:number):v is string=>typeof v==='string'&&v.length>0&&v.length<=max&&/^[A-Za-z0-9_-]+$/u.test(v);
const digest=(v:unknown):v is string=>typeof v==='string'&&/^[a-f0-9]{64}$/u.test(v);
export function parseMediaOperationBinding(raw:unknown):MediaOperationBinding{
 if(!raw||typeof raw!=='object'||Array.isArray(raw))throw Error('media_binding_invalid');const b=raw as MediaOperationBinding;
 if(b.protocolVersion!==2||!mediaUuid(b.operationId)||!safe(b.ownerKeyId,128)||!mediaUuid(b.customerOwnerId)||!digest(b.keyFingerprint)||!safe(b.jobId,160)||!mediaUuid(b.claim)||b.provider!=='meta'||b.platform!=='facebook'||!mediaUuid(b.connectionId)||typeof b.nativeTargetId!=='string'||!/^\d{1,40}$/u.test(b.nativeTargetId)||!digest(b.requestDigest)||!digest(b.authorityDigest)||!Array.isArray(b.assetIds)||b.assetIds.length!==1||!b.assetIds.every(mediaUuid)||!Number.isSafeInteger(b.expiresAt)||b.expiresAt<=0)throw Error('media_binding_invalid');
 return {protocolVersion:2,operationId:b.operationId,ownerKeyId:b.ownerKeyId,customerOwnerId:b.customerOwnerId,keyFingerprint:b.keyFingerprint,jobId:b.jobId,claim:b.claim,provider:'meta',platform:'facebook',connectionId:b.connectionId,nativeTargetId:b.nativeTargetId,requestDigest:b.requestDigest,authorityDigest:b.authorityDigest,assetIds:[...b.assetIds],expiresAt:b.expiresAt};
}
export function sameMediaBinding(a:MediaOperationBinding,b:MediaOperationBinding):boolean{return JSON.stringify({...a,expiresAt:0})===JSON.stringify({...b,expiresAt:0});}
export function parseMediaReceipt(raw:unknown,binding:MediaOperationBinding):MediaNativeReceipt{
 if(!raw||typeof raw!=='object'||Array.isArray(raw))throw Error('media_receipt_invalid');const r=raw as MediaNativeReceipt;
 if(r.provider!=='meta'||r.nativeTargetId!==binding.nativeTargetId||!['accepted','published','unknown'].includes(r.outcome)||Object.keys(r).some(k=>!['outcome','provider','nativeTargetId','nativeReceiptId'].includes(k)))throw Error('media_receipt_invalid');
 if(r.outcome==='unknown'){if(r.nativeReceiptId!==undefined)throw Error('media_receipt_invalid');return{outcome:'unknown',provider:'meta',nativeTargetId:r.nativeTargetId};}
 if(typeof r.nativeReceiptId!=='string'||!/^\d{1,40}_\d{1,80}$/u.test(r.nativeReceiptId)||r.nativeReceiptId.split('_')[0]!==binding.nativeTargetId)throw Error('media_receipt_invalid');
 return{outcome:r.outcome,provider:'meta',nativeTargetId:r.nativeTargetId,nativeReceiptId:r.nativeReceiptId};
}
export function parseMediaReceiptState(raw:unknown):MediaReceiptState{if(!raw||typeof raw!=='object'||Array.isArray(raw))throw Error('media_settlement_invalid');const r=raw as MediaReceiptState;if(Object.keys(r).length!==2||!['accepted','published','unknown','settled_erased','conflict'].includes(r.state)||!Number.isSafeInteger(r.revision)||r.revision<0)throw Error('media_settlement_invalid');return{state:r.state,revision:r.revision};}
