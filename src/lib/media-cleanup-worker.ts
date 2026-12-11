import {randomUUID} from 'node:crypto';
import type {MediaAsset} from './media-asset-store.js';
import type {MediaCleanupEvidence,MediaCleanupTarget} from './supabase-media-cleanup-storage.js';
export type MediaCleanupClaim={protocolVersion:2;asset:MediaAsset;customerOwnerId:string;keyFingerprint:string;bucket:string;objectPath:string;cleanupClaim:string;expiresAt:number};
export type MediaCleanupStore={
 due(after:string|null,limit:number):Promise<{items:{ownerKeyId:string;assetId:string}[];nextCursor:string|null}>;
 claim(owner:string,id:string,claim:string):Promise<MediaCleanupClaim|null>;
 begin(owner:string,id:string,claim:string):Promise<{allowed:true;expiresAt:number}|null>;
 finish(owner:string,id:string,claim:string,evidence:MediaCleanupEvidence):Promise<{state:'cleaned'|'unknown'|'held'|'conflict'}>;
};
/** One bounded sweep in the existing worker lifecycle, not an independent service.
 * Database owns HOLD, retention, ownership and unresolved-pin eligibility. Lost
 * begin may have committed: never call DELETE or reclaim on that uncertainty. */
export function createMediaCleanupWorker(options:{store:MediaCleanupStore;storage:{removeAndConfirmAbsent(target:MediaCleanupTarget):Promise<MediaCleanupEvidence>};now?:()=>number;limit?:number}){
 const now=options.now??Date.now,limit=options.limit??20;let cursor:string|null=null,running=false;
 if(!Number.isSafeInteger(limit)||limit<1||limit>100)throw Error('Invalid cleanup sweep limit');
 return {async runOnce(){if(running)return;running=true;
  try{const page=await options.store.due(cursor,limit);cursor=page.nextCursor;
   for(const item of page.items){const claim=randomUUID();let deletionAdmitted=false;
    try{const candidate=await options.store.claim(item.ownerKeyId,item.assetId,claim);if(!candidate)continue;
     const admitted=await options.store.begin(item.ownerKeyId,item.assetId,claim);if(!admitted)continue;
     deletionAdmitted=true;const time=now();
     let evidence:MediaCleanupEvidence={protocolVersion:2,outcome:'unknown'};
     if(Number.isSafeInteger(time)&&time>=0&&time<=8640000000000000&&Number.isSafeInteger(admitted.expiresAt)&&admitted.expiresAt>time&&admitted.expiresAt-time<=120000){
      evidence=await options.storage.removeAndConfirmAbsent({id:candidate.asset.id,bucket:candidate.bucket,objectPath:candidate.objectPath,cleanupClaim:claim,expiresAt:admitted.expiresAt});
     }
     // No retry on lost finish; a committed delete must never be replayed.
     await options.store.finish(item.ownerKeyId,item.assetId,claim,evidence);
    }catch{if(deletionAdmitted){/* Durable deleting remains unresolved. No optimistic release. */}}
   }
  }finally{running=false;}
 }};
}
