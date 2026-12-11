import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import {describe,it,expect,vi} from 'vitest';
const source=readFileSync('public/ordinary-owned-preview.js','utf8');
const jpeg=new Uint8Array([255,216,255,192,0,11,8,0,1,0,1,1,1,17,0]);
const id='11111111-1111-4111-8111-111111111111';
class Element {
 dataset:any={};children:any[]=[];isConnected=true;textContent='';onclick:any;src='';onerror:any;
 constructor(public tagName='div'){}
 append(...nodes:any[]){this.children.push(...nodes);}
 replaceChildren(...nodes:any[]){this.children=nodes;}
 setAttribute(name:string,value:string){(this as any)[name]=value;}
 removeAttribute(name:string){if(name==='data-owned-preview')delete this.dataset.ownedPreview;else delete (this as any)[name];}
 pause=vi.fn();load=vi.fn();
}
function fixture(){
 const nodes:Element[]=[],observers:any[]=[];const doc={body:new Element(),createElement:(tag:string)=>new Element(tag),querySelectorAll:()=>nodes.filter(n=>n.dataset.ownedPreview)};
 const urls={createObjectURL:vi.fn((_blob:Blob)=> 'blob:private-memory'),revokeObjectURL:vi.fn()};
 const bitmaps:any[]=[];const createImageBitmap=vi.fn(async(_blob:Blob,_options:ImageBitmapOptions)=>{const bitmap={close:vi.fn()};bitmaps.push(bitmap);return bitmap;});
 const context:any={createImageBitmap,OffscreenCanvas:class{width=0;height=0;getContext(){return {drawImage:vi.fn()};}async convertToBlob(){return new Blob([new Uint8Array([1,2,3])],{type:'image/png'});}},Blob,AbortController,URL,Number,Object,Error,Map,Promise,setTimeout,clearTimeout,IntersectionObserver:class{cb:any;constructor(cb:any){this.cb=cb;observers.push(this);}observe=vi.fn();unobserve=vi.fn();disconnect=vi.fn();},MutationObserver:class{observe(){}disconnect(){}}};
 runInNewContext(source,context);const api=context.SFOwnedPreview;const manager=api.create({document:doc,urls});
 const node=(mime='image/jpeg',state='retained',bytes=mime==='video/mp4'?3:jpeg.length)=>{const n=new Element();n.dataset={ownedPreview:id,ownedMime:mime,ownedBytes:String(bytes),ownedState:state};nodes.push(n);return n;};
 return {api,manager,node,nodes,urls,observers,context,bitmaps,createImageBitmap};
}
const response=(mime='image/jpeg',bytes=mime==='image/jpeg'?jpeg:new Uint8Array([1,2,3]))=>new Response(bytes,{headers:{'content-type':mime,'content-length':String(bytes.length)}});
const flush=()=>new Promise(r=>setTimeout(r,0));
describe('retained owned preview bounds and owner isolation',()=>{
 it('validates metadata and accepts exact bytes only',async()=>{
  const f=fixture(),meta={assetId:id,mime:'image/jpeg',bytes:3,state:'retained'};
  expect(f.api.metadata(meta)).toEqual(meta);expect(f.api.metadata({...meta,assetId:'../foreign'})).toBeNull();expect(f.api.metadata({...meta,bytes:999999999})).toBeNull();
  expect((await f.api.readExact(response('image/jpeg',new Uint8Array([1,2,3])),meta,new AbortController().signal)).size).toBe(3);
  await expect(f.api.readExact(response('video/mp4'),meta,new AbortController().signal)).rejects.toThrow();
  await expect(f.api.readExact(new Response(new Uint8Array([1,2,3,4]),{headers:{'content-type':'image/jpeg','content-length':'3'}}),meta,new AbortController().signal)).rejects.toThrow();
  await expect(f.api.readExact(new Response(null,{status:410}),meta,new AbortController().signal)).rejects.toThrow('expired');
 });
 it('lazy loads images with owner-auth captured request, never storage URLs',async()=>{
  const f=fixture(),n=f.node(),request=vi.fn(async()=>response());f.manager.setSession({scope:'ownerA',request});expect(request).not.toHaveBeenCalled();
  f.observers[0].cb([{target:n,isIntersecting:true}]);await flush();
  expect(request).toHaveBeenCalledWith('/v1/owned-media/assets/'+id+'/content',expect.objectContaining({cache:'no-store',redirect:'error'}));expect(n.children[0].tagName).toBe('img');expect(n.children[0].src).toBe('blob:private-memory');
  n.isConnected=false;f.manager.scan();expect(f.urls.revokeObjectURL).toHaveBeenCalledOnce();f.manager.dispose();
 });
 it('requires explicit video load and closes the previous playable preview',async()=>{
  const f=fixture(),a=f.node('video/mp4'),b=f.node('video/mp4'),request=vi.fn(async()=>response('video/mp4'));f.manager.setSession({scope:'owner',request});
  f.observers[0].cb([{target:a,isIntersecting:true}]);expect(request).not.toHaveBeenCalled();
  a.children[1].onclick();await flush();const media=a.children[0];expect(media.tagName).toBe('video');expect(media.controls).toBe(true);
  const hint=a.children[1];expect(hint.className).toBe('post-review-video-hint');expect(hint.children.map((c:any)=>c.textContent)).toEqual(['▶ Video post','Press play to see your video']);expect(hint.hidden).toBeFalsy();media.onplaying();expect(hint.hidden).toBe(true);
  b.children[1].onclick();await flush();expect(media.pause).toHaveBeenCalled();expect(f.urls.revokeObjectURL).toHaveBeenCalledOnce();expect(b.children[0].tagName).toBe('video');f.manager.dispose();
 });
 it('aborts old owner and suppresses late bytes without a new-owner fetch',async()=>{
  const f=fixture(),n=f.node();let resolve!:(v:Response)=>void;const request=vi.fn((_path:string,_init:{signal:AbortSignal})=>new Promise<Response>(r=>{resolve=r;}));f.manager.setSession({scope:'old',request});n.children[1].onclick();
  const next=vi.fn();f.manager.setSession({scope:'new',request:next});expect(request.mock.calls[0]?.[1].signal.aborted).toBe(true);resolve(response());await flush();expect(f.urls.createObjectURL).not.toHaveBeenCalled();expect(next).not.toHaveBeenCalled();expect(n.dataset.ownedPreview).toBeUndefined();f.manager.dispose();
 });
 it('labels expired content rather than broken media, metadata expiry never fetches',async()=>{
  const f=fixture(),a=f.node('image/jpeg','expired'),b=f.node(),request=vi.fn(async()=>new Response(null,{status:410}));f.manager.setSession({scope:'owner',request});expect(a.children[0].textContent).toBe('Uploaded file expired');expect(request).not.toHaveBeenCalled();b.children[1].onclick();await flush();expect(b.children[0].textContent).toBe('Uploaded file expired');expect(f.urls.createObjectURL).not.toHaveBeenCalled();f.manager.dispose();
 });
 it('bounds concurrent requests to two and cancels removed cards',async()=>{
  const f=fixture(),nodes=[f.node(),f.node(),f.node()];const request=vi.fn((_path:string,_init:{signal:AbortSignal})=>new Promise<Response>(()=>{}));f.manager.setSession({scope:'owner',request});for(const n of nodes)n.children[1].onclick();expect(request).toHaveBeenCalledTimes(2);nodes[0].isConnected=false;f.manager.scan();expect(request.mock.calls[0]?.[1].signal.aborted).toBe(true);f.manager.dispose();
 });
});

