/** Ordinary retained-history comment worker. No legacy ledger or restore supplier. */
import {createHash} from 'node:crypto';
import type {OrdinaryOwnedStore} from './ordinary-owned-store.js';
import {ownedRecord,ownedUuid} from './ordinary-owned-v2-command.js';
export function createOrdinaryOwnedFirstCommentWorker(input:{store:OrdinaryOwnedStore;send:(v:{postId:string;text:string;pageAccessToken:string;expiresAt:number})=>Promise<{id:string}>;now?:()=>number}){
 let running=false;const now=input.now??Date.now;
 return {async runOnce(){if(running)return;running=true;try{
  const due=await input.store.call('comment_due');if(!ownedRecord(due)||!Array.isArray(due.items)||due.items.length>12||due.items.some(x=>!ownedUuid(x)))throw Error('owned_comment_due');
  // At most three serial attempts per tick; no provider retries or catch-up burst.
  for(const attemptId of due.items.slice(0,3)){
   let dispatchToken:string|undefined;
   try{
    const v=await input.store.call('comment_begin',{attemptId});
    if(!ownedRecord(v)||v.allowed!==true)continue;
    if(ownedUuid(v.dispatchToken))dispatchToken=v.dispatchToken;
    if(v.attemptId!==attemptId||!dispatchToken||typeof v.postId!=='string'||!/^\d+_\d+$/u.test(v.postId)||v.postId.split('_')[0]!==v.pageId||typeof v.text!=='string'||!v.text.trim()||v.text.length>2000||typeof v.pageAccessToken!=='string'||!v.pageAccessToken.trim()||!Number.isSafeInteger(v.expiresAt)||Number(v.expiresAt)<=now()||Number(v.expiresAt)>now()+15000)throw Error('owned_comment_capture');
    const receipt=await input.send({postId:v.postId,text:v.text,pageAccessToken:v.pageAccessToken,expiresAt:Number(v.expiresAt)});
    if(!receipt||typeof receipt.id!=='string'||!/^\d+(?:_\d+)?$/u.test(receipt.id))throw Error('owned_comment_receipt');
    await input.store.call('comment_settle',{attemptId,dispatchToken,receiptHash:createHash('sha256').update(receipt.id).digest('hex')});
   }catch{
    // A lost begin may already have consumed its row. Only settle a known token;
    // never reset a row, issue a replacement begin, or repeat a native POST.
    if(dispatchToken)await input.store.call('comment_settle',{attemptId,dispatchToken,receiptHash:null}).catch(()=>{});
   }
  }
 }finally{running=false;}}};
}
