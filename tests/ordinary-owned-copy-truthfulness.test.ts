import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import {expect,it,vi} from 'vitest';
const html=readFileSync('src/dashboard/ui.html','utf8');
const pair={publishingConnectionId:'10000000-0000-4000-8000-000000000001',pageId:'123',commentsConnectionId:'20000000-0000-4000-8000-000000000002',label:'Synthetic Page',ownedImage:true};
const body={platform:'facebook',connectionId:pair.publishingConnectionId,pageId:'123',mediaAssetIds:['30000000-0000-4000-8000-000000000003']};
function fixture(enabled=true){
 const nodes=new Map<string,any>(),created:any[]=[];
 const make=(tag:string)=>({tag,style:{},hidden:false,children:[] as any[],textContent:'',append(...v:any[]){this.children.push(...v);},replaceChildren(){this.children=[];}});
 const node=(id:string)=>{if(!nodes.has(id))nodes.set(id,make(id));return nodes.get(id);};
 const option={enabled,text:'Keep my typed comment',commentsConnectionId:pair.commentsConnectionId},options=new Map([[JSON.stringify([body.connectionId,body.pageId]),option]]);
 const validate=vi.fn((_body:any,o:any)=>o?.enabled?{text:o.text,commentsConnectionId:o.commentsConnectionId}:null),description=vi.fn(()=> 'Legacy eligible uploaded-image comments');
 const ctx:any={quickUploadConfig:{protocol:'ordinary-owned-v1'},quickUploadAttachments:[{id:body.mediaAssetIds[0]}],quickFirstCommentCapability:{available:true,targets:[pair]},quickFirstCommentOptions:options,quickPublishBatchBusy:false,quickFirstCommentVisibleTargets:()=>[body],quickFirstCommentTargetId:(b:any)=>JSON.stringify([b.connectionId,b.pageId]),renderQuickFirstCommentCommand:vi.fn(),window:{SFFirstComment:{validate,description}},document:{getElementById:node,createElement:(tag:string)=>{const n=make(tag);created.push(n);return n;},createTextNode:(text:string)=>({textContent:text})}};
 const render=html.slice(html.indexOf('      function renderQuickFirstComment(){'),html.indexOf('      function renderQuickFirstCommentCommand(){'));
 const handler=html.slice(html.indexOf('      function quickFirstCommentFor('),html.indexOf('      async function rememberQuickFirstComment('));runInNewContext(render+handler,ctx);
 const last=(tag:string)=>created.filter(x=>x.tag===tag).at(-1);return {ctx,node,option,last,validate,description};
}
it('keeps a selected typed comment visible and blocks before validation until explicitly turned off',()=>{
 const f=fixture();f.ctx.renderQuickFirstComment();expect(f.node('quick-first-comment').hidden).toBe(false);expect(f.node('quick-first-comment-help').textContent).toContain('not supported with this uploaded file');expect(f.last('textarea').value).toBe('Keep my typed comment');expect(f.last('input').checked).toBe(true);expect(f.last('input').disabled).toBe(false);
 expect(()=>f.ctx.quickFirstCommentFor(body)).toThrow('Turn off the comment or remove the file');expect(f.validate).not.toHaveBeenCalled();expect(f.option.text).toBe('Keep my typed comment');
 const checkbox=f.last('input');checkbox.checked=false;checkbox.onchange();expect(f.option.enabled).toBe(false);expect(f.option.text).toBe('Keep my typed comment');expect(f.last('input').disabled).toBe(true);expect(f.ctx.quickFirstCommentFor(body)).toBeNull();
});
it('removing the file restores selectable comment controls without losing text; URL/text lane remains eligible',()=>{
 const f=fixture(false);f.ctx.renderQuickFirstComment();expect(f.last('input').disabled).toBe(true);f.ctx.quickUploadAttachments=[];f.ctx.renderQuickFirstComment();expect(f.last('input').disabled).toBe(false);expect(f.node('quick-first-comment-help').textContent).toContain('text posts or one HTTPS image URL');const checkbox=f.last('input');checkbox.checked=true;checkbox.onchange();expect(f.ctx.quickFirstCommentFor({...body,mediaAssetIds:[],mediaUrls:['https://example.invalid/image.png']})).toMatchObject({text:'Keep my typed comment'});
});
it('preserves legacy guarded uploaded-image capability and validation',()=>{const f=fixture();f.ctx.quickUploadConfig={protocol:'guarded'};f.ctx.renderQuickFirstComment();expect(f.description).toHaveBeenCalledOnce();expect(f.node('quick-first-comment-help').textContent).toBe('Legacy eligible uploaded-image comments');expect(f.ctx.quickFirstCommentFor(body)).toMatchObject({text:'Keep my typed comment'});expect(f.validate).toHaveBeenCalledOnce();});
it.each(['published','unknown'])('restored banner makes no delivery claim beside %s receipt',status=>{
 const title={textContent:''},copy={textContent:''},note={hidden:true,querySelector:()=>title},receipt={textContent:status};
 const ctx:any={startHandoff:{text:'saved'},document:{getElementById:(id:string)=>id==='quick-publish-handoff-note'?note:id==='quick-publish-handoff-copy'?copy:receipt}};
 runInNewContext(html.slice(html.indexOf('      function renderStartHandoff()'),html.indexOf('      function applyStartHandoff()')),ctx);ctx.renderStartHandoff();expect(title.textContent).toBe('Your draft was restored');expect(copy.textContent).toBe('Review your text and publishing options before continuing.');expect(copy.textContent).not.toMatch(/published|sent|failed|delivery/i);expect(receipt.textContent).toBe(status);
});
it('re-renders capability text when upload mode and attachments change',()=>{const load=html.slice(html.indexOf('      async function loadQuickUploadConfig()'),html.indexOf('      function quickMediaTargets()'));const attachments=html.slice(html.indexOf('      function renderQuickUploadAttachments()'),html.indexOf('      function cancelQuickPublishUpload()'));expect(load).toContain("if(typeof renderQuickFirstComment==='function')renderQuickFirstComment();");expect(attachments).toContain("if(typeof renderQuickFirstComment==='function')renderQuickFirstComment();");});
