import { describe,it,expect } from 'vitest';
import { createMemoryBillingEventClaimStore, type BillingEventClaim } from '../src/lib/billing-event-claim-store.js';
import { createSupabaseBillingEventClaimStore } from '../src/lib/supabase-billing-event-claim-store.js';
const input={eventId:'evt_fixture',type:'invoice.paid',fingerprint:'a'.repeat(64)};
describe('bounded billing claim foundation',()=>{
 it('acquires once concurrently and keeps terminal ignored outcomes',async()=>{
  const store=createMemoryBillingEventClaimStore();
  const results=await Promise.all(Array.from({length:8},()=>store.claim(input)));
  expect(results.filter(r=>r.action==='acquired')).toHaveLength(1);expect(results.filter(r=>r.action==='busy')).toHaveLength(7);
  const winner=results.find(r=>r.action==='acquired');if(winner?.action!=='acquired')throw Error('No winner');
  expect(await store.complete({...winner.claim,token:'wrong'},2)).toBe(false);
  expect(await store.complete({...winner.claim,generation:2},2)).toBe(false);
  expect(await store.complete(winner.claim,0,'checkout_superseded')).toBe(true);
  expect(await store.fail(winner.claim,Error('late'))).toBe(false);
  expect(await store.renew(winner.claim)).toBe(false);
  expect(await store.claim(input)).toEqual({action:'processed',outcome:{reason:'checkout_superseded'},affectedApiKeys:0});
  expect(await store.claim({...input,fingerprint:'b'.repeat(64)})).toEqual({action:'needs_review',reason:'identity_conflict'});
 });
 it('never interprets expired or failed partial work as safe to retry',async()=>{
  let time=0;const store=createMemoryBillingEventClaimStore({now:()=>time,leaseSeconds:30});
  const result=await store.claim(input);if(result.action!=='acquired')throw Error('No claim');
  time=29_000;expect(await store.renew(result.claim)).toBe(true);
  time=59_000;expect(await store.renew(result.claim)).toBe(false);
  expect(await store.complete(result.claim,1)).toBe(false);expect(await store.fail(result.claim,'late')).toBe(false);
  expect(await store.claim(input)).toEqual({action:'needs_review',reason:'expired_claim'});
  const failed=await store.claim({...input,eventId:'evt_failed'});if(failed.action!=='acquired')throw Error('No claim');
  expect(await store.fail(failed.claim,'possible committed effect')).toBe(true);
  expect(await store.claim({...input,eventId:'evt_failed'})).toEqual({action:'needs_review',reason:'prior_failure'});
 });
 it('does not expose mutable ownership or accept invalid input',async()=>{
  const store=createMemoryBillingEventClaimStore();const result=await store.claim(input);if(result.action!=='acquired')throw Error('No claim');
  const real={...result.claim};result.claim.token='tampered';expect(await store.renew(result.claim)).toBe(false);expect(await store.renew(real)).toBe(true);
  await expect(store.claim({...input,fingerprint:'no'})).rejects.toThrow('Invalid');
  await expect(store.complete(real,-1)).rejects.toThrow('Invalid');
  expect(()=>createMemoryBillingEventClaimStore({leaseSeconds:0})).toThrow('Invalid');
 });
 it('uses only atomic service RPCs, propagates fences and never transmits raw failures',async()=>{
  const calls:Array<{url:string;body:Record<string,unknown>;headers:HeadersInit|undefined}>=[];
  const claim:BillingEventClaim={eventId:input.eventId,token:'11111111-1111-4111-8111-111111111111',generation:1};
  const store=createSupabaseBillingEventClaimStore({url:'https://fixture.invalid/',serviceRoleKey:'synthetic-only',fetchImpl:async(url,init)=>{
   calls.push({url:String(url),body:JSON.parse(String(init?.body)),headers:init?.headers});
   return new Response(JSON.stringify(String(url).endsWith('/claim_billing_webhook_event')?{action:'acquired',claim}:true),{headers:{'Content-Type':'application/json'}});
  }});
  expect(await store.claim(input)).toEqual({action:'acquired',claim});expect(await store.renew(claim)).toBe(true);
  expect(await store.complete(claim,1,'payment_pending')).toBe(true);expect(await store.fail(claim,'x'.repeat(3000))).toBe(true);
  expect(calls.map(c=>new URL(c.url).pathname)).toEqual(['/rest/v1/rpc/claim_billing_webhook_event','/rest/v1/rpc/renew_billing_webhook_claim','/rest/v1/rpc/finish_billing_webhook_claim','/rest/v1/rpc/finish_billing_webhook_claim']);
  expect(calls[0].headers).toMatchObject({Authorization:'Bearer synthetic-only'});
  expect(calls[2].body).toMatchObject({p_token:claim.token,p_generation:1,p_outcome:'payment_pending'});
  expect(calls[3].body).not.toHaveProperty('p_error');expect(JSON.stringify(calls[3].body)).not.toContain('xxxxx');
 });
 it('fails closed on transport and malformed ownership responses',async()=>{
  const make=(data:unknown,status=200)=>createSupabaseBillingEventClaimStore({url:'https://fixture.invalid',serviceRoleKey:'synthetic-only',fetchImpl:async()=>new Response(JSON.stringify(data),{status})});
  await expect(make({secret:'never reflect'},503).claim(input)).rejects.toThrow('failed: 503');
  await expect(make({action:'acquired',claim:{eventId:'other',token:'x',generation:1}}).claim(input)).rejects.toThrow('ownership');
  await expect(make({action:'unexpected'}).claim(input)).rejects.toThrow('Invalid');
  await expect(make({ok:true}).renew({eventId:input.eventId,token:'x',generation:1})).rejects.toThrow('Invalid');
 });
 it('rejects unsafe service origins, redirects and oversized responses',async()=>{
  for(const url of ['http://fixture.invalid','https://user:pass@fixture.invalid','https://fixture.invalid/path','https://fixture.invalid/?secret=value'])expect(()=>createSupabaseBillingEventClaimStore({url,serviceRoleKey:'synthetic'})).toThrow('origin');
  let cancelled=false;
  const response=new Response(new ReadableStream({start(controller){controller.enqueue(new TextEncoder().encode('x'.repeat(17000)));},cancel(){cancelled=true;}}));
  const store=createSupabaseBillingEventClaimStore({url:'https://fixture.invalid',serviceRoleKey:'synthetic',fetchImpl:async(_url,init)=>{expect(init?.redirect).toBe('error');return response;}});
  await expect(store.claim(input)).rejects.toThrow('oversized');expect(cancelled).toBe(true);
  let errorCancelled=false;
  const rejected=new Response(new ReadableStream({cancel(){errorCancelled=true;}}),{status:302});
  const redirectStore=createSupabaseBillingEventClaimStore({url:'https://fixture.invalid',serviceRoleKey:'synthetic',fetchImpl:async(_url,init)=>{expect(init?.redirect).toBe('error');return rejected;}});
  await expect(redirectStore.claim(input)).rejects.toThrow('failed: 302');expect(errorCancelled).toBe(true);
 });
 it('fails closed on unsafe clock/count and sanitizes transport errors',async()=>{
  for(const value of [NaN,Infinity,-1,Number.MAX_SAFE_INTEGER,1.5])await expect(createMemoryBillingEventClaimStore({now:()=>value}).claim(input)).rejects.toThrow('clock');
  const store=createMemoryBillingEventClaimStore();const owned=await store.claim(input);if(owned.action!=='acquired')throw Error('No claim');
  await expect(store.complete(owned.claim,Number.MAX_SAFE_INTEGER+1)).rejects.toThrow('outcome');
  const failed=createSupabaseBillingEventClaimStore({url:'https://fixture.invalid',serviceRoleKey:'synthetic',fetchImpl:async()=>{throw Error('private raw data');}});
  await expect(failed.claim(input)).rejects.toThrow('Billing claim request failed');
 });

});
