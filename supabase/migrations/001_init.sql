-- Berrah DM — schema (multi-tenant, RLS)
-- Every customer = a Supabase Auth user. Tokens are kept in a table with NO client policies
-- (only the service role used by Edge Functions can read them).

create extension if not exists pgcrypto;

-- ---------- plans & profiles ----------
create table if not exists public.dm_plans (
  id text primary key,
  name text not null,
  monthly_contacts int not null,          -- active contacts per calendar month
  max_accounts int not null default 1,
  max_automations int not null default 3,
  follow_gate boolean not null default true,
  price_dzd int not null default 0
);

insert into public.dm_plans (id, name, monthly_contacts, max_accounts, max_automations, follow_gate, price_dzd) values
  ('free',     'مجاني',     100,   1, 3,   true, 0),
  ('pro',      'احترافي',   3000,  1, 50,  true, 1000),
  ('business', 'أعمال',     20000, 5, 500, true, 2500)
on conflict (id) do nothing;

create table if not exists public.dm_profiles (
  user_id uuid primary key references auth.users(id) on delete cascade,
  full_name text,
  email text,
  plan text not null default 'free' references public.dm_plans(id),
  plan_expires_at timestamptz,
  is_admin boolean not null default false,
  created_at timestamptz not null default now()
);

create or replace function public.dm_handle_new_user() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  insert into public.dm_profiles (user_id, full_name, email)
  values (new.id, coalesce(new.raw_user_meta_data->>'full_name', ''), new.email)
  on conflict do nothing;
  return new;
end $$;

drop trigger if exists dm_on_auth_user_created on auth.users;
create trigger dm_on_auth_user_created after insert on auth.users
  for each row execute function public.dm_handle_new_user();

-- ---------- connected Instagram accounts ----------
create table if not exists public.dm_accounts (
  id uuid primary key default gen_random_uuid(),
  owner uuid not null references auth.users(id) on delete cascade,
  ig_user_id text not null unique,        -- id used in webhooks (entry.id)
  username text,
  profile_picture_url text,
  connected_at timestamptz not null default now(),
  status text not null default 'active'   -- active | expired | disconnected
);

create table if not exists public.dm_tokens (
  account_id uuid primary key references public.dm_accounts(id) on delete cascade,
  access_token text not null,
  expires_at timestamptz,
  refreshed_at timestamptz not null default now()
);

create table if not exists public.dm_oauth_states (
  nonce text primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  created_at timestamptz not null default now()
);

