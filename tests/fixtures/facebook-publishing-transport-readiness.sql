-- SOURCE/PREPARATION ONLY. No production migration, adoption or policy installation.
-- The callable transport exists independently of complete writer/adoption coverage.
create function public.fb_publishing_runtime_readiness() returns jsonb
language sql stable security definer set search_path=pg_catalog as $$
 select jsonb_build_object(
  'protocolVersion',1,
  'quota',jsonb_build_object('protocolVersion',1,
   'policyHash',(select policy_hash from publish_quota_private.policy_descriptor where version=1),
   'usageWriteGuard',exists(select 1 from pg_trigger where tgrelid='public.api_keys'::regclass and tgname='publish_quota_usage_guard' and tgenabled='O' and tgfoid='publish_quota_private.usage_guard()'::regprocedure),
   'writersCoordinated',false,'databaseIncarnation',null,'deploymentGeneration',null),
  'firstComment',jsonb_build_object('schemaVersion',1,
   'strictGuards',coalesce((select strict_guards from fb_lifecycle_private.config where singleton),false),
   'coverageComplete',false,'usageWritersCoordinated',false,
   'ownedImageCommentReady',false,'databaseIncarnation',null,'deploymentGeneration',null),
  'activationBlockers',jsonb_build_array('writer_coverage_incomplete','adoption_contract_unavailable'))
$$;
revoke all on function public.fb_publishing_runtime_readiness() from public,anon,authenticated;
grant execute on function public.fb_publishing_runtime_readiness() to service_role;
