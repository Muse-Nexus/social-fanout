-- Remove Pinterest API-derived profile metadata retained by older OAuth grants.
-- Social Fanout now stores only the credentials needed to list Boards and
-- create Pins. Local connection labels remain unique without using Pinterest
-- usernames or website URLs.

update public.connections
set
  handle = 'Pinterest account ' || left(id::text, 8),
  credentials = credentials - 'user',
  updated_at = now()
where provider = 'pinterest';

with newest_per_key as (
  select distinct on (api_key_id) id
  from public.connections
  where provider = 'pinterest' and status = 'active'
  order by api_key_id, created_at desc, id desc
)
update public.connections as connections
set
  handle = 'Pinterest account',
  updated_at = now()
from newest_per_key
where connections.id = newest_per_key.id;
