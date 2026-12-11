import { describe, expect, it, vi } from "vitest";
import { createFacebookFirstCommentSender } from "../src/providers/facebook-first-comment.js";
const input={postId:"123_456",text:"Reviewed details",pageAccessToken:"synthetic-token"};
describe("unwired Facebook first-comment transport",()=>{
 it("uses one fixed post comments edge, bearer header, no redirects or retry",async()=>{
  const fetchImpl=vi.fn(async()=>new Response(JSON.stringify({id:"456_789"})));
  const send=createFacebookFirstCommentSender({graphApiVersion:"v24.0",fetchImpl});expect(fetchImpl).not.toHaveBeenCalled();
  expect(await send(input)).toEqual({id:"456_789"});expect(fetchImpl).toHaveBeenCalledTimes(1);
  const [url,init]=fetchImpl.mock.calls[0] as unknown as [string,RequestInit];
  expect(url).toBe("https://graph.facebook.com/v24.0/123_456/comments");expect(init).toMatchObject({method:"POST",redirect:"error",headers:{Authorization:"Bearer synthetic-token"},body:JSON.stringify({message:input.text})});expect(init.signal).toBeInstanceOf(AbortSignal);expect(url+init.body).not.toContain("synthetic-token");
 });
 it.each(["../../evil","https://evil.invalid","v24.0/other","v999.1"])("rejects version %s without network",version=>{
  const fetchImpl=vi.fn();expect(()=>createFacebookFirstCommentSender({graphApiVersion:version,fetchImpl})).toThrow("invalid_graph_version");expect(fetchImpl).not.toHaveBeenCalled();
 });
 it.each([{postId:"https://evil.invalid"},{postId:"123"},{text:" "},{text:"x".repeat(2001)},{pageAccessToken:""},{pageAccessToken:"secret\r\nheader"}])("rejects malformed input",async change=>{
  const fetchImpl=vi.fn();const send=createFacebookFirstCommentSender({graphApiVersion:"v24.0",fetchImpl});await expect(send({...input,...change})).rejects.toThrow("invalid_send_input");expect(fetchImpl).not.toHaveBeenCalled();
 });
 it.each([400,401,403,429,500])("does not retry or leak provider body on status %s",async status=>{
  const fetchImpl=vi.fn(async()=>new Response("SECRET PROVIDER DETAIL",{status}));
  const send=createFacebookFirstCommentSender({graphApiVersion:"v24.0",fetchImpl});await expect(send(input)).rejects.toThrow("first_comment_provider_outcome_unknown");expect(fetchImpl).toHaveBeenCalledTimes(1);
 });
 it.each(["not json",JSON.stringify({id:""}),JSON.stringify({id:"999",error:{message:"secret"}}),"x".repeat(65537)])("requires bounded confirmed receipt",async body=>{
  const fetchImpl=vi.fn(async()=>new Response(body));await expect(createFacebookFirstCommentSender({graphApiVersion:"v24.0",fetchImpl})(input)).rejects.toThrow("first_comment_provider_outcome_unknown");expect(fetchImpl).toHaveBeenCalledTimes(1);
 });
 it("treats thrown transport as unknown and never exposes its secret-bearing message",async()=>{
  const fetchImpl=vi.fn(async()=>{throw new Error("secret-token")});
  await expect(createFacebookFirstCommentSender({graphApiVersion:"v24.0",fetchImpl})(input)).rejects.toThrow("first_comment_transport_outcome_unknown");expect(fetchImpl).toHaveBeenCalledTimes(1);
 });
 it('expired absolute authority never starts a request',async()=>{const fetchImpl=vi.fn();await expect(createFacebookFirstCommentSender({graphApiVersion:'v24.0',fetchImpl,now:()=>100})( {...input,expiresAt:100})).rejects.toThrow('expired_capture');expect(fetchImpl).not.toHaveBeenCalled();});
 it('remaining authority budget applies to a body that never settles',async()=>{let canceled=false;const fetchImpl=vi.fn(async()=>new Response(new ReadableStream({pull(){return new Promise(()=>{});},cancel(){canceled=true;}})));const now=Date.now();await expect(createFacebookFirstCommentSender({graphApiVersion:'v24.0',fetchImpl})({...input,expiresAt:now+100})).rejects.toThrow('provider_outcome_unknown');expect(fetchImpl).toHaveBeenCalledOnce();expect(canceled).toBe(true);});
 it('fatal decoder rejects malformed UTF-8 even outside the receipt field',async()=>{const bytes=Buffer.concat([Buffer.from('{"id":"123_789","ignored":"'),Buffer.from([255]),Buffer.from('"}')]);const fetchImpl=vi.fn(async()=>new Response(bytes));await expect(createFacebookFirstCommentSender({graphApiVersion:'v24.0',fetchImpl})(input)).rejects.toThrow('provider_outcome_unknown');expect(fetchImpl).toHaveBeenCalledOnce();});
 it('streaming UTF-8 decoder accepts a valid multibyte sequence split across chunks',async()=>{const bytes=new TextEncoder().encode('{"id":"123_789","ignored":"é"}');let index=0;const fetchImpl=vi.fn(async()=>new Response(new ReadableStream({pull(controller){if(index===bytes.length)controller.close();else controller.enqueue(bytes.slice(index,++index));}})));await expect(createFacebookFirstCommentSender({graphApiVersion:'v24.0',fetchImpl})(input)).resolves.toEqual({id:'123_789'});});
 it('aggregate byte limit spans all response chunks',async()=>{let sent=0;const fetchImpl=vi.fn(async()=>new Response(new ReadableStream({pull(controller){if(sent++<3)controller.enqueue(new Uint8Array(32768));else controller.close();}})));await expect(createFacebookFirstCommentSender({graphApiVersion:'v24.0',fetchImpl})(input)).rejects.toThrow('provider_outcome_unknown');expect(fetchImpl).toHaveBeenCalledOnce();});

});
