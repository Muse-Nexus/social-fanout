import {randomUUID} from 'node:crypto';
import {afterEach,describe,expect,it,vi} from 'vitest';
import {createOrdinaryOwnedV2Feature,ownedUnknownDiagnostic} from '../src/lib/ordinary-owned-v2-feature.js';
import {operationalLogRecord} from '../src/lib/operational-log.js';
const privateText='private reply token=PRIVATE https://private.test/object?token=PRIVATE';
afterEach(()=>vi.restoreAllMocks());
describe('owned v2 unknown-outcome diagnostics',()=>{
 it('maps errors to fixed reasons and an HTTP status, never message text',()=>{
  expect(ownedUnknownDiagnostic('send',Error(`Threads publish failed: 400 (${privateText})`))).toEqual({reason:'provider_http',status:400});
  expect(ownedUnknownDiagnostic('send',Error(`LinkedIn image binary upload failed (500) for ${privateText}`))).toEqual({reason:'provider_http',status:500});
  expect(ownedUnknownDiagnostic('send',Error('owned_native_deadline'))).toEqual({reason:'native_deadline'});
  expect(ownedUnknownDiagnostic('send',Object.assign(Error(privateText),{name:'TimeoutError'}))).toEqual({reason:'native_timeout'});
  expect(ownedUnknownDiagnostic('send',Error(privateText))).toEqual({reason:'provider_error'});
  expect(ownedUnknownDiagnostic('settle',Error(privateText))).toEqual({reason:'settle_failed'});
 });
 it('allowlists only known reason codes',()=>{
  expect(operationalLogRecord('error','ordinary_owned_v2_outcome_unknown',{provider:'threads',status:400,reason:'provider_http'})).toEqual({level:'error',event:'ordinary_owned_v2_outcome_unknown',provider:'threads',status:400,reason:'provider_http'});
  expect(operationalLogRecord('error','ordinary_owned_v2_outcome_unknown',{reason:privateText})).toEqual({level:'error',event:'ordinary_owned_v2_outcome_unknown'});
 });
 it('logs a begun send that fails, then settles it unknown without resending',async()=>{
  const log=vi.spyOn(console,'error').mockImplementation(()=>{});
  const now=Date.now(),assetId=randomUUID(),attemptId=randomUUID(),leaseToken=randomUUID();
  const asset={id:assetId,ownerKeyId:'key',mime:'image/jpeg',bytes:1000,objectPath:`assets/${assetId}.jpg`,status:'verified',authorizationExpiresAt:now+600000,reservedBytes:52428800};
  const attempt={id:attemptId,jobId:`oow2_${attemptId}`,assetId,keyId:'key',provider:'threads',platform:'threads',mediaKind:'image',state:'preparing',connectionId:randomUUID(),targetKind:'account',nativeTargetId:'1'};
  const calls:Array<[string,Record<string,unknown>]>=[];let claimed=false;
  const store={durable:true,async call(action:string,input:Record<string,unknown>={}){calls.push([action,input]);
   if(action==='account_due')return {items:[]};
   if(action==='claim'){if(claimed)return null;claimed=true;return {attempt,asset,leaseToken,leaseExpiresAt:now+30000,readExpiresAt:now+600000};}
   if(action==='begin')return {allowed:true,attempt:{...attempt,state:'begun'},asset,request:{text:'Reviewed'},credentials:{accessToken:'synthetic'},expiresAt:now+20000};
   return {};}};
  const send=vi.fn().mockRejectedValue(Error(`Threads publish failed: 400 (${privateText})`));
  const feature=createOrdinaryOwnedV2Feature({enabled:true,store:store as never,uploads:{issue:vi.fn()},content:{inspect:vi.fn(),read:vi.fn()},reads:{sign:async()=>({url:'https://media.invalid/a.jpg?token=x',expiresAt:now+500000}),validate:()=>true},resolver:{inventory:async()=>[],resolve:async()=>[]},send,now:()=>now} as never);
  await feature.runOnce();
  expect(send).toHaveBeenCalledTimes(1);
  expect(calls.filter(([action])=>action==='settle')).toEqual([['settle',{attemptId,leaseToken,outcome:'unknown'}]]);
  expect(log).toHaveBeenCalledWith(JSON.stringify({level:'error',event:'ordinary_owned_v2_outcome_unknown',provider:'threads',status:400,reason:'provider_http'}));
  expect(JSON.stringify(log.mock.calls)).not.toContain('PRIVATE');
 });
});
