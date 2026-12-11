/**
 * Disposable PostgreSQL transaction prototype. NO production entry point exists.
 * All SQL runs on one dedicated socket-only synthetic database session. A real
 * deployment-wide stop/drain/restart verifier is deliberately NOT implemented.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { planLinkedInErasure, type LinkedInErasureScope } from './linkedin-erasure-plan.js';
export interface ErasureSqlSession {
  query(sql: string, params?: unknown[]): Promise<{ rows: Record<string, any>[]; rowCount?: number | null }>;
}
type Table = { name: string; oid: string };
type Target = { table: string; revision: string; id: string };
export type ErasureRehearsalManifest = {
  version: 1; scope: LinkedInErasureScope; schemaFingerprint: string;
  dataFingerprint: string; candidateFingerprint: string;
};
const fingerprint = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const ident = (value: string) => `"${value.replaceAll('"', '""')}"`;
const qualified = (value: string) => `public.${ident(value)}`;
const revision = (alias: string) => `encode(sha256(convert_to(to_jsonb(${alias})::text,'UTF8')),'hex')`;
const inventorySql = readFileSync(new URL('../../scripts/linkedin-erasure-inventory.sql', import.meta.url), 'utf8').replace("'PROJECT_REF'", '$1::text');
const order = ['engagement_events', 'error_log', 'provider_oauth_transactions', 'publish_idempotency', 'published_posts', 'publish_jobs', 'connections'];
export class ErasureRehearsalError extends Error {
  constructor(readonly code: string) { super(code); this.name = 'ErasureRehearsalError'; }
}
function fail(code: string): never { throw new ErasureRehearsalError(code); }
async function assertSyntheticTarget(db: ErasureSqlSession): Promise<void> {
  const { rows } = await db.query(`select current_database() as database, inet_server_addr()::text as address, current_user as role`);
  if (rows.length !== 1 || rows[0].database !== 'linkedin_erasure_test' || rows[0].address !== null || rows[0].role !== 'erasure_synthetic') fail('production_execution_disabled');
}
async function lockAndSchema(db: ErasureSqlSession) {
  // No inventory is read before ALL public ordinary tables are locked. This is
  // intentionally broad for the full-maintenance prototype, not online use.
  const { rows } = await db.query(`select c.relname as name,c.oid::text as oid,c.relkind from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='public' and c.relkind in ('r','p','f') order by c.relname`);
  if (!rows.length || rows.some(r => r.relkind !== 'r')) fail('unsupported_relation_kind');
  const tables = rows as Table[];
  for (const table of tables) await db.query(`lock table ${qualified(table.name)} in access exclusive mode`);
  const recheck = await db.query(`select c.relname as name,c.oid::text as oid,c.relkind from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='public' and c.relkind in ('r','p','f') order by c.relname`);
  if (fingerprint(recheck.rows) !== fingerprint(rows)) fail('schema_changed_while_locking');
  const unsafe = await db.query(`select
    exists(select 1 from pg_inherits i join pg_class c on c.oid=i.inhrelid join pg_namespace n on n.oid=c.relnamespace join pg_class p on p.oid=i.inhparent join pg_namespace pn on pn.oid=p.relnamespace where n.nspname='public' or pn.nspname='public') as inheritance,
    exists(select 1 from pg_trigger t join pg_class c on c.oid=t.tgrelid join pg_namespace n on n.oid=c.relnamespace where n.nspname='public' and c.relname=any($1::text[]) and not t.tgisinternal) as triggers,
    exists(select 1 from pg_rewrite r join pg_class c on c.oid=r.ev_class join pg_namespace n on n.oid=c.relnamespace where n.nspname='public' and c.relname=any($1::text[])) as rules`, [order]);
  if (unsafe.rows[0].inheritance || unsafe.rows[0].triggers || unsafe.rows[0].rules) fail('unsupported_inheritance_trigger_or_rule');
  const schema = await db.query(`select jsonb_build_object(
    'columns',(select coalesce(jsonb_agg(to_jsonb(x) order by x.table_name,x.ordinal_position),'[]') from (select table_name,column_name,ordinal_position,data_type,udt_name,is_nullable,column_default from information_schema.columns where table_schema='public')x),
    'constraints',(select coalesce(jsonb_agg(jsonb_build_array(c.conrelid::regclass::text,c.conname,pg_get_constraintdef(c.oid)) order by c.conrelid::regclass::text,c.conname),'[]') from pg_constraint c join pg_namespace n on n.oid=c.connamespace where n.nspname='public'),
    'triggers',(select coalesce(jsonb_agg(jsonb_build_array(t.tgrelid::regclass::text,t.tgname,pg_get_triggerdef(t.oid),pg_get_functiondef(t.tgfoid)) order by t.tgrelid::regclass::text,t.tgname),'[]') from pg_trigger t join pg_class c on c.oid=t.tgrelid join pg_namespace n on n.oid=c.relnamespace where n.nspname='public' and not t.tgisinternal),
    'relations',(select coalesce(jsonb_agg(jsonb_build_array(c.relname,c.relkind,c.relrowsecurity,c.relforcerowsecurity,c.relacl) order by c.relname),'[]') from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='public' and c.relkind in ('r','p','f'))
  ) as schema`);
  return { tables, schemaFingerprint: fingerprint(schema.rows[0].schema) };
}
async function snapshot(db: ErasureSqlSession, tables: Table[]) {
  const result: Record<string, string[]> = {};
  for (const t of tables) result[t.name] = (await db.query(`select ${revision('r')} as revision from ${qualified(t.name)} r order by 1`)).rows.map(r => r.revision);
  return result;
}
async function targets(db: ErasureSqlSession, scope: LinkedInErasureScope) {
  const { rows } = await db.query(inventorySql, [scope.projectId]);
  const inventory = rows[0]?.inventory;
  const plan = planLinkedInErasure(inventory, scope);
  if (!plan.metadataResolved) fail('unresolved_provenance');
  const candidates: Target[] = [...plan.candidates];
  if (candidates.some(c => !order.includes(c.table))) fail('unsupported_target');
  const jobs = candidates.filter(c => c.table === 'publish_jobs').map(c => c.id);
  const mirrors = await db.query(`select p.id::text as id,${revision('p')} as revision,
    p.provider is not distinct from j.provider and p.account_id is not distinct from j.account_id and p.platform is not distinct from j.platform as matches
    from public.published_posts p join public.publish_jobs j on j.id=p.job_id where j.id=any($1::text[]) order by p.id`, [jobs]);
  if (mirrors.rows.some(r => !r.matches)) fail('mirror_provenance_conflict');
  candidates.push(...mirrors.rows.map(r => ({ table: 'published_posts', id: r.id, revision: r.revision })));
  candidates.sort((a,b) => `${a.table}:${a.id}`.localeCompare(`${b.table}:${b.id}`));
  return { candidates, inventory, candidateFingerprint: fingerprint(candidates) };
}
async function assertDependencies(db: ErasureSqlSession, targets: Target[], tables: Table[]) {
  const fks = await db.query(`select c.conrelid::regclass::text as child,c.confrelid::regclass::text as parent,
    nc.nspname as child_schema,np.nspname as parent_schema,cc.relname as child_name,cp.relname as parent_name,
    (select jsonb_agg(jsonb_build_array(ac.attname,ap.attname) order by s.i) from generate_subscripts(c.conkey,1)s(i) join pg_attribute ac on ac.attrelid=c.conrelid and ac.attnum=c.conkey[s.i] join pg_attribute ap on ap.attrelid=c.confrelid and ap.attnum=c.confkey[s.i]) as columns
    from pg_constraint c join pg_class cc on cc.oid=c.conrelid join pg_namespace nc on nc.oid=cc.relnamespace join pg_class cp on cp.oid=c.confrelid join pg_namespace np on np.oid=cp.relnamespace where c.contype='f' order by c.oid`);
  for (const fk of fks.rows) {
    const parentTargets = targets.filter(t => t.table === fk.parent_name);
    if (fk.parent_schema !== 'public' || !parentTargets.length) continue;
    if (fk.child_schema !== 'public' || !tables.some(t => t.name === fk.child_name)) fail('unlocked_dependency');
    const join = (fk.columns as string[][]).map(([c,p]) => `child.${ident(c)}=parent.${ident(p)}`).join(' and ');
    const affected = await db.query(`select ${revision('child')} as revision from ${qualified(fk.child_name)} child join ${qualified(fk.parent_name)} parent on ${join} where ${revision('parent')}=any($1::text[])`, [parentTargets.map(t => t.revision)]);
    const approved = new Set(targets.filter(t => t.table === fk.child_name).map(t => t.revision));
    if (affected.rows.some(r => !approved.has(r.revision))) fail('unapproved_dependent_row');
  }
}
async function deleteTarget(db: ErasureSqlSession, t: Target, inventory: any) {
  let idExpression = 'r.id::text';
  if (t.table === 'provider_oauth_transactions') idExpression = 'r.state_hash';
  if (t.table === 'publish_idempotency') idExpression = "encode(sha256(convert_to(r.idempotency_key,'UTF8')),'hex')";
  const row = inventory.rows.find((r: any) => r.table === t.table && r.id === t.id);
  // Planner metadata and full locked row revision bind exact ownership/provider.
  // Repeat provider+owner predicates as defense in depth, never broad Page IDs.
  let ownerPredicate = 'true'; const params: unknown[] = [t.id,t.revision];
  if (t.table !== 'published_posts') {
    if (!row || !['linkedin','linkedin-pages'].includes(row.provider)) fail('target_metadata_missing');
    params.push(row.provider); ownerPredicate = 'r.provider=$3';
    if (t.table === 'connections') { params.push(row.keyFingerprint); ownerPredicate += ' and r.api_key_id=$4'; }
    if (t.table === 'publish_jobs' || t.table === 'error_log') { params.push(row.keyRecordId); ownerPredicate += ' and r.api_key_id=$4'; }
    if (t.table === 'engagement_events') { params.push(row.keyFingerprint); ownerPredicate += ' and r.api_key_fingerprint=$4'; }
    if (t.table === 'provider_oauth_transactions') {
      params.push(row.keyRecordId,row.keyFingerprint);
      ownerPredicate += " and r.payload->>'apiKeyRecordId' is not distinct from $4::text and r.payload->>'apiKeyFingerprint' is not distinct from $5::text";
    }
    // Idempotency is always unknown in the current extractor; no override path.
    if (t.table === 'publish_idempotency') fail('mixed_response_not_supported');
  }
  const deleted = await db.query(`delete from ${qualified(t.table)} r where ${idExpression}=$1 and ${revision('r')}=$2 and ${ownerPredicate} returning 1`, params);
  if (deleted.rows.length !== 1) fail('target_revision_or_count_changed');
}
async function configureTransaction(db: ErasureSqlSession) {
  await db.query("set local row_security=off");
  await db.query("set local lock_timeout='1500ms'");
  await db.query("set local statement_timeout='10000ms'");
}
async function rollback(db: ErasureSqlSession) {
  try { await db.query('rollback'); }
  catch { fail('rollback_unconfirmed_discard_session'); }
}

/** Creates review metadata in a rollback-only disposable database transaction. */
export async function prepareLinkedInErasureRehearsal(db: ErasureSqlSession, scope: LinkedInErasureScope): Promise<ErasureRehearsalManifest> {
  await assertSyntheticTarget(db);
  let transactionAttempted = false;
  try {
    transactionAttempted = true;
    await db.query('begin isolation level read committed');
    await configureTransaction(db);
    const locked = await lockAndSchema(db);
    const target = await targets(db, scope);
    await assertDependencies(db,target.candidates,locked.tables);
    const data = await snapshot(db,locked.tables);
    const manifest: ErasureRehearsalManifest = { version: 1, scope, schemaFingerprint: locked.schemaFingerprint, dataFingerprint: fingerprint(data), candidateFingerprint: target.candidateFingerprint };
    await rollback(db); transactionAttempted = false;
    return manifest;
  } catch (error) {
    if (transactionAttempted && !(error instanceof ErasureRehearsalError && error.code === 'rollback_unconfirmed_discard_session')) await rollback(db);
    if (error instanceof ErasureRehearsalError) throw error;
    fail('preparation_failed_rolled_back');
  }
}

