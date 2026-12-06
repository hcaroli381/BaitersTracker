begin;

create table public.match_chronicles (
  match_id uuid primary key references public.matches(id) on delete cascade,
  title text not null,
  intro text not null,
  highlights jsonb not null check (jsonb_typeof(highlights) = 'array')
);

alter table public.match_chronicles enable row level security;

revoke all on table public.match_chronicles from public, anon, authenticated;
grant select on table public.match_chronicles to authenticated;

create policy "Read chronicles of closed matches"
on public.match_chronicles for select
to authenticated
using (
  exists (
    select 1 from public.matches
    where matches.id = match_chronicles.match_id
      and matches.status = 'closed'
      and matches.result_recorded
  )
);

commit;
