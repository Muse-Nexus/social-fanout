import {randomUUID} from 'node:crypto';
import type {OrdinaryOwnedStore} from './ordinary-owned-store.js';
import type {OrdinaryOwnedMarkerEvidence,OrdinaryOwnedMarkerTarget} from './ordinary-owned-marker-storage.js';
const record=(x:unknown):x is Record<string,unknown>=>!!x&&typeof x==='object'&&!Array.isArray(x);
const uuid=(x:unknown):x is string=>typeof x==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(x);
const policy=(x:unknown):x is string=>typeof x==='string'&&x.length>0&&x.length<=200&&!/[\x00-\x1f\x7f]/u.test(x);
const extensions={'image/jpeg':'jpg','image/png':'png','video/mp4':'mp4'} as const;
/** Subject-independent bounded reconciliation. Current global HOLD/deletion never
 * drops existing immutable per-asset cleanup policy. No native publication. */
export function createOrdinaryOwnedMarkerCleanup(options:{enabled?:boolean;store:OrdinaryOwnedStore;bucket:string;projectRef?:string;now?:()=>number;storageForPolicy:(policyVersion:string)=>{replaceAndObserveMarker(target:OrdinaryOwnedMarkerTarget):Promise<OrdinaryOwnedMarkerEvidence>}}){
 if(!/^[a-z0-9][a-z0-9-]{0,62}$/u.test(options.bucket))throw Error('owned_marker_bucket');
 let running=false;const now=options.now??Date.now;
 return {async runOnce(){
  if(options.enabled!==true||!options.store.durable||running)return;running=true;
  try{
   const page=await options.store.call('due');if(!record(page)||!Array.isArray(page.items)||page.items.length>20)throw Error('owned_marker_due');
   for(const item of page.items.slice(0,5)){
    if(!record(item)||!uuid(item.id)||item.bucket!==options.bucket||!policy(item.policyVersion))continue;
    const claim=randomUUID();
    try{
     const value=await options.store.call('begin',{assetId:item.id,claim,policyVersion:item.policyVersion,projectRef:options.projectRef});
     if(value===null)continue;
     if(!record(value)||value.assetId!==item.id||value.bucket!==options.bucket||value.claim!==claim||!uuid(value.markerId)||value.policyVersion!==item.policyVersion||typeof value.mime!=='string'||!Object.hasOwn(extensions,value.mime)||value.objectPath!==`assets/${item.id}.${extensions[value.mime as keyof typeof extensions]}`||!Number.isSafeInteger(value.expiresAt)||Number(value.expiresAt)<=now()||Number(value.expiresAt)>now()+120000)throw Error('owned_marker_claim');
     const target=value as unknown as OrdinaryOwnedMarkerTarget;
     const evidence=await options.storageForPolicy(item.policyVersion).replaceAndObserveMarker(target);
     await options.store.call('finish',{assetId:item.id,claim,evidence});
    }catch{/* Claim and payload reservation remain durable; reconcile next due tick. */}
   }
  }finally{running=false;}
 }};
}