describe('actual Posts preview renderer integration',()=>{
 it('prefers owner metadata, preserves URL alternative, and captures owner headers only for proxy',()=>{
  const ui=readFileSync('src/dashboard/ui.html','utf8');const start=ui.indexOf('      let ownedPostPreviewController=null;'),end=ui.indexOf('      function revealPostVideoFrame(',start);
  expect(start).toBeGreaterThan(0);const session=vi.fn(),fetch=vi.fn();const f=fixture();
  const context:any={window:{SFOwnedPreview:{metadata:f.api.metadata,create:()=>({setSession:session})}},activeKey:'id:owner',selectedKeyRevision:2,keyAuthHeaders:()=>({'x-api-key':'id:owner'}),dashboardFetch:fetch,API:'https://local.invalid',esc:(value:any)=>String(value),URL};
  runInNewContext(ui.slice(start,end),context);
  const html=context.renderPostPreview({ownedMedia:[{assetId:id,mime:'image/jpeg',bytes:3,state:'retained'}],mediaUrls:['https://not-used.invalid/image.png']});
  expect(html).toContain('data-owned-preview="'+id+'"');expect(html).not.toContain('not-used');expect(html).not.toContain('blob:');
  session.mock.calls[0][0].request('/v1/owned-media/assets/'+id+'/content',{cache:'no-store'});expect(fetch).toHaveBeenCalledWith('https://local.invalid/v1/owned-media/assets/'+id+'/content',{cache:'no-store',headers:{'x-api-key':'id:owner'}});
  expect(context.renderPostPreview({mediaUrls:['https://existing.invalid/image.png']})).toContain('src="https://existing.invalid/image.png"');
  expect(ui).toContain('ownedPostPreviewController?.setSession(null)');expect(ui).toContain('/ordinary-owned-preview.js?v=20261103');
 });
});

it('reads large image dimensions without a product ceiling and releases offscreen residents',async()=>{
 const f=fixture(),huge=jpeg.slice();huge[7]=0x27;huge[8]=0x10;huge[9]=0x27;huge[10]=0x10;
 expect(await f.api.imageDimensions(new Blob([huge]),'image/jpeg')).toEqual({width:10000,height:10000});
 expect(await f.api.imageDimensions(new Blob([jpeg]),'image/jpeg')).toEqual({width:1,height:1});
 const nodes=[f.node(),f.node(),f.node(),f.node()],request=vi.fn(async()=>response());f.manager.setSession({scope:'owner',request});
 for(const n of nodes){n.children[1].onclick();await flush();}
 expect(nodes.filter(n=>n.children[0].tagName==='img')).toHaveLength(3);expect(f.urls.revokeObjectURL).toHaveBeenCalledOnce();
 f.observers[0].cb([{target:nodes[3],isIntersecting:false}]);expect(f.urls.revokeObjectURL).toHaveBeenCalledTimes(2);f.manager.dispose();
});

