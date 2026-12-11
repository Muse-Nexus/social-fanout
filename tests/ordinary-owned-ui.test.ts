import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import {webcrypto} from 'node:crypto';
import {expect,it,vi} from 'vitest';
const source=readFileSync('public/ordinary-owned-media-ui.js','utf8');
const body={provider:'meta',platform:'facebook',accountId:'11111111-1111-4111-8111-111111111111',connectionId:'11111111-1111-4111-8111-111111111111',pageId:'123',text:'hello',mediaAssetIds:['22222222-2222-4222-8222-222222222222'],mediaUrls:[]};
function fixture(){const map=new Map();const storage={getItem:(key:string)=>map.get(key)??null,setItem:(key:string,v:string)=>map.set(key,v)};const context:any={crypto:webcrypto,TextEncoder,localStorage:storage};runInNewContext(source,context);return {ui:context.SFOwnedMedia,map,storage};}
it('keeps a stable owned identity, persists no credentials/content, and checks only status after uncertainty and reload',async()=>{const f=fixture();const request=vi.fn().mockRejectedValue(Error('https://secret.example/token'));const args={scope:'SECRET API KEY',body,request};const first=await f.ui.send(args);expect(first.requestKey).toMatch(/^owned-v1:[0-9a-f]{64}$/);expect(request.mock.calls.map(c=>c[0])).toEqual(['/v1/publish','/v1/owned-media/command-status']);const again=fixture();await again.ui.send({...args,storage:f.storage});expect(request.mock.calls.slice(2).map(c=>c[0])).toEqual(['/v1/owned-media/command-status']);expect(JSON.stringify([...f.map])).not.toMatch(/SECRET|hello|secret.example|22222222/);expect(first.message).not.toContain('secret.example');});
it('rejects changed-body reuse and all unsupported shapes before sending',async()=>{const {ui}=fixture();const request=vi.fn().mockResolvedValue({ok:true,json:async()=>({status:'published',outcome:'published'})});await ui.send({scope:'a',body,request});await expect(ui.send({scope:'a',body:{...body,text:'changed'},request})).rejects.toThrow(/earlier/);for(const change of [{targets:[]},{firstComment:{}},{scheduledAt:'2030-01-01'},{mediaAssetIds:[...body.mediaAssetIds,...body.mediaAssetIds]},{platform:'instagram'}])expect(()=>ui.canonical({...body,...change})).toThrow();expect(request).toHaveBeenCalledOnce();});
it('does not treat video accepted or unknown as published, and fails closed without persistence',async()=>{const {ui}=fixture();expect(ui.message({status:'queued',outcome:'accepted'})).toContain('Publication is not confirmed');expect(ui.message({outcome:'unknown'})).toContain('unconfirmed');const request=vi.fn();await expect(ui.send({scope:'a',body,request,storage:{getItem(){throw Error();}}})).rejects.toThrow(/retain/);expect(request).not.toHaveBeenCalled();});
it('dashboard ordinary lane is separate, validates target and uses owned controller only after config',()=>{const html=readFileSync('src/dashboard/ui.html','utf8');expect(html).toContain('/v1/owned-media/config');expect(html).toContain('window.SocialFanoutOwnedUpload');expect(html).toContain('quickOrdinaryOwnedTarget()');expect(html).toContain('targets.length!==1||hasFirstComments||schedule.scheduledAt');expect(html).toContain('refreshOrdinaryOwnedReceipt()');});

it.each([null,{outcome:'unknown',status:'action_required'},{outcome:'pending',status:'queued'}])('renders unconfirmed owned outcome %j as neutral information, not failure',async(value)=>{
 const html=readFileSync('src/dashboard/ui.html','utf8'),{ui}=fixture();
 const send=vi.fn(async()=>({value,message:ui.message(value)})),node={textContent:'',className:''},refresh=vi.fn(),fetch=vi.fn();
 const context:any={activeKey:'scope',selectedKeyRevision:1,API:'',window:{SFOwnedMedia:{canonical:ui.canonical,send}},document:{getElementById:()=>node},dashboardFetch:fetch,refreshOrdinaryOwnedReceipt:refresh,renderQuickOwnedReceipt:vi.fn(),loadStats:vi.fn(),loadPosts:vi.fn()};
 const display=html.slice(html.indexOf('      function showQuickPublishResult('),html.indexOf('      function clearPublishingReviewReceiptActions('));
 const execute=html.slice(html.indexOf('      async function runOrdinaryOwnedQuickPublish('),html.indexOf('      function renderQuickUploadAttachments('));
 runInNewContext(display+'\n'+execute,context);await context.runOrdinaryOwnedQuickPublish(body,'scope',1,{});
 expect(node.className).toBe('publish-result show info');expect(node.textContent).toContain('unconfirmed');expect(node.textContent).toContain('Nothing was resent');expect(node.textContent).not.toMatch(/failed|failure/i);expect(send).toHaveBeenCalledOnce();expect(refresh).toHaveBeenCalledOnce();expect(fetch).not.toHaveBeenCalled();
});

it('clears the sent file from the composer once the command returns, so it is never attached to the next post',async()=>{
 const html=readFileSync('src/dashboard/ui.html','utf8'),{ui}=fixture();
 const send=vi.fn(async()=>({value:{aggregate:'published'},message:'ok'})),revoked:string[]=[],render=vi.fn();
 const context:any={activeKey:'scope',selectedKeyRevision:1,API:'',quickUploadAttachments:[{id:'a',preview:'blob:a'}],renderQuickUploadAttachments:render,URL:{revokeObjectURL:(v:string)=>revoked.push(v)},window:{SFOwnedMedia:{canonical:ui.canonical,send}},document:{getElementById:()=>({textContent:'',className:''})},dashboardFetch:vi.fn(),refreshOrdinaryOwnedReceipt:vi.fn(),renderQuickOwnedReceipt:vi.fn(),loadStats:vi.fn(),loadPosts:vi.fn(),showQuickPublishResult:vi.fn()};
 const execute=html.slice(html.indexOf('      async function runOrdinaryOwnedQuickPublish('),html.indexOf('      function renderQuickUploadAttachments('));
 runInNewContext(execute,context);await context.runOrdinaryOwnedQuickPublish(body,'scope',1,{});
 expect(context.quickUploadAttachments).toEqual([]);expect(revoked).toEqual(['blob:a']);expect(render).toHaveBeenCalledOnce();
 // A key switch during send leaves the composer untouched.
 context.quickUploadAttachments=[{id:'b',preview:'blob:b'}];context.activeKey='other';await context.runOrdinaryOwnedQuickPublish(body,'scope',1,{});
 expect(context.quickUploadAttachments).toHaveLength(1);
});
