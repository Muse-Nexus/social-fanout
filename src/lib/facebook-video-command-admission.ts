import { createHash } from 'node:crypto';
import type { PublishRequest } from '../adapters/types.js';
import { isFacebookVideoRequest } from './facebook-video-outcome.js';
import type { PublishJob } from './runtime-store.js';
export type FacebookVideoCommandBinding = { keyId:string; identityDigest:string; commandDigest:string };
export type FacebookVideoCommandResult = {status:'admitted'|'existing';jobs:PublishJob[]} | {status:'absent'|'conflict'|'unknown'};
export type FacebookVideoCommandMetadata = {version:1;identityDigest:string;commandDigest:string;index:number;count:number;targetDigest:string};
const hash=(s:string)=>createHash('sha256').update(s).digest('hex');
const hex=/^[a-f0-9]{64}$/;
export function facebookVideoCanonical(value:unknown):string {
 if(value===null||typeof value==='string'||typeof value==='boolean')return JSON.stringify(value);
 if(typeof value==='number'&&Number.isFinite(value))return JSON.stringify(value);
 if(Array.isArray(value))return '['+value.map(facebookVideoCanonical).join(',')+']';
 if(value&&typeof value==='object'&&Object.getPrototypeOf(value)===Object.prototype)return '{'+Object.keys(value).filter(k=>(value as Record<string,unknown>)[k]!==undefined).sort().map(k=>JSON.stringify(k)+':'+facebookVideoCanonical((value as Record<string,unknown>)[k])).join(',')+'}';
 throw Error('invalid_video_command');
}
export function createFacebookVideoCommandBinding(keyId:string,fingerprint:string,requestKey:string,body:unknown):FacebookVideoCommandBinding {
 if(!/^[A-Za-z0-9_-]{1,200}$/.test(keyId)||!hex.test(fingerprint)||! /^[\x21-\x7e]{1,200}$/.test(requestKey))throw Error('invalid_video_command_identity');
 const canonical=facebookVideoCanonical(body);if(Buffer.byteLength(canonical)>1048576)throw Error('invalid_video_command_size');
 return {keyId,identityDigest:hash(JSON.stringify(['fb-video-command-v1',keyId,fingerprint,requestKey])),commandDigest:hash(canonical)};
}
export function facebookVideoCommandJobId(binding:FacebookVideoCommandBinding,index:number):string {return `fbv1_${binding.identityDigest}_${index}`;}
export function stripFacebookVideoCommandMetadata<T extends object>(request:T):T {const {_facebookVideoCommand:_metadata,...clean}=request as T & {_facebookVideoCommand?:unknown};return clean as T;}
function sameInstant(a:string|null,b:string|null):boolean{return a===null||b===null?a===b:Number.isFinite(Date.parse(a))&&Date.parse(a)===Date.parse(b);}
function validBinding(b:FacebookVideoCommandBinding){if(!/^[A-Za-z0-9_-]{1,200}$/.test(b.keyId)||!hex.test(b.identityDigest)||!hex.test(b.commandDigest))throw Error('invalid_video_command_binding');}
function metadata(job:PublishJob):FacebookVideoCommandMetadata {const m=(job.originalRequest as PublishRequest & {_facebookVideoCommand?:FacebookVideoCommandMetadata})?._facebookVideoCommand;if(!m||m.version!==1||!hex.test(m.identityDigest)||!hex.test(m.commandDigest)||!hex.test(m.targetDigest)||!Number.isInteger(m.index)||!Number.isInteger(m.count)||m.count<1||m.count>20||m.index<0||m.index>=m.count)throw Error('invalid_video_command_metadata');return m;}
function validateRows(b:FacebookVideoCommandBinding,rows:PublishJob[],count:number):PublishJob[]{
 if(!Array.isArray(rows)||rows.length!==count)throw Error('incomplete_video_command');
 const boundedString=(v:unknown,max:number)=>typeof v==='string'&&v.trim().length>0&&v.length<=max&&!/[\x00-\x1f\x7f]/.test(v);
 const ordered=[...rows].sort((a,c)=>metadata(a).index-metadata(c).index);
 for(let index=0;index<count;index++){const j=ordered[index],m=metadata(j),original=stripFacebookVideoCommandMetadata(j.originalRequest!);if((original.provider!==undefined&&!['pending','blotato'].includes(original.provider)&&j.provider!==original.provider)||(!boundedString(j.provider,100)||!/^[a-z][a-z0-9_-]{0,99}$/.test(j.provider))||(j.providerPostId!==null&&!boundedString(j.providerPostId,2000))||(isFacebookVideoRequest(original)&&j.providerPostId!==null&&!/^[0-9]{1,100}$/.test(j.providerPostId))||j.id!==facebookVideoCommandJobId(b,index)||j.apiKeyId!==b.keyId||m.index!==index||m.count!==count||m.identityDigest!==b.identityDigest||m.commandDigest!==b.commandDigest||m.targetDigest!==hash(facebookVideoCanonical(original))||j.accountId!==original.accountId||j.platform!==original.platform||j.text!==original.text||facebookVideoCanonical(j.mediaUrls)!==facebookVideoCanonical(original.mediaUrls??[])||!sameInstant(j.scheduledAt,original.scheduledAt??null)||!['queued','scheduled','published','failed','action_required','canceled'].includes(j.status))throw Error('invalid_video_command_rows');}
 return ordered;
}
export function createFacebookVideoCommandAdmission(io:{read:(ids:string[],keyId:string)=>Promise<PublishJob[]>;insert:(jobs:PublishJob[])=>Promise<PublishJob[]>;now?:()=>number}){
 const lookup=async(binding:FacebookVideoCommandBinding):Promise<FacebookVideoCommandResult>=>{
  try{validBinding(binding);const root=await io.read([facebookVideoCommandJobId(binding,0)],binding.keyId);if(!Array.isArray(root))return {status:'unknown'};if(root.length===0)return {status:'absent'};if(root.length!==1)return {status:'unknown'};const m=metadata(root[0]);if(root[0].id!==facebookVideoCommandJobId(binding,0)||root[0].apiKeyId!==binding.keyId||m.identityDigest!==binding.identityDigest||m.index!==0)return {status:'unknown'};if(m.commandDigest!==binding.commandDigest)return {status:'conflict'};const rows=await io.read(Array.from({length:m.count},(_,i)=>facebookVideoCommandJobId(binding,i)),binding.keyId);return {status:'existing',jobs:validateRows(binding,rows,m.count)};}catch{return {status:'unknown'};}
 };
 return {
  lookupFacebookVideoCommand:lookup,
  async admitFacebookVideoCommand(binding:FacebookVideoCommandBinding,requests:PublishRequest[],publishUseReceipt:string):Promise<FacebookVideoCommandResult>{
   try{
    validBinding(binding);if(!Array.isArray(requests)||requests.length<1||requests.length>20||typeof publishUseReceipt!=='string'||publishUseReceipt.length>200)throw Error('invalid_video_command');
    const before=await lookup(binding);if(before.status!=='absent')return before;
    const now=(io.now??Date.now)();if(!Number.isSafeInteger(now)||now<0)throw Error('invalid_clock');const time=new Date(now).toISOString();
    const jobs:PublishJob[]=requests.map((raw,index)=>{const request=JSON.parse(facebookVideoCanonical(stripFacebookVideoCommandMetadata(raw))) as PublishRequest;if(request.platform==='pinterest'||request.mediaAssetIds?.length||request.dryRun||Object.hasOwn(request,'firstComment'))throw Error('unsupported_video_command_target');const meta:FacebookVideoCommandMetadata={version:1,identityDigest:binding.identityDigest,commandDigest:binding.commandDigest,index,count:requests.length,targetDigest:hash(facebookVideoCanonical(request))};return {id:facebookVideoCommandJobId(binding,index),accountId:request.accountId,platform:request.platform,text:request.text,mediaUrls:request.mediaUrls??[],scheduledAt:request.scheduledAt??null,status:'queued',provider:request.provider??'pending',providerPostId:null,errorMessage:null,apiKeyId:binding.keyId,publishUseReceipt,createdAt:time,updatedAt:time,originalRequest:{...request,_facebookVideoCommand:meta} as PublishRequest,retryCount:0,lastRetriedAt:null};});
    if(Buffer.byteLength(JSON.stringify(jobs))>3145728)throw Error('video_command_batch_too_large');
    try{const inserted=validateRows(binding,await io.insert(jobs),jobs.length);if(inserted.some((j,i)=>facebookVideoCanonical(j.originalRequest)!==facebookVideoCanonical(jobs[i].originalRequest)||j.status!=='queued'||j.providerPostId!==null||j.errorMessage!==null||j.retryCount!==0||j.lastRetriedAt!==null||j.provider!==jobs[i].provider||j.publishUseReceipt!==jobs[i].publishUseReceipt||Date.parse(j.createdAt)!==now||Date.parse(j.updatedAt)!==now))throw Error('invalid_insert_representation');return {status:'admitted',jobs:inserted};}catch{const found=await lookup(binding);return found.status==='absent'?{status:'unknown'}:found;}
   }catch{return {status:'unknown'};}
  }
 };
}
