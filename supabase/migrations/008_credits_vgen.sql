-- Berrah DM — credits wallet + AI video generation (fal.ai)

-- settings: allow the fal.ai key
create or replace function public.dm_set_setting(k text, v text) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not public.dm_is_admin() then raise exception 'not_admin'; end if;
  if k not in ('ig_app_secret', 'fb_app_secret', 'yt_api_key', 'gemini_api_key', 'gemini_model', 'kaggle_username', 'kaggle_token', 'fal_key') then raise exception 'unknown_setting'; end if;
  insert into public.dm_settings(key, value, updated_at) values (k, v, now())
  on conflict (key) do update set value = excluded.value, updated_at = now();
end $$;

-- wallet
create table if not exists public.dm_credits (
  user_id uuid primary key references auth.users(id) on delete cascade,
  balance int not null default 0 check (balance >= 0),
  updated_at timestamptz not null default now()
);
create table if not exists public.dm_credit_tx (
  id bigserial primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  delta int not null,
  reason text not null,          -- purchase | generate | refund | gift
  ref text,
  created_at timestamptz not null default now()
);
create index if not exists dm_credit_tx_u on public.dm_credit_tx(user_id, created_at desc);
alter table public.dm_credits enable row level security;
alter table public.dm_credit_tx enable row level security;
drop policy if exists credits_read on public.dm_credits;
create policy credits_read on public.dm_credits for select using (user_id = auth.uid() or public.dm_is_admin());
drop policy if exists credit_tx_read on public.dm_credit_tx;
create policy credit_tx_read on public.dm_credit_tx for select using (user_id = auth.uid() or public.dm_is_admin());

-- only server code (service role) or admin changes balances
create or replace function public.dm_credit_add(uid uuid, amount int, why text, refid text default null) returns int
language plpgsql security definer set search_path = public as $$
declare b int;
begin
  if auth.role() <> 'service_role' and not public.dm_is_admin() then raise exception 'not_allowed'; end if;
  insert into public.dm_credits(user_id, balance) values (uid, 0) on conflict do nothing;
  select balance into b from public.dm_credits where user_id = uid for update;
  if b + amount < 0 then raise exception 'not_enough_credits'; end if;
  update public.dm_credits set balance = balance + amount, updated_at = now() where user_id = uid returning balance into b;
  insert into public.dm_credit_tx(user_id, delta, reason, ref) values (uid, amount, why, refid);
  return b;
end $$;
revoke all on function public.dm_credit_add(uuid, int, text, text) from public, anon;
grant execute on function public.dm_credit_add(uuid, int, text, text) to authenticated, service_role;

-- credit packs (admin edits prices)
create table if not exists public.dm_credit_packs (
  id text primary key,
  name text not null,
  credits int not null check (credits > 0),
  price_dzd int not null check (price_dzd > 0),
  sort int not null default 0,
  active boolean not null default true
);
alter table public.dm_credit_packs enable row level security;
drop policy if exists packs_read on public.dm_credit_packs;
create policy packs_read on public.dm_credit_packs for select using (true);
drop policy if exists packs_admin on public.dm_credit_packs;
create policy packs_admin on public.dm_credit_packs for all using (public.dm_is_admin()) with check (public.dm_is_admin());
insert into public.dm_credit_packs(id, name, credits, price_dzd, sort) values
  ('p50', 'باقة البداية', 50, 1000, 1),
  ('p150', 'باقة المبدع', 150, 2500, 2),
  ('p400', 'باقة المحترف', 400, 6000, 3)
on conflict (id) do nothing;

-- credit orders paid by receipt (same receipts bucket as subscriptions)
create table if not exists public.dm_credit_orders (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  pack_id text not null references public.dm_credit_packs(id),
  credits int not null default 0,
  amount_dzd int not null default 0,
  receipt_path text not null,
  status text not null default 'pending' check (status in ('pending','approved','rejected')),
  note text,
  created_at timestamptz not null default now(),
  decided_at timestamptz
);
alter table public.dm_credit_orders enable row level security;
drop policy if exists corders_read on public.dm_credit_orders;
create policy corders_read on public.dm_credit_orders for select using (user_id = auth.uid() or public.dm_is_admin());
drop policy if exists corders_insert on public.dm_credit_orders;
create policy corders_insert on public.dm_credit_orders for insert with check (user_id = auth.uid());

