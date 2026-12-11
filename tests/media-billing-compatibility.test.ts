import {readFileSync} from 'node:fs';
import {describe,it,expect} from 'vitest';
const file=(name:string)=>readFileSync(new URL('./fixtures/'+name,import.meta.url),'utf8');
const base=file('facebook-lifecycle-fulfillment.sql'),overlay=file('media-billing-compatibility.sql');
describe('source-only media billing compatibility composition',()=>{
 it('preserves the original mutation body exactly behind an inaccessible typed alias',()=>{
  const original=base.match(/create function fb_lifecycle_private\.apply_key_mutation\([\s\S]*?end\$\$;/)![0];
  expect(overlay).toContain(original.replace('apply_key_mutation(','apply_key_mutation_before_media_billing('));
  expect(overlay).toContain('create or replace function fb_lifecycle_private.apply_key_mutation(');
  expect(overlay).not.toContain('rename to apply_key_mutation_before_media_billing');
  expect(overlay).toContain('fb_lifecycle_private.apply_key_mutation_before_media_billing(public.api_keys,jsonb,text)');
 });
 it('wires the strict default helper into both contexts and asset_lock, not global owner authority',()=>{
  const media=file('media-operations-integration.sql'),owned=file('facebook-owned-image-comment.sql');
  expect(media.match(/not media_operations_private.asset_authority_current\(o\)/g)).toHaveLength(2);
  expect(owned.match(/not media_operations_private.asset_authority_current\(o\)/g)).toHaveLength(1);
  expect(media).toContain('as $$select media_operations_private.live_owner(o.owner_id,o.epoch)$$;');
  expect(overlay).not.toContain('create or replace function media_operations_private.live_owner');
  expect(overlay).not.toContain('update media_operations_private.asset_origins');
 });
 it('seeds only new reservations and keeps restoration, access and activation closed',()=>{
  expect(overlay).toContain('after insert on media_operations_private.asset_origins');
  expect(overlay).toContain("if tg_op='INSERT' then new.media_incarnation:=gen_random_uuid();");
  expect(overlay).toContain("raise exception 'media_owner_identity_immutable'");
  expect(overlay).not.toMatch(/grant\s+execute/i);
  expect(overlay).not.toMatch(/update\s+.*coverage_complete/i);
  expect(overlay).not.toContain('update fb_lifecycle_private.operations');
  expect(overlay.split('create or replace function fb_lifecycle_private.apply_key_mutation(')[1]).not.toContain('update public.api_keys');
 });
});
