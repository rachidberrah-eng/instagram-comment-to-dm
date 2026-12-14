-- Berrah Tube: allow the admin to store the YouTube Data API key and the Gemini key.
create or replace function public.dm_set_setting(k text, v text) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not public.dm_is_admin() then raise exception 'not_admin'; end if;
  if k not in ('ig_app_secret', 'yt_api_key', 'gemini_api_key', 'gemini_model') then raise exception 'unknown_setting'; end if;
  insert into public.dm_settings(key, value, updated_at) values (k, v, now())
  on conflict (key) do update set value = excluded.value, updated_at = now();
end $$;
revoke all on function public.dm_set_setting(text, text) from public, anon;
grant execute on function public.dm_set_setting(text, text) to authenticated;

-- Small cache so repeated lookups do not burn the YouTube quota.
create table if not exists public.yt_cache (
  key text primary key,
  value jsonb not null,
  created_at timestamptz not null default now()
);
alter table public.yt_cache enable row level security; -- no policies: service role only
