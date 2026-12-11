import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { operationalLogRecord, writeOperationalLog } from '../src/lib/operational-log.js';
import { publishWithRetry } from '../src/lib/publish-retry.js';
import { errorHandler } from '../src/middleware/error.js';
import { createErrorLogger } from '../src/lib/error-log.js';
import { createAnalytics } from '../src/lib/analytics.js';
const privateValue='person@example.test urn:li:person:PRIVATE token=PRIVATE https://private.test/path?code=PRIVATE';
afterEach(()=>vi.restoreAllMocks());
describe('allowlisted operational logs',()=>{
  it('retains only bounded enum/numeric metadata, not errors, names, codes or nested payloads',()=>{
    const error=Object.assign(new Error(privateValue),{name:privateValue,code:privateValue,cause:{body:privateValue}});
    expect(operationalLogRecord('warn','oauth_callback_failed',{provider:'linkedin-pages',status:403,attempt:2,error,message:privateValue,stack:privateValue,url:privateValue,userId:privateValue})).toEqual({level:'warn',event:'oauth_callback_failed',provider:'linkedin-pages',status:403,attempt:2});
    expect(operationalLogRecord(privateValue,privateValue,error)).toEqual({level:'error',event:'operational_failure'});
  });
  it('rejects oversized, coerced and nonfinite fields and does not call toJSON',()=>{
    const toJSON=vi.fn(()=>({secret:privateValue}));
    for(const status of ['503',NaN,Infinity,99,600,503.5]) expect(operationalLogRecord('error','request_error',{provider:privateValue.repeat(100),status,attempt:-1,toJSON})).toEqual({level:'error',event:'request_error'});
    expect(toJSON).not.toHaveBeenCalled();
  });
  it('reads getters only once and tolerates throwing proxies',()=>{
    let count=0;
    const fields={get provider(){count++;return count===1?'linkedin':privateValue;},status:503};
    expect(operationalLogRecord('error','request_error',fields)).toEqual({level:'error',event:'request_error',provider:'linkedin',status:503});
    expect(count).toBe(1);
    expect(operationalLogRecord('error','request_error',new Proxy({},{get(){throw new Error(privateValue);}}))).toEqual({level:'error',event:'request_error'});
  });
  it('emits one structured string without spreading arbitrary arguments',()=>{
    const log=vi.spyOn(console,'warn').mockImplementation(()=>{});
    writeOperationalLog('warn','oauth_callback_failed',{provider:'linkedin-pages',name:privateValue});
    expect(log).toHaveBeenCalledWith(JSON.stringify({level:'warn',event:'oauth_callback_failed',provider:'linkedin-pages'}));
  });
  it('real retry path preserves retry behavior without logging provider exception text',async()=>{
    const log=vi.spyOn(console,'warn').mockImplementation(()=>{});
    const publish=vi.fn().mockRejectedValueOnce(Object.assign(new Error(privateValue),{status:503})).mockResolvedValue('accepted');
    expect(await publishWithRetry(publish,{sleep:async()=>{}})).toBe('accepted');
    expect(publish).toHaveBeenCalledTimes(2);
    expect(log).toHaveBeenCalledWith(JSON.stringify({level:'warn',event:'publish_retry_transient_publish_failure_attempt',attempt:1}));
    expect(JSON.stringify(log.mock.calls)).not.toContain('PRIVATE');
  });
  it('request error logging excludes path, name, stack and message without changing response contract',()=>{
    const log=vi.spyOn(console,'error').mockImplementation(()=>{});
    const response:any={status:vi.fn().mockReturnThis(),json:vi.fn()};
    errorHandler(Object.assign(new Error(privateValue),{name:privateValue}),{originalUrl:privateValue,method:'GET'} as any,response,()=>{});
    expect(log).toHaveBeenCalledWith(JSON.stringify({level:'error',event:'request_error'}));
    expect(response.status).toHaveBeenCalledWith(500);
    expect(response.json).toHaveBeenCalledWith({ok:false,error:{code:'internal_error',message:privateValue}});
  });
  it('closes a partially written response and keeps exception details out of logs', () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const error = new Error(privateValue);
    const response: any = { headersSent: true, destroy: vi.fn(), status: vi.fn(), json: vi.fn() };
    const next = vi.fn();
    errorHandler(error, {} as any, response, next);
    expect(response.destroy).toHaveBeenCalledExactlyOnceWith();
    expect(next).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledExactlyOnceWith(JSON.stringify({ level: 'error', event: 'request_error' }));
    expect(response.status).not.toHaveBeenCalled();
    expect(response.json).not.toHaveBeenCalled();
  });
  for(const kind of ['error','analytics'] as const) {
    it(`${kind} failure does not export or read the database response body`,async()=>{
      const log=vi.spyOn(console,'error').mockImplementation(()=>{});
      const text=vi.fn(async()=>privateValue), cancel=vi.fn(async()=>{});
      const fetchImpl=vi.fn(async()=>({ok:false,status:503,text,body:{cancel}} as unknown as Response));
      if(kind==='error')createErrorLogger({supabaseUrl:'https://synthetic.test',supabaseServiceRoleKey:'synthetic',fetchImpl}).record({source:'synthetic',message:privateValue,payload:{secret:privateValue}});
      else createAnalytics({supabaseUrl:'https://synthetic.test',supabaseServiceRoleKey:'synthetic',fetchImpl}).record({eventType:'synthetic',properties:{secret:privateValue}});
      await vi.waitFor(()=>expect(log).toHaveBeenCalled());
      expect(text).not.toHaveBeenCalled();expect(cancel).toHaveBeenCalled();
      expect(JSON.stringify(log.mock.calls)).not.toContain('PRIVATE');
      expect(log).toHaveBeenCalledWith(JSON.stringify({level:'error',event:kind==='error'?'error_log_write_failed':'analytics_write_failed',status:503}));
      // Only the stderr diagnostic changes; existing DB record semantics remain.
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    });
  }
  it('keeps all reviewed LinkedIn-capable failure paths on the allowlisted sink',()=>{
    for(const file of ['middleware/error.ts','routes/oauth.ts','providers/linkedin.ts','lib/publish-retry.ts','lib/scheduled-publish.ts','lib/publish-reconciliation.ts','lib/error-log.ts','lib/analytics.ts','routes/publish.ts']){
      const source=readFileSync(new URL('../src/'+file,import.meta.url),'utf8');
      expect(source).not.toMatch(/console\.(warn|error)\s*\(/);
      expect(source).toContain('writeOperationalLog');
    }
  });
});
