import { createHash } from 'node:crypto';

/** Metadata-only, read-only planning. No SQL, credentials, writer barrier or deletion. */
export const ERASURE_TABLES = ['connections', 'publish_jobs', 'provider_oauth_transactions', 'publish_idempotency', 'error_log', 'engagement_events', 'strict_publish_keys'] as const;
type Table = typeof ERASURE_TABLES[number];
type Key = { recordId: string; fingerprint: string; userId: string };
type Row = {
  table: Table;
  id: string;
  /** Exact provider classification from storage; never inferred from a shared Page ID. */
  provider: 'linkedin' | 'linkedin-pages' | 'other' | 'unknown';
  keyRecordId: string | null;
  keyFingerprint: string | null;
  connectionIds: string[];
  /** Hash of the complete stored row, computed privately at extraction; no row content. */
  revision: string;
};
export type LinkedInErasureInventory = {
  version: 1;
  projectId: string;
  capturedAt: string;
  /** A complete unpaginated DB snapshot, not a hand-selected list of matching rows. */
  tables: Table[];
  keys: Key[];
  rows: Row[];
};
export type LinkedInErasureScope = { projectId: string; userId: string; keyRecordIds: string[] };
const opaque = (v: unknown): v is string => typeof v === 'string' && /^[a-zA-Z0-9_-]{1,200}$/.test(v);
const hash = (v: unknown): v is string => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
/** Reject unknown properties so exported content/tokens cannot silently enter this tool. */
function fields(v: Record<string, unknown>, names: string[]) { return Object.keys(v).every(k => names.includes(k)) && names.every(k => k in v); }
function invalid(): never { throw new Error('Invalid metadata inventory or scope'); }
export function parseLinkedInErasureInventory(value: unknown): LinkedInErasureInventory {
  if (!object(value) || !fields(value, ['version', 'projectId', 'capturedAt', 'tables', 'keys', 'rows']) || value.version !== 1 || !opaque(value.projectId) || typeof value.capturedAt !== 'string' || !Number.isFinite(Date.parse(value.capturedAt)) || !Array.isArray(value.tables) || value.tables.length !== ERASURE_TABLES.length || new Set(value.tables).size !== ERASURE_TABLES.length || !value.tables.every(t => ERASURE_TABLES.includes(t)) || !Array.isArray(value.keys) || !Array.isArray(value.rows) || value.rows.length > 100000) invalid();
  for (const k of value.keys) {
    if (!object(k) || !fields(k, ['recordId', 'fingerprint', 'userId']) || !opaque(k.recordId) || !hash(k.fingerprint) || !opaque(k.userId)) invalid();
  }
  for (const r of value.rows) {
    if (!object(r) || !fields(r, ['table', 'id', 'provider', 'keyRecordId', 'keyFingerprint', 'connectionIds', 'revision']) || !ERASURE_TABLES.includes(r.table as Table) || !opaque(r.id) || (typeof r.provider !== 'string' || !['linkedin', 'linkedin-pages', 'other', 'unknown'].includes(r.provider)) || !(r.keyRecordId === null || opaque(r.keyRecordId)) || !(r.keyFingerprint === null || hash(r.keyFingerprint)) || !Array.isArray(r.connectionIds) || !r.connectionIds.every(opaque) || new Set(r.connectionIds).size !== r.connectionIds.length || !hash(r.revision)) invalid();
  }
  return value as LinkedInErasureInventory;
}

