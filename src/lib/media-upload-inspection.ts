import { MAX_UPLOAD_BYTES, type InspectedUpload } from './media-upload-policy.js';
/** Count actual streamed bytes; never trust a browser MIME/size or buffer a video.
 * This is signature inspection, NOT a malware scanner or codec decoder. */
export async function inspectMediaResponse(response: Response, expectedBytes: number): Promise<InspectedUpload> {
  if (response.status !== 200 || !response.body || !Number.isSafeInteger(expectedBytes) || expectedBytes <= 0 || expectedBytes > MAX_UPLOAD_BYTES) {await response.body?.cancel().catch(()=>{});throw Error('Invalid media response');}
  const mime = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() ?? '';
  const length = response.headers.get('content-length');
  if (!length || !/^\d+$/.test(length) || Number(length) !== expectedBytes || response.headers.get('content-encoding')) {
    await response.body.cancel(); throw Error('Invalid media length');
  }
  const reader = response.body.getReader();
  const prefix = new Uint8Array(Math.min(64,expectedBytes));
  let suffix = new Uint8Array(0), bytes = 0;
  try {
    while (true) {
      const chunk = await reader.read(); if (chunk.done) break;
      const value = chunk.value;
      if (bytes + value.length > expectedBytes || bytes + value.length > MAX_UPLOAD_BYTES) throw Error('Media size exceeded');
      if (bytes < prefix.length) prefix.set(value.subarray(0,prefix.length-bytes),bytes);
      bytes += value.length;
      const tail = new Uint8Array(Math.min(64,suffix.length+value.length));
      if (value.length >= tail.length) tail.set(value.subarray(value.length-tail.length));
      else {tail.set(suffix.subarray(suffix.length-(tail.length-value.length)));tail.set(value,tail.length-value.length);}
      suffix = tail;
    }
    if (bytes !== expectedBytes) throw Error('Truncated media');
    return {bytes,mime,prefix,suffix};
  } catch { await reader.cancel().catch(()=>{}); throw Error('Media inspection failed'); }
  finally {reader.releaseLock();}
}
