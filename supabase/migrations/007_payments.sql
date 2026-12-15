-- Berrah DM — pay in dinars: receipt upload + admin approval

create table if not exists public.dm_public (
  key text primary key,
  value text not null default '',
  updated_at timestamptz not null default now()
);
alter table public.dm_public enable row level security;
drop policy if exists public_read on public.dm_public;
create policy public_read on public.dm_public for select using (true);
drop policy if exists public_admin on public.dm_public;
create policy public_admin on public.dm_public for all using (public.dm_is_admin()) with check (public.dm_is_admin());
insert into public.dm_public(key, value) values ('pay_instructions', '') on conflict do nothing;

create table if not exists public.dm_payments (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  plan text not null references public.dm_plans(id),
  months int not null default 1 check (months between 1 and 12),
  amount_dzd int not null,
  receipt_path text not null,
  status text not null default 'pending' check (status in ('pending','approved','rejected')),
  note text,
  created_at timestamptz not null default now(),
  decided_at timestamptz
);
alter table public.dm_payments enable row level security;
drop policy if exists pay_read on public.dm_payments;
create policy pay_read on public.dm_payments for select using (user_id = auth.uid() or public.dm_is_admin());
drop policy if exists pay_insert on public.dm_payments;
create policy pay_insert on public.dm_payments for insert with check (user_id = auth.uid() and status = 'pending');

-- the amount always comes from the plan price, never from the client
create or replace function public.dm_payment_amount() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if not public.dm_is_admin() then
    select price_dzd * new.months into new.amount_dzd from public.dm_plans where id = new.plan;
    new.status := 'pending'; new.decided_at := null;
  end if;
  return new;
end $$;
drop trigger if exists dm_payment_amount on public.dm_payments;
create trigger dm_payment_amount before insert on public.dm_payments for each row execute function public.dm_payment_amount();

-- admin decision: approve extends the plan by N months from max(now, current expiry)
create or replace function public.dm_decide_payment(pid uuid, approve boolean, why text default null) returns void
language plpgsql security definer set search_path = public as $$
declare p public.dm_payments; base timestamptz;
begin
  if not public.dm_is_admin() then raise exception 'not_admin'; end if;
  select * into p from public.dm_payments where id = pid for update;
  if p.id is null or p.status <> 'pending' then raise exception 'not_pending'; end if;
  update public.dm_payments set status = case when approve then 'approved' else 'rejected' end, note = why, decided_at = now() where id = pid;
  if approve then
    select greatest(now(), coalesce(case when plan = p.plan then plan_expires_at end, now())) into base from public.dm_profiles where user_id = p.user_id;
    update public.dm_profiles set plan = p.plan, plan_expires_at = coalesce(base, now()) + make_interval(months => p.months) where user_id = p.user_id;
  end if;
end $$;

-- receipts bucket: each user writes and reads only his folder; admin reads all
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('receipts', 'receipts', false, 5242880, array['image/jpeg','image/png','image/webp','application/pdf'])
on conflict (id) do nothing;
drop policy if exists receipts_insert on storage.objects;
create policy receipts_insert on storage.objects for insert to authenticated
  with check (bucket_id = 'receipts' and (storage.foldername(name))[1] = auth.uid()::text);
drop policy if exists receipts_read on storage.objects;
create policy receipts_read on storage.objects for select to authenticated
  using (bucket_id = 'receipts' and ((storage.foldername(name))[1] = auth.uid()::text or public.dm_is_admin()));