export function planLinkedInErasure(raw: unknown, scope: LinkedInErasureScope, now = new Date()) {
  const inventory = parseLinkedInErasureInventory(raw);
  if (!object(scope) || !fields(scope, ['projectId', 'userId', 'keyRecordIds']) || !opaque(scope.projectId) || !opaque(scope.userId) || !Array.isArray(scope.keyRecordIds) || !scope.keyRecordIds.length || !scope.keyRecordIds.every(opaque) || new Set(scope.keyRecordIds).size !== scope.keyRecordIds.length || inventory.projectId !== scope.projectId) invalid();
  const age = now.getTime() - Date.parse(inventory.capturedAt);
  if (!Number.isFinite(age) || age < 0 || age > 15 * 60_000) throw new Error('Inventory must be refreshed within fifteen minutes');
  const keys = new Map(inventory.keys.map(k => [k.recordId, k]));
  const fingerprints = new Map(inventory.keys.map(k => [k.fingerprint, k]));
  if (keys.size !== inventory.keys.length || fingerprints.size !== inventory.keys.length) invalid();
  for (const id of scope.keyRecordIds) if (keys.get(id)?.userId !== scope.userId) invalid();
  const scopedKeys = new Set(scope.keyRecordIds);
  const seen = new Set<string>();
  const connections = new Map(inventory.rows.filter(r => r.table === 'connections').map(r => [r.id, r]));
  const blockers: { table: Table; id: string; reason: string }[] = [];
  const candidates: { table: Table; id: string; revision: string }[] = [];
  const protectedReceipts: string[] = [];
  let excluded = 0;
  function owner(row: Row) {
    const byId = row.keyRecordId === null ? undefined : keys.get(row.keyRecordId);
    const byFingerprint = row.keyFingerprint === null ? undefined : fingerprints.get(row.keyFingerprint);
    if ((row.keyRecordId !== null && !byId) || (row.keyFingerprint !== null && !byFingerprint) || (byId && byFingerprint && byId.recordId !== byFingerprint.recordId)) return undefined;
    return byId ?? byFingerprint;
  }
  for (const row of inventory.rows) {
    const ref = `${row.table}:${row.id}`;
    if (seen.has(ref)) invalid();
    seen.add(ref);
    if (row.provider === 'other') { excluded++; continue; }
    const key = owner(row);
    // Unattributed LinkedIn records can belong to the target. Never quietly drop them.
    if (!key) { blockers.push({ table: row.table, id: row.id, reason: 'ownership_unresolved' }); continue; }
    if (!scopedKeys.has(key.recordId)) { excluded++; continue; }
    if (row.provider === 'unknown') { blockers.push({ table: row.table, id: row.id, reason: 'provider_or_mixed_response_unresolved' }); continue; }
    if (row.table === 'strict_publish_keys') { protectedReceipts.push(row.id); continue; }
    if (row.table === 'publish_jobs' && row.connectionIds.length === 0) {
      blockers.push({ table: row.table, id: row.id, reason: 'historical_connection_unresolved' }); continue;
    }
    if (row.connectionIds.some(id => {
      const connection = connections.get(id);
      return !connection || owner(connection)?.recordId !== key.recordId || connection.provider !== row.provider;
    })) { blockers.push({ table: row.table, id: row.id, reason: 'connection_provenance_conflict' }); continue; }
    candidates.push({ table: row.table, id: row.id, revision: row.revision });
  }
  candidates.sort((a, b) => `${a.table}:${a.id}`.localeCompare(`${b.table}:${b.id}`));
  blockers.sort((a, b) => `${a.table}:${a.id}`.localeCompare(`${b.table}:${b.id}`));
  protectedReceipts.sort();
  const scopeFingerprint = createHash('sha256').update(JSON.stringify({ ...scope, keyRecordIds: [...scope.keyRecordIds].sort() })).digest('hex');
  const planFingerprint = createHash('sha256').update(JSON.stringify({ scopeFingerprint, capturedAt: inventory.capturedAt, candidates, blockers, protectedReceipts })).digest('hex');
  return {
    mode: 'dry_run' as const, executable: false as const, scopeFingerprint, planFingerprint,
    capturedAt: inventory.capturedAt, metadataResolved: blockers.length === 0,
    // Even valid plans contain no executable DELETE statements or write credentials.
    candidates, blockers, protectedReceipts, excluded,
    requiredBeforeExecution: ['independent_scope_review', 'fresh_snapshot_and_revision_recheck', 'durable_writer_barrier_and_drain', 'published_posts_cascade_verification', 'protected_receipt_classification', 'external_logs_exports_deliveries_backups_inventory', 'separate_destructive_execution_approval', 'independent_post_erasure_verification'],
  };
}
