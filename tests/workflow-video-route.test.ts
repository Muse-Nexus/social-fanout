import request from 'supertest';
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {describe,expect,it} from 'vitest';
import {createApp} from '../src/app.js';
import {createTestAdapter} from './helpers.js';
const data=readFileSync('public/assets/social-fanout-workflow.mp4');
const app=createApp({apiKeys:['synthetic-test-key'],adapter:createTestAdapter()});
const url='/assets/social-fanout-workflow.mp4';
describe('Public workflow video byte ranges',()=>{
 it('serves the welcome MP4 and exact range bytes through the named public handler',async()=>{const bytes=readFileSync('public/assets/social-fanout-welcome.mp4');const full=await request(app).get('/assets/social-fanout-welcome.mp4').expect(200);expect(full.headers['content-type']).toMatch(/^video\/mp4/);expect(full.headers['accept-ranges']).toBe('bytes');expect(full.body.length).toBe(bytes.length);expect(createHash('sha256').update(full.body).digest('hex')).toBe(createHash('sha256').update(bytes).digest('hex'));const r=await request(app).get('/assets/social-fanout-welcome.mp4').set('Range','bytes=0-15').expect(206);expect(r.headers['content-range']).toBe(`bytes 0-15/${bytes.length}`);expect(r.body).toEqual(bytes.subarray(0,16));});
 it('supports welcome suffix/HEAD/416 and serves its captions and poster',async()=>{const url='/assets/social-fanout-welcome.mp4',bytes=readFileSync('public/assets/social-fanout-welcome.mp4');const suffix=await request(app).get(url).set('Range','bytes=-8').expect(206);expect(suffix.body).toEqual(bytes.subarray(-8));const head=await request(app).head(url).expect(200);expect(Number(head.headers['content-length'])).toBe(bytes.length);expect(head.text).toBeUndefined();const invalid=await request(app).get(url).set('Range',`bytes=${bytes.length}-`).expect(416);expect(invalid.headers['content-range']).toBe(`bytes */${bytes.length}`);const captions=await request(app).get('/assets/social-fanout-welcome.en.vtt').expect(200);expect(captions.headers['content-type']).toMatch(/^text\/vtt/);expect(captions.text).toBe(readFileSync('public/assets/social-fanout-welcome.en.vtt','utf8'));const poster=await request(app).head('/assets/social-fanout-welcome-poster.jpg').expect(200);expect(poster.headers['content-type']).toMatch(/^image\/jpeg/);});
 it('supports WebM playback with exact range bytes',async()=>{const bytes=readFileSync('public/assets/social-fanout-workflow.webm');const r=await request(app).get('/assets/social-fanout-workflow.webm').set('Range','bytes=0-15').expect(206);expect(r.headers['content-type']).toMatch(/^video\/webm/);expect(r.headers['content-range']).toBe(`bytes 0-15/${bytes.length}`);expect(r.body).toEqual(bytes.subarray(0,16));});
 it('serves the exact full asset and type', async () => {
  const response = await request(app).get(url).expect(200);
  expect(response.headers['content-type']).toMatch(/^video\/mp4/);
  expect(response.headers['accept-ranges']).toBe('bytes');
  expect(Buffer.compare(response.body, data)).toBe(0);
 });
 it('serves the requested first two bytes',async()=>{const r=await request(app).get(url).set('Range','bytes=0-1').expect(206);expect(r.headers['content-range']).toBe(`bytes 0-1/${data.length}`);expect(r.body).toEqual(data.subarray(0,2));});
 it('supports suffix range and HEAD without a response body',async()=>{const r=await request(app).get(url).set('Range','bytes=-8').expect(206);expect(r.body).toEqual(data.subarray(-8));const h=await request(app).head(url).expect(200);expect(Number(h.headers['content-length'])).toBe(data.length);expect(h.text).toBeUndefined();});
 it('rejects unsatisfiable ranges and retains other static range policy',async()=>{const r=await request(app).get(url).set('Range',`bytes=${data.length}-`).expect(416);expect(r.headers['content-range']).toBe(`bytes */${data.length}`);const css=await request(app).get('/inked.css').set('Range','bytes=0-1').expect(200);expect(css.headers['content-range']).toBeUndefined();});
});
