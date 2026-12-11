/** Transport-only mounting shim: all successful responses come from real PostgREST/PG.
 * Faults deliberately drop responses after commit; never synthesize successful RPCs. */
import { appendFileSync } from 'node:fs';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { strict as assert } from 'node:assert';
export const hostedOwnedProof = Boolean(process.env.ORDINARY_OWNED_POSTGREST_URL);
export const fixtureOrigin = 'https://ordinary-owned-fixture.invalid';
const execute = promisify(execFile);
const diagnosticActions = ['lookup','get','admit','status','claim','begin','settle','accounted','account_due','publish'] as const;
const diagnosticStates = ['P0001','23502','23503','23505','23514','42702','42883','42501','40001','40P01'] as const;
const diagnosticReasons = ['owned_v2_shape','owned_v2_target','owned_v2_asset','owned_v2_authority','owned_v2_hold','owned_v2_entitlement','owned_v2_credentials_expired','owned_v2_job_immutable','owned_v2_projection_only','owned_v2_identity','owned_v2_geometry','owned_v2_caption_required','owned_v2_duplicate_destination','owned_v2_media_unsupported','owned_media_unavailable','owned_command_unavailable'] as const;
/** Disposable structured diagnostics only: no bodies, SQL, URLs, tokens or arbitrary errors. */
export function ownedProofDiagnostic(action:string,status:number,payload:unknown) {
 const file=process.env.ORDINARY_OWNED_DIAGNOSTICS;
 if(!file||!file.startsWith('/tmp/ordinary-owned-postgrest-')||!diagnosticActions.some(x=>x===action))return;
 const record=payload&&typeof payload==='object'?payload as Record<string,unknown>:{};
 const nested=record.error&&typeof record.error==='object'?record.error as Record<string,unknown>:{};
 const code=record.code,reason=record.message??nested.code;
 appendFileSync(file,JSON.stringify({action,status:[400,401,403,404,409,422,429,500,503].includes(status)?status:0,state:diagnosticStates.some(x=>x===code)?code:'other',reason:diagnosticReasons.some(x=>x===reason)?reason:'other'})+'\n');
}
export function postgresHarness() {
  const base = process.env.ORDINARY_OWNED_POSTGREST_URL ?? '';
  const token = process.env.ORDINARY_OWNED_POSTGREST_TOKEN ?? '';
  const psql = JSON.parse(process.env.ORDINARY_OWNED_PSQL ?? 'null') as string[];
  assert.match(base, /^http:\/\/127\.0\.0\.1:\d+$/u);
  assert(token.length > 30);
  assert(Array.isArray(psql) && psql[0].endsWith('/psql'));
  assert(psql[psql.indexOf('-h') + 1].startsWith('/tmp/'));
  const commands: string[] = [];
  const faults: { action: string; stage: 'before' | 'after' }[] = [];
  let before: ((action: string) => Promise<void>) | undefined;
  const fetchImpl: typeof fetch = async (input, init) => {
    const target = new URL(String(input));
    assert.equal(target.origin, fixtureOrigin);
    assert(target.pathname.startsWith('/rest/v1/'));
    const path = target.pathname.slice('/rest/v1'.length);
    assert(['/api_keys', '/connections', '/publish_jobs', '/published_posts', '/rpc/ordinary_owned_media_v1', '/rpc/ordinary_owned_media_v2', '/rpc/ordinary_owned_marker_v1', '/rpc/ordinary_first_comment_v1'].includes(path), 'Unexpected test transport path');
    const action = path.startsWith('/rpc/') ? JSON.parse(String(init?.body)).p_input.action as string : `${init?.method}:${path}`;
    if (path.startsWith('/rpc/')) {
      assert.equal(init?.method, 'POST');
      assert.equal(init?.redirect, 'error');
      assert.deepEqual(Object.keys(JSON.parse(String(init?.body))), ['p_input']);
    }
    commands.push(action);
    await before?.(action);
    const fault = faults[0]?.action === action ? faults.shift() : undefined;
    if (fault?.stage === 'before') throw Error('Synthetic unavailable RPC');
    const response = await fetch(base + path + target.search, init);
    if (!response.ok && path === '/rpc/ordinary_owned_media_v2') {
      let diagnostic:unknown;try { diagnostic=await response.clone().json(); } catch {}
      ownedProofDiagnostic(action,response.status,diagnostic);
    }
    if (fault?.stage === 'after') {
      assert(response.ok, 'Response-loss injection must follow a successful real RPC');
      await response.arrayBuffer();
      throw Error('Synthetic committed response loss');
    }
    return response;
  };
  function sql(statement: string) {
    return execFileSync(psql[0], psql.slice(1), { input: statement, encoding: 'utf8', timeout: 15000, maxBuffer: 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'] }).trim();
  }
  async function concurrentSql(statement: string) {
    const result = await execute(psql[0], [...psql.slice(1), '-c', statement], { timeout: 15000, maxBuffer: 1024 * 1024 });
    return result.stdout.trim();
  }
  async function awaitLock(application: string) {
    assert.match(application, /^[a-z_0-9]+$/u);
    const until = Date.now() + 5000;
    while (sql(`select exists(select 1 from pg_stat_activity where application_name='${application}' and wait_event='PgSleep')`) !== 't') {
      if (Date.now() > until) throw Error('Expected real database lock was not reached');
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  }
  async function awaitDeadlockCount(minimum: number) {
    const until = Date.now() + 5000;
    while (Number(sql("select deadlocks from pg_stat_database where datname=current_database()")) < minimum) {
      if (Date.now() > until) throw Error('Expected real database deadlock was not observed');
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  }
  return { sql, concurrentSql, awaitLock, awaitDeadlockCount, fetchImpl, commands, faults, token,
    before(action: typeof before) { before = action; },
    options: { url: fixtureOrigin, serviceRoleKey: token, fetchImpl } };
}
export const literal = (value: unknown): string => value == null ? 'null' : "'" + (typeof value === 'string' ? value : JSON.stringify(value)).replaceAll("'", "''") + "'";
