-- D-179 합배송 그룹과 배송비 정산액 (2026-12-08)
-- 최현민 두 매장: 사업자, 계정은 따로이고 배송지와 송장은 하나. 코드: lib/ship-group.ts
-- 두 표 모두 service-role(서버)만 읽고 쓴다. RLS 켜고 정책 0개 + anon, authenticated 권한 회수(supabase-default-grants-trap).
begin;

create table if not exists public.ship_group_member (
  profile_id uuid primary key references public.profiles(id) on delete cascade,
  group_key  text not null,
  created_at timestamptz not null default now()
);

create table if not exists public.shipping_credit (
  id              uuid primary key default gen_random_uuid(),
  profile_id      uuid not null references public.profiles(id),
  amount          integer not null check (amount > 0),
  source_order_id uuid not null unique references public.orders(id),  -- 같은 주문으로 두 번 생기지 않게
  used_order_id   uuid references public.orders(id),
  used_at         timestamptz,
  created_at      timestamptz not null default now()
);
create index if not exists shipping_credit_open_idx on public.shipping_credit(profile_id) where used_order_id is null;

alter table public.ship_group_member enable row level security;
alter table public.shipping_credit   enable row level security;
revoke all on public.ship_group_member, public.shipping_credit from anon, authenticated, public;

-- 헨릭 카페(기존 계정). 신규 매장 계정은 가입 후 같은 group_key 로 한 줄 추가한다:
-- insert into public.ship_group_member(profile_id, group_key) values ('<신규 매장 profile_id>', 'choi');
insert into public.ship_group_member(profile_id, group_key)
values ('86e57030-1aa6-4ce4-b6ee-dfa8b9c6f0e2', 'choi')
on conflict (profile_id) do nothing;

commit;

-- 검증(전부 false, 0 이어야 함)
-- select has_table_privilege('anon','public.shipping_credit','select'), has_table_privilege('authenticated','public.shipping_credit','select'),
--        has_table_privilege('anon','public.ship_group_member','select'), has_table_privilege('authenticated','public.ship_group_member','select');
-- select count(*) from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='public' and c.relkind='r' and c.relrowsecurity=false;
