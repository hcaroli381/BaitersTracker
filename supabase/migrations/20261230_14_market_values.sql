-- ============================================================
-- BaitersTracker · 12 · Valor de mercado de jugadores (Opción A)
--
-- Sistema de valor de mercado tipo Transfermarkt (rango €5M–€200M):
--   - Votación inicial anti-troleo (media recortada al 15% / mediana).
--   - Los comodines (`can_vote = false`) quedan fuera por ahora.
--   - El cálculo cronológico vive en `assets/js/rules.js` a partir de
--     `players.base_value_m`, `player_match`, `match_mvp` y `settings`.
--   - `market_start_after` marca desde qué momento cuentan los partidos
--     cerrados (por defecto, los cerrados anteriores quedan fuera hasta
--     que el admin decida incluirlos).
--
-- Idempotente. Ejecutar DESPUÉS de la migración 11.
-- ============================================================

begin;

-- 1. Ajustes del mercado en `public.settings` ----------------------
alter table public.settings
  add column if not exists market_enabled boolean not null default false,
  add column if not exists market_voting_open boolean not null default false,
  add column if not exists market_decay_enabled boolean not null default true,
  add column if not exists market_start_after timestamptz;

-- 2. Precio de salida en `public.players` --------------------------
alter table public.players
  add column if not exists base_value_m numeric(6,2)
    check (base_value_m is null or (base_value_m >= 5 and base_value_m <= 200)),
  add column if not exists base_value_locked boolean not null default false;

-- 3. Votos de precio inicial ---------------------------------------
create table if not exists public.market_seed_votes (
  voter_id uuid not null references public.players (id) on delete cascade,
  target_id uuid not null references public.players (id) on delete cascade,
  value_m numeric(6,2) not null check (value_m >= 5 and value_m <= 200),
  updated_at timestamptz not null default now(),
  primary key (voter_id, target_id)
);

create index if not exists idx_market_seed_votes_target
  on public.market_seed_votes (target_id);

alter table public.market_seed_votes enable row level security;

revoke all on public.market_seed_votes from anon;
revoke all on public.market_seed_votes from authenticated;
grant select on public.market_seed_votes to authenticated;

drop policy if exists market_seed_votes_read on public.market_seed_votes;
create policy market_seed_votes_read
  on public.market_seed_votes
  for select
  to authenticated
  using (true);

-- 4. Función auxiliar: media recortada / mediana anti-troleo -------
create or replace function private.aggregate_market_seed(p_values numeric[])
returns numeric
language plpgsql
immutable
set search_path = ''
as $$
declare
  v_sorted numeric[];
  v_len integer;
  v_cut integer;
  v_core numeric[];
  v_avg numeric;
begin
  select array_agg(x order by x) into v_sorted
    from unnest(p_values) as x
   where x is not null;

  v_len := coalesce(array_length(v_sorted, 1), 0);
  if v_len = 0 then
    return null;
  end if;

  -- Menos de 5 votos: mediana pura
  if v_len < 5 then
    if v_len % 2 = 1 then
      return round(v_sorted[(v_len + 1) / 2]::numeric, 2);
    else
      return round(((v_sorted[v_len / 2] + v_sorted[v_len / 2 + 1]) / 2.0)::numeric, 2);
    end if;
  end if;

  -- 5 o más votos: media recortada al 15% (mínimo 1 por extremo)
  v_cut := greatest(1, floor(v_len * 0.15)::int);
  v_core := v_sorted[(v_cut + 1):(v_len - v_cut)];
  select avg(x) into v_avg from unnest(v_core) as x;
  return round(least(200, greatest(5, v_avg))::numeric, 2);
end;
$$;

