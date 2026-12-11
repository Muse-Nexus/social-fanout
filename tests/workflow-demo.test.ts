import { readFileSync, statSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
const html = readFileSync('public/index.html','utf8');
const source = readFileSync('public/workflow-demo.js','utf8');
describe('Optional real workflow demo', () => {
 it('is user initiated, captioned in the video and honestly described', () => {
  const video = html.match(/<video id="workflow-demo-video"[^>]*>/)![0];
  expect(video).toContain('controls');expect(video).toContain('playsinline');expect(video).toContain('preload="none"');
  expect(video).not.toMatch(/autoplay|loop/);
  expect(html).toContain('/assets/social-fanout-workflow.webm?v=20261101-fanout-2');
  expect(html).toContain('/assets/social-fanout-workflow.mp4?v=20261101-fanout-2');
  expect(html).toContain('/assets/workflow-demo-poster.jpg?v=20261101-fanout-2');
  expect(html).toContain('illustrative preview, not a real send');
  expect(html).toContain('type="video/mp4"');
  expect(html).toContain('<details class="workflow-demo" id="workflow-demo">');
  expect(html).toContain('No posts are sent');expect(html).toContain('Media support varies by destination');
  expect(html).toContain('Watch the 23-second workflow');
  expect(html).toContain('/workflow-demo.js?v=20261101-1');
  expect(statSync('public/assets/social-fanout-workflow.mp4').size).toBeLessThan(1000000);
  expect(statSync('public/assets/workflow-demo-poster.jpg').size).toBeGreaterThan(1000);
 });
 it('pauses competing motion but never resumes it automatically', () => {
  const handlers:any={};let clicks=0,pauses=0;
  const disclosure:any={open:true,addEventListener:(n:string,f:any)=>handlers[n]=f};
  const video={addEventListener:(n:string,f:any)=>handlers[n]=f,pause:()=>pauses++};
  const motion:any={disabled:false,getAttribute:()=> 'false',click:()=>clicks++};
  const document:any={hidden:false,getElementById:(id:string)=>({'workflow-demo':disclosure,'workflow-demo-video':video,'turnstile-toggle':motion}[id]),addEventListener:(n:string,f:any)=>handlers[n]=f};
  runInNewContext(source,{document});handlers.play();expect(clicks).toBe(1);
  motion.getAttribute=()=> 'true';handlers.play();expect(clicks).toBe(1);
  motion.disabled=true;motion.getAttribute=()=> 'false';handlers.play();expect(clicks).toBe(1);
  disclosure.open=false;handlers.toggle();expect(pauses).toBe(1);
  document.hidden=true;handlers.visibilitychange();expect(pauses).toBe(2);
 });
});
