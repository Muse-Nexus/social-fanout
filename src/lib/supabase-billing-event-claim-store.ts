import { assertBillingClaimInput, assertBillingClaimOutcome, billingClaimLease, type BillingEventClaim, type BillingEventClaimStore, type BillingClaimResult } from './billing-event-claim-store.js';
export function createSupabaseBillingEventClaimStore(options: {url:string; serviceRoleKey:string; fetchImpl?:typeof fetch; leaseSeconds?:number}): BillingEventClaimStore {
  const lease=billingClaimLease(options.leaseSeconds), fetchImpl=options.fetchImpl??fetch;
  let origin:string;
  try {
    const url=new URL(options.url);
    if(url.protocol!=='https:' || url.username || url.password || url.pathname!=='/' || url.search || url.hash)throw new Error();
    origin=url.origin;
  }catch{throw new Error('Invalid billing claim service origin');}
  if(!options.serviceRoleKey || options.serviceRoleKey.trim()!==options.serviceRoleKey || /[\x00-\x20\x7f]/.test(options.serviceRoleKey))throw new Error('Invalid billing claim service configuration');
  async function rpc<T>(name:string,body:unknown):Promise<T>{
    let response:Response;
    try{response=await fetchImpl(`${origin}/rest/v1/rpc/${name}`,{method:'POST',redirect:'error',headers:{apikey:options.serviceRoleKey,Authorization:`Bearer ${options.serviceRoleKey}`,'Content-Type':'application/json'},body:JSON.stringify(body),signal:AbortSignal.timeout(10_000)});}
    catch{throw new Error('Billing claim request failed');}
    if(!response.ok || response.redirected){await response.body?.cancel().catch(()=>{});throw new Error(`Billing claim RPC ${name} failed: ${response.status}`);}
    const reader=response.body?.getReader();if(!reader)throw new Error('Invalid billing claim RPC response');
    const chunks:Uint8Array[]=[];let size=0;
    try{
      while(true){const part=await reader.read();if(part.done)break;size+=part.value.byteLength;if(size>16384)throw new Error();chunks.push(part.value);}
      const bytes=new Uint8Array(size);let offset=0;for(const chunk of chunks){bytes.set(chunk,offset);offset+=chunk.byteLength;}
      return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes)) as T;
    }catch{await reader.cancel().catch(()=>{});throw new Error('Invalid or oversized billing claim RPC response');}
    finally{reader.releaseLock();}
  }
  const identity=(claim:BillingEventClaim)=>({p_event_id:claim.eventId,p_token:claim.token,p_generation:claim.generation});
  const finish=async(body:unknown)=>{const result=await rpc<unknown>('finish_billing_webhook_claim',body);if(typeof result!=='boolean')throw new Error('Invalid billing claim RPC result');return result;};
  return {
    async claim(input){
      assertBillingClaimInput(input);
      const result=await rpc<BillingClaimResult>('claim_billing_webhook_event',{p_event_id:input.eventId,p_type:input.type,p_fingerprint:input.fingerprint,p_lease_seconds:lease});
      if(!result || !['acquired','processed','busy','needs_review'].includes(result.action))throw new Error('Invalid billing claim RPC result');
      if(result.action==='acquired' && (!result.claim || result.claim.eventId!==input.eventId || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(result.claim.token) || !Number.isSafeInteger(result.claim.generation) || result.claim.generation<1))throw new Error('Invalid billing claim ownership');
      if(result.action==='busy' && !Number.isFinite(Date.parse(result.leaseExpiresAt)))throw new Error('Invalid billing claim lease result');
      if(result.action==='needs_review' && !['identity_conflict','prior_failure','legacy_claim','expired_claim'].includes(result.reason))throw new Error('Invalid billing claim review result');
      if(result.action==='processed'){
        if(result.outcome!==null && (!result.outcome || typeof result.outcome!=='object' || !result.outcome.reason))throw new Error('Invalid billing claim outcome result');
        assertBillingClaimOutcome(result.affectedApiKeys,result.outcome===null?'completed':result.outcome.reason);
      }
      return result;
    },
    async renew(claim){const result=await rpc<unknown>('renew_billing_webhook_claim',{...identity(claim),p_lease_seconds:lease});if(typeof result!=='boolean')throw new Error('Invalid billing claim RPC result');return result;},
    async complete(claim,count,outcome='completed'){assertBillingClaimOutcome(count,outcome);return finish({...identity(claim),p_success:true,p_affected:count,p_outcome:outcome});},
    async fail(claim,_error){return finish({...identity(claim),p_success:false,p_affected:0,p_outcome:'completed'});},
  };
}
