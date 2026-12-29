-- Berrah DM — upload videos to the customer's own YouTube channel (YouTube Data API v3, OAuth).
-- The refresh token stays server-side (service role only); the browser only ever gets a 1-hour access token for its own channel.

-- admin settings: Google OAuth client (from Google Cloud Console)
create or replace function public.dm_set_setting(k text, v text) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not public.dm_is_admin() then raise exception 'not_admin'; end if;
  if k not in ('ig_app_secret', 'fb_app_secret', 'yt_api_key', 'gemini_api_key', 'gemini_model', 'kaggle_username', 'kaggle_token', 'fal_key',
               'google_client_id', 'google_client_secret') then raise exception 'unknown_setting'; end if;
  insert into public.dm_settings(key, value, updated_at) values (k, v, now())
  on conflict (key) do update set value = excluded.value, updated_at = now();
end $$;
grant execute on function public.dm_set_setting(text, text) to authenticated;

-- connected YouTube channels (one owner per channel)
create table if not exists public.dm_yt_channels (
  id uuid primary key default gen_random_uuid(),
  owner uuid not null references auth.users(id) on delete cascade,
  channel_id text not null unique,
  title text,
  thumbnail text,
  refresh_token text not null,
  status text not null default 'active' check (status in ('active','revoked')),
  connected_at timestamptz not null default now()
);
alter table public.dm_yt_channels enable row level security;   -- no policies: service role only (holds refresh tokens)

-- upload log (quota accounting + history shown to the owner)
create table if not exists public.dm_yt_uploads (
  id bigserial primary key,
  owner uuid not null references auth.users(id) on delete cascade,
  channel_id text not null,
  video_id text,
  title text not null,
  privacy text not null,
  bytes bigint,
  status text not null default 'started' check (status in ('started','done','failed')),
  privacy_after text,
  created_at timestamptz not null default now()
);
create index if not exists dm_yt_uploads_owner on public.dm_yt_uploads(owner, created_at desc);
alter table public.dm_yt_uploads enable row level security;
drop policy if exists dm_yt_uploads_own on public.dm_yt_uploads;
create policy dm_yt_uploads_own on public.dm_yt_uploads for select to authenticated using (owner = auth.uid());
revoke insert, update, delete on public.dm_yt_uploads from anon, authenticated;
