-- Berrah DM — unified inbox + AI assistant

-- every DM in and out, all platforms (instagram | facebook | whatsapp | tiktok)
create table if not exists public.dm_messages (
  id bigserial primary key,
  account_id uuid not null references public.dm_accounts(id) on delete cascade,
  peer_id text not null,                 -- IGSID / PSID / phone / open_id of the other person
  direction text not null check (direction in ('in','out')),
  sender text not null default 'user' check (sender in ('user','auto','ai','human')),
  text text not null default '',
  mid text,                              -- platform message id (dedupe)
  created_at timestamptz not null default now()
);
create unique index if not exists dm_messages_mid on public.dm_messages(mid) where mid is not null;
create index if not exists dm_messages_thread on public.dm_messages(account_id, peer_id, created_at desc);

-- per-account AI assistant settings
create table if not exists public.dm_ai (
  account_id uuid primary key references public.dm_accounts(id) on delete cascade,
  enabled boolean not null default false,
  knowledge text not null default '',
  handoff_keywords text[] not null default '{إنسان,موظف,الأستاذ}',
  updated_at timestamptz not null default now()
);

-- a human reply pauses the AI for this person
alter table public.dm_contacts add column if not exists ai_paused_until timestamptz;
alter table public.dm_contacts add column if not exists needs_human boolean not null default false;

alter table public.dm_messages enable row level security;
alter table public.dm_ai enable row level security;

drop policy if exists messages_owner on public.dm_messages;
create policy messages_owner on public.dm_messages for select using (public.dm_owns(account_id));

drop policy if exists ai_owner on public.dm_ai;
create policy ai_owner on public.dm_ai for all using (public.dm_owns(account_id)) with check (public.dm_owns(account_id));

-- conversation list for the inbox
create or replace view public.dm_threads with (security_invoker = true) as
select distinct on (m.account_id, m.peer_id)
  m.account_id, m.peer_id, a.platform, c.username, c.needs_human,
  m.text as last_text, m.direction as last_direction, m.sender as last_sender, m.created_at as last_at
from public.dm_messages m
join public.dm_accounts a on a.id = m.account_id
left join public.dm_contacts c on c.account_id = m.account_id and c.igsid = m.peer_id
order by m.account_id, m.peer_id, m.created_at desc;
