/* Owner-authenticated retained previews. Blob URLs live only in this controller. */
(function(root){
  'use strict';
  const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  const limits={'image/jpeg':8*1024*1024,'image/png':8*1024*1024,'video/mp4':50*1024*1024};
  function metadata(value){
    if(!value||!uuid.test(value.assetId)||!Object.hasOwn(limits,value.mime)||!Number.isSafeInteger(value.bytes)||value.bytes<1||value.bytes>limits[value.mime]||!['retained','expired'].includes(value.state))return null;
    return {assetId:value.assetId,mime:value.mime,bytes:value.bytes,state:value.state};
  }
  async function readExact(response,meta,signal){
    if(response.status===410)throw Error('expired');
    if(!response.ok||response.redirected||response.headers.get('content-type')?.split(';')[0].trim()!==meta.mime||response.headers.get('content-length')!==String(meta.bytes)||!response.body)throw Error('unavailable');
    const reader=response.body.getReader(),chunks=[];let size=0;
    try{while(true){if(signal.aborted)throw Error('aborted');const next=await reader.read();if(next.done)break;size+=next.value.byteLength;if(size>meta.bytes)throw Error('unavailable');chunks.push(next.value);}if(size!==meta.bytes)throw Error('unavailable');return new root.Blob(chunks,{type:meta.mime});}
    catch(error){await reader.cancel().catch(()=>{});throw error;}
    finally{reader.releaseLock();}
  }
  async function imageDimensions(blob,mime){
    const bytes=new Uint8Array(await blob.slice(0,262144).arrayBuffer()),view=new DataView(bytes.buffer);let width=0,height=0;
    if(mime==='image/png'){
      if(bytes.length<33||![137,80,78,71,13,10,26,10].every((v,i)=>bytes[i]===v)||view.getUint32(8)!==13||view.getUint32(12)!==0x49484452)throw Error('unavailable');
      let crc=0xffffffff;for(let i=12;i<29;i++){crc^=bytes[i];for(let bit=0;bit<8;bit++)crc=(crc>>>1)^((crc&1)?0xedb88320:0);}if(((crc^0xffffffff)>>>0)!==view.getUint32(29)||bytes[26]!==0||bytes[27]!==0||bytes[28]>1||!({0:[1,2,4,8,16],2:[8,16],3:[1,2,4,8],4:[8,16],6:[8,16]})[bytes[25]]?.includes(bytes[24]))throw Error('unavailable');
      width=view.getUint32(16);height=view.getUint32(20);
    }else if(mime==='image/jpeg'){
      if(bytes[0]!==255||bytes[1]!==216)throw Error('unavailable');let i=2;
      while(i+4<=bytes.length){if(bytes[i++]!==255)throw Error('unavailable');while(bytes[i]===255)i++;const marker=bytes[i++];if(marker===0||marker===217||marker===218)break;if(marker===1||(marker>=208&&marker<=215))continue;if(i+2>bytes.length)break;const length=view.getUint16(i);if(length<2||i+length>bytes.length)break;if(marker>=192&&marker<=207&&![196,200,204].includes(marker)){if(![192,193,194].includes(marker)||length<8||bytes[i+2]!==8||![1,3,4].includes(bytes[i+7])||length!==8+3*bytes[i+7])break;height=view.getUint16(i+3);width=view.getUint16(i+5);break;}i+=length;}
    }
    if(!width||!height||width>2147483647||height>2147483647)throw Error('unavailable');return {width,height};
  }
  function create(options={}){
    const doc=options.document||root.document,urls=options.urls||root.URL;
    const records=new Map();let session=null,generation=0,active=0,retainedBytes=0,video=null,largeImage=null,disposed=false,decodeTail=Promise.resolve();
    const queue=[];const maxBytes=64*1024*1024;
    const observer=typeof root.IntersectionObserver==='function'?new root.IntersectionObserver(entries=>{for(const entry of entries){const record=records.get(entry.target);if(record&&record.meta.mime!=='video/mp4'){if(entry.isIntersecting)enqueue(record);else if(record.url)reset(record,'Preview released while offscreen');}}}, {rootMargin:'120px'}):null;
    function message(record,text){record.node.replaceChildren();const label=doc.createElement('span');label.textContent=text;record.node.append(label);}
    function release(record){record.abort?.abort();record.abort=null;if(record.url){urls.revokeObjectURL(record.url);record.url=null;retainedBytes-=record.blobBytes||0;record.blobBytes=0;}if(video===record)video=null;if(largeImage===record)largeImage=null;record.media?.pause?.();record.media?.removeAttribute('src');record.media?.load?.();record.media=null;}
    function reset(record,label){release(record);record.state='idle';message(record,label||'Uploaded file preview');const button=doc.createElement('button');button.type='button';button.className='btn';button.textContent=record.meta.mime==='video/mp4'?'Load video preview':record.explicitImage?'Load full image preview (uses more memory)':'Load image preview';button.onclick=()=>enqueue(record,true);record.node.append(button);}
    function remove(record){release(record);observer?.unobserve(record.node);records.delete(record.node);}
    function current(record,version,captured){return !disposed&&generation===version&&session===captured&&records.get(record.node)===record&&record.node.isConnected;}
    function enqueue(record,explicit=false){
      if(!session||record.state!=='idle'||record.meta.state!=='retained')return;
      if(record.meta.mime!=='video/mp4'&&typeof root.createImageBitmap!=='function'){record.explicitImage=true;if(!explicit){reset(record,'Automatic resized previews are unavailable. Load one full image explicitly.');return;}if(largeImage&&largeImage!==record)reset(largeImage,'Full image preview closed');if(video)reset(video,'Video preview closed');largeImage=record;}
      if(record.meta.mime==='video/mp4'){
        if(video&&video!==record)reset(video,'Video preview closed');if(largeImage)reset(largeImage,'Full image preview closed');
        for(const other of records.values())if(other!==record&&other.meta.mime==='video/mp4'&&other.state==='queued')other.state='idle';
        video=record;
      }
      record.state='queued';queue.push(record);pump();
    }
    function pump(){while(session&&active<2&&queue.length){const record=queue.shift();if(record.state!=='queued'||!records.has(record.node))continue;active++;void load(record).finally(()=>{active--;pump();});}}
    async function imageBlob(blob,record,version,captured,abort){
      const dimensions=await imageDimensions(blob,record.meta.mime);
      if(record.explicitImage)return blob;
      // Serialize actual browser decodes. Resize is not a promise of bounded
      // internal decoder allocation; only the resulting thumbnails are retained.
      const run=async()=>{
        if(!current(record,version,captured)||abort.signal.aborted||record.abort!==abort)throw Error('aborted');
        const scale=Math.min(1,1024/Math.max(dimensions.width,dimensions.height)),width=Math.max(1,Math.round(dimensions.width*scale)),height=Math.max(1,Math.round(dimensions.height*scale));let bitmap;
        try{bitmap=await root.createImageBitmap(blob,{resizeWidth:width,resizeHeight:height,resizeQuality:'high'});
          if(!current(record,version,captured)||abort.signal.aborted||record.abort!==abort)throw Error('aborted');
          const canvas=typeof root.OffscreenCanvas==='function'?new root.OffscreenCanvas(width,height):doc.createElement('canvas');canvas.width=width;canvas.height=height;const context=canvas.getContext('2d');if(!context)throw Error('unavailable');context.drawImage(bitmap,0,0,width,height);
          try{return typeof canvas.convertToBlob==='function'?await canvas.convertToBlob({type:'image/png'}):await new Promise((resolve,reject)=>canvas.toBlob(value=>value?resolve(value):reject(Error('unavailable')),'image/png'));}finally{canvas.width=0;canvas.height=0;}
        }finally{bitmap?.close();}
      };
      const pending=decodeTail.then(run,run);decodeTail=pending.then(()=>{},()=>{});return pending;
    }
    async function load(record){
      const captured=session,version=generation;record.state='loading';const abort=new root.AbortController();record.abort=abort;
      message(record,'Loading uploaded file…');const timer=root.setTimeout(()=>{
        abort.abort();
        // Abort may race a completed read or an implementation that has not
        // settled yet. End this preview visibly without waiting for that work.
        if(current(record,version,captured)&&record.abort===abort){release(record);record.state='error';message(record,'Uploaded file preview unavailable');}
      },25000);
      try{
        const response=await captured.request('/v1/owned-media/assets/'+record.meta.assetId+'/content',{signal:abort.signal,cache:'no-store',redirect:'error'});
        let blob=await readExact(response,record.meta,abort.signal);
        if(record.meta.mime!=='video/mp4')blob=await imageBlob(blob,record,version,captured,abort);
        if(!current(record,version,captured)||record.abort!==abort||abort.signal.aborted)return;
        // Bound compressed Blob retention separately from pixel residency.
        if(record.meta.mime!=='video/mp4'){const resident=[...records.values()].filter(r=>r!==record&&r.url&&r.meta.mime!=='video/mp4');while(resident.length>=3)reset(resident.shift(),'Preview released to limit decoded images');}
        for(const other of records.values()){if(retainedBytes+blob.size<=maxBytes)break;if(other!==record&&other.url)reset(other,'Preview released to save memory');}
        if(retainedBytes+blob.size>maxBytes)throw Error('unavailable');
        record.url=urls.createObjectURL(blob);record.blobBytes=blob.size;retainedBytes+=blob.size;record.state='ready';
        const media=doc.createElement(record.meta.mime==='video/mp4'?'video':'img');record.media=media;
        if(record.explicitImage)largeImage=record;
        if(record.meta.mime==='video/mp4'){media.controls=true;media.playsInline=true;media.preload='metadata';media.setAttribute('aria-label','Retained uploaded video preview');}else{media.alt='Retained uploaded image';media.loading='lazy';}
        media.onerror=()=>{if(current(record,version,captured)&&record.media===media){release(record);record.state='error';message(record,'Uploaded file preview unavailable');}};
        media.src=record.url;
        // Same play prompt as URL video cards: a dark or unpainted first frame
        // must not read as an empty black box. It clears once playback starts.
        if(record.meta.mime==='video/mp4'){const hint=doc.createElement('div'),title=doc.createElement('strong'),note=doc.createElement('span');hint.className='post-review-video-hint';title.textContent='▶ Video post';note.textContent='Press play to see your video';hint.append(title,note);media.onplaying=()=>{hint.hidden=true;};record.node.replaceChildren(media,hint);}else record.node.replaceChildren(media);
      }catch(error){if(current(record,version,captured)&&record.abort===abort){release(record);record.state='error';message(record,error?.message==='expired'?'Uploaded file expired':'Uploaded file preview unavailable');}}
      finally{root.clearTimeout(timer);if(record.abort===abort)record.abort=null;}
    }
    function scan(){
      if(disposed)return;
      for(const record of records.values())if(!record.node.isConnected)remove(record);
      if(!session)return;
      for(const node of doc.querySelectorAll('[data-owned-preview]')){
        if(records.has(node))continue;
        const meta=metadata({assetId:node.dataset.ownedPreview,mime:node.dataset.ownedMime,bytes:Number(node.dataset.ownedBytes),state:node.dataset.ownedState});
        if(!meta){node.removeAttribute('data-owned-preview');node.textContent='Uploaded file preview unavailable';continue;}
        const record={node,meta,state:'idle',url:null,abort:null,media:null};records.set(node,record);
        if(meta.state==='expired'){record.state='expired';message(record,'Uploaded file expired');continue;}
        reset(record);if(meta.mime!=='video/mp4')observer?.observe(node);
      }
    }
    const mutations=typeof root.MutationObserver==='function'?new root.MutationObserver(scan):null;
    mutations?.observe(doc.body,{childList:true,subtree:true});
    function setSession(next){if(next?.scope&&session?.scope===next.scope)return;generation++;session=null;queue.length=0;for(const record of records.values()){release(record);message(record,'Preview cleared');record.node.removeAttribute('data-owned-preview');observer?.unobserve(record.node);}records.clear();session=next&&typeof next.request==='function'?Object.freeze({scope:next.scope,request:next.request}):null;if(session)scan();}
    return Object.freeze({setSession,scan,dispose(){disposed=true;setSession(null);mutations?.disconnect();observer?.disconnect();}});
  }
  root.SFOwnedPreview=Object.freeze({metadata,readExact,imageDimensions,create});
})(globalThis);