/** Executes only against a socket-only synthetic database. NOT production-ready. */
export async function executeLinkedInErasureRehearsal(db: ErasureSqlSession, manifest: ErasureRehearsalManifest, mode: 'rollback' | 'commit' = 'rollback'): Promise<{ outcome: 'committed' | 'rolled_back'; deleted: number }> {
  await assertSyntheticTarget(db);
  let transactionAttempted = false, committing = false;
  try {
    transactionAttempted = true;
    await db.query('begin isolation level read committed');
    await configureTransaction(db);
    if (manifest.version !== 1) fail('invalid_manifest');
    const locked = await lockAndSchema(db);
    if (locked.schemaFingerprint !== manifest.schemaFingerprint) fail('schema_changed');
    const target = await targets(db,manifest.scope);
    if (target.candidateFingerprint !== manifest.candidateFingerprint) fail('targets_changed');
    await assertDependencies(db,target.candidates,locked.tables);
    const before = await snapshot(db,locked.tables);
    if (fingerprint(before) !== manifest.dataFingerprint) fail('data_changed');
    const expected = structuredClone(before);
    for (const t of target.candidates) {
      const index = expected[t.table].indexOf(t.revision);
      if (index < 0) fail('target_missing');
      expected[t.table].splice(index,1);
    }
    for (const table of order) for (const t of target.candidates.filter(c => c.table === table)) await deleteTarget(db,t,target.inventory);
    const after = await snapshot(db,locked.tables);
    if (fingerprint(after) !== fingerprint(expected)) fail('non_target_or_protected_rows_changed');
    // Recheck schema/privileges after triggers as well as complete table contents.
    const finalSchema = await lockAndSchema(db);
    if (finalSchema.schemaFingerprint !== manifest.schemaFingerprint) fail('schema_changed_during_delete');
    if (mode === 'rollback') { await rollback(db); transactionAttempted = false; return { outcome: 'rolled_back', deleted: target.candidates.length }; }
    if (mode !== 'commit') fail('invalid_mode');
    committing = true;
    await db.query('commit');
    return { outcome: 'committed', deleted: target.candidates.length };
  } catch (error) {
    if (committing) fail('commit_outcome_unknown_inspect_before_retry');
    if (transactionAttempted && !(error instanceof ErasureRehearsalError && error.code === 'rollback_unconfirmed_discard_session')) await rollback(db);
    if (error instanceof ErasureRehearsalError) throw error;
    fail('transaction_failed_rolled_back');
  }
}
