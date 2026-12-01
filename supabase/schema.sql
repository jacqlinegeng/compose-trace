-- Compose Trace schema for Supabase (Postgres 15+).
-- Run in the Supabase SQL editor, or with `supabase db push` after copying into a migration.
--
-- Security model: the extension ships the project's anon key, which anyone can extract. So the
-- anon role may only INSERT, and only rows that match an enrolled participant and the arm that
-- participant was assigned. Researchers read data with the service role or the dashboard.

create table if not exists public.participants (
  participant_id    uuid primary key,
  condition         text not null check (condition in ('control', 'autocomplete', 'perspective')),
  consent_version   text not null,
  extension_version text not null,
  enrolled_at       timestamptz not null,
  received_at       timestamptz not null default now()
);

create table if not exists public.events (
  event_id          uuid primary key,                     -- generated on the device; makes retries idempotent
  participant_id    uuid not null references public.participants (participant_id),
  condition         text not null,
  session_id        uuid,                                 -- one writing session = one compose box until submit
  site              text not null check (site in ('reddit', 'x', 'extension', 'test')),
  event_type        text not null check (event_type in (
                      'enrolled', 'compose_start', 'input', 'paste', 'suggestion_shown', 'suggestion_accepted',
                      'suggestion_dismissed', 'submit', 'logging_paused', 'logging_resumed', 'withdrawn')),
  seq               integer not null check (seq >= 0),    -- order within a session; gaps mean lost events
  client_ts         timestamptz not null,
  payload           jsonb not null default '{}'::jsonb check (pg_column_size(payload) < 20000),
  extension_version text not null,
  received_at       timestamptz not null default now()
);

create index if not exists events_participant_time on public.events (participant_id, client_ts);
create index if not exists events_type on public.events (event_type);
create index if not exists events_session on public.events (session_id, seq);

-- Policy helper. Policies run with the caller's rights, so a plain subquery on participants
-- would be hidden from anon by RLS. This function runs as its owner and returns only a boolean.
create or replace function public.is_enrolled_as(pid uuid, cond text)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (select 1 from public.participants where participant_id = pid and condition = cond);
$$;
revoke all on function public.is_enrolled_as(uuid, text) from public;
grant execute on function public.is_enrolled_as(uuid, text) to anon;

alter table public.participants enable row level security;
alter table public.events enable row level security;

revoke all on public.participants, public.events from anon, authenticated;
grant insert on public.participants, public.events to anon;

drop policy if exists "extension enrolls participants" on public.participants;
create policy "extension enrolls participants" on public.participants
  for insert to anon with check (enrolled_at <= now() + interval '1 day');

drop policy if exists "extension appends events for enrolled participants" on public.events;
create policy "extension appends events for enrolled participants" on public.events
  for insert to anon with check (public.is_enrolled_as(participant_id, condition));

-- Monitoring views for the pilot (read with the service role or in the dashboard).
create or replace view public.daily_health as
select
  date_trunc('day', received_at) as day,
  count(distinct participant_id)                                    as active_participants,
  count(*) filter (where event_type = 'submit')                     as submits,
  count(*) filter (where event_type = 'suggestion_shown')           as suggestions_shown,
  count(*) filter (where event_type = 'suggestion_accepted')        as suggestions_accepted,
  max(received_at - client_ts)                                      as worst_upload_delay
from public.events
group by 1
order by 1 desc;

-- Sessions whose sequence numbers have gaps: a sign that events were dropped on the device.
create or replace view public.session_gaps as
select session_id, participant_id, count(*) as events, max(seq) as last_seq
from public.events
where session_id is not null
group by session_id, participant_id
having count(*) <> max(seq);

-- Assignment balance, to check randomization as people join.
create or replace view public.arm_balance as
select condition, count(*) as participants, min(enrolled_at) as first, max(enrolled_at) as latest
from public.participants
group by condition;

revoke all on public.daily_health, public.session_gaps, public.arm_balance from anon, authenticated;
