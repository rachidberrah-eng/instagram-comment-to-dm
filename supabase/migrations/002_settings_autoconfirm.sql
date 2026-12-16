-- Admin-saved settings (Instagram app secret) and auto-confirmation of new accounts
create table if not exists public.dm_settings (key text primary key, value text not null, updated_at timestamptz not null default now());
alter table public.dm_settings enable row level security; -- no policies: service role only

create or replace function public.dm_set_setting(k text, v text) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not public.dm_is_admin() then raise exception 'not_admin'; end if;
  if k not in ('ig_app_secret') then raise exception 'unknown_setting'; end if;
  insert into public.dm_settings(key, value, updated_at) values (k, v, now())
  on conflict (key) do update set value = excluded.value, updated_at = now();
end $$;
revoke all on function public.dm_set_setting(text, text) from public, anon;
grant execute on function public.dm_set_setting(text, text) to authenticated;

create or replace function public.dm_setting_status() returns table(key text, is_set boolean, updated_at timestamptz)
language sql stable security definer set search_path = public as $$
  select s.key, true, s.updated_at from public.dm_settings s where public.dm_is_admin()
$$;
grant execute on function public.dm_setting_status() to authenticated;

create or replace function public.dm_autoconfirm() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.email_confirmed_at is null then new.email_confirmed_at := now(); end if;
  return new;
end $$;
drop trigger if exists dm_autoconfirm on auth.users;
create trigger dm_autoconfirm before insert on auth.users for each row execute function public.dm_autoconfirm();
