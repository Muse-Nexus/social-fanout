-- Brand labels for connections.
--
-- Lets agencies tag each connection with a human-friendly label
-- and an optional color swatch (hex like "#c8440a"). Optional metadata
-- jsonb is a small open field for additional brand context.

alter table public.connections
  add column if not exists brand_label text,
  add column if not exists brand_color text,
  add column if not exists brand_metadata jsonb;

create index if not exists connections_brand_label_idx
  on public.connections (brand_label)
  where brand_label is not null;
