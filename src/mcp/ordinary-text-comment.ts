/** Hosted-only text/URL first-comment transport; not shipped in standalone MCP. */
import type {CallToolResult} from '@modelcontextprotocol/server';
import type {VerifiedMcpPrincipal} from './remote.js';
import type {McpPreflightReceiptManager} from './preflight-receipt.js';
import type {McpPublishClaimStore} from '../lib/mcp-publish-claim-store.js';
import {assertSafePublicUrl} from '../lib/ssrf.js';
import {isVideoMediaUrl} from '../lib/media-url.js';
type ObjectValue=Record<string,unknown>;
const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/iu;
const keyPattern=/^strict-v1:[A-Za-z0-9._:-]{1,118}$/u;
const base='/v1/publish/strict-comment';
const object=(v:unknown):v is ObjectValue=>!!v&&typeof v==='object'&&!Array.isArray(v);
const result=(value:ObjectValue,isError=false):CallToolResult=>({content:[{type:'text',text:JSON.stringify(value)}],isError});
const uncertain=(requestKey?:string)=>result({ok:false,retryAllowed:false,...(requestKey?{requestKey}:{}),message:'Parent or first-comment outcome is unconfirmed. Read the original request status and check the native Page. Nothing was resent; do not create a replacement command.'},true);
const readonly={readOnlyHint:true,destructiveHint:false,openWorldHint:true};
export const TEXT_COMMENT_MCP_TOOLS=[
 {name:'fanout_text_comment_capability',title:'Check text or image URL first comments',description:'Check current availability and exact Facebook Page publishing/Comments connection pairs. Hosted only. No scheduling, videos, uploads or multiple destinations.',inputSchema:{type:'object',properties:{},additionalProperties:false},annotations:readonly},
 {name:'fanout_publish_text_with_first_comment',title:'Publish an immediate Page post with a first comment',description:'Publish new text or one HTTPS image URL to one advertised Facebook Page, then add an explicitly reviewed first comment. First call dryRun=true; show the exact Page, both connections, parent text, URL and comment text to the user and obtain confirmation. Send the unchanged request with confirmationToken and dryRun=false. Preserve returned requestKey; unknown outcomes require read-only status, never a replacement send. No scheduling, video, uploaded file or fanout.',inputSchema:{type:'object',properties:{connectionId:{type:'string'},pageId:{type:'string'},text:{type:'string',maxLength:63206},mediaUrls:{type:'array',maxItems:1,items:{type:'string',maxLength:4096}},firstComment:{type:'object',properties:{commentsConnectionId:{type:'string'},text:{type:'string',maxLength:2000}},required:['commentsConnectionId','text'],additionalProperties:false},dryRun:{type:'boolean'},confirmationToken:{type:'string'},requestKey:{type:'string',description:'If supplied, must match the unchanged preview. Never replace an uncertain request key.'}},required:['connectionId','pageId','text','firstComment','dryRun'],additionalProperties:false},annotations:{readOnlyHint:false,destructiveHint:true,openWorldHint:true}},
 {name:'fanout_text_comment_status',title:'Read the original post and comment outcomes',description:'Read-only lookup using the original returned strict-v1 requestKey. A published parent does not confirm its comment. No retries or historical comment attachment.',inputSchema:{type:'object',properties:{requestKey:{type:'string'}},required:['requestKey'],additionalProperties:false},annotations:readonly},
];
export function textCommentMcpBody(args:ObjectValue):ObjectValue{
 const c=args.firstComment;
 if(Object.keys(args).some(k=>!['connectionId','pageId','text','mediaUrls','firstComment','dryRun','confirmationToken','requestKey'].includes(k))||typeof args.dryRun!=='boolean'||typeof args.connectionId!=='string'||!uuid.test(args.connectionId)||typeof args.pageId!=='string'||!/^\d{1,40}$/u.test(args.pageId)||typeof args.text!=='string'||args.text.length>63206||args.text.includes('\0')||!object(c)||Object.keys(c).sort().join(',')!=='commentsConnectionId,text'||typeof c.commentsConnectionId!=='string'||!uuid.test(c.commentsConnectionId)||typeof c.text!=='string'||!c.text.trim()||c.text.length>2000||/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/u.test(c.text))throw Error('Invalid exact text/comment command');
 const media=args.mediaUrls??[];
 if(!Array.isArray(media)||media.length>1||(!args.text.trim()&&!media.length))throw Error('Text or one image URL required');
 for(const url of media){if(typeof url!=='string'||url.length>4096||isVideoMediaUrl(url)||assertSafePublicUrl(url).hash)throw Error('Public HTTPS image URL required');}
 return {connectionId:args.connectionId,pageId:args.pageId,text:args.text,mediaUrls:[...media],firstComment:{commentsConnectionId:c.commentsConnectionId,text:c.text}};
}
export function textCommentMcpCapability(value:unknown):ObjectValue{
 if(!object(value)||value.available!==true||value.protocol!=='ordinary-first-comment-v1'||value.requestKeyPrefix!=='strict-v1:'||value.immediateOnly!==true||!Array.isArray(value.media)||value.media.length!==2||!value.media.includes('text')||!value.media.includes('single_image_url')||!Array.isArray(value.targets)||value.targets.length>100)return {available:false};
 const targets=value.targets.map(t=>{if(!object(t)||typeof t.publishingConnectionId!=='string'||!uuid.test(t.publishingConnectionId)||typeof t.commentsConnectionId!=='string'||!uuid.test(t.commentsConnectionId)||typeof t.pageId!=='string'||!/^\d{1,40}$/u.test(t.pageId))throw Error('Invalid capability');return {publishingConnectionId:t.publishingConnectionId,commentsConnectionId:t.commentsConnectionId,pageId:t.pageId};});
 return {available:true,protocol:value.protocol,requestKeyPrefix:'strict-v1:',immediateOnly:true,media:['text','single_image_url'],targets};
}
function project(value:unknown,requestKey:string):ObjectValue{
 if(!object(value)||!['published','unknown','erased'].includes(String(value.parentOutcome)))throw Error('Invalid public receipt');
 const safe:ObjectValue={requestKey,parentOutcome:value.parentOutcome,retryAllowed:false};
 if(typeof value.jobId==='string'&&/^job_[a-f0-9-]{36}$/u.test(value.jobId))safe.jobId=value.jobId;
 if(value.parentOutcome!=='erased'){
  if(typeof value.providerPostId==='string'&&/^\d+_\d+$/u.test(value.providerPostId))safe.providerPostId=value.providerPostId;
  if(object(value.firstComment)&&['pending','confirmed','unknown','blocked'].includes(String(value.firstComment.state)))safe.firstComment={state:value.firstComment.state};
 }
 safe.message=value.parentOutcome==='published'?'Parent post published. Review the separate first-comment state; pending or unknown is not comment confirmation. Never resend to fix a comment.':value.parentOutcome==='erased'?'This retained receipt was erased. Nothing was resent.':'Parent outcome unconfirmed. Check status and the native Page; do not resend.';
 return safe;
}
type Options={request:(path:string,init?:RequestInit)=>Promise<Response>;principal:VerifiedMcpPrincipal;receipts:McpPreflightReceiptManager;claims:McpPublishClaimStore};
export async function callTextCommentMcpTool(name:string,args:ObjectValue,options:Options):Promise<CallToolResult>{
 let requestKey:string|undefined;
 const read=async(key:string)=>{const response=await options.request(base+'/requests/by-key',{headers:{'Idempotency-Key':key},cache:'no-store'});return response.ok?result(project(await response.json(),key)):uncertain(key);};
 try{
  if(name==='fanout_text_comment_status'){
   if(Object.keys(args).some(k=>k!=='requestKey')||typeof args.requestKey!=='string'||!keyPattern.test(args.requestKey))return result({ok:false,retryAllowed:false,message:'Supply the original requestKey returned by this command.'},true);
   requestKey=args.requestKey;return await read(requestKey);
  }
  if(!['fanout_text_comment_capability','fanout_publish_text_with_first_comment'].includes(name))return result({ok:false,message:'Unknown tool.'},true);
  const response=await options.request(base+'/capabilities',{cache:'no-store'}),config=textCommentMcpCapability(response.ok?await response.json():null);
  if(name==='fanout_text_comment_capability')return result(config);
  if(config.available!==true)return result({ok:false,retryAllowed:false,message:'Text/URL first comments are unavailable. Nothing sent. Read any earlier request with its original status key.'},true);
  const body=textCommentMcpBody(args),c=body.firstComment as ObjectValue;
  if(!(config.targets as ObjectValue[]).some(t=>t.publishingConnectionId===body.connectionId&&t.pageId===body.pageId&&t.commentsConnectionId===c.commentsConnectionId))return result({ok:false,retryAllowed:false,message:'The exact Page and publishing/Comments connection pair is not available. Nothing sent.'},true);
  const intent={protocol:'ordinary-first-comment-v1',...body};
  requestKey='strict-v1:'+options.receipts.idempotencyKey(options.principal,intent).replace(/^mcp-confirm:/u,'');
  if(args.requestKey!==undefined&&args.requestKey!==requestKey)return uncertain(requestKey);
  const bindingBody={...intent,requestKey};
  if(args.dryRun===true){if(args.confirmationToken!==undefined)throw Error('Token on preview');return result({ok:true,dryRun:true,requestKey,preview:body,...options.receipts.issue(options.principal,bindingBody),message:'Review this exact Page, publishing connection, Comments connection, parent text, image URL (if any) and first-comment text with the user. This is immediate only. Confirm before sending.'});}
  if(typeof args.confirmationToken!=='string'||!options.receipts.verify(args.confirmationToken,options.principal,bindingBody))return result({ok:false,retryAllowed:false,message:'Explicit user confirmation and its unexpired token for this unchanged command are required. Nothing sent.'},true);
  const binding={receiptKey:options.receipts.idempotencyKey(options.principal,bindingBody),userId:options.principal.userId,oauthClientId:options.principal.clientId,apiKeyId:options.principal.apiKeyId};
  const claim=await options.claims.claim(binding);
  if(claim.status!=='acquired')return await read(requestKey);
  // No release or replacement claim after any ambiguous HTTP or receipt failure.
  const sent=await options.request(base,{method:'POST',headers:{'content-type':'application/json','Idempotency-Key':requestKey},body:JSON.stringify(body)});
  if(!sent.ok)return uncertain(requestKey);
  const safe=result(project(await sent.json(),requestKey));
  try{await options.claims.complete({...binding,result:result({requestKey,retryAllowed:false})});}catch{/* Retained claim still blocks a second send. */}
  return safe;
 }catch{return uncertain(requestKey);}
}
