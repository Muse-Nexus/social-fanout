/** Default-OFF durable protocol. No runtime registration or implicit transport. */
import {createHash, randomUUID} from 'node:crypto';
import {planFacebookFirstComment, type FirstCommentContext} from './facebook-first-comment.js';
import {parseFacebookEngagementConnectionCredentials} from '../providers/facebook-engagement.js';
export type DurableCommentBinding={ownerId:string;keyId:string;intentId:string;nonce:string};
export type DurableCommentAdmission={context:FirstCommentContext;expiresAt:number};
function admission(value:unknown):DurableCommentAdmission {
 if(!value||typeof value!=='object')throw Error('invalid_admission');
 const v=value as Partial<DurableCommentAdmission>;
 if(!v.context||typeof v.context!=='object'||typeof v.expiresAt!=='number'||!Number.isSafeInteger(v.expiresAt)||v.expiresAt<=0||v.expiresAt>8640000000000000)throw Error('invalid_admission');
 return v as DurableCommentAdmission;
}
function clock(now:()=>number):number {const value=now();if(!Number.isSafeInteger(value)||value<0||value>8640000000000000)throw Error('invalid_clock');return value;}
export interface DurableCommentStore {
 readonly durable:true;
 /** Stable customer owner is distinct from replaceable key ID. All inputs are server-bound. */
 claim(binding:DurableCommentBinding):Promise<boolean>;
 /** Commit one-use dispatch before returning current, locked/revalidated admission snapshot.
  * This is an admission boundary, NOT authorization held throughout the network request.
  * Cancellation after admission remains pending until positive terminal settlement. */
 begin(binding:DurableCommentBinding):Promise<DurableCommentAdmission|null>;
 finish(binding:DurableCommentBinding,receiptHash:string|null):Promise<boolean>;
 cancel(binding:DurableCommentBinding):Promise<boolean>;
}
export async function dispatchDurableFacebookFirstComment(input:{enabled?:boolean;ownerId:string;keyId:string;intentId:string;store:DurableCommentStore;
 send:(input:{postId:string;text:string;pageAccessToken:string})=>Promise<{id:string}>;now?:()=>number;
}):Promise<'disabled'|'blocked'|'confirmed'|'outcome_unknown'> {
 if(input.enabled!==true||input.store.durable!==true)return 'disabled';
 const binding={ownerId:input.ownerId,keyId:input.keyId,intentId:input.intentId,nonce:randomUUID()};
 let claimed=false, admitted=false;
 try{
  claimed=await input.store.claim(binding);if(!claimed)return 'blocked';
  // Lost begin response can hide committed dispatch. Never infer it was canceled.
  admitted=true;
  const value=await input.store.begin(binding);
  if(value===null){admitted=false;await input.store.cancel(binding);return 'blocked';}
  const allowed=admission(value),context=allowed.context;
  const now=input.now??Date.now;
  const plan=planFacebookFirstComment(context,{ownerId:input.keyId,intentId:input.intentId},clock(now));
  const credentials=parseFacebookEngagementConnectionCredentials(context.connection.credentials)!;
  const page=credentials.pages.find(p=>p.id===plan.pageId)!;
  if(clock(now)>=allowed.expiresAt)throw Error('expired_admission');
  const receipt=await input.send({postId:plan.postId,text:plan.text,pageAccessToken:page.accessToken});
  if(!receipt||typeof receipt.id!=='string'||!/^\d+(?:_\d+)?$/u.test(receipt.id))throw Error('unconfirmed');
  const hash=createHash('sha256').update(receipt.id).digest('hex');
  return await input.store.finish(binding,hash)?'confirmed':'outcome_unknown';
 }catch{
  if(admitted){await input.store.finish(binding,null).catch(()=>false);return 'outcome_unknown';}
  if(claimed)await input.store.cancel(binding).catch(()=>false);
  return 'blocked';
 }
}
/** Parameterized SQL protocol adapter; caller owns transactions/connection lifecycle.
 * Fixtures expose these functions in first_comment_model only. Not a production store. */
export function createFirstCommentModelStore(query:(sql:string,args:unknown[])=>Promise<{rows:Record<string,unknown>[]}>) :DurableCommentStore {
 const args=(b:DurableCommentBinding)=>{
  for(const value of [b.ownerId,b.keyId,b.intentId])if(!/^[A-Za-z0-9_-]{1,160}$/u.test(value))throw Error('invalid_binding');
  if(!/^[0-9a-f-]{36}$/u.test(b.nonce))throw Error('invalid_binding');
  return [b.ownerId,b.keyId,b.intentId,b.nonce];
 };
 const call=async(op:'claim'|'begin_dispatch'|'finish'|'cancel',b:DurableCommentBinding,extra:unknown[]=[])=>{
  try{const a=[...args(b),...extra];const result=await query(`select first_comment_model.${op}(${a.map((_,i)=>'$'+(i+1)).join(',')}) as result`,a);
   if(result.rows.length!==1)throw Error('invalid_result');return result.rows[0].result;
  }catch{throw Error('first_comment_store_unavailable');}
 };
 const bool=async(op:'claim'|'finish'|'cancel',b:DurableCommentBinding,extra:unknown[]=[])=>{const value=await call(op,b,extra);if(typeof value!=='boolean')throw Error('invalid_result');return value;};
 return {durable:true,claim:b=>bool('claim',b),cancel:b=>bool('cancel',b),
  async begin(b){const value=await call('begin_dispatch',b);if(value===null)return null;return admission(value);},
  finish:(b,h)=>{if(h!==null&&!/^[a-f0-9]{64}$/u.test(h))throw Error('invalid_receipt');return bool('finish',b,[h]);},
 };
}
