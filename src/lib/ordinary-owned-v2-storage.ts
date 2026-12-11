import {createHash} from 'node:crypto';
import type {MediaAsset} from './media-asset-store.js';
import {inspectMediaResponse} from './media-upload-inspection.js';
import {verifyUpload} from './media-upload-policy.js';
/** Bounded format/structure metadata only, not pixel decode or malware scanning.
 * Native processing may still reject corrupt compressed content. No RGBA allocation. */
export function inspectOwnedImage(bytes:Uint8Array,mime:string){
 if(bytes.length>8388608||!['image/jpeg','image/png'].includes(mime))throw Error('owned_image_type');
 const b=Buffer.from(bytes.buffer,bytes.byteOffset,bytes.byteLength);let width=0,height=0;
 if(mime==='image/png'){
  if(b.length<45||b.subarray(0,8).toString('hex')!=='89504e470d0a1a0a')throw Error('owned_png');
  let offset=8,count=0,idat=false,end=false;
  while(offset<b.length){if(++count>65536||offset+12>b.length)throw Error('owned_png_structure');const length=b.readUInt32BE(offset),type=b.toString('ascii',offset+4,offset+8);if(length>b.length-offset-12||!/^[A-Za-z]{4}$/.test(type))throw Error('owned_png_structure');
   let crc=0xffffffff;for(let i=offset+4;i<offset+8+length;i++){crc^=b[i];for(let bit=0;bit<8;bit++)crc=(crc>>>1)^((crc&1)?0xedb88320:0);}if(((crc^0xffffffff)>>>0)!==b.readUInt32BE(offset+8+length))throw Error('owned_png_crc');
   if(count===1){if(type!=='IHDR'||length!==13)throw Error('owned_png_header');width=b.readUInt32BE(offset+8);height=b.readUInt32BE(offset+12);const depth=b[offset+16],color=b[offset+17];const depths:Record<number,number[]>={0:[1,2,4,8,16],2:[8,16],3:[1,2,4,8],4:[8,16],6:[8,16]};if(!width||!height||width>2147483647||height>2147483647||!depths[color]?.includes(depth)||b[offset+18]!==0||b[offset+19]!==0||b[offset+20]>1)throw Error('owned_png_header');}
   else if(type==='IHDR')throw Error('owned_png_header');
   if(type==='IDAT')idat=true;if(type==='IEND'){if(length||!idat||offset+12!==b.length)throw Error('owned_png_end');end=true;break;}offset+=length+12;
  }if(!end)throw Error('owned_png_end');
 }else{
  if(b.length<10||b[0]!==255||b[1]!==216)throw Error('owned_jpeg');let offset=2,scan=false,end=false,count=0;
  while(offset<b.length){if(++count>8388608)throw Error('owned_jpeg_structure');if(b[offset]!==255){if(!scan)throw Error('owned_jpeg_structure');offset++;continue;}while(offset<b.length&&b[offset]===255)offset++;if(offset>=b.length)break;const marker=b[offset++];if(marker===0){if(!scan)throw Error('owned_jpeg_structure');continue;}if(marker>=208&&marker<=215){if(!scan)throw Error('owned_jpeg_structure');continue;}if(marker===217){end=offset===b.length;break;}if(marker===216||offset+2>b.length)throw Error('owned_jpeg_structure');const length=b.readUInt16BE(offset);if(length<2||offset+length>b.length)throw Error('owned_jpeg_structure');
   if([192,193,194,195,197,198,199,201,202,203,205,206,207].includes(marker)){if(length<8)throw Error('owned_jpeg_frame');const h=b.readUInt16BE(offset+3),w=b.readUInt16BE(offset+5),components=b[offset+7];if(!w||!h||!components||length!==8+3*components||(width&&(width!==w||height!==h)))throw Error('owned_jpeg_frame');width=w;height=h;}
   if(marker===218){if(!width||!height)throw Error('owned_jpeg_scan');scan=true;}offset+=length;
  }if(!end||!scan||!width||!height)throw Error('owned_jpeg_end');
 }
 return {sha256:createHash('sha256').update(bytes).digest('hex'),width,height};
}
export class OwnedContentExpired extends Error {constructor(){super('owned_content_expired');this.name='OwnedContentExpired';}}
export function createOwnedV2Content(options:{url:string;bucket:string;serviceRoleKey:string;fetchImpl?:typeof fetch}){
 const origin=new URL(options.url);if(origin.protocol!=='https:'||origin.pathname!=='/'||origin.username||origin.password||origin.search||origin.hash||!/^[a-z0-9][a-z0-9-]{0,62}$/u.test(options.bucket)||!options.serviceRoleKey.trim())throw Error('owned_content_config');
 return {async read(asset:MediaAsset,deadline:number){
  if(!/^assets\/[0-9a-f-]{36}\.(jpg|png|mp4)$/u.test(asset.objectPath)||!Number.isSafeInteger(asset.bytes)||asset.bytes<1||asset.bytes>52428800||deadline<=Date.now())throw Error('owned_content_binding');
  const response=await(options.fetchImpl??fetch)(origin.origin+'/storage/v1/object/authenticated/'+options.bucket+'/'+asset.objectPath,{redirect:'error',signal:AbortSignal.timeout(Math.min(30000,deadline-Date.now())),headers:{authorization:'Bearer '+options.serviceRoleKey,apikey:options.serviceRoleKey,'cache-control':'no-cache'}});
  if(response.status===404){await response.body?.cancel();throw new OwnedContentExpired();}
  if(response.status!==200){await response.body?.cancel();throw Error('owned_content_unavailable');}
  if(response.headers.get('content-type')?.split(';')[0]!==asset.mime||Number(response.headers.get('content-length'))!==asset.bytes){await response.body?.cancel();throw new OwnedContentExpired();}
  if(response.headers.get('content-encoding')||!response.body){await response.body?.cancel();throw Error('owned_content_unavailable');}
  const reader=response.body.getReader(),bytes=Buffer.allocUnsafe(asset.bytes);let length=0;
  try{for(;;){const item=await reader.read();if(item.done)break;if(length+item.value.length>asset.bytes)throw new OwnedContentExpired();if(Date.now()>deadline)throw Error('owned_content_bound');bytes.set(item.value,length);length+=item.value.length;}}finally{await reader.cancel().catch(()=>{});reader.releaseLock();}
  if(length!==asset.bytes)throw new OwnedContentExpired();return bytes;
 },async inspect(asset:MediaAsset){
  const bytes=await this.read(asset,Date.now()+30000);
  const inspected=await inspectMediaResponse(new Response(bytes,{headers:{'content-type':asset.mime,'content-length':String(bytes.length)}}),asset.bytes);
  if(!verifyUpload(asset,inspected))throw Error('owned_content_invalid');
  return asset.mime==='video/mp4'?{sha256:createHash('sha256').update(bytes).digest('hex')}:inspectOwnedImage(bytes,asset.mime);
 }};
}
