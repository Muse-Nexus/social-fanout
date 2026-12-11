import { randomUUID } from 'node:crypto';
export type BillingEventClaim = { eventId: string; token: string; generation: number };
export type BillingClaimOutcome = 'completed' | 'payment_pending' | 'checkout_superseded' | 'not_applicable';
export type BillingClaimInput = { eventId: string; type: string; fingerprint: string };
export type BillingClaimResult =
  | { action: 'acquired'; claim: BillingEventClaim }
  | { action: 'processed'; outcome: { reason: BillingClaimOutcome } | null; affectedApiKeys: number }
  | { action: 'busy'; leaseExpiresAt: string }
  | { action: 'needs_review'; reason: 'identity_conflict' | 'prior_failure' | 'legacy_claim' | 'expired_claim' };
/** No automatic retries: failed/expired claims can include committed effects. */
export type BillingEventClaimStore = {
  claim(input: BillingClaimInput): Promise<BillingClaimResult>;
  renew(claim: BillingEventClaim): Promise<boolean>;
  complete(claim: BillingEventClaim, affectedApiKeys: number, outcome?: BillingClaimOutcome): Promise<boolean>;
  fail(claim: BillingEventClaim, error: unknown): Promise<boolean>;
};
export function assertBillingClaimInput(input: BillingClaimInput): void {
  if (!input.eventId.trim() || input.eventId.length > 255 || !input.type.trim() || input.type.length > 255 || !/^[a-f0-9]{64}$/.test(input.fingerprint)) throw new Error('Invalid billing event claim input');
}
export function billingClaimLease(seconds = 120): number {
  if (!Number.isInteger(seconds) || seconds < 30 || seconds > 300) throw new Error('Invalid billing claim lease');
  return seconds;
}
export function assertBillingClaimOutcome(count: number, outcome: BillingClaimOutcome): void {
  if (!Number.isSafeInteger(count) || count < 0 || count > 2147483647 || !['completed','payment_pending','checkout_superseded','not_applicable'].includes(outcome)) throw new Error('Invalid billing claim outcome');
}
export function createMemoryBillingEventClaimStore(options: { now?: () => number; leaseSeconds?: number } = {}): BillingEventClaimStore {
  const sourceClock = options.now ?? Date.now, lease = billingClaimLease(options.leaseSeconds) * 1000;
  const now=()=>{const value=sourceClock();if(!Number.isSafeInteger(value)||value<0||value>8_640_000_000_000_000-lease)throw new Error('Invalid billing claim clock');return value;};
  type Row = BillingClaimInput & { claim: BillingEventClaim; expires: number; status: 'processing'|'processed'|'failed'; count: number; outcome: BillingClaimOutcome|null };
  const rows = new Map<string, Row>();
  const owns = (claim: BillingEventClaim): Row|undefined => {
    const row=rows.get(claim.eventId);
    return row?.status==='processing' && row.claim.token===claim.token && row.claim.generation===claim.generation && row.expires>now() ? row : undefined;
  };
  return {
    async claim(input) {
      assertBillingClaimInput(input); const row=rows.get(input.eventId);
      if(row){
        if(row.type!==input.type || row.fingerprint!==input.fingerprint)return {action:'needs_review',reason:'identity_conflict'};
        if(row.status==='processed')return {action:'processed',outcome:row.outcome ? {reason:row.outcome}:null,affectedApiKeys:row.count};
        if(row.status==='failed')return {action:'needs_review',reason:'prior_failure'};
        if(row.expires<=now())return {action:'needs_review',reason:'expired_claim'};
        return {action:'busy',leaseExpiresAt:new Date(row.expires).toISOString()};
      }
      const claim={eventId:input.eventId,token:randomUUID(),generation:1};
      rows.set(input.eventId,{...input,claim:{...claim},expires:now()+lease,status:'processing',count:0,outcome:null});
      return {action:'acquired',claim};
    },
    async renew(claim){const row=owns(claim);if(!row)return false;row.expires=now()+lease;return true;},
    async complete(claim,count,outcome='completed'){assertBillingClaimOutcome(count,outcome);const row=owns(claim);if(!row)return false;row.status='processed';row.count=count;row.outcome=outcome;return true;},
    async fail(claim,_error){const row=owns(claim);if(!row)return false;row.status='failed';return true;},
  };
}
