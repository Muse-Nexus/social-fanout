import {readFileSync} from 'node:fs';import {runInNewContext} from 'node:vm';import {it,expect} from 'vitest';import {mediaUploadDestinationRules} from '../src/lib/media-upload-destination-rules.js';
const c:any={};runInNewContext(readFileSync('public/media-upload-preflight.js','utf8'),c);const check=c.SocialFanoutMediaPreflight.check,rules=mediaUploadDestinationRules();
it('surfaces Bluesky size and Instagram JPEG limits before uploading any bytes',()=>{expect(check([{mime:'image/png',bytes:1000001}],[{provider:'bluesky',platform:'bluesky',label:'Bluesky'},{provider:'instagram',platform:'instagram',label:'Instagram'}],rules)).toMatchObject({ok:false,errors:[expect.stringContaining('1,000,000'),expect.stringContaining('JPEG only')]});});
it('allows a compatible batch and rejects unknown/expiring embed destinations',()=>{expect(check([{mime:'image/jpeg',bytes:999999}],[{provider:'bluesky',platform:'bluesky'},{provider:'instagram',platform:'instagram'}],rules).ok).toBe(true);for(const provider of ['reddit','discord','tiktok','unknown'])expect(check([{mime:'image/jpeg',bytes:100}],[{provider,platform:provider}],rules).ok).toBe(false);});
it('rejects mixed video/image, over-cardinality and empty selection',()=>{expect(check([{mime:'video/mp4',bytes:100},{mime:'image/jpeg',bytes:100}],[{provider:'meta',platform:'facebook'}],rules).ok).toBe(false);expect(check([{mime:'image/jpeg',bytes:100},{mime:'image/jpeg',bytes:100}],[{provider:'instagram',platform:'instagram'}],rules).ok).toBe(false);expect(check([{mime:'image/jpeg',bytes:100}],[],rules).ok).toBe(false);});
it('keeps private Threads uploads at one image when the URL adapter supports video and carousels', () => {
  expect(rules.find(({ provider, platform }) => provider === 'threads' && platform === 'threads'))
    .toMatchObject({ imageMaxCount: 1, videoMaxCount: 0 });
});

it('preserves LinkedIn private upload preflight when ordinary URL publishing supports 20 images', () => {
  expect(rules.find(({ provider, platform }) => provider === 'linkedin' && platform === 'linkedin'))
    .toMatchObject({ imageMaxCount: 9, videoMaxCount: 0 });
});