create or replace function public.dm_credit_order_fill() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if not public.dm_is_admin() then
    select credits, price_dzd into new.credits, new.amount_dzd from public.dm_credit_packs where id = new.pack_id and active;
    if new.credits is null then raise exception 'bad_pack'; end if;
    new.status := 'pending'; new.decided_at := null; new.note := null;
  end if;
  return new;
end $$;
drop trigger if exists dm_credit_order_fill on public.dm_credit_orders;
create trigger dm_credit_order_fill before insert on public.dm_credit_orders for each row execute function public.dm_credit_order_fill();

create or replace function public.dm_decide_credit_order(oid uuid, approve boolean, why text default null) returns void
language plpgsql security definer set search_path = public as $$
declare o public.dm_credit_orders;
begin
  if not public.dm_is_admin() then raise exception 'not_admin'; end if;
  select * into o from public.dm_credit_orders where id = oid for update;
  if o.id is null or o.status <> 'pending' then raise exception 'not_pending'; end if;
  update public.dm_credit_orders set status = case when approve then 'approved' else 'rejected' end, note = why, decided_at = now() where id = oid;
  if approve then perform public.dm_credit_add(o.user_id, o.credits, 'purchase', o.id::text); end if;
end $$;
grant execute on function public.dm_decide_credit_order(uuid, boolean, text) to authenticated;

-- video models and their credit price (admin edits)
create table if not exists public.vg_models (
  id text primary key,
  name text not null,
  t2v text,                      -- fal endpoint for text → video
  i2v text,                      -- fal endpoint for image → video
  durations int[] not null,      -- allowed seconds
  credits_per_sec numeric not null,
  note text,
  sort int not null default 0,
  active boolean not null default true
);
alter table public.vg_models enable row level security;
drop policy if exists vgm_read on public.vg_models;
create policy vgm_read on public.vg_models for select using (true);
drop policy if exists vgm_admin on public.vg_models;
create policy vgm_admin on public.vg_models for all using (public.dm_is_admin()) with check (public.dm_is_admin());
insert into public.vg_models(id, name, t2v, i2v, durations, credits_per_sec, note, sort) values
  ('hailuo02', 'MiniMax Hailuo 02 — اقتصادي 768p', 'fal-ai/minimax/hailuo-02/standard/text-to-video', 'fal-ai/minimax/hailuo-02/standard/image-to-video', '{6,10}', 1.5, 'سريع ورخيص، جيد للريلز', 1),
  ('kling25', 'Kling 2.5 Turbo Pro — احترافي', 'fal-ai/kling-video/v2.5-turbo/pro/text-to-video', 'fal-ai/kling-video/v2.5-turbo/pro/image-to-video', '{5,10}', 2.5, 'حركة سينمائية وواقعية عالية', 2),
  ('kling3', 'Kling 3 Pro — أعلى جودة', 'fal-ai/kling-video/v3/pro/text-to-video', 'fal-ai/kling-video/v3/pro/image-to-video', '{5,10}', 5, 'للإعلانات المهمة', 3)
on conflict (id) do nothing;

-- projects: one idea → several shots → one merged video
create table if not exists public.vg_projects (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  title text not null default '',
  idea text not null default '',
  model_id text not null references public.vg_models(id),
  aspect text not null default '9:16',
  ref_paths text[] not null default '{}',     -- reference images in vg-refs bucket
  shots jsonb not null default '[]'::jsonb,   -- [{n,prompt,line,sec,status,req,status_url,response_url,url,cost,error}]
  merge jsonb,                                -- {status,req,status_url,response_url,url}
  status text not null default 'draft',       -- draft | rendering | ready | merged
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists vg_projects_u on public.vg_projects(user_id, created_at desc);
alter table public.vg_projects enable row level security;
drop policy if exists vgp_read on public.vg_projects;
create policy vgp_read on public.vg_projects for select using (user_id = auth.uid() or public.dm_is_admin());

-- reference images (private; fal reads them through signed links)
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('vg-refs', 'vg-refs', false, 8388608, array['image/jpeg','image/png','image/webp'])
on conflict (id) do nothing;
drop policy if exists vgrefs_insert on storage.objects;
create policy vgrefs_insert on storage.objects for insert to authenticated
  with check (bucket_id = 'vg-refs' and (storage.foldername(name))[1] = auth.uid()::text);
drop policy if exists vgrefs_read on storage.objects;
create policy vgrefs_read on storage.objects for select to authenticated
  using (bucket_id = 'vg-refs' and ((storage.foldername(name))[1] = auth.uid()::text or public.dm_is_admin()));
