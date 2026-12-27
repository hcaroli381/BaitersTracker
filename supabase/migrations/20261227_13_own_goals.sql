-- Goles en propia: cuentan para el marcador del rival, no para los goles del jugador.
begin;

alter table public.appearances
  add column if not exists own_goals integer not null default 0 check (own_goals >= 0);

create or replace view public.match_summary with (security_invoker = true) as
select m.id,
       m.played_on,
       m.status,
       m.created_at,
       m.kickoff_at,
       (m.kickoff_at + interval '1 hour') as votes_open_at,
       coalesce(sum(case when a.team = 'A' then a.goals else a.own_goals end), 0)::int as goals_a,
       coalesce(sum(case when a.team = 'B' then a.goals else a.own_goals end), 0)::int as goals_b,
       coalesce(max(a.segment), 1) as segments,
       (select count(*) from public.match_votes v where v.match_id = m.id)::int as votes_count,
       m.result_recorded
  from public.matches m
  left join public.appearances a on a.match_id = m.id
 group by m.id;

create or replace view public.player_match with (security_invoker = true) as
with per_player as (
  select a.match_id,
         a.player_id,
         coalesce(sum(a.goals), 0)::int as goals,
         array_agg(distinct a.team order by a.team) as teams,
         count(*)::int as stints,
         coalesce(sum(a.own_goals), 0)::int as own_goals
    from public.appearances a
   group by a.match_id, a.player_id
),
-- A favor de un equipo: sus goles más los goles en propia del rival.
team_goals as (
  select a.match_id,
         a.segment,
         t.team,
         coalesce(sum(case when a.team = t.team then a.goals else a.own_goals end), 0)::int as gf
    from public.appearances a
   cross join (values ('A'), ('B')) t(team)
   group by a.match_id, a.segment, t.team
),
segment_totals as (
  select a.match_id,
         a.segment,
         coalesce(sum(a.goals + a.own_goals), 0)::int as total
    from public.appearances a
   group by a.match_id, a.segment
),
-- Marcador de cada jugador en cada tramo que jugó.
stints as (
  select a.match_id,
         a.player_id,
         a.segment,
         a.team,
         coalesce(tg.gf, 0)::int as gf,
         greatest(coalesce(st.total, 0) - coalesce(tg.gf, 0), 0)::int as ga
    from public.appearances a
    left join team_goals tg
      on tg.match_id = a.match_id
     and tg.segment = a.segment
     and tg.team = a.team
    left join segment_totals st
      on st.match_id = a.match_id
     and st.segment = a.segment
),
per_match as (
  select s.match_id,
         s.player_id,
         count(*) filter (where s.gf > s.ga)::int as wins,
         count(*) filter (where s.gf = s.ga)::int as draws,
         count(*) filter (where s.gf < s.ga)::int as losses,
         avg(s.ga) as conceded,
         jsonb_agg(
           jsonb_build_object(
             'segment', s.segment,
             'team', s.team,
             'gf', s.gf,
             'ga', s.ga,
             'outcome', case
                          when s.gf > s.ga then 'V'
                          when s.gf = s.ga then 'E'
                          else 'D'
                        end
           )
           order by s.segment
         ) as segment_results
    from stints s
   group by s.match_id, s.player_id
)
select pm.match_id,
       pm.player_id,
       -- 'A', 'B' o 'AB' si cambió de equipo
       case when array_length(pm.teams, 1) = 1 then pm.teams[1] else 'AB' end as team,
       pm.goals,
       m.status,
       -- A favor / en contra del partido entero. Si cambió de equipo no hay
       -- un resultado único: el detalle va en `segment_results`.
       case
         when array_length(pm.teams, 1) = 1 then
           coalesce((select sum(s.gf) from stints s
                      where s.match_id = pm.match_id and s.player_id = pm.player_id), 0)
         else null
       end::int as gf,
       case
         when array_length(pm.teams, 1) = 1 then
           coalesce((select sum(s.ga) from stints s
                      where s.match_id = pm.match_id and s.player_id = pm.player_id), 0)
         else null
       end::int as ga,
       (select round(avg(v.score)::numeric, 2) from public.match_votes v
         where v.match_id = pm.match_id and v.target_id = pm.player_id) as avg_score,
       (select count(*) from public.match_votes v
         where v.match_id = pm.match_id and v.target_id = pm.player_id)::int as votes,
       pm.teams,
       pm.stints,
       -- Resultado por tramo: victoria, empate o derrota en cada parte.
       coalesce(pm2.wins, 0)::int as wins,
       coalesce(pm2.draws, 0)::int as draws,
       coalesce(pm2.losses, 0)::int as losses,
       pm2.conceded,
       coalesce(pm2.segment_results, '[]'::jsonb) as segment_results,
       pm.own_goals
  from per_player pm
  join public.matches m on m.id = pm.match_id
  left join per_match pm2
    on pm2.match_id = pm.match_id
   and pm2.player_id = pm.player_id;