-- 5. RPC pública: votar precio inicial (5 a 200M) ------------------
create or replace function public.cast_market_seed_vote(
  p_token text,
  p_target uuid,
  p_value numeric
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_voter uuid;
  v_open boolean;
  v_allow_self boolean;
  v_rounded numeric(6,2);
begin
  select s.market_voting_open, s.allow_self_vote
    into v_open, v_allow_self
    from public.settings s
   where s.id = 1;

  if not coalesce(v_open, false) then
    raise exception 'La votación de valores iniciales está cerrada';
  end if;

  if p_value is null or p_value < 5 or p_value > 200 then
    raise exception 'El valor debe estar entre 5 y 200 millones';
  end if;

  v_voter := public.me(p_token);
  if v_voter is null then
    raise exception 'Elige quién eres para poder votar';
  end if;

  if not exists (
    select 1 from public.players p
     where p.id = v_voter and p.active and p.can_vote
  ) then
    raise exception 'Los comodines no votan en el mercado';
  end if;

  if not exists (
    select 1 from public.players p
     where p.id = p_target and p.active and p.can_vote
  ) then
    raise exception 'Los comodines no tienen valor de mercado por ahora';
  end if;

  if v_voter = p_target and not coalesce(v_allow_self, false) then
    raise exception 'No puedes ponerte precio a ti mismo';
  end if;

  v_rounded := round(p_value::numeric, 0);

  insert into public.market_seed_votes (voter_id, target_id, value_m, updated_at)
  values (v_voter, p_target, v_rounded, now())
  on conflict (voter_id, target_id)
  do update set value_m = excluded.value_m, updated_at = now();
end;
$$;

-- 6. RPCs de administración ----------------------------------------
create or replace function public.admin_set_market_settings(
  p_pw text,
  p_enabled boolean default null,
  p_voting_open boolean default null,
  p_decay_enabled boolean default null,
  p_start_after timestamptz default null,
  p_clear_start_after boolean default false
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform private.assert_admin(p_pw);

  update public.settings
     set market_enabled = coalesce(p_enabled, market_enabled),
         market_voting_open = coalesce(p_voting_open, market_voting_open),
         market_decay_enabled = coalesce(p_decay_enabled, market_decay_enabled),
         market_start_after = case
           when coalesce(p_clear_start_after, false) then null
           when p_start_after is not null then p_start_after
           else market_start_after
         end
   where id = 1;
end;
$$;

create or replace function public.admin_set_player_base_value(
  p_pw text,
  p_player uuid,
  p_value numeric
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform private.assert_admin(p_pw);

  if p_value is not null and (p_value < 5 or p_value > 200) then
    raise exception 'El valor debe estar entre 5 y 200 millones';
  end if;

  if p_value is not null and not exists (
    select 1 from public.players p where p.id = p_player and p.can_vote
  ) then
    raise exception 'Los comodines no tienen valor de mercado por ahora';
  end if;

  update public.players
     set base_value_m = case when p_value is null then null else round(p_value::numeric, 2) end,
         base_value_locked = (p_value is not null)
   where id = p_player;
end;
$$;

create or replace function public.admin_lock_market_seeds(
  p_pw text,
  p_only_missing boolean default false
)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_updated integer := 0;
begin
  perform private.assert_admin(p_pw);

  with agg as (
    select p.id as player_id,
           private.aggregate_market_seed(array_agg(v.value_m)) as seed_value
      from public.players p
      join public.market_seed_votes v on v.target_id = p.id
     where p.active
       and p.can_vote
       and (not coalesce(p_only_missing, false) or p.base_value_m is null)
     group by p.id
  ),
  upd as (
    update public.players p
       set base_value_m = agg.seed_value,
           base_value_locked = true
      from agg
     where p.id = agg.player_id
       and agg.seed_value is not null
    returning p.id
  )
  select count(*)::int into v_updated from upd;

  update public.settings
     set market_voting_open = false,
         market_enabled = true,
         market_start_after = coalesce(market_start_after, now())
   where id = 1;

  return v_updated;
end;
$$;

-- Permisos explícitos para funciones RPC (quitar también de PUBLIC)
revoke all on function private.aggregate_market_seed(numeric[]) from public;
revoke all on function public.cast_market_seed_vote(text, uuid, numeric) from public, anon;
revoke all on function public.admin_set_market_settings(text, boolean, boolean, boolean, timestamptz, boolean) from public, anon;
revoke all on function public.admin_set_player_base_value(text, uuid, numeric) from public, anon;
revoke all on function public.admin_lock_market_seeds(text, boolean) from public, anon;

grant execute on function public.cast_market_seed_vote(text, uuid, numeric) to authenticated;
grant execute on function public.admin_set_market_settings(text, boolean, boolean, boolean, timestamptz, boolean) to authenticated;
grant execute on function public.admin_set_player_base_value(text, uuid, numeric) to authenticated;
grant execute on function public.admin_lock_market_seeds(text, boolean) to authenticated;

-- Publicación Realtime (idempotente) para ver votos del mercado en directo
do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime')
     and not exists (
       select 1 from pg_publication_tables
        where pubname = 'supabase_realtime'
          and schemaname = 'public'
          and tablename = 'market_seed_votes'
     ) then
    alter publication supabase_realtime add table public.market_seed_votes;
  end if;
end $$;

commit;
