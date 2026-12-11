import {createInstagramOwnedVideoSender} from './instagram-owned-video.js';
import {createInstagramProvider} from './instagram.js';
import {createLinkedInProvider} from './linkedin.js';
import {createThreadsProvider} from './threads.js';
import {createBlueskyProvider} from './bluesky.js';
import {createOrdinaryOwnedFacebookSender} from './ordinary-owned-facebook.js';
import type {PublishRequest} from '../adapters/types.js';
import {ownedBudget,type OwnedSend,type OwnedReceipt} from '../lib/ordinary-owned-v2-types.js';
const hostAllowed=(platform:string,host:string)=>platform==='facebook'?host==='graph.facebook.com':platform==='instagram'?host==='graph.instagram.com':platform==='threads'?host==='graph.threads.net':platform==='linkedin'?(host==='api.linkedin.com'||host==='www.linkedin.com'||host.endsWith('.licdn.com')):platform==='bluesky'?(host==='bsky.social'||host.endsWith('.bsky.network')):false;
/** Shared total deadline, bounded replies, no redirects or credential re-resolution. */
export function createOwnedV2Sender(options:{graphApiVersion:string;instagramApiVersion?:string;linkedinApiVersion?:string;fetchImpl?:typeof fetch}){
 return async(context:OwnedSend):Promise<OwnedReceipt>=>{
  const {attempt:a}=context,budget=ownedBudget(a.platform,a.mediaKind),remaining=Math.min(budget,context.expiresAt-Date.now());if(remaining<=0)throw Error('owned_native_deadline');
  const deadline=Date.now()+remaining,signal=AbortSignal.timeout(remaining),base=options.fetchImpl??fetch;
  const transport:typeof fetch=async(input,init)=>{
   if(Date.now()>=deadline)throw Error('owned_native_deadline');
   const url=new URL(String(input)),media=url.toString()===context.url;
   if(url.protocol!=='https:'||url.username||url.password||(!media&&!hostAllowed(a.platform,url.hostname)))throw Error('owned_native_origin');
   const response=await base(input,{...init,redirect:'error',signal:init?.signal?AbortSignal.any([signal,init.signal]):signal});
   if(response.status>=300&&response.status<400){await response.body?.cancel();throw Error('owned_native_redirect');}
   const maximum=media?context.asset.bytes:65536,reader=response.body?.getReader(),parts:Uint8Array[]=[];let count=0;
   try{if(reader)for(;;){const x=await reader.read();if(x.done)break;count+=x.value.length;if(count>maximum||Date.now()>=deadline)throw Error('owned_native_response_bound');parts.push(x.value);}}
   finally{await reader?.cancel().catch(()=>{});reader?.releaseLock();}
   const bytes=Buffer.concat(parts);if(!media)new TextDecoder('utf-8',{fatal:true}).decode(bytes);
   return new Response(response.status===204?null:bytes,{status:response.status,headers:response.headers});
  };
  if(a.platform==='facebook'){
   const pages=context.credentials.pages;
   const page=Array.isArray(pages)?pages.filter(p=>p&&typeof p==='object'&&(p as Record<string,unknown>).id===a.nativeTargetId):[];
   const token=context.credentials.pageAccessToken??(page.length===1?(page[0] as Record<string,unknown>).accessToken:undefined);
   if(typeof token!=='string'||!token.trim())throw Error('owned_page_authority');
   return createOrdinaryOwnedFacebookSender({graphApiVersion:options.graphApiVersion,fetchImpl:transport})({...context,attempt:{...a,status:'begun'},request:{...context.request,provider:'meta',platform:'facebook',pageId:a.nativeTargetId,connectionId:a.connectionId,accountId:a.connectionId,text:String(context.request.text??'')} as PublishRequest,credentials:{pageAccessToken:token}} as Parameters<ReturnType<typeof createOrdinaryOwnedFacebookSender>>[0]);
  }
  if(context.asset.mime==='video/mp4'&&a.platform==='instagram')return createInstagramOwnedVideoSender({fetchImpl:transport,apiVersion:options.instagramApiVersion})(context);
  if(context.asset.mime==='video/mp4')throw Error('owned_video_unsupported');
  const provider=a.platform==='instagram'?createInstagramProvider({fetchImpl:transport,apiVersion:options.instagramApiVersion}):a.platform==='threads'?createThreadsProvider({fetchImpl:transport}):a.platform==='linkedin'?createLinkedInProvider({id:a.provider,fetchImpl:transport,apiVersion:options.linkedinApiVersion}):a.platform==='bluesky'?createBlueskyProvider({fetchImpl:transport}):undefined;
  if(!provider?.publishStrictPost)throw Error('owned_provider_unavailable');
  const request={text:String(context.request.text??''),platform:a.platform,provider:a.provider,connectionId:a.connectionId,accountId:a.connectionId,mediaUrls:[context.url],reviewedTarget:{platform:a.platform,kind:a.targetKind,id:a.nativeTargetId}} as PublishRequest;
  const receipt=await provider.publishStrictPost(request,structuredClone(context.credentials));
  const id=receipt.providerPostId;
  if(!receipt.ok||receipt.status!=='published'||typeof id!=='string'||!id.trim()||id.length>512)throw Error('owned_native_receipt');
  if(['instagram','threads'].includes(a.platform)&&!/^\d{1,100}$/u.test(id))throw Error('owned_native_receipt');
  if(a.platform==='linkedin'&&!/^urn:li:(share|ugcPost):\d+$/u.test(id))throw Error('owned_native_receipt');
  if(a.platform==='bluesky'&&!id.startsWith(`at://${a.nativeTargetId}/app.bsky.feed.post/`))throw Error('owned_native_receipt');
  return {outcome:'published',nativeReceiptId:id};
 };
}
