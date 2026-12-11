import {DEFAULT_INSTAGRAM_API_VERSION,hasInstagramPublishingGrant,parseInstagramConnectionCredentials} from './instagram.js';
import type {OwnedReceipt,OwnedSend} from '../lib/ordinary-owned-v2-types.js';

/** Existing ordinary Reel polling allowance, plus bounded create/publish overhead.
 * This is an application transaction deadline, NOT a Meta processing guarantee. */
export const INSTAGRAM_OWNED_VIDEO_BUDGET_MS=180000;
export class InstagramOwnedVideoRejected extends Error {constructor(){super('owned_instagram_video_rejected');this.name='InstagramOwnedVideoRejected';}}
const numericId=(v:unknown):v is string=>typeof v==='string'&&/^\d{1,100}$/u.test(v);
const record=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==='object'&&!Array.isArray(v);

/** Captured authority only. One create and at most one publish; GET polling is not
 * mutation replay. Only confirmed ERROR/EXPIRED is a typed rejection before publish; all other
 * failures after admission remain unknown/no-resend at the
 * durable caller. A container/processing id is never a published receipt. */
export function createInstagramOwnedVideoSender(options:{fetchImpl?:typeof fetch;apiVersion?:string;now?:()=>number;sleep?:(ms:number)=>Promise<void>}={}){
 return async(context:OwnedSend):Promise<OwnedReceipt>=>{
  const now=options.now??Date.now,started=now(),a=context.attempt,m=context.asset;
  const version=options.apiVersion??DEFAULT_INSTAGRAM_API_VERSION;
  const credentials=parseInstagramConnectionCredentials(structuredClone(context.credentials));
  const media=new URL(context.url),remaining=context.expiresAt-started;
  if(!Number.isSafeInteger(started)||!Number.isSafeInteger(context.expiresAt)||remaining<=0||remaining>INSTAGRAM_OWNED_VIDEO_BUDGET_MS||!/^v\d+\.\d+$/u.test(version)||a.provider!=='instagram'||a.platform!=='instagram'||a.targetKind!=='account'||a.state!=='begun'||a.mediaKind!=='video'||a.assetId!==m.id||m.status!=='verified'||m.mime!=='video/mp4'||!Number.isSafeInteger(m.bytes)||m.bytes<1||m.bytes>52428800||!numericId(a.nativeTargetId)||!credentials||context.credentials.instagramUserId!==a.nativeTargetId||credentials.instagramUserId!==a.nativeTargetId||!hasInstagramPublishingGrant(credentials,started)||!credentials.expiresAt||credentials.expiresAt<=context.expiresAt||credentials.accessToken.length>16384||/[\x00-\x1f\x7f]/u.test(credentials.accessToken)||media.protocol!=='https:'||media.username||media.password||media.hash||!media.pathname.endsWith('.mp4')||typeof context.request.text!=='string')throw Error('owned_instagram_video_binding');
  const signal=AbortSignal.timeout(remaining),transport=options.fetchImpl??fetch;
  const alive=()=>{if(signal.aborted||now()>=context.expiresAt)throw Error('owned_instagram_video_deadline');};
  const request=async(path:string,body?:URLSearchParams):Promise<Record<string,unknown>>=>{
   alive();const response=await transport(`https://graph.instagram.com/${version}/${path}`,{method:body?'POST':'GET',redirect:'error',signal,headers:{authorization:`Bearer ${credentials.accessToken}`,...(body?{'content-type':'application/x-www-form-urlencoded'}:{})},...(body?{body}:{})});
   if(!response.ok||!response.body){await response.body?.cancel();throw Error('owned_instagram_video_response');}
   const reader=response.body.getReader(),decoder=new TextDecoder('utf-8',{fatal:true});let count=0,text='';
   try{for(;;){alive();const part=await reader.read();if(part.done)break;count+=part.value.length;if(count>65536)throw Error('owned_instagram_video_response_bound');text+=decoder.decode(part.value,{stream:true});}text+=decoder.decode();alive();const value:unknown=JSON.parse(text);if(!record(value)||Object.hasOwn(value,'error'))throw Error('owned_instagram_video_response');return value;}
   finally{await reader.cancel().catch(()=>{});reader.releaseLock();}
  };
  const sleep=async()=>{
   alive();const ms=Math.min(3000,context.expiresAt-now());
   if(options.sleep)await options.sleep(ms);
   else await new Promise<void>((resolve,reject)=>{const timer=setTimeout(()=>{signal.removeEventListener('abort',abort);resolve();},ms);const abort=()=>{clearTimeout(timer);reject(Error('owned_instagram_video_deadline'));};signal.addEventListener('abort',abort,{once:true});if(signal.aborted)abort();});
   alive();
  };
  const created=await request(`${a.nativeTargetId}/media`,new URLSearchParams({media_type:'REELS',video_url:context.url,share_to_feed:'true',caption:context.request.text}));
  if(!numericId(created.id))throw Error('owned_instagram_video_container');
  const containerId=created.id;let finished=false;
  for(let poll=0;poll<40;poll++){
   const status=await request(`${containerId}?fields=status_code,status`);
   if(status.id!==undefined&&status.id!==containerId)throw Error('owned_instagram_video_container');
   if(status.status_code==='FINISHED'){finished=true;break;}
   if(status.status_code==='ERROR'||status.status_code==='EXPIRED')throw new InstagramOwnedVideoRejected();
   if(status.status_code!=='IN_PROGRESS')throw Error('owned_instagram_video_processing_unknown');
   if(poll<39)await sleep();
  }
  if(!finished)throw Error('owned_instagram_video_processing_timeout');
  const published=await request(`${a.nativeTargetId}/media_publish`,new URLSearchParams({creation_id:containerId}));
  if(!numericId(published.id))throw Error('owned_instagram_video_receipt');
  return {outcome:'published',nativeReceiptId:published.id};
 };
}
