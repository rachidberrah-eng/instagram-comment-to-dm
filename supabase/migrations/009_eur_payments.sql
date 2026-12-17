-- Berrah DM — accept euros as well as dinars
alter table public.dm_plans add column if not exists price_eur numeric(10,2) not null default 0;
update public.dm_plans set price_eur = case id when 'pro' then 9 when 'business' then 24 else 0 end where price_eur = 0;

alter table public.dm_payments add column if not exists currency text not null default 'DZD';
alter table public.dm_payments drop constraint if exists dm_payments_currency_chk;
alter table public.dm_payments add constraint dm_payments_currency_chk check (currency in ('DZD','EUR'));
alter table public.dm_payments add column if not exists amount_eur numeric(10,2);

insert into public.dm_public(key, value) values ('pay_instructions_eur', '') on conflict do nothing;

-- the amount always comes from the plan price, never from the client
create or replace function public.dm_payment_amount() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if not public.dm_is_admin() then
    if new.currency = 'EUR' then
      select price_eur * new.months into new.amount_eur from public.dm_plans where id = new.plan;
      new.amount_dzd := 0;
    else
      new.currency := 'DZD'; new.amount_eur := null;
      select price_dzd * new.months into new.amount_dzd from public.dm_plans where id = new.plan;
    end if;
    new.status := 'pending'; new.decided_at := null;
  end if;
  return new;
end $$;
