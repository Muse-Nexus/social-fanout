/** Fixed-host, single-attempt transport; callers supply already committed authority. */
export function createFacebookFirstCommentSender(options: {
  graphApiVersion: string;
  /** Constructing this helper never obtains credentials or sends. */
  fetchImpl: typeof fetch;
  now?:()=>number;
}) {
  if (!/^v\d{1,2}\.\d{1,2}$/u.test(options.graphApiVersion)) throw new Error('first_comment_invalid_graph_version');
  const now=options.now??Date.now;
  return async (input:{postId:string;text:string;pageAccessToken:string;expiresAt?:number}):Promise<{id:string}>=>{
    if(!/^\d+_\d+$/u.test(input.postId)||!input.text.trim()||input.text.length>2000||!input.pageAccessToken.trim()||/[\r\n]/u.test(input.pageAccessToken))throw Error('first_comment_invalid_send_input');
    const started=now(),deadline=Math.min(input.expiresAt??started+15000,started+15000);
    if(!Number.isSafeInteger(started)||!Number.isSafeInteger(deadline)||deadline<=started)throw Error('first_comment_expired_capture');
    const signal=AbortSignal.timeout(deadline-started);
    let onAbort:()=>void=()=>{};
    const aborted=new Promise<never>((_resolve,reject)=>{onAbort=()=>reject(Error('deadline'));signal.addEventListener('abort',onAbort,{once:true});});
    const within=<T>(promise:Promise<T>)=>Promise.race([promise,aborted]);
    const check=()=>{if(signal.aborted||now()>=deadline)throw Error('deadline');};
    let response:Response;
    try{
      try{
        check();response=await within(options.fetchImpl(`https://graph.facebook.com/${options.graphApiVersion}/${input.postId}/comments`,{
          method:'POST',redirect:'error',signal,
          headers:{'Content-Type':'application/json',Authorization:`Bearer ${input.pageAccessToken}`},
          body:JSON.stringify({message:input.text}),
        }));check();
      }catch{throw Error('first_comment_transport_outcome_unknown');}
      if(!response.ok||!response.body){void response.body?.cancel().catch(()=>{});throw Error('first_comment_provider_outcome_unknown');}
      const reader=response.body.getReader(),decoder=new TextDecoder('utf-8',{fatal:true});let total=0,text='';
      try{
        for(;;){check();const part=await within(reader.read());check();if(part.done)break;total+=part.value.byteLength;if(total>65536)throw Error('oversize');text+=decoder.decode(part.value,{stream:true});}
        text+=decoder.decode();check();
        const body=JSON.parse(text) as {id?:unknown;error?:unknown};
        if(!body||body.error||typeof body.id!=='string'||!/^\d+(?:_\d+)?$/u.test(body.id))throw Error('unconfirmed');
        return {id:body.id};
      }catch{throw Error('first_comment_provider_outcome_unknown');}
      finally{void reader.cancel().catch(()=>{});reader.releaseLock();}
    }finally{signal.removeEventListener('abort',onAbort);}
  };
}