it('dimension gates fail closed for malformed, truncated and spoofed PNG/JPEG headers',async()=>{const f=fixture();for(const [bytes,mime] of [[jpeg.slice(0,10),'image/jpeg'],[new Uint8Array([255,216,255,192,0,1]),'image/jpeg'],[new Uint8Array(33),'image/png'],[new Uint8Array([137,80,78,71,13,10,26,10,0,0,0,13,73,72,68,82,0,0,0,1,0,0,0,1]),'image/png']] as const)await expect(f.api.imageDimensions(new Blob([bytes]),mime)).rejects.toThrow('unavailable');const bad=jpeg.slice();bad[11]=4;await expect(f.api.imageDimensions(new Blob([bad]),'image/jpeg')).rejects.toThrow();});
it('accepts the exact Chrome PNG fixture with intact IHDR CRC',async()=>{const f=fixture(),png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=','base64');expect(await f.api.imageDimensions(new Blob([png]),'image/png')).toEqual({width:1,height:1});const corrupt=png.slice();corrupt[19]^=1;await expect(f.api.imageDimensions(new Blob([corrupt]),'image/png')).rejects.toThrow();});

it('resizes actual 12MP input in a single decode slot, closes bitmaps and retains only thumbnail blobs',async()=>{const f=fixture(),large=jpeg.slice();large[7]=0x0b;large[8]=0xb8;large[9]=0x0f;large[10]=0xa0;const nodes=[f.node(),f.node()];let resolve!:(v:any)=>void;const first={close:vi.fn()},second={close:vi.fn()};f.createImageBitmap.mockImplementationOnce(()=>new Promise(r=>{resolve=r;})).mockResolvedValueOnce(second);f.manager.setSession({scope:'owner',request:async()=>response('image/jpeg',large)});nodes.forEach(n=>n.children[1].onclick());await flush();expect(f.createImageBitmap).toHaveBeenCalledTimes(1);expect(f.createImageBitmap.mock.calls[0]?.[1]).toMatchObject({resizeWidth:1024,resizeHeight:768});resolve(first);await flush();await flush();expect(f.createImageBitmap).toHaveBeenCalledTimes(2);expect(first.close).toHaveBeenCalledOnce();expect(second.close).toHaveBeenCalledOnce();expect(f.urls.createObjectURL.mock.calls[0]?.[0].size).toBe(3);f.manager.dispose();});
it('without resize API offers explicit single full-image fallback, never auto-decodes an entire feed',async()=>{const f=fixture();delete f.context.createImageBitmap;const a=f.node(),b=f.node(),request=vi.fn(async()=>response());f.manager.setSession({scope:'owner',request});f.observers[0].cb([{target:a,isIntersecting:true},{target:b,isIntersecting:true}]);expect(request).not.toHaveBeenCalled();expect(a.children[1].textContent).toContain('Load full image');a.children[1].onclick();await flush();expect(a.children[0].tagName).toBe('img');b.children[1].onclick();await flush();expect(f.urls.revokeObjectURL).toHaveBeenCalledOnce();expect(a.children[0].tagName).not.toBe('img');f.manager.dispose();});
it('closes a bitmap completing after owner switch without creating any retained preview URL',async()=>{const f=fixture(),n=f.node();let resolve!:(v:any)=>void;f.createImageBitmap.mockImplementationOnce(()=>new Promise(r=>{resolve=r;}));f.manager.setSession({scope:'old',request:async()=>response()});n.children[1].onclick();await flush();const bitmap={close:vi.fn()};f.manager.setSession({scope:'new',request:vi.fn()});resolve(bitmap);await flush();expect(bitmap.close).toHaveBeenCalledOnce();expect(f.urls.createObjectURL).not.toHaveBeenCalled();f.manager.dispose();});

it('ends a stalled preview at its deadline and ignores a late successful response',async()=>{
 const f=fixture(),n=f.node('video/mp4');let expire:()=>void=()=>{throw Error('missing deadline');};
 f.context.setTimeout=(callback:()=>void)=>{expire=callback;return 1;};f.context.clearTimeout=()=>{};
 let settle!:(value:Response)=>void;let signal:AbortSignal|undefined;
 const request=vi.fn((_path:string,init:{signal:AbortSignal})=>{signal=init.signal;return new Promise<Response>(resolve=>{settle=resolve;});});
 f.manager.setSession({scope:'owner',request});n.children[1].onclick();
 expect(n.children[0].textContent).toBe('Loading uploaded file…');expire();
 expect(signal?.aborted).toBe(true);expect(n.children[0].textContent).toBe('Uploaded file preview unavailable');
 settle(response('video/mp4'));await flush();
 expect(n.children[0].textContent).toBe('Uploaded file preview unavailable');expect(f.urls.createObjectURL).not.toHaveBeenCalled();f.manager.dispose();
});
