import {it,expect,vi} from 'vitest';
import {createSupabaseRuntimeStore} from '../src/lib/supabase-runtime-store.js';

it('actual Supabase HTTP projection retains job attribution but excludes job-only columns from the secondary table',async()=>{
 // Mirrors the existing published_posts columns, not the richer publish_jobs row.
 const columns=new Set(['id','job_id','account_id','platform','text','media_urls','scheduled_at','status','provider','provider_post_id','error_message','created_at','updated_at']);
 const secondary:any[]=[];let job:any;let rejected=0;
 const fetchImpl=vi.fn<typeof fetch>(async(input,init)=>{
  const url=new URL(String(input));expect(url.origin).toBe('https://fixture.supabase.co');
  const body=init?.body?JSON.parse(String(init.body)):undefined;
  if(url.pathname==='/rest/v1/publish_jobs'){
   if(init?.method==='POST'){job=structuredClone(body[0]);return Response.json([job],{status:201});}
   if(init?.method==='PATCH'){Object.assign(job,body);return Response.json([job]);}
   if(init?.method==='GET')return Response.json([job]);
  }
  if(url.pathname==='/rest/v1/published_posts'&&init?.method==='POST'){
   if(!Array.isArray(body)||body.some(row=>Object.keys(row).some(key=>!columns.has(key)))){rejected++;return Response.json({code:'PGRST204',message:'Unknown secondary column'},{status:400});}
   secondary.push(...structuredClone(body));return Response.json(body,{status:201});
  }
  throw Error('Unexpected synthetic store request');
 });
 // Demonstrate that the fixture rejects the exact forbidden-column shape.
 expect((await fetchImpl('https://fixture.supabase.co/rest/v1/published_posts',{method:'POST',body:JSON.stringify([{job_id:'fixture',publish_use_receipt:'fixture-use'}])})).status).toBe(400);
 const store=createSupabaseRuntimeStore({url:'https://fixture.supabase.co',serviceRoleKey:'synthetic-only',fetchImpl});
 const pending=await store.createPendingPublish({platform:'facebook',provider:'meta',accountId:'fixture-page',text:'Synthetic image',mediaUrls:['https://fixture.invalid/image.jpg'],scheduledAt:null},{apiKeyId:'fixture-owner',publishUseReceipt:'fixture-use'});
 const completed=await store.markPublishSucceeded(pending.id,{ok:true,provider:'meta',providerPostId:'123_456',status:'published'},'facebook');
 expect(completed.publishUseReceipt).toBe('fixture-use');
 expect(await store.getJob!(pending.id)).toMatchObject({apiKeyId:'fixture-owner',publishUseReceipt:'fixture-use',status:'published',providerPostId:'123_456'});
 expect(job.publish_use_receipt).toBe('fixture-use');expect(secondary).toHaveLength(1);
 expect(secondary[0]).toMatchObject({job_id:pending.id,status:'published',provider_post_id:'123_456'});
 for(const key of ['publish_use_receipt','api_key_id','original_request','retry_count','last_retried_at','strict_publish','strict_usage_state'])expect(secondary[0]).not.toHaveProperty(key);
 expect(rejected).toBe(1); // Only the deliberate negative control; actual store succeeded.
});
