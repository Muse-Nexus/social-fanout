import { describe, expect, it } from 'vitest';
import { evaluateLinkedInErasureEvidence, LINKEDIN_ERASURE_SURFACES, type LinkedInErasureEvidence } from '../src/lib/linkedin-erasure-evidence.js';
const now = new Date('2026-10-31T00:00:00Z');
const base = { requestId: 'erase_testcase123', requestedAt: now.toISOString(), scopeFingerprint: 'a'.repeat(64), now };
const evidence: LinkedInErasureEvidence[] = LINKEDIN_ERASURE_SURFACES.map(surface => ({ surface, state: surface === 'writer_barrier' || surface === 'post_erasure_verification' ? 'verified_completed' : 'verified_erased', receipt: `private-receipt:${surface}`, verifiedAt: now.toISOString() }));
describe('LinkedIn erasure completion evidence gate', () => {
  it('does not equate disconnect with complete deletion', () => {
    const result = evaluateLinkedInErasureEvidence({ ...base, evidence: evidence.filter(e => e.surface === 'connections_and_oauth') });
    expect(result.complete).toBe(false);
    expect(result.remaining).toContain('backups_and_restore_controls');
  });
  it('requires a private receipt for every surface', () => {
    expect(evaluateLinkedInErasureEvidence({ ...base, evidence }).complete).toBe(true);
    expect(evaluateLinkedInErasureEvidence({ ...base, evidence: evidence.map(e => ({ ...e, receipt: '' })) }).complete).toBe(false);
  });
  it('rejects duplicate scope records and future or invalid timestamps', () => {
    expect(evaluateLinkedInErasureEvidence({ ...base, evidence: [...evidence, evidence[0]!] }).invalid).toBe(true);
    for (const verifiedAt of ['invalid', '2027-01-01T00:00:00Z']) expect(evaluateLinkedInErasureEvidence({ ...base, evidence: evidence.map(e => ({ ...e, verifiedAt })) }).complete).toBe(false);
  });
  it('rejects absent mandatory controls and old evidence', () => {
    expect(evaluateLinkedInErasureEvidence({ ...base, evidence: evidence.map(e => ({ ...e, state: 'verified_absent' })) }).complete).toBe(false);
    expect(evaluateLinkedInErasureEvidence({ ...base, requestedAt: '2026-10-31T00:00:01Z', evidence }).complete).toBe(false);
  });
  it('keeps pending backup expiry open', () => {
    expect(evaluateLinkedInErasureEvidence({ ...base, evidence: evidence.map(e => e.surface === 'backups_and_restore_controls' ? { ...e, state: 'pending' } : e) }).complete).toBe(false);
  });
});
