-- La tabla de notas conserva su RLS. El grupo solo puede leer directamente
-- las filas de partidos cerrados. La vista solo expone notas cuando toca.
alter table public.votes enable row level security;
drop policy if exists group_members_read_votes on public.votes;
create policy group_members_read_votes
  on public.votes for select to authenticated
  using (exists (
    select 1 from public.matches m where m.id = votes.match_id and m.status = 'closed'
  ));

create or replace view public.match_votes with (security_invoker = false) as
select v.id, v.match_id, v.voter_id, v.target_id,
       case when m.status = 'closed' then v.score end as score
  from public.votes v
  join public.matches m on m.id = v.match_id;

revoke all on public.match_votes from public, anon, authenticated;
grant select on public.match_votes to authenticated;

create or replace view public.match_summary with (security_invoker = true) as
select m.id,
       m.played_on,
       m.status,
       m.created_at,
       m.kickoff_at,
       (m.kickoff_at + interval '1 hour') as votes_open_at,
       coalesce(sum(a.goals) filter (where a.team = 'A'), 0)::int as goals_a,
       coalesce(sum(a.goals) filter (where a.team = 'B'), 0)::int as goals_b,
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
         count(*)::int as stints
    from public.appearances a
   group by a.match_id, a.player_id
),
team_goals as (
  select a.match_id,
         a.segment,
         a.team,
         coalesce(sum(a.goals), 0)::int as gf
    from public.appearances a
   group by a.match_id, a.segment, a.team
),
segment_totals as (
  select a.match_id,
         a.segment,
         coalesce(sum(a.goals), 0)::int as total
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
       coalesce(pm2.segment_results, '[]'::jsonb) as segment_results
  from per_player pm
  join public.matches m on m.id = pm.match_id
  left join per_match pm2
    on pm2.match_id = pm.match_id
   and pm2.player_id = pm.player_id;

-- Realtime avisa de que han cambiado los votos sin transmitir sus notas.
create table if not exists public.vote_activity (
  match_id uuid primary key references public.matches(id) on delete cascade,
  changed_at timestamptz not null
);
alter table public.vote_activity enable row level security;
revoke all on public.vote_activity from public, anon, authenticated;
grant select on public.vote_activity to authenticated;
drop policy if exists group_members_read_vote_activity on public.vote_activity;
create policy group_members_read_vote_activity
  on public.vote_activity for select to authenticated using (true);

create or replace function private.signal_vote_activity()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  insert into public.vote_activity (match_id, changed_at)
  select m.id, clock_timestamp()
  from public.matches m
  where m.id = case when TG_OP = 'DELETE' then OLD.match_id else NEW.match_id end
  on conflict (match_id) do update set changed_at = excluded.changed_at;
  return null;
end;
$$;
revoke all on function private.signal_vote_activity() from public, anon, authenticated;

create or replace trigger signal_vote_activity
after insert or update or delete on public.votes
for each row execute function private.signal_vote_activity();

do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    if exists (
      select 1 from pg_publication_tables
      where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'votes'
    ) then
      alter publication supabase_realtime drop table public.votes;
    end if;
    if not exists (
      select 1 from pg_publication_tables
      where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'vote_activity'
    ) then
      alter publication supabase_realtime add table public.vote_activity;
    end if;
  end if;
end;
$$;

-- La papelera guarda cada eliminación como una copia independiente, incluso
-- cuando un partido restaurado se vuelve a eliminar.
create table if not exists private.deleted_matches (
  archive_id uuid primary key default gen_random_uuid(),
  match_id uuid not null,
  deleted_at timestamptz not null default clock_timestamp(),
  restored_at timestamptz,
  match_data jsonb not null,
  appearances jsonb not null,
  votes jsonb not null,
  tie_votes jsonb not null,
  chronicles jsonb not null
);
alter table private.deleted_matches enable row level security;
revoke all on private.deleted_matches from public, anon, authenticated;

create or replace function private.archive_deleted_match()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  -- Espera a las ediciones de las filas relacionadas antes de leer la copia.
  perform 1 from public.appearances where match_id = OLD.id for update;
  perform 1 from public.votes where match_id = OLD.id for update;
  perform 1 from public.mvp_tie_votes where match_id = OLD.id for update;
  perform 1 from public.match_chronicles where match_id = OLD.id for update;

  insert into private.deleted_matches (match_id, match_data, appearances, votes, tie_votes, chronicles)
  values (
    OLD.id,
    to_jsonb(OLD),
    coalesce((select jsonb_agg(a) from public.appearances a where a.match_id = OLD.id), '[]'::jsonb),
    coalesce((select jsonb_agg(v) from public.votes v where v.match_id = OLD.id), '[]'::jsonb),
    coalesce((select jsonb_agg(v) from public.mvp_tie_votes v where v.match_id = OLD.id), '[]'::jsonb),
    coalesce((select jsonb_agg(c) from public.match_chronicles c where c.match_id = OLD.id), '[]'::jsonb)
  );
  return OLD;
end;
$$;
revoke all on function private.archive_deleted_match() from public, anon, authenticated;

create or replace trigger archive_deleted_match
before delete on public.matches
for each row execute function private.archive_deleted_match();

-- Las pestañas antiguas dejan de poder borrar con la llamada anterior.
create or replace function public.admin_delete_match(p_pw text, p_match uuid)
returns void language plpgsql security definer set search_path = '' as $$
begin
  perform private.assert_admin(p_pw);
  raise exception 'Actualiza la página para usar la papelera de partidos';
end;
$$;

create or replace function public.admin_archive_match(p_pw text, p_match uuid, p_confirmation text)
returns void language plpgsql security definer set search_path = '' as $$
begin
  perform private.assert_admin(p_pw);
  if p_confirmation is distinct from 'BORRAR' then
    raise exception 'Escribe BORRAR para enviar el partido a la papelera';
  end if;
  delete from public.matches where id = p_match;
  if not found then
    raise exception 'Ese partido ya no está en la lista';
  end if;
end;
$$;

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
           coalesce((select sum(a.goals)::integer from jsonb_to_recordset(d.appearances) a(team text, goals integer)
                     where a.team = 'A'), 0),
           coalesce((select sum(a.goals)::integer from jsonb_to_recordset(d.appearances) a(team text, goals integer)
                     where a.team = 'B'), 0),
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

  insert into public.appearances (match_id, player_id, team, goals, segment)
  select match_id, player_id, team, goals, segment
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

revoke all on function public.admin_archive_match(text, uuid, text),
  public.admin_list_deleted_matches(text), public.admin_restore_match(text, uuid)
  from public, anon, authenticated;
grant execute on function public.admin_archive_match(text, uuid, text),
  public.admin_list_deleted_matches(text), public.admin_restore_match(text, uuid)
  to authenticated;
