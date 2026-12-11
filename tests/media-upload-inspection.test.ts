import {describe,it,expect,vi} from 'vitest';
import {inspectMediaResponse} from '../src/lib/media-upload-inspection.js';
import {createSupabaseMediaUploadStorage} from '../src/lib/supabase-media-upload-storage.js';
import type {MediaAsset} from '../src/lib/media-asset-store.js';
const id='00000000-0000-4000-8000-000000000001';
const asset:MediaAsset={id,ownerKeyId:'owner',objectPath:`assets/${id}.jpg`,mime:'image/jpeg',bytes:5,status:'reserved',authorizationExpiresAt:7_260_000,reservedBytes:52428800};
const body=()=>new Response(new Uint8Array([255,216,255,255,217]),{headers:{'content-type':'image/jpeg','content-length':'5'}});
const bucket=()=>Response.json({id:'private-media',public:false,file_size_limit:52428800,allowed_mime_types:['image/jpeg','image/png','video/mp4']});
const signed=(exp=7200)=>Response.json({url:`/object/upload/sign/private-media/${asset.objectPath}?token=e30.${Buffer.from(JSON.stringify({exp})).toString('base64url')}.synthetic`});
function adapter(fetchImpl:typeof fetch,enabled=true,now=()=>1000){return createSupabaseMediaUploadStorage({url:'https://fixture.supabase.co',bucket:'private-media',serviceRoleKey:'synthetic-secret',enabled,fetchImpl,now});}
describe('bounded actual byte inspection',()=>{
 it('counts actual stream bytes and retains only prefix/suffix',async()=>{const a=await inspectMediaResponse(body(),5);expect(a.bytes).toBe(5);expect([...a.prefix]).toEqual([255,216,255,255,217]);expect(a.suffix).toEqual(a.prefix);});
 it('rejects forged length, truncation, compression, ranges and stream overflow',async()=>{
 for(const r of [new Response('abc',{headers:{'content-length':'5'}}),new Response('abcdef',{headers:{'content-length':'5'}}),new Response('abcde',{headers:{'content-length':'6'}}),new Response('abcde',{headers:{'content-length':'5','content-encoding':'gzip'}}),new Response('abcde',{status:206,headers:{'content-length':'5'}})])await expect(inspectMediaResponse(r,5)).rejects.toThrow();
 });
 it('cancels a body immediately when size exceeds expectation',async()=>{const cancel=vi.fn();const r=new Response(new ReadableStream({pull(c){c.enqueue(new Uint8Array(6));},cancel}),{headers:{'content-length':'5'}});await expect(inspectMediaResponse(r,5)).rejects.toThrow();expect(cancel).toHaveBeenCalledOnce();});
});
describe('default-off private storage adapter',()=>{
 it('does no network calls while disabled',async()=>{const f=vi.fn();await expect(adapter(f,false).issue(asset)).rejects.toThrow('unavailable');expect(f).not.toHaveBeenCalled();});
 it('checks private bucket before no-upsert exact-path issuance',async()=>{const f=vi.fn().mockResolvedValueOnce(bucket()).mockResolvedValueOnce(signed());const result=await adapter(f).issue(asset);expect(result.url).toContain(asset.objectPath);expect(f.mock.calls[1][1].headers['x-upsert']).toBe('false');expect(f.mock.calls[1][1].redirect).toBe('error');expect(f.mock.calls[1][1].signal).toBeInstanceOf(AbortSignal);});
 it('never issues into public/unbounded/mime-permissive buckets',async()=>{for(const change of [{public:true},{file_size_limit:null},{file_size_limit:999999999},{allowed_mime_types:['*/*']}]){const f=vi.fn().mockResolvedValue(Response.json({...await bucket().json(),...change}));await expect(adapter(f).issue(asset)).rejects.toThrow();expect(f).toHaveBeenCalledOnce();}});
 it('rejects foreign URL/path, non-token query and overlong expiry',async()=>{for(const r of [Response.json({url:'/object/upload/sign/private-media/assets/other.jpg?token=x'}),Response.json({url:`/object/upload/sign/private-media/${asset.objectPath}?token=x&other=y`}),signed(9000),signed(0)]){const f=vi.fn().mockResolvedValueOnce(bucket()).mockResolvedValueOnce(r);await expect(adapter(f).issue(asset)).rejects.toThrow('unavailable');}});
 it('fails closed on clock loss after issuance and hides provider errors',async()=>{let count=0;const f=vi.fn().mockResolvedValueOnce(bucket()).mockResolvedValueOnce(signed());await expect(adapter(f,true,()=>++count===1?1000:NaN).issue(asset)).rejects.toThrow('Media upload authorization unavailable');const bad=vi.fn().mockRejectedValue(Error('synthetic-secret'));await expect(adapter(bad).issue(asset)).rejects.toThrow('Media upload authorization unavailable');});
 it('requires immutable binding and verifying state before fetching bytes',async()=>{const f=vi.fn().mockImplementation(async()=>body());await expect(adapter(f).inspect(asset)).rejects.toThrow();expect(f).not.toHaveBeenCalled();const actual=await adapter(f).inspect({...asset,status:'verifying'});expect(actual.bytes).toBe(5);expect(f.mock.calls[0][0]).toBe(`https://fixture.supabase.co/storage/v1/object/authenticated/private-media/${asset.objectPath}`);await expect(adapter(f).inspect({...asset,status:'verifying',objectPath:'../other'})).rejects.toThrow();expect(f).toHaveBeenCalledOnce();});
});
it('does not issue after bucket inspection consumes the issuance window',async()=>{
 let time=1000;const f=vi.fn().mockImplementation(async()=>{time=60_000;return bucket();});
 await expect(adapter(f,true,()=>time).issue(asset)).rejects.toThrow('unavailable');expect(f).toHaveBeenCalledOnce();
});
it('refuses token expiry beyond the reserved horizon even after successful issuance',async()=>{
 const f=vi.fn().mockResolvedValueOnce(bucket()).mockResolvedValueOnce(signed(7261));
 await expect(adapter(f).issue(asset)).rejects.toThrow('unavailable');expect(f).toHaveBeenCalledTimes(2);
});
it.each([NaN,8_000_000])('rejects loss of clock or expired token after the signing POST resolves: %s',async(value)=>{
 let time=1000,resolve!:(r:Response)=>void,started!:()=>void;
 const ready=new Promise<void>(r=>started=r);
 const f=vi.fn().mockResolvedValueOnce(bucket()).mockImplementationOnce(()=>{started();return new Promise<Response>(r=>resolve=r);});
 const result=adapter(f,true,()=>time).issue(asset);await ready;time=value;resolve(signed());
 await expect(result).rejects.toThrow('Media upload authorization unavailable');expect(f).toHaveBeenCalledTimes(2);
});
it('keeps exact prefix/suffix across multiple streamed chunks',async()=>{
 const bytes=Uint8Array.from({length:160},(_,i)=>i);
 const response=new Response(new ReadableStream({start(c){c.enqueue(bytes.slice(0,20));c.enqueue(bytes.slice(20,90));c.enqueue(bytes.slice(90));c.close();}}),{headers:{'content-length':'160','content-type':'video/mp4'}});
 const actual=await inspectMediaResponse(response,160);expect(actual.prefix).toEqual(bytes.slice(0,64));expect(actual.suffix).toEqual(bytes.slice(-64));expect(actual.bytes).toBe(160);
});
it('cancels partial response stream and never fetches while inspection is disabled',async()=>{
 const cancel=vi.fn();const response=new Response(new ReadableStream({cancel}),{status:206});await expect(inspectMediaResponse(response,5)).rejects.toThrow();expect(cancel).toHaveBeenCalledOnce();
 const f=vi.fn();await expect(adapter(f,false).inspect({...asset,status:'verifying'})).rejects.toThrow();expect(f).not.toHaveBeenCalled();
});
