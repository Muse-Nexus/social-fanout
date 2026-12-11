import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import {File} from 'node:buffer';
import {describe,it,expect,vi} from 'vitest';
const id='00000000-0000-4000-8000-000000000001';
const target={connectionId:'11111111-1111-4111-8111-111111111111',pageId:'123'};
const file=()=>new File([new Uint8Array([255,216,255,255,217])],'private-name.jpg',{type:'image/jpeg'});
const response=(value:unknown)=>Response.json(value);
const created=()=>response({ok:true,asset:{id,status:'reserved',mime:'image/jpeg',bytes:5},upload:{url:`https://storage.example/storage/v1/object/upload/sign/private-media/assets/${id}.jpg?token=synthetic`,authorizationExpiresAt:999999}});
const finalized=()=>response({ok:true,asset:{id,status:'verified',mime:'image/jpeg',bytes:5}});
function deferred<T>(){let resolve!:(value:T)=>void;const promise=new Promise<T>(r=>resolve=r);return {promise,resolve};}
function fixture(enabled=true,protocol?:string){
 const states:any[]=[],requests:any[]=[],xhrs:any[]=[];
 const urls={createObjectURL:vi.fn(()=> 'blob:synthetic'),revokeObjectURL:vi.fn()};
 const request=vi.fn(async(path:string,init:any)=>{requests.push({path,init});return init.method==='DELETE'?response({ok:true}):path.endsWith('/finalize')?finalized():created();});
 const context:any={URL,File,Date,Object,Number,Math,Error,Promise};
 runInNewContext(readFileSync('public/ordinary-owned-upload-controller.js','utf8'),context);
 const xhrFactory=()=>{const x:any={upload:{},status:200,open:vi.fn(),setRequestHeader:vi.fn(),send:vi.fn(),abort:vi.fn(()=>x.onabort?.())};xhrs.push(x);return x;};
 const controller=context.SocialFanoutOwnedUpload.create({enabled,protocol,storageOrigin:'https://storage.example',bucket:'private-media',now:()=>1000,urls,xhrFactory,onState:(v:any)=>states.push(v)});
 controller.setSession({request});return {controller,request,requests,xhrs,states,urls};
}
const flush=()=>new Promise(r=>setTimeout(r,0));
describe('ordinary owned direct file upload controller',()=>{
 it('uploads a real file with progress, verifies, and returns only owned asset ID',async()=>{
  const f=fixture(),pending=f.controller.start(file(),target);await flush();const x=f.xhrs[0];expect(x.open).toHaveBeenCalledWith('PUT',expect.stringContaining(id),true);expect(x.withCredentials).toBe(false);expect(x.setRequestHeader.mock.calls.flat().join(' ')).not.toContain('Authorization');
  x.upload.onprogress({lengthComputable:true,loaded:2,total:5});expect(f.states.at(-1).progress).toBe(40);x.onload();
  expect(await pending).toEqual({id,mime:'image/jpeg',bytes:5});expect(f.requests[0].init.body).toBe(JSON.stringify({...target,mime:'image/jpeg',bytes:5}));expect(f.states.at(-1).phase).toBe('ready');expect(JSON.stringify(f.states)).not.toMatch(/private-name|token|synthetic-secret/);
  f.controller.dispose();expect(f.urls.revokeObjectURL).toHaveBeenCalledWith('blob:synthetic');
 });
 it('disabled or invalid-file calls never request capabilities or previews',async()=>{
  const f=fixture(false);await expect(f.controller.start(file(),target)).rejects.toThrow();expect(f.request).not.toHaveBeenCalled();expect(f.urls.createObjectURL).not.toHaveBeenCalled();
  const g=fixture();await expect(g.controller.start(new File(['x'],'bad.svg',{type:'image/svg+xml'}),target)).rejects.toThrow();await expect(g.controller.start({type:'image/jpeg',size:5},target)).rejects.toThrow();expect(g.request).not.toHaveBeenCalled();
 });
 it('prevents parallel uploads and cancels XHR without finalizing',async()=>{
  const f=fixture(),pending=f.controller.start(file(),target);await flush();await expect(f.controller.start(file(),target)).rejects.toThrow('already');f.controller.cancel();expect(await pending).toBeNull();expect(f.xhrs[0].abort).toHaveBeenCalledOnce();expect(f.requests.some(v=>v.path.endsWith('/finalize'))).toBe(false);expect(f.requests.at(-1).init.method).toBe('DELETE');
 });
 it('cancels a late reservation with original owner, never the newly selected owner',async()=>{
  const f=fixture(),waiting=deferred<Response>();f.request.mockImplementationOnce(()=>waiting.promise);const pending=f.controller.start(file(),target);
  const next=vi.fn();f.controller.setSession({request:next});waiting.resolve(created());expect(await pending).toBeNull();expect(next).not.toHaveBeenCalled();expect(f.request).toHaveBeenLastCalledWith(`/v1/owned-media/${id}`,{method:'DELETE'});expect(f.xhrs).toHaveLength(0);
 });
 it('suppresses stale finalization after account switch',async()=>{
  const f=fixture(),waiting=deferred<Response>();f.request.mockImplementationOnce(async()=>created()).mockImplementationOnce(()=>waiting.promise);
  const pending=f.controller.start(file(),target);await flush();f.xhrs[0].onload();await flush();const next=vi.fn();f.controller.setSession({request:next});waiting.resolve(finalized());expect(await pending).toBeNull();expect(next).not.toHaveBeenCalled();expect(f.states.some(v=>v.phase==='ready')).toBe(false);
 });
 it('tombstones upload/network errors without automatic retry or leaking detail',async()=>{
  const f=fixture(),pending=f.controller.start(file(),target);await flush();f.xhrs[0].onerror();expect(await pending).toBeNull();expect(f.states.at(-1).phase).toBe('error');expect(f.xhrs).toHaveLength(1);expect(f.request).toHaveBeenCalledTimes(2);expect(f.urls.revokeObjectURL).toHaveBeenCalledOnce();
 });
 it('rejects wrong finalize identity and wrong storage origin',async()=>{
  const f=fixture();f.request.mockImplementationOnce(async()=>created()).mockImplementationOnce(async()=>response({ok:true,asset:{id:'wrong',status:'verified'}}));const pending=f.controller.start(file(),target);await flush();f.xhrs[0].onload();expect(await pending).toBeNull();expect(f.states.at(-1).phase).toBe('error');
  const g=fixture();g.request.mockImplementationOnce(async()=>response({ok:true,asset:{id,status:'reserved',mime:'image/jpeg',bytes:5},upload:{url:`https://evil.example/assets/${id}.jpg`},authorizationExpiresAt:999999}));expect(await g.controller.start(file(),target)).toBeNull();expect(g.xhrs).toHaveLength(0);expect(g.request).toHaveBeenLastCalledWith(`/v1/owned-media/${id}`,{method:'DELETE'});
 });
});

it('v2 uploads once without any destination ownership and retains exact byte verification',async()=>{const f=fixture(true,'ordinary-owned-v2');const pending=f.controller.start(file());await flush();expect(JSON.parse(f.requests[0].init.body)).toEqual({mime:'image/jpeg',bytes:5});f.xhrs[0].onload();expect(await pending).toEqual({id,mime:'image/jpeg',bytes:5});expect(f.xhrs).toHaveLength(1);});
