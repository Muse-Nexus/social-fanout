import {FacebookVideoOutcomeUnknown} from '../lib/facebook-video-outcome.js';
/** Transport only: exactly one POST, strict bounded native VIDEO id, never publication proof. */
export async function sendFacebookVideoUpload(options:{fetchImpl:typeof fetch;url:string;videoUrl:string;text:string;pageAccessToken:string}):Promise<{id:string}>{
 const {fetchImpl,url,videoUrl,text,pageAccessToken}=options;
        // Serialization is local; after invoking fetch, every unverified response is unknown.
        const body = JSON.stringify({file_url: videoUrl, description: text ?? "", access_token: pageAccessToken});
        try {
          const response = await fetchImpl(url, {method: "POST", redirect:"error", signal:AbortSignal.timeout(15000), headers: {"content-type":"application/json"}, body});
          if (!response.ok || !response.body) { await response.body?.cancel().catch(()=>undefined); throw new FacebookVideoOutcomeUnknown(); }
          const reader = response.body.getReader();
          let size = 0; const chunks: Uint8Array[] = [];
          try {
            while (true) { const next = await reader.read(); if (next.done) break; size += next.value.byteLength; if (size > 65536) { await reader.cancel(); throw new FacebookVideoOutcomeUnknown(); } chunks.push(next.value); }
          } finally { reader.releaseLock(); }
          const data: unknown = JSON.parse(new TextDecoder("utf-8", {fatal:true}).decode(Buffer.concat(chunks)));
          if (!response.ok || !data || typeof data !== "object" || Array.isArray(data) || "error" in data || !("id" in data) || typeof data.id !== "string" || !/^[0-9]{1,100}$/.test(data.id)) throw new FacebookVideoOutcomeUnknown();
          return {id: data.id};
        } catch { throw new FacebookVideoOutcomeUnknown(); }
}
