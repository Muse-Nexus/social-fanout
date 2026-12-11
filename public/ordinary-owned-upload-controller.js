/* Dormant until explicitly enabled by reviewed dashboard wiring. Never persists
 * files, filenames, upload capabilities or credentials. No automatic retries. */
(function (root) {
  'use strict';
  const types = {'image/jpeg':8*1024*1024,'image/png':8*1024*1024,'video/mp4':50*1024*1024};
  const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  function create(options={}) {
    const xhrFactory=options.xhrFactory || (()=>new root.XMLHttpRequest());
    const urls=options.urls || root.URL;
    const clock=options.now || Date.now;
    const storageOrigin=options.storageOrigin;
    const bucket=options.bucket;
    const safeNow=()=>{const n=clock();if(!Number.isSafeInteger(n)||n<0)throw Error('Invalid clock');return n;};
    let session=null, generation=0, active=null, preview=null;
    const emit=value=>{try{options.onState?.(value);}catch{/* UI exceptions cannot bypass cleanup. */}};
    const revoke=()=>{if(preview){urls.revokeObjectURL(preview);preview=null;}};
    const current=op=>active===op && !op.canceled && op.generation===generation && session===op.session;
    const clean=async op=>{
      if(!op.id || op.cleaned)return;
      op.cleaned=true;
      // Captured OLD owner's request closure; never use a newly selected key.
      try{await op.session.request(`/v1/owned-media/${op.id}`,{method:'DELETE'});}
      catch{/* Server reservation remains held; cleanup must be reconciled there. */}
    };
    function cancel(){
      const op=active;if(op){op.canceled=true;active=null;op.xhr?.abort();void clean(op);}
      revoke();emit({phase:'idle'});
    }
    function setSession(next){cancel();generation++;session=next && typeof next.request==='function' ? Object.freeze({request:next.request}) : null;}
    async function api(op,path,init){
      const response=await op.session.request(path,init);
      const result=await response.json();
      if(!response.ok || result?.ok!==true)throw Error('Upload request failed');return result;
    }
    function put(op,url,file){return new Promise((resolve,reject)=>{
      const xhr=xhrFactory();op.xhr=xhr;
      xhr.open('PUT',url,true);xhr.withCredentials=false;xhr.timeout=120000;
      xhr.setRequestHeader('Content-Type',file.type);xhr.setRequestHeader('x-upsert','false');
      xhr.upload.onprogress=event=>{if(current(op)&&event.lengthComputable&&Number.isFinite(event.total)&&event.total>0&&Number.isFinite(event.loaded)&&event.loaded>=0)emit({phase:'uploading',progress:Math.min(100,Math.max(0,Math.round(event.loaded/event.total*100))),preview});};
      xhr.onload=()=>xhr.status>=200&&xhr.status<300?resolve():reject(Error('Upload failed'));
      xhr.onerror=xhr.ontimeout=()=>reject(Error('Upload interrupted'));
      xhr.onabort=()=>reject(Error('Upload canceled'));
      if(!current(op)){reject(Error('Upload canceled'));return;}xhr.send(file);
    });}
    async function start(file,target){
      if(options.protocol!=='ordinary-owned-v2' && (!target || !uuid.test(target.connectionId) || !/^[0-9]{1,40}$/.test(target.pageId)))throw Error("Choose one Facebook Page before uploading");
      if(options.enabled!==true || !session || typeof storageOrigin!=='string' || typeof bucket!=='string' || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(bucket))throw Error('Uploads unavailable');
      if(active)throw Error('An upload is already in progress');
      if(!(file instanceof root.File) || !Object.hasOwn(types,file.type) || !Number.isSafeInteger(file.size) || file.size<=0 || file.size>types[file.type])throw Error('Choose a supported JPEG, PNG or MP4 within the size limit');
      revoke();preview=urls.createObjectURL(file);
      const op={session,generation,canceled:false,id:null,cleaned:false,xhr:null};active=op;
      emit({phase:'reserving',preview,progress:0});
      try{
        const created=await api(op,'/v1/owned-media',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({...(options.protocol==='ordinary-owned-v2'?{}:{connectionId:target.connectionId,pageId:target.pageId}),mime:file.type,bytes:file.size})});
        if(!uuid.test(created.asset?.id || '') || created.asset.status!=='reserved' || created.asset.mime!==file.type || created.asset.bytes!==file.size)throw Error('Invalid upload response');op.id=created.asset.id;
        if(!current(op)){await clean(op);return null;}
        const url=new root.URL(created.upload?.url);
        if(url.protocol!=='https:' || url.origin!==storageOrigin || url.username || url.password || url.pathname!==`/storage/v1/object/upload/sign/${bucket}/assets/${op.id}.${file.type==='image/jpeg'?'jpg':file.type==='image/png'?'png':'mp4'}` || url.hash || url.searchParams.getAll('token').length!==1 || !url.searchParams.get('token') || [...url.searchParams.keys()].some(k=>k!=='token') || !Number.isSafeInteger(created.upload.authorizationExpiresAt) || created.upload.authorizationExpiresAt<=safeNow())throw Error('Invalid upload authorization');
        // The trusted authenticated server supplies the capability; the browser
        // adds no Authorization/cookies and never forwards an API key to it.
        emit({phase:'uploading',preview,progress:0});await put(op,url.toString(),file);
        if(!current(op)){await clean(op);return null;}
        emit({phase:'verifying',preview,progress:100});
        const finalized=await api(op,`/v1/owned-media/${op.id}/finalize`,{method:'POST'});
        if(!current(op)){await clean(op);return null;}
        if(finalized.asset?.id!==op.id || finalized.asset.status!=='verified' || finalized.asset.mime!==file.type || finalized.asset.bytes!==file.size)throw Error('Upload not verified');
        active=null;emit({phase:'ready',preview,assetId:op.id});
        // Transfer only the owned asset ID to composer; never a signed URL.
        return {id:op.id,mime:file.type,bytes:file.size};
      }catch{
        await clean(op);
        if(!current(op))return null;
        active=null;revoke();emit({phase:'error',message:'Upload failed or was not verified. Nothing was attached. Try again explicitly.'});return null;
      }
    }
    return Object.freeze({setSession,start,cancel,dispose(){cancel();generation++;session=null;}});
  }
  root.SocialFanoutOwnedUpload=Object.freeze({create});
})(globalThis);
