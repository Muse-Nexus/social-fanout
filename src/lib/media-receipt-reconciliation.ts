import {randomUUID} from 'node:crypto';
import {parseMediaOperationBinding,parseMediaReceipt,parseMediaReceiptState,mediaUuid,type MediaOperationBinding,type MediaReceiptState} from './media-operation-receipt.js';
export type MediaReceiptRead=MediaOperationBinding&{receiptRevision:number;nativeReceiptId:string;readClaim:string;credentials:Record<string,unknown>};
export type MediaReadOutcome={outcome:'published'|'processing'|'unknown';provider:'meta';nativeReceiptId:string;nativeTargetId:string};
export interface MediaReceiptReconciliationStore{
 readonly durable:true;
 due(after:string|null,limit:number):Promise<{items:Array<{ownerKeyId:string;jobId:string}>;nextCursor:string|null}>;
 claim(owner:string,job:string,nonce:string):Promise<MediaReceiptRead|undefined>;
 settle(owner:string,job:string,nonce:string,revision:number,outcome:MediaReadOutcome):Promise<MediaReceiptState>;
}
export type MediaReceiptReconciler={tick(limit?:number):Promise<{examined:number;published:number;pending:number;errors:number}>};
export function parseMediaReceiptRead(raw:unknown,owner:string,job:string,nonce:string):MediaReceiptRead{
 const binding=parseMediaOperationBinding(raw),r=raw as MediaReceiptRead;
 if(binding.ownerKeyId!==owner||binding.jobId!==job||r.readClaim!==nonce||!mediaUuid(r.readClaim)||!Number.isSafeInteger(r.receiptRevision)||r.receiptRevision<1||!r.credentials||typeof r.credentials!=='object'||Array.isArray(r.credentials)||JSON.stringify(r.credentials).length>65536)throw Error('media_read_invalid');
 parseMediaReceipt({outcome:'accepted',provider:'meta',nativeTargetId:r.nativeTargetId,nativeReceiptId:r.nativeReceiptId},binding);
 return{...binding,receiptRevision:r.receiptRevision,nativeReceiptId:r.nativeReceiptId,readClaim:r.readClaim,credentials:structuredClone(r.credentials)};
}
/** Existing worker lifecycle calls this bounded queue. Every read is admitted in
 * durable authority first; no mutable connection lookup, native publish or quota reservation. */
export function createMediaReceiptReconciler(options:{enabled?:boolean;allowedOwnerKeyIds:readonly string[];store:MediaReceiptReconciliationStore;verify:(read:Readonly<MediaReceiptRead>)=>Promise<MediaReadOutcome>;now?:()=>number}):MediaReceiptReconciler{
 if(!Array.isArray(options.allowedOwnerKeyIds)||options.allowedOwnerKeyIds.length<1||options.allowedOwnerKeyIds.length>100||options.allowedOwnerKeyIds.some(v=>typeof v!=='string'||! /^[A-Za-z0-9_-]{1,128}$/u.test(v)))throw Error('media_read_pilot_invalid');
 const allowed=new Set(options.allowedOwnerKeyIds);let cursor:string|null=null;
 return{async tick(limit=25){const counts={examined:0,published:0,pending:0,errors:0};if(options.enabled!==true||options.store.durable!==true)return counts;
  try{const page=await options.store.due(cursor,Math.max(1,Math.min(100,Math.floor(limit))));cursor=page.nextCursor;
   for(const item of page.items){if(!allowed.has(item.ownerKeyId))continue;counts.examined++;try{const nonce=randomUUID(),raw=await options.store.claim(item.ownerKeyId,item.jobId,nonce);if(!raw){counts.pending++;continue;}const read=parseMediaReceiptRead(raw,item.ownerKeyId,item.jobId,nonce);
    let outcome:MediaReadOutcome={outcome:'unknown',provider:'meta',nativeTargetId:read.nativeTargetId,nativeReceiptId:read.nativeReceiptId};
    // Once a valid read attempt is admitted, local expiry/verifier failure settles
    // that attempt unknown, never the parent publication; a later exact read is safe.
    try{const now=(options.now??Date.now)();if(Number.isSafeInteger(now)&&now>=0&&read.expiresAt>now&&read.expiresAt<=now+120000){const observed=await options.verify(Object.freeze(structuredClone(read)));if(observed&&Object.keys(observed).length===4&&observed.provider==='meta'&&observed.nativeTargetId===read.nativeTargetId&&observed.nativeReceiptId===read.nativeReceiptId&&['published','processing','unknown'].includes(observed.outcome))outcome=observed;}}catch{/* settle only this read attempt below */}
    const result=parseMediaReceiptState(await options.store.settle(item.ownerKeyId,item.jobId,nonce,read.receiptRevision,outcome));
    if(result.revision<read.receiptRevision)throw Error('media_receipt_revision_regressed');
    if(outcome.outcome==='published'&&result.state==='published')counts.published++;else counts.pending++;
   }catch{counts.errors++;}}
  }catch{counts.errors++;}return counts;
 }};
}
