import { readFileSync } from 'node:fs';
import { describe, it, expect } from 'vitest';
import { ERASURE_TABLES, planLinkedInErasure, type LinkedInErasureInventory } from '../src/lib/linkedin-erasure-plan.js';
const now = new Date('2026-10-31T02:00:00Z');
const scope = { projectId: 'test_project', userId: 'alice', keyRecordIds: ['key_a'] };
function fixture(): LinkedInErasureInventory {
  return { version: 1, projectId: 'test_project', capturedAt: now.toISOString(), tables: [...ERASURE_TABLES],
    keys: [{ recordId: 'key_a', fingerprint: 'a'.repeat(64), userId: 'alice' }, { recordId: 'key_b', fingerprint: 'b'.repeat(64), userId: 'bob' }],
    rows: [
      { table: 'connections', id: 'conn_a', provider: 'linkedin-pages', keyRecordId: null, keyFingerprint: 'a'.repeat(64), connectionIds: [], revision: '1'.repeat(64) },
      { table: 'connections', id: 'conn_b', provider: 'linkedin-pages', keyRecordId: null, keyFingerprint: 'b'.repeat(64), connectionIds: [], revision: '2'.repeat(64) },
      { table: 'publish_jobs', id: 'job_a', provider: 'linkedin-pages', keyRecordId: 'key_a', keyFingerprint: null, connectionIds: ['conn_a'], revision: '3'.repeat(64) },
      { table: 'publish_jobs', id: 'job_b', provider: 'linkedin-pages', keyRecordId: 'key_b', keyFingerprint: null, connectionIds: ['conn_b'], revision: '4'.repeat(64) },
    ] };
}
describe('LinkedIn erasure metadata planner', () => {
  it('plans exact owner only without mutating input or enabling execution', () => {
    const input = fixture(), before = JSON.stringify(input);
    const result = planLinkedInErasure(input, scope, now);
    expect(result.candidates.map(r => r.id)).toEqual(['conn_a', 'job_a']);
    expect(result.excluded).toBe(2); expect(result.metadataResolved).toBe(true);
    expect(result.executable).toBe(false); expect(result.mode).toBe('dry_run');
    expect(JSON.stringify(input)).toBe(before);
    expect(result.requiredBeforeExecution).toContain('durable_writer_barrier_and_drain');
  });
  it.each(['missing', 'conn_b'])('blocks absent/cross-owner connection %s', id => {
    const input = fixture(); input.rows[2].connectionIds = [id];
    const r = planLinkedInErasure(input, scope, now);
    expect(r.blockers[0].reason).toBe('connection_provenance_conflict');
    expect(r.candidates.some(c => c.id === 'job_a')).toBe(false);
  });
  it('blocks history lacking a resolved connection', () => {
    const input = fixture(); input.rows[2].connectionIds = [];
    expect(planLinkedInErasure(input, scope, now).blockers[0].reason).toBe('historical_connection_unresolved');
  });
  it('does not drop null-owner records', () => {
    const input = fixture(); input.rows[2].keyRecordId = null;
    expect(planLinkedInErasure(input, scope, now).blockers[0].reason).toBe('ownership_unresolved');
  });
  it('rejects conflicting UUID/fingerprint provenance', () => {
    const input = fixture(); input.rows[2].keyFingerprint = 'b'.repeat(64);
    expect(planLinkedInErasure(input, scope, now).blockers[0].reason).toBe('ownership_unresolved');
  });
  it('blocks ambiguous expired/mixed idempotency responses rather than infer from a key', () => {
    const input = fixture(); input.rows.push({ ...input.rows[2], table: 'publish_idempotency', id: 'cached', provider: 'unknown', connectionIds: [] });
    expect(planLinkedInErasure(input, scope, now).blockers[0].reason).toBe('provider_or_mixed_response_unresolved');
  });
  it('protects strict anti-replay receipts even for exact owned LinkedIn history', () => {
    const input = fixture(); input.rows.push({ ...input.rows[2], table: 'strict_publish_keys', id: 'protected', connectionIds: [] });
    const r = planLinkedInErasure(input, scope, now);
    expect(r.protectedReceipts).toEqual(['protected']); expect(r.candidates.some(c => c.id === 'protected')).toBe(false);
  });
  it('rejects wrong project, foreign owner keys, incomplete snapshots and duplicates', () => {
    expect(() => planLinkedInErasure(fixture(), { ...scope, projectId: 'wrong' }, now)).toThrow();
    expect(() => planLinkedInErasure(fixture(), { ...scope, keyRecordIds: ['key_b'] }, now)).toThrow();
    const missing = fixture(); missing.tables.pop(); expect(() => planLinkedInErasure(missing, scope, now)).toThrow();
    const dup = fixture(); dup.rows.push(dup.rows[0]); expect(() => planLinkedInErasure(dup, scope, now)).toThrow();
    const keys = fixture(); keys.keys.push(keys.keys[0]); expect(() => planLinkedInErasure(keys, scope, now)).toThrow();
  });
  it('rejects stale/future/malformed inputs and accidental raw content', () => {
    expect(() => planLinkedInErasure(fixture(), scope, new Date(now.getTime() + 900001))).toThrow();
    expect(() => planLinkedInErasure(fixture(), scope, new Date(now.getTime() - 1))).toThrow();
    expect(() => planLinkedInErasure(null, scope, now)).toThrow();
    const input = fixture(); Object.assign(input.rows[0], { credentials: 'must-not-enter' });
    expect(() => planLinkedInErasure(input, scope, now)).toThrow();
  });
  it('fingerprints revisions for later race detection; never treats a snapshot as a writer barrier', () => {
    const first = fixture(), second = fixture(); second.rows[2].revision = '5'.repeat(64);
    const a = planLinkedInErasure(first, scope, now), b = planLinkedInErasure(second, scope, now);
    expect(a.scopeFingerprint).toBe(b.scopeFingerprint); expect(a.planFingerprint).not.toBe(b.planFingerprint);
    expect(b.executable).toBe(false);
  });
  it('is stable under reordered metadata and excludes unrelated providers', () => {
    const first = fixture(); first.rows.push({ ...first.rows[2], id: 'unrelated', provider: 'other' });
    const second = structuredClone(first); second.rows.reverse(); second.keys.reverse();
    expect(planLinkedInErasure(first, scope, now).planFingerprint).toBe(planLinkedInErasure(second, scope, now).planFingerprint);
  });
  it('preserves authoritative event ownership and blocks a cross-owner connection', () => {
    const input = fixture(); input.rows.push({ ...input.rows[2], table: 'engagement_events', id: 'event', keyRecordId: null, keyFingerprint: 'a'.repeat(64), connectionIds: ['conn_b'] });
    expect(planLinkedInErasure(input, scope, now).blockers[0].reason).toBe('connection_provenance_conflict');
    input.rows.at(-1)!.connectionIds = ['missing'];
    expect(planLinkedInErasure(input, scope, now).blockers[0].reason).toBe('connection_provenance_conflict');
  });
  it('rejects coercible non-string provider classifications', () => {
    const input = fixture(); Object.assign(input.rows[0], { provider: ['other'] });
    expect(() => planLinkedInErasure(input, scope, now)).toThrow();
  });

  it('does not classify generic or mixed diagnostics as proven other-provider data', () => {
    const sql = readFileSync(new URL('../scripts/linkedin-erasure-inventory.sql', import.meta.url), 'utf8');
    const errors = sql.split("select 'error_log'")[1].split('from public.error_log')[0];
    expect(errors).toContain("then e.provider else 'unknown' end");
    expect(errors).not.toContain("'other'");
    expect(sql).toContain('null, e.api_key_fingerprint');
    expect(sql).toContain("when e.platform='linkedin' then 'unknown'");
  });

});
