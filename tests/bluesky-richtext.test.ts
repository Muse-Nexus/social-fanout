import { describe,expect,it } from 'vitest';
import {blueskyLinkFacets} from '../src/providers/bluesky-richtext.js';
describe('Bluesky native clickable link facets',()=>{
 it('uses UTF-8 offsets after emoji and accented copy, with punctuation outside the link',()=>{
  const text='🌺 Café — details: https://musa.events/event/example?utm_source=socialfanout.';
  const facets=blueskyLinkFacets(text);expect(facets).toHaveLength(1);
  const facet=facets[0]!; const url='https://musa.events/event/example?utm_source=socialfanout';
  expect(Buffer.from(text).subarray(facet.index.byteStart,facet.index.byteEnd).toString()).toBe(url);
  expect(facet.features).toEqual([{$type:'app.bsky.richtext.facet#link',uri:url}]);
 });
 it('preserves separate links and does not invent unresolved mentions or tags',()=>{
  const facets=blueskyLinkFacets('@someone.test #launch https://example.com/a and https://example.org/b');
  expect(facets).toHaveLength(2);expect(facets.flatMap(f=>f.features).every(f=>f.$type==='app.bsky.richtext.facet#link')).toBe(true);
 });
 it('has no facets for plain copy, mention-only text, or nonweb schemes',()=>{
  expect(blueskyLinkFacets('No link @someone.test #launch')).toEqual([]);
  expect(blueskyLinkFacets('javascript:alert(1) file:///tmp/private')).toEqual([]);
 });
 it.each([
  ['🌺 Visit example.com/a.', 'example.com/a', 'https://example.com/a'],
  ['(https://example.com/a)', 'https://example.com/a', 'https://example.com/a'],
  ['https://example.com/a(b)', 'https://example.com/a(b)', 'https://example.com/a(b)'],
  ['https://example.com/a!?', 'https://example.com/a!', 'https://example.com/a!'],
 ])('preserves the prior SDK link boundaries for %s',(text,linked,uri)=>{
  const facets=blueskyLinkFacets(text);expect(facets).toHaveLength(1);
  const facet=facets[0]!;
  expect(Buffer.from(text).subarray(facet.index.byteStart,facet.index.byteEnd).toString()).toBe(linked);
  expect(facet.features).toEqual([{$type:'app.bsky.richtext.facet#link',uri}]);
 });
 it('preserves the previous uppercase-scheme and unknown-TLD exclusions',()=>{
  expect(blueskyLinkFacets('HTTPS://example.com example.invalidsuffix')).toEqual([]);
 });
});
