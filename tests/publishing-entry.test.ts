import { readFileSync } from 'node:fs';
import { describe,it,expect } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { createTestAdapter } from './helpers.js';

const source=readFileSync(new URL('../public/publishing-entry.js',import.meta.url),'utf8');
const pure=source.slice(0,source.indexOf('export function initializePublishing')).replaceAll('export ','');
const {readDraft,normalizeDraft,DRAFT_KEY,RETURN_TO}=new Function(pure+';return {readDraft,normalizeDraft,DRAFT_KEY,RETURN_TO};')();
describe('direct Publishing entry',()=>{
 it('restores complete Unicode drafts, media and timing without any network pick',()=>{
  const value={version:1,updatedAt:123,text:'🌺 full text\n'.repeat(600),mediaUrl:'https://example.com/owned-video.mp4',timing:'schedule',scheduledAt:'2026-11-04T12:30',networks:[]};
  const storage={getItem:(key:string)=>key===DRAFT_KEY?JSON.stringify(value):null};
  expect(readDraft(storage)).toEqual(value);
 });
 it('keeps owner drafts and old drafts of unknown ownership out of the public composer',()=>{
  const privateSlots=['sf_publish_draft_v1:owner-a','sf_publish_draft_v1','sf_start_v1'];
  expect(readDraft({getItem:(key:string)=>privateSlots.includes(key)?JSON.stringify({text:'private'}):null})).toBeNull();
 });
 it('treats corrupt storage as missing and ignores unrecognized network identifiers',()=>{
  expect(readDraft({getItem:()=>'{bad'})).toBeNull();
  expect(normalizeDraft({networks:['meta','meta','javascript:bad']})).toMatchObject({networks:['meta']});
 });
 it('sends anonymous entry to guest setup without exposing a sample or private controls',async()=>{
  const app=createApp({apiKeys:['test-key'],adapter:createTestAdapter()});
  const response=await request(app).get('/dashboard/publishing').expect(302);
  expect(response.headers.location).toBe('/dashboard/setup');
  expect(response.text).not.toContain('quick-publish-text');
  expect(response.headers['cache-control']).toBe('no-store');
  const setup=await request(app).get('/dashboard/setup').expect(200);
  expect(setup.text).not.toContain('section-keys');
  expect(setup.text).toContain('/dashboard/setup');
  await request(app).get('/dashboard').expect(401);
  await request(app).get('/dashboard/api-keys').expect(401);
  await request(app).get('/dashboard/accounts').expect(401);
 });
 it('uses the protected real workspace for a valid existing session and clears stale cookies',async()=>{
  const app=createApp({apiKeys:['test-key'],adapter:createTestAdapter()});
  const cookie=(seconds:number)=>'pf_sb_token='+[Buffer.from(JSON.stringify({alg:'none',typ:'JWT'})).toString('base64url'),Buffer.from(JSON.stringify({exp:Math.floor(Date.now()/1000)+seconds,email:'fixture@example.com'})).toString('base64url'),'signature'].join('.');
  const authenticated=await request(app).get('/dashboard/publishing').set('Cookie',cookie(3600)).expect(200);
  expect(authenticated.text).toContain('id="section-publish"');
  expect(authenticated.text).toContain('quickPublish()');
  const stale=await request(app).get('/dashboard/publishing').set('Cookie',cookie(-60)).expect(302);
  expect(stale.text).not.toContain('section-keys');
  expect(String(stale.headers['set-cookie'])).toContain('Max-Age=0');
 });
 it('redirects legacy trial URLs into guest setup',async()=>{
  const app=createApp({apiKeys:['test-key'],adapter:createTestAdapter()});
  const response=await request(app).get('/start').expect(302);
  expect(response.headers.location).toBe('/dashboard/setup');
  for (const path of ['/start.html','/publishing.html']) {
   const legacy=await request(app).get(path).expect(308);
   expect(legacy.headers.location).toBe('/dashboard/setup');
  }
 });
 it('uses the same exact draft contract in public and authenticated Publishing',()=>{
  const dashboard=readFileSync(new URL('../src/dashboard/ui.html',import.meta.url),'utf8');
  const part=dashboard.slice(dashboard.indexOf('      const PUBLISH_DRAFT_KEY ='),dashboard.indexOf('      let connectedSet ='));
  const values=[{version:1,updatedAt:Date.now()-9*86400000,text:'🌺\n'.repeat(1600),mediaUrl:'https://example.com/media.mp4',timing:'schedule',scheduledAt:'2027-01-02T13:30',networks:[]},{version:1,updatedAt:-1,text:'recoverable',networks:['instagram']}];
  for(const value of values){
   const storage={getItem:(key:string)=>key===DRAFT_KEY?JSON.stringify(value):null};
   const readAuthenticated=new Function('localStorage','PLATFORMS',part+'; return readStartHandoff(PUBLIC_DRAFT_KEY);');
   expect(readAuthenticated(storage,[{id:'instagram'}])).toEqual(readDraft(storage));
  }
  expect(RETURN_TO).toBe('/dashboard/publishing?draft=public');
 });
 it('has no publishing, connection, or private account API requests in the anonymous controller',()=>{
  expect(source).not.toMatch(/fetch\(|\/v1\/publish|\/dashboard\/api\/|spa_sb_token/);
  expect(source).toContain("dialog.showModal()");
  expect(source).toContain("document.getElementById('google').addEventListener('click'");
  expect(source).toContain("document.getElementById('email-link').addEventListener('click'");
 });
});