-- ---------- automations ----------
create table if not exists public.dm_automations (
  id uuid primary key default gen_random_uuid(),
  account_id uuid not null references public.dm_accounts(id) on delete cascade,
  name text not null default 'أتمتة جديدة',
  active boolean not null default true,
  media_id text,                           -- null = all posts and reels
  media_permalink text,
  media_thumb text,
  keywords text[] not null default '{}',   -- empty = any comment
  match_mode text not null default 'contains' check (match_mode in ('contains','exact','any')),
  dm_trigger boolean not null default false, -- also trigger when the keyword is sent in DM
  public_replies text[] not null default '{}',
  opening_message text not null default 'مرحبًا 👋 شكرًا على تعليقك! اضغط الزر لتحصل على الرابط.',
  opening_button text not null default 'أرسل لي الرابط',
  require_follow boolean not null default true,
  follow_message text not null default 'يبدو أنك لا تتابع الحساب بعد 🙂 تابعنا ثم اضغط الزر من جديد.',
  follow_button text not null default 'تابعت ✅',
  link_message text not null default 'تفضل الرابط 👇',
  link_url text not null default '',
  link_button text not null default 'فتح الرابط',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists dm_automations_account_idx on public.dm_automations(account_id);

-- ---------- contacts & events ----------
create table if not exists public.dm_contacts (
  account_id uuid not null references public.dm_accounts(id) on delete cascade,
  igsid text not null,
  username text,
  is_follower boolean,
  first_seen timestamptz not null default now(),
  last_seen timestamptz not null default now(),
  primary key (account_id, igsid)
);

create table if not exists public.dm_events (
  id bigserial primary key,
  account_id uuid not null references public.dm_accounts(id) on delete cascade,
  automation_id uuid references public.dm_automations(id) on delete set null,
  igsid text,
  comment_id text,
  kind text not null,   -- comment | opening_sent | public_reply | follow_prompt | link_sent | limit | error
  detail text,
  created_at timestamptz not null default now()
);
create index if not exists dm_events_account_idx on public.dm_events(account_id, created_at desc);
create unique index if not exists dm_events_comment_once on public.dm_events(comment_id) where kind = 'comment';

-- monthly active contacts (for plan limits & billing)
create or replace view public.dm_usage with (security_invoker = true) as
select a.owner, a.id as account_id,
       count(distinct e.igsid) filter (where e.created_at >= date_trunc('month', now())
                                         and e.kind in ('opening_sent','follow_prompt','link_sent')) as contacts_this_month,
       count(*) filter (where e.kind = 'link_sent') as links_sent,
       count(*) filter (where e.kind = 'comment') as comments
from public.dm_accounts a
left join public.dm_events e on e.account_id = a.id
group by a.owner, a.id;

-- ---------- RLS ----------
alter table public.dm_plans enable row level security;
alter table public.dm_profiles enable row level security;
alter table public.dm_accounts enable row level security;
alter table public.dm_tokens enable row level security;        -- no policies: service role only
alter table public.dm_oauth_states enable row level security;  -- no policies: service role only
alter table public.dm_automations enable row level security;
alter table public.dm_contacts enable row level security;
alter table public.dm_events enable row level security;

create or replace function public.dm_is_admin() returns boolean
language sql stable security definer set search_path = public as $$
  select coalesce((select is_admin from public.dm_profiles where user_id = auth.uid()), false)
$$;

create or replace function public.dm_owns(acc uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.dm_accounts where id = acc and owner = auth.uid())
$$;

drop policy if exists plans_read on public.dm_plans;
create policy plans_read on public.dm_plans for select using (true);

drop policy if exists profiles_self on public.dm_profiles;
create policy profiles_self on public.dm_profiles for select using (user_id = auth.uid() or public.dm_is_admin());
drop policy if exists profiles_admin_upd on public.dm_profiles;
create policy profiles_admin_upd on public.dm_profiles for update using (public.dm_is_admin());
-- a user may edit only his name (plan/is_admin are protected by the trigger below)
drop policy if exists profiles_self_upd on public.dm_profiles;
create policy profiles_self_upd on public.dm_profiles for update using (user_id = auth.uid());

create or replace function public.dm_protect_profile() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if not public.dm_is_admin() and auth.uid() is not null then
    new.plan := old.plan; new.plan_expires_at := old.plan_expires_at; new.is_admin := old.is_admin;
  end if;
  return new;
end $$;
drop trigger if exists dm_protect_profile on public.dm_profiles;
create trigger dm_protect_profile before update on public.dm_profiles
  for each row execute function public.dm_protect_profile();

drop policy if exists accounts_owner on public.dm_accounts;
create policy accounts_owner on public.dm_accounts for select using (owner = auth.uid() or public.dm_is_admin());

drop policy if exists automations_owner on public.dm_automations;
create policy automations_owner on public.dm_automations for all
  using (public.dm_owns(account_id)) with check (public.dm_owns(account_id));

drop policy if exists contacts_owner on public.dm_contacts;
create policy contacts_owner on public.dm_contacts for select using (public.dm_owns(account_id));

drop policy if exists events_owner on public.dm_events;
create policy events_owner on public.dm_events for select using (public.dm_owns(account_id));

-- enforce max_automations per plan
create or replace function public.dm_check_automation_limit() returns trigger
language plpgsql security definer set search_path = public as $$
declare lim int; n int;
begin
  select p.max_automations into lim from public.dm_accounts a
    join public.dm_profiles pr on pr.user_id = a.owner
    join public.dm_plans p on p.id = pr.plan
   where a.id = new.account_id;
  select count(*) into n from public.dm_automations where account_id = new.account_id;
  if lim is not null and n >= lim then
    raise exception 'automation_limit' using hint = 'رقّ خطتك لإضافة أتمتات أخرى';
  end if;
  return new;
end $$;
drop trigger if exists dm_automation_limit on public.dm_automations;
create trigger dm_automation_limit before insert on public.dm_automations
  for each row execute function public.dm_check_automation_limit();
