import type {CapturedFacebookPublication} from '../lib/facebook-first-comment-authority.js';
export type CapturedFacebookSend=Pick<CapturedFacebookPublication,'request'|'pageId'|'pageAccessToken'>&{authority:Pick<CapturedFacebookPublication['authority'],'admissionExpiresAt'>};
/** One captured Page call. Never resolves/refreshes credentials or synthesizes a photo receipt. */
export function createCapturedFacebookPublisher(options:{graphApiVersion:string;fetchImpl:typeof fetch;now?:()=>number}){
 if(!/^v\d{1,2}\.\d{1,2}$/u.test(options.graphApiVersion))throw Error('invalid_graph_version');
 const now=options.now??Date.now;
 return async(snapshot:Readonly<CapturedFacebookSend>):Promise<string>=>{
  const started=now(),authority=snapshot.authority.admissionExpiresAt;
  if(!Number.isSafeInteger(started)||started<0||!Number.isSafeInteger(authority)||authority<=started||authority>started+120000||!/^\d+$/u.test(snapshot.pageId)||typeof snapshot.pageAccessToken!=='string'||!snapshot.pageAccessToken.trim()||snapshot.pageAccessToken.length>16384||/[\x00-\x1f\x7f]/u.test(snapshot.pageAccessToken))throw Error('invalid_captured_publication');
  const media=snapshot.request.mediaUrls;if(media!==undefined&&(!Array.isArray(media)||media.length>1||media.some(x=>typeof x!=='string')))throw Error('invalid_captured_media');
  const image=Array.isArray(media)?media[0] as string|undefined:undefined,body=image?{url:image,message:snapshot.request.text}:{message:snapshot.request.text};
  const deadline=Math.min(authority,started+15000),signal=AbortSignal.timeout(deadline-started);let onAbort:()=>void=()=>{};
  const expired=new Promise<never>((_resolve,reject)=>{onAbort=()=>reject(Error('deadline'));signal.addEventListener('abort',onAbort,{once:true});});
  const within=<T>(promise:Promise<T>)=>Promise.race([promise,expired]);const check=()=>{if(signal.aborted||now()>=deadline)throw Error('deadline');};
  try{
   check();const response=await within(options.fetchImpl(`https://graph.facebook.com/${options.graphApiVersion}/${snapshot.pageId}/${image?'photos':'feed'}`,{method:'POST',redirect:'error',signal,headers:{'Content-Type':'application/json',Authorization:`Bearer ${snapshot.pageAccessToken}`},body:JSON.stringify(body)}));check();
   if(!response.ok||!response.body){void response.body?.cancel().catch(()=>{});throw Error('unconfirmed');}
   const reader=response.body.getReader(),decoder=new TextDecoder('utf-8',{fatal:true});let size=0,text='';
   try{for(;;){check();const part=await within(reader.read());check();if(part.done)break;size+=part.value.byteLength;if(size>65536)throw Error('oversize');text+=decoder.decode(part.value,{stream:true});}text+=decoder.decode();check();const value=JSON.parse(text) as Record<string,unknown>;const id=image?value?.post_id:value?.id;if(!value||value.error||typeof id!=='string'||!/^\d+_\d+$/u.test(id)||id.split('_')[0]!==snapshot.pageId)throw Error('unconfirmed');return id;}
   finally{void reader.cancel().catch(()=>{});reader.releaseLock();}
  }catch{throw Error('publication_outcome_unknown');}finally{signal.removeEventListener('abort',onAbort);}
 };
}
