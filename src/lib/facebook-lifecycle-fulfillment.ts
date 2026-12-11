import {CheckoutBindingConflictError,type StripeCheckoutFulfillment} from './api-key-store.js';
import type {LifecycleRpc} from './facebook-lifecycle-coordinator.js';
export type FacebookFulfillmentRow={status:'fulfilled'|'already_fulfilled';api_key_id:string};
/** Fixed service protocol, not a generic SQL/transport callback or a fallback. */
export function createFacebookLifecycleFulfillment(rpc:LifecycleRpc):(input:StripeCheckoutFulfillment)=>Promise<FacebookFulfillmentRow[]> {
 return async input=>{
  let raw:unknown;
  try{raw=await rpc('fb_lifecycle_fulfill_checkout',{p_input:{
   mode:input.currentBilling?'current':'paid_receipt',apiKeyId:input.apiKeyId,ownerId:input.userId,
   checkoutSessionId:input.checkoutSessionId,plan:input.plan,stripeCustomerId:input.stripeCustomerId??null,
   stripeSubscriptionId:input.stripeSubscriptionId??null,updatedAt:input.updatedAt??new Date().toISOString(),
   stripeEventId:input.paidReceipt?.stripeEventId??null,paidAt:input.paidReceipt?.paidAt??null,
   ...(input.currentBilling?{currentStatus:input.currentBilling.status,currentPlan:input.currentBilling.plan??null,graceUntil:input.currentBilling.graceUntil??null}:{}),
  }});}catch{throw Error('facebook_lifecycle_fulfillment_unavailable');}
  if(!raw||typeof raw!=='object'||Array.isArray(raw))throw Error('facebook_lifecycle_fulfillment_invalid_result');
  const result=raw as Record<string,unknown>;
  if(result.handled!==true)throw Error('facebook_lifecycle_fulfillment_invalid_result');
  if(Object.keys(result).length===2&&(result.conflict==='bound_to_other_session'||result.conflict==='bound_to_newer_billing'))throw new CheckoutBindingConflictError(result.conflict,'Checkout is bound to conflicting paid billing.');
  if(Object.keys(result).length!==2||!Array.isArray(result.rows)||result.rows.length!==1)throw Error('facebook_lifecycle_fulfillment_invalid_result');
  const row=result.rows[0];
  if(!row||typeof row!=='object'||Array.isArray(row)||Object.keys(row).length!==2||row.api_key_id!==input.apiKeyId||!['fulfilled','already_fulfilled'].includes(row.status))throw Error('facebook_lifecycle_fulfillment_invalid_result');
  return [{status:row.status,api_key_id:row.api_key_id}];
 };
}
