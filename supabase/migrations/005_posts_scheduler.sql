-- Berrah DM: Instagram publishing + scheduling (Metricool-like).
create table if not exists public.dm_posts (
  id uuid primary key default gen_random_uuid(),
  account_id uuid not null references public.dm_accounts(id) on delete cascade,
  media_path text not null,            -- object in the private "posts" bucket
  media_type text not null default 'REELS',
  caption text default '',
  share_to_feed boolean not null default true,
  scheduled_at timestamptz not null default now(),
  status text not null default 'scheduled', -- scheduled | processing | published | error | canceled
  container_id text,
  ig_media_id text,
  permalink text,
  error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists dm_posts_due on public.dm_posts(status, scheduled_at);
alter table public.dm_posts enable row level security;
drop policy if exists posts_owner on public.dm_posts;
create policy posts_owner on public.dm_posts for select using (public.dm_owns(account_id));

insert into storage.buckets (id, name, public, file_size_limit) values ('posts', 'posts', false, 104857600)
on conflict (id) do nothing;

create extension if not exists pg_net;
create extension if not exists pg_cron;
-- The cron job (every 5 minutes) is created separately with the shared secret, see the deploy notes.
