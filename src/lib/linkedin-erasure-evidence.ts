/** Operator evidence gate, not a deletion API or proof that an operation occurred. */
export const LINKEDIN_ERASURE_SURFACES = [
  'writer_barrier', 'connections_and_oauth', 'jobs_and_post_history',
  'idempotency_and_strict_receipts', 'engagement_and_exports',
  'webhook_queues_and_deliveries', 'application_and_host_logs',
  'support_and_review_artifacts', 'backups_and_restore_controls',
  'post_erasure_verification',
] as const;
export type LinkedInErasureSurface = typeof LINKEDIN_ERASURE_SURFACES[number];
export type LinkedInErasureEvidence = {
  surface: LinkedInErasureSurface;
  state: 'verified_erased' | 'verified_absent' | 'verified_completed' | 'pending' | 'unknown';
  /** Reference to a private receipt, not a token, payload, or personal data. */
  receipt: string;
  verifiedAt: string;
};
export function evaluateLinkedInErasureEvidence(input: {
  requestId: string;
  requestedAt: string;
  scopeFingerprint: string;
  evidence: LinkedInErasureEvidence[];
  now?: Date;
}): { complete: boolean; remaining: LinkedInErasureSurface[]; invalid: boolean } {
  const now = (input.now ?? new Date()).getTime();
  const requestedAt = Date.parse(input.requestedAt);
  const controls = new Set(['writer_barrier', 'post_erasure_verification']);
  const times = new Map<string, number>();
  const seen = new Set<string>();
  let invalid = !/^erase_[a-zA-Z0-9_-]{8,100}$/.test(input.requestId) || !/^[a-f0-9]{64}$/.test(input.scopeFingerprint) || !Number.isFinite(now) || !Number.isFinite(requestedAt) || requestedAt > now;
  const verified = new Set<string>();
  for (const e of input.evidence) {
    if (!LINKEDIN_ERASURE_SURFACES.includes(e.surface) || seen.has(e.surface)) invalid = true;
    seen.add(e.surface);
    const time = Date.parse(e.verifiedAt);
    times.set(e.surface, time);
    if (!Number.isFinite(time) || time < requestedAt || time > now || !e.receipt.trim() || e.receipt.length > 500) invalid = true;
    const acceptedState = controls.has(e.surface) ? e.state === 'verified_completed' : e.state === 'verified_erased' || e.state === 'verified_absent';
    if (acceptedState && Number.isFinite(time) && time <= now && e.receipt.trim()) verified.add(e.surface);
  }
  const barrier = times.get('writer_barrier'), final = times.get('post_erasure_verification');
  if (barrier !== undefined && final !== undefined && [...times.values()].some(time => time < barrier || time > final)) invalid = true;
  const remaining = LINKEDIN_ERASURE_SURFACES.filter(surface => !verified.has(surface));
  return { complete: !invalid && remaining.length === 0, remaining, invalid };
}