create or replace view public.player_stats with (security_invoker = true) as
with agg as (
  select pm.player_id,
         count(*) filter (where m.result_recorded)::int as played,
         coalesce(sum(pm.wins) filter (where m.result_recorded and pm.status = 'closed'), 0)::int as wins,
         coalesce(sum(pm.draws) filter (where m.result_recorded and pm.status = 'closed'), 0)::int as draws,
         coalesce(sum(pm.losses) filter (where m.result_recorded and pm.status = 'closed'), 0)::int as losses,
         coalesce(sum(pm.goals) filter (where m.result_recorded), 0)::int as goals,
         coalesce(sum(pm.own_goals) filter (where m.result_recorded), 0)::int as own_goals,
         avg(pm.avg_score) as rating,
         avg(pm.conceded) filter (where m.result_recorded) as conceded
    from public.player_match pm
    join public.matches m on m.id = pm.match_id
   group by pm.player_id
)
select p.id,
       p.name,
       p.can_vote,
       p.active,
       p.shirt_number,
       coalesce(agg.played, 0)::int as played,
       coalesce(agg.wins, 0)::int as wins,
       coalesce(agg.draws, 0)::int as draws,
       coalesce(agg.losses, 0)::int as losses,
       coalesce(agg.goals, 0)::int as goals,
       -- El MVP es uno por partido y sigue saliendo de `match_mvp` (desempate incluido).
       (select count(*)::int from public.match_mvp mm where mm.mvp_player_id = p.id) as mvps,
       round(agg.rating, 2) as avg_rating,
       round(agg.conceded, 2) as conceded_pm,
       coalesce(agg.own_goals, 0)::int as own_goals
  from public.players p
  left join agg on agg.player_id = p.id;

create or replace function public.admin_set_own_goals(
  p_pw text,
  p_match uuid,
  p_player uuid,
  p_goals integer,
  p_segment integer default 1
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform private.assert_admin(p_pw);

  if now() < private.vote_opens_at(p_match) then
    raise exception 'Podrás guardar goles una hora después del inicio del partido';
  end if;

  update public.appearances
     set own_goals = greatest(0, coalesce(p_goals, 0))
   where match_id = p_match
     and player_id = p_player
     and segment = coalesce(p_segment, 1);

  if not found then
    raise exception 'Asigna equipo antes de poner goles';
  end if;

  update public.matches
     set result_recorded = true
   where id = p_match and not result_recorded;
end;
$$;

revoke all on function public.admin_set_own_goals(text, uuid, uuid, integer, integer) from public, anon;
grant execute on function public.admin_set_own_goals(text, uuid, uuid, integer, integer) to authenticated;

create or replace function public.admin_list_deleted_matches(p_pw text)
returns table (
  archive_id uuid, played_on date, kickoff_at timestamptz, deleted_at timestamptz,
  restored_at timestamptz, result_recorded boolean, goals_a integer, goals_b integer,
  votes_count integer
)
language plpgsql security definer set search_path = '' as $$
begin
  perform private.assert_admin(p_pw);
  return query
    select d.archive_id, (d.match_data->>'played_on')::date,
           (d.match_data->>'kickoff_at')::timestamptz, d.deleted_at, d.restored_at,
           (d.match_data->>'result_recorded')::boolean,
           coalesce((select sum(case when a.team = 'A' then a.goals else coalesce(a.own_goals, 0) end)::integer
                     from jsonb_to_recordset(d.appearances) a(team text, goals integer, own_goals integer)), 0),
           coalesce((select sum(case when a.team = 'B' then a.goals else coalesce(a.own_goals, 0) end)::integer
                     from jsonb_to_recordset(d.appearances) a(team text, goals integer, own_goals integer)), 0),
           jsonb_array_length(d.votes)
    from private.deleted_matches d
    order by d.deleted_at desc, d.archive_id;
end;
$$;

create or replace function public.admin_restore_match(p_pw text, p_archive uuid)
returns void language plpgsql security definer set search_path = '' as $$
declare
  archived private.deleted_matches;
begin
  perform private.assert_admin(p_pw);
  select * into archived from private.deleted_matches
  where archive_id = p_archive for update;
  if not found then
    raise exception 'No se encuentra el partido en la papelera';
  end if;
  if archived.restored_at is not null then
    raise exception 'Esa copia ya se restauró';
  end if;

  insert into public.matches (id, played_on, status, created_at, kickoff_at, result_recorded)
  select id, played_on, status, created_at, kickoff_at, result_recorded
  from jsonb_populate_record(null::public.matches, archived.match_data);

  insert into public.appearances (match_id, player_id, team, goals, segment, own_goals)
  select match_id, player_id, team, goals, segment, coalesce(own_goals, 0)
  from jsonb_populate_recordset(null::public.appearances, archived.appearances);

  insert into public.votes (id, match_id, voter_id, target_id, score, created_at)
  select id, match_id, voter_id, target_id, score, created_at
  from jsonb_populate_recordset(null::public.votes, archived.votes);

  insert into public.mvp_tie_votes (match_id, voter_id, target_id, candidate_key, created_at)
  select match_id, voter_id, target_id, candidate_key, created_at
  from jsonb_populate_recordset(null::public.mvp_tie_votes, archived.tie_votes);

  insert into public.match_chronicles (match_id, title, intro, highlights)
  select match_id, title, intro, highlights
  from jsonb_populate_recordset(null::public.match_chronicles, archived.chronicles);

  update private.deleted_matches set restored_at = clock_timestamp()
  where archive_id = p_archive;
exception when foreign_key_violation then
  raise exception 'Falta un jugador de la plantilla. La copia sigue guardada en la papelera.';
end;
$$;

commit;
