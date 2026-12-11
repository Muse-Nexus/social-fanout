import {createHash} from 'node:crypto';
import {entitlementsForBilling,isTrialActive,billingHasGraceRemaining,isBillingStatusPublishable,TRIAL_PUBLISH_LIMIT,type ApiKeyBillingMetadata,type ApiKeyPlanId,type ApiKeyBillingStatus,type ApiKeyBillingSource} from './api-key-store.js';
import {normalizeStoredApiKeyBilling} from './supabase-api-key-store.js';
export const QUOTA_POLICY_VERSION=1 as const;
const plans:ApiKeyPlanId[]=['free','starter','builder','pro','scale'];
const statuses:ApiKeyBillingStatus[]=['active','trialing','past_due','unpaid','canceled'];
const sources:ApiKeyBillingSource[]=['dashboard','stripe','internal','legacy'];
export type QuotaPolicyRow={plan:ApiKeyPlanId;status:ApiKeyBillingStatus;source:ApiKeyBillingSource;trialActive:boolean;graceActive:boolean;monthlyLimit:number|null;platformLimit:number|null;trialLimit:number|null;allowed:boolean;engagement:boolean};
const REF=Date.UTC(2026,0,15,12);
/** Generated exclusively by current canonical policy functions, not duplicated plan arithmetic. */
export function generateQuotaPolicyDescriptor():{version:1;rows:QuotaPolicyRow[]} {
 const rows:QuotaPolicyRow[]=[];
 for(const plan of plans)for(const status of statuses)for(const source of sources)for(const trialActive of [false,true])for(const graceActive of [false,true]){
  const billing:ApiKeyBillingMetadata={plan,status,source,updatedAt:new Date(REF).toISOString(),trialExpiresAt:new Date(REF+(trialActive?60000:-60000)).toISOString(),graceUntil:new Date(REF+(graceActive?60000:-60000)).toISOString()};
  const now=new Date(REF),e=entitlementsForBilling(billing,now);
  rows.push({plan,status,source,trialActive,graceActive,monthlyLimit:e.monthlyPublishLimit,platformLimit:e.platformTypeLimit,trialLimit:isTrialActive(billing,now)?TRIAL_PUBLISH_LIMIT:null,allowed:(isBillingStatusPublishable(status)||billingHasGraceRemaining(billing,now))&&e.monthlyPublishLimit!==0,engagement:e.engagement});
 }
 return {version:QUOTA_POLICY_VERSION,rows};
}
export const QUOTA_POLICY_DESCRIPTOR=generateQuotaPolicyDescriptor();
/** Exact JSON bytes of generated descriptor are the SQL fixture's installed policy artifact. */
export const QUOTA_POLICY_HASH=createHash('sha256').update(JSON.stringify(QUOTA_POLICY_DESCRIPTOR)).digest('hex');
export type QuotaPolicy={version:1;policyHash:string;evaluatedAt:number;monthlyLimit:number|null;platformLimit:number|null;trialLimit:number|null;validUntil:number;allowed:boolean};
export function quotaPolicyFor(rawBilling:unknown,keyCreatedAt:string,observedAt:number,now:number):QuotaPolicy{
 if(!Number.isSafeInteger(now)||now<0||!Number.isSafeInteger(observedAt)||observedAt<0||Math.abs(now-observedAt)>120000||!Number.isFinite(Date.parse(keyCreatedAt)))throw Error('quota_clock_invalid');
 if(rawBilling!==null&&(typeof rawBilling!=='object'||Array.isArray(rawBilling)))throw Error('quota_billing_invalid');
 const raw=rawBilling as Record<string,unknown>|null;
 if(raw){
  if(raw.plan!==undefined&&!plans.includes(raw.plan as ApiKeyPlanId)||raw.status!==undefined&&!statuses.includes(raw.status as ApiKeyBillingStatus)||raw.source!==undefined&&raw.source!=='comp'&&!sources.includes(raw.source as ApiKeyBillingSource))throw Error('quota_billing_invalid');
  for(const field of ['updatedAt','trialStartedAt','trialExpiresAt','graceUntil'])if(raw[field]!==undefined&&(typeof raw[field]!=='string'||!Number.isFinite(Date.parse(raw[field] as string))))throw Error('quota_billing_invalid');
 }
 const b=normalizeStoredApiKeyBilling(raw,keyCreatedAt),time=Math.max(now,observedAt),date=new Date(time),e=entitlementsForBilling(b,date);
 let validUntil=Math.min(time+120000,Date.UTC(date.getUTCFullYear(),date.getUTCMonth()+1,1));
 const trial=isTrialActive(b,date),grace=billingHasGraceRemaining(b,date);
 if(trial)validUntil=Math.min(validUntil,Date.parse(b.trialExpiresAt!));
 if(grace)validUntil=Math.min(validUntil,Date.parse(b.graceUntil!));
 if(!Number.isSafeInteger(validUntil)||validUntil<=time)throw Error('quota_expiry_invalid');
 return {version:1,policyHash:QUOTA_POLICY_HASH,evaluatedAt:time,monthlyLimit:e.monthlyPublishLimit,platformLimit:e.platformTypeLimit,trialLimit:trial?TRIAL_PUBLISH_LIMIT:null,validUntil,allowed:(isBillingStatusPublishable(b.status)||grace)&&e.monthlyPublishLimit!==0};
}
