import { describe, it, expect } from 'vitest';
import { executeLinkedInErasureRehearsal, prepareLinkedInErasureRehearsal } from '../src/lib/linkedin-erasure-rehearsal.js';
const scope={projectId:'synthetic',userId:'alice',keyRecordIds:['key_a']};
const manifest={version:1 as const,scope,schemaFingerprint:'',dataFingerprint:'',candidateFingerprint:''};
describe('local-only erasure fail-closed boundaries (not PostgreSQL correctness)',()=>{
  it('refuses non-synthetic/TCP/other-role targets before BEGIN',async()=>{
    for(const fields of [{database:'production',address:null,role:'erasure_synthetic'},{database:'linkedin_erasure_test',address:'127.0.0.1',role:'erasure_synthetic'},{database:'linkedin_erasure_test',address:null,role:'postgres'}]){
      const calls:string[]=[];const db={query:async(sql:string)=>{calls.push(sql);return {rows:[fields]};}};
      await expect(executeLinkedInErasureRehearsal(db,manifest)).rejects.toMatchObject({code:'production_execution_disabled'});
      expect(calls).toHaveLength(1);
    }
  });
  it('rolls back failure during transactional setup, suppressing raw errors',async()=>{
    const calls:string[]=[];const db={query:async(sql:string)=>{calls.push(sql);if(sql.startsWith('set local'))throw new Error('sensitive fake error');return {rows:[{database:'linkedin_erasure_test',address:null,role:'erasure_synthetic'}]};}};
    await expect(executeLinkedInErasureRehearsal(db,manifest)).rejects.toMatchObject({code:'transaction_failed_rolled_back'});
    expect(calls.at(-1)).toBe('rollback');
    await expect(prepareLinkedInErasureRehearsal(db,scope)).rejects.toMatchObject({code:'preparation_failed_rolled_back'});
  });
  it('does not claim rollback when rollback itself is uncertain',async()=>{
    let rollbacks=0;const db={query:async(sql:string)=>{if(sql==='rollback'){rollbacks++;throw new Error('transport');}if(sql.startsWith('set local'))throw new Error('setup');return {rows:[{database:'linkedin_erasure_test',address:null,role:'erasure_synthetic'}]};}};
    await expect(executeLinkedInErasureRehearsal(db,manifest)).rejects.toMatchObject({code:'rollback_unconfirmed_discard_session'});
    expect(rollbacks).toBe(1);
  });
});
