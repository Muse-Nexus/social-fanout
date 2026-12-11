import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import {expect,it} from 'vitest';
const html=readFileSync('src/dashboard/ui.html','utf8');
const between=(a:string,b:string)=>html.slice(html.indexOf(a),html.indexOf(b));
const button=between('      function updateQuickPublishButton()','      function updateQuickPublishTarget()');
const helpers=between('      // A schedule time in the viewer','      function quickPublishReceipt(');
function setup(timing:string,scheduledAt:string|null){
  const submit={textContent:'',disabled:false};
  const result:any={textContent:'',className:'',children:[] as any[],append(el:any){this.children.push(el);}};
  const nodes:Record<string,unknown>={'quick-publish-submit':submit,'quick-publish-page':{disabled:false},'quick-publish-pinterest-board':{disabled:false,value:''},'quick-publish-timing':{value:timing},'quick-publish-result':result};
  const toasts:string[]=[];
  const ctx:any={document:{getElementById:(id:string)=>nodes[id],createElement:()=>({style:{}})},quickPublishBatchBusy:false,quickPublishDestinations:[{selected:true}],
    selectedQuickPublishConnection:()=>({}),quickPublishPlatform:()=> 'reddit',selectedQuickPublishPlatform:()=> 'reddit',
    quickPublishScheduleValue:()=>({ok:true,scheduledAt}),providerLabel:(p:string)=>p,toast:(s:string)=>toasts.push(s),
    showQuickPublishResult(message:string,type:string){result.textContent=message;result.className='publish-result show '+type;result.children=[];}};
  runInNewContext(helpers+button,ctx);
  return {ctx,submit,result,toasts};
}
it('the basket button says Publish now or Schedule for the chosen time, never Review',()=>{
  const now=setup('now',null);now.ctx.updateQuickPublishButton();expect(now.submit.textContent).toBe('Publish now');
  const later=setup('schedule','2030-01-02T03:04:00.000Z');later.ctx.updateQuickPublishButton();
  expect(later.submit.textContent).toMatch(/^Schedule for \S/);expect(later.submit.textContent).not.toContain('Review');
  const busy=setup('schedule','2030-01-02T03:04:00.000Z');busy.ctx.quickPublishBatchBusy=true;busy.ctx.updateQuickPublishButton();
  expect(busy.submit).toEqual({textContent:'Scheduling…',disabled:true});
});
it('a scheduled basket shows a Scheduled for confirmation with a View in Posts button',()=>{
  const f=setup('schedule','2030-01-02T03:04:00.000Z');
  f.ctx.reportQuickPublishSchedule(2,[{jobId:'job_1',scheduledAt:'2030-01-02T03:04:00.000Z'}],null,'2030-01-02T03:04:00.000Z');
  expect(f.result.textContent).toMatch(/^Scheduled for .+\. 1 of 2 destinations scheduled; see the notes above for the other 1\.$/);
  expect(f.result.className).toBe('publish-result show ok');
  expect(f.result.children.map((c:any)=>c.textContent)).toEqual(['View in Posts']);
  expect(f.toasts[0]).toMatch(/^Scheduled for /);
});
it('a repeat of an already scheduled post says so without claiming a new send',()=>{
  const f=setup('schedule','2030-01-02T03:04:00.000Z');
  f.ctx.reportQuickPublishSchedule(1,[],{already:'scheduled',jobId:'job_1',scheduledAt:'2030-01-02T03:04:00.000Z'},null);
  expect(f.result.textContent).toMatch(/^Already scheduled for .+\. Nothing was sent again\.$/);
  expect(f.toasts).toEqual([]);
});
