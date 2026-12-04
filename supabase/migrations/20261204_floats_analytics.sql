-- Floats analytics: play sessions (signed-in players and guests), sign-in history
-- and an owner-only dashboard (FLOATS-ID/admin/).
--
-- Nothing here is readable by players: the tables have row level security on and
-- no policies, so the only way in is through the functions below.
--   track_session_start / track_session_ping   called by the Floats SDK (anyone)
--   is_floats_admin / admin_overview / admin_player   the dashboard (admins only)
--
-- Make someone an admin (SQL editor):
--   insert into public.floats_admins (user_id)
--   select id from auth.users where email = 'you@example.com';

-- 1. One row per visit to a game or the launcher.
create table if not exists public.play_sessions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid references auth.users(id) on delete set null,
  visitor_id text not null check (visitor_id ~ '^[A-Za-z0-9_-]{8,64}$'),
  game text not null check (game ~ '^[a-z0-9_-]{2,32}$'),
  started_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  active_seconds integer not null default 0 check (active_seconds >= 0),
  device text not null default '',
  browser text not null default '',
  os text not null default '',
  timezone text not null default '',
  language text not null default '',
  referrer text not null default '',
  page text not null default ''
);
create index if not exists play_sessions_started_idx on public.play_sessions (started_at desc);
create index if not exists play_sessions_user_idx on public.play_sessions (user_id, started_at desc);
create index if not exists play_sessions_visitor_idx on public.play_sessions (visitor_id, started_at desc);
alter table public.play_sessions enable row level security;

-- 2. Sign-ups and every real sign-in (token refreshes are not sign-ins).
create table if not exists public.account_events (
  id bigint generated always as identity primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  kind text not null check (kind in ('sign_up', 'sign_in')),
  at timestamptz not null default now()
);
create index if not exists account_events_at_idx on public.account_events (at desc);
create index if not exists account_events_user_idx on public.account_events (user_id, at desc);
alter table public.account_events enable row level security;

-- 3. Who can open the dashboard.
create table if not exists public.floats_admins (
  user_id uuid primary key references auth.users(id) on delete cascade,
  added_at timestamptz not null default now()
);
alter table public.floats_admins enable row level security;

-- Supabase Auth stamps last_sign_in_at on every sign-in, from any page or game.
create or replace function public.log_account_event()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if tg_op = 'INSERT' then
    insert into public.account_events (user_id, kind, at) values (new.id, 'sign_up', coalesce(new.created_at, now()));
  elsif new.last_sign_in_at is not null and new.last_sign_in_at is distinct from old.last_sign_in_at then
    insert into public.account_events (user_id, kind, at) values (new.id, 'sign_in', new.last_sign_in_at);
  end if;
  return new;
exception when others then
  return new; -- analytics must never block a sign-in
end;
$$;
revoke all on function public.log_account_event() from public, anon, authenticated;

drop trigger if exists floats_account_events on auth.users;
create trigger floats_account_events
  after insert or update of last_sign_in_at on auth.users
  for each row execute function public.log_account_event();

-- Backfill what Auth already knows.
insert into public.account_events (user_id, kind, at)
select u.id, 'sign_up', u.created_at from auth.users u
where not exists (select 1 from public.account_events e where e.user_id = u.id and e.kind = 'sign_up');
insert into public.account_events (user_id, kind, at)
select u.id, 'sign_in', u.last_sign_in_at from auth.users u
where u.last_sign_in_at is not null
  and not exists (select 1 from public.account_events e where e.user_id = u.id and e.kind = 'sign_in');

-- SDK: open a session. Returns its id, or null when the input is bad or a
-- visitor opens more than 60 sessions in an hour.
create or replace function public.track_session_start(p_game text, p_visitor text, p_info jsonb default '{}'::jsonb)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_id uuid;
  v_info jsonb := coalesce(p_info, '{}'::jsonb);
begin
  if p_game is null or p_game !~ '^[a-z0-9_-]{2,32}$' or p_visitor is null or p_visitor !~ '^[A-Za-z0-9_-]{8,64}$' then
    return null;
  end if;
  if (select count(*) from public.play_sessions where visitor_id = p_visitor and started_at > now() - interval '1 hour') >= 60 then
    return null;
  end if;
  insert into public.play_sessions (user_id, visitor_id, game, device, browser, os, timezone, language, referrer, page)
  values (
    (select auth.uid()), p_visitor, p_game,
    left(coalesce(v_info->>'device', ''), 16),
    left(coalesce(v_info->>'browser', ''), 32),
    left(coalesce(v_info->>'os', ''), 32),
    left(coalesce(v_info->>'timezone', ''), 64),
    left(coalesce(v_info->>'language', ''), 16),
    left(coalesce(v_info->>'referrer', ''), 128),
    left(coalesce(v_info->>'page', ''), 128)
  )
  returning id into v_id;
  return v_id;
end;
$$;

-- SDK: "still playing". p_active is the client's count of seconds the page was
-- visible and in use; it can never exceed the session's wall-clock length.
-- A guest who signs in mid-session has the session put on their account.
create or replace function public.track_session_ping(p_id uuid, p_visitor text, p_active integer)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
begin
  update public.play_sessions s
     set last_seen_at = now(),
         active_seconds = greatest(s.active_seconds,
           least(greatest(coalesce(p_active, 0), 0), ceil(extract(epoch from now() - s.started_at))::integer + 5)),
         user_id = coalesce(s.user_id, (select auth.uid()))
   where s.id = p_id and s.visitor_id = p_visitor and s.started_at > now() - interval '24 hours';
  return found;
end;
$$;

create or replace function public.is_floats_admin()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (select 1 from public.floats_admins where user_id = (select auth.uid()));
$$;

-- Dashboard: everything for the last p_days days, with days cut in p_tz.
create or replace function public.admin_overview(p_days integer default 30, p_tz text default 'UTC')
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_days integer := least(greatest(coalesce(p_days, 30), 1), 365);
  v_tz text := 'UTC';
  v_today date;
  v_since timestamptz;
  v_out jsonb;
begin
  if not public.is_floats_admin() then
    raise exception 'Only Floats admins can see analytics' using errcode = '42501';
  end if;
  if p_tz is not null and exists (select 1 from pg_catalog.pg_timezone_names where name = p_tz) then v_tz := p_tz; end if;
  v_today := (now() at time zone v_tz)::date;
  v_since := ((v_today - (v_days - 1))::timestamp) at time zone v_tz;

  with s as (
    select ps.*, (ps.started_at at time zone v_tz)::date as day
    from public.play_sessions ps where ps.started_at >= v_since
  ),
  signed_visitors as (select distinct visitor_id from s where user_id is not null),
  per_day as (
    select day, count(distinct visitor_id) as visitors, count(distinct user_id) as players,
           count(*) filter (where game <> 'launcher') as plays, coalesce(sum(active_seconds), 0) as seconds
    from s group by day
  ),
  per_day_game as (
    select day, jsonb_object_agg(game, sec) as by_game
    from (select day, game, sum(active_seconds) as sec from s group by day, game) x group by day
  )
  select jsonb_build_object(
    'generated_at', now(),
    'days', v_days,
    'timezone', v_tz,
    'totals', jsonb_build_object(
      'accounts', (select count(*) from auth.users),
      'new_accounts', (select count(*) from auth.users where created_at >= v_since),
      'visitors', (select count(distinct visitor_id) from s),
      'players', (select count(distinct user_id) from s),
      'guests', (select count(distinct visitor_id) from s where visitor_id not in (select visitor_id from signed_visitors)),
      'plays', (select count(*) from s where game <> 'launcher'),
      'seconds', (select coalesce(sum(active_seconds), 0) from s),
      'sign_ins', (select count(*) from public.account_events where kind = 'sign_in' and at >= v_since),
      'online_now', (select count(distinct visitor_id) from public.play_sessions where last_seen_at > now() - interval '3 minutes')
    ),
    'games', coalesce((
      select jsonb_agg(jsonb_build_object('game', game, 'plays', plays, 'visitors', visitors, 'players', players, 'seconds', seconds) order by seconds desc)
      from (select game, count(*) as plays, count(distinct visitor_id) as visitors, count(distinct user_id) as players,
                   coalesce(sum(active_seconds), 0) as seconds
            from s group by game) g
    ), '[]'::jsonb),
    'daily', (
      select jsonb_agg(jsonb_build_object(
               'day', d.day::date, 'visitors', coalesce(a.visitors, 0), 'players', coalesce(a.players, 0),
               'plays', coalesce(a.plays, 0), 'seconds', coalesce(a.seconds, 0), 'by_game', coalesce(b.by_game, '{}'::jsonb))
             order by d.day)
      from generate_series(v_today - (v_days - 1), v_today, interval '1 day') as d(day)
      left join per_day a on a.day = d.day::date
      left join per_day_game b on b.day = d.day::date
    ),
    'online', coalesce((
      select jsonb_agg(jsonb_build_object('name', pr.display_name, 'user_id', ps.user_id, 'visitor_id', ps.visitor_id, 'game', ps.game,
                                          'started_at', ps.started_at, 'last_seen_at', ps.last_seen_at) order by ps.last_seen_at desc)
      from public.play_sessions ps left join public.profiles pr on pr.id = ps.user_id
      where ps.last_seen_at > now() - interval '3 minutes'
    ), '[]'::jsonb),
    'players', coalesce((
      select jsonb_agg(to_jsonb(p) order by p.last_seen desc nulls last, p.created_at desc)
      from (
        select u.id, u.email, u.created_at, u.last_sign_in_at,
               pr.display_name, pr.username, pr.tag, pr.floats_id, pr.avatar_url,
               (select max(ps.last_seen_at) from public.play_sessions ps where ps.user_id = u.id) as last_seen,
               (select count(*) from public.play_sessions ps where ps.user_id = u.id and ps.game <> 'launcher') as plays,
               (select coalesce(sum(ps.active_seconds), 0) from public.play_sessions ps where ps.user_id = u.id) as seconds,
               (select jsonb_object_agg(game, sec) from (
                  select ps.game, sum(ps.active_seconds) as sec from public.play_sessions ps where ps.user_id = u.id group by ps.game) x) as by_game,
               (select count(*) from public.account_events e where e.user_id = u.id and e.kind = 'sign_in') as sign_ins,
               (select count(*) from public.player_achievements a where a.user_id = u.id and a.unlocked_at is not null) as achievements,
               (select jsonb_object_agg(g.game, jsonb_build_object('updated_at', g.updated_at, 'meta', g.meta))
                  from public.game_saves g where g.user_id = u.id) as saves,
               (select jsonb_agg(jsonb_build_object('updated_at', h.updated_at, 'meta', h.meta - 'appearance') order by h.updated_at desc)
                  from public.hyperton_saves h where h.user_id = u.id) as hyperton
        from auth.users u left join public.profiles pr on pr.id = u.id
        limit 1000
      ) p
    ), '[]'::jsonb),
    'sessions', coalesce((
      select jsonb_agg(to_jsonb(r) order by r.started_at desc)
      from (
        select s.id, s.user_id, pr.display_name as name, s.visitor_id, s.game, s.started_at, s.last_seen_at,
               s.active_seconds, s.device, s.browser, s.os, s.timezone, s.language, s.referrer
        from s left join public.profiles pr on pr.id = s.user_id
        order by s.started_at desc limit 200
      ) r
    ), '[]'::jsonb),
    'sign_ins', coalesce((
      select jsonb_agg(to_jsonb(r) order by r.at desc)
      from (
        select e.user_id, e.kind, e.at, pr.display_name as name
        from public.account_events e left join public.profiles pr on pr.id = e.user_id
        where e.at >= v_since order by e.at desc limit 100
      ) r
    ), '[]'::jsonb),
    'devices', coalesce((select jsonb_agg(jsonb_build_object('k', k, 'n', n) order by n desc) from (
      select nullif(device, '') as k, count(distinct visitor_id) as n from s group by 1) x), '[]'::jsonb),
    'browsers', coalesce((select jsonb_agg(jsonb_build_object('k', k, 'n', n) order by n desc) from (
      select nullif(browser || case when os <> '' then ' · ' || os else '' end, '') as k, count(distinct visitor_id) as n from s group by 1) x), '[]'::jsonb),
    'timezones', coalesce((select jsonb_agg(jsonb_build_object('k', k, 'n', n) order by n desc) from (
      select nullif(timezone, '') as k, count(distinct visitor_id) as n from s group by 1 order by 2 desc limit 15) x), '[]'::jsonb),
    'referrers', coalesce((select jsonb_agg(jsonb_build_object('k', k, 'n', n) order by n desc) from (
      select nullif(referrer, '') as k, count(distinct visitor_id) as n from s group by 1 order by 2 desc limit 15) x), '[]'::jsonb),
    'hours', coalesce((select jsonb_agg(jsonb_build_object('h', h, 'n', n) order by h) from (
      select extract(hour from s.started_at at time zone v_tz)::integer as h, count(*) as n from s where game <> 'launcher' group by 1) x), '[]'::jsonb)
  ) into v_out;
  return v_out;
end;
$$;

-- Dashboard: one player's full history.
create or replace function public.admin_player(p_user uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if not public.is_floats_admin() then
    raise exception 'Only Floats admins can see analytics' using errcode = '42501';
  end if;
  return jsonb_build_object(
    'sessions', coalesce((
      select jsonb_agg(to_jsonb(r) order by r.started_at desc) from (
        select id, game, started_at, last_seen_at, active_seconds, device, browser, os, timezone, referrer
        from public.play_sessions where user_id = p_user order by started_at desc limit 300) r), '[]'::jsonb),
    'events', coalesce((
      select jsonb_agg(to_jsonb(r) order by r.at desc) from (
        select kind, at from public.account_events where user_id = p_user order by at desc limit 100) r), '[]'::jsonb),
    'achievements', coalesce((
      select jsonb_agg(jsonb_build_object('game', a.game, 'id', a.achievement_id, 'title', d.title, 'progress', a.progress,
                                          'target', d.target, 'unlocked_at', a.unlocked_at) order by a.unlocked_at desc nulls last)
      from public.player_achievements a join public.achievement_defs d on d.game = a.game and d.id = a.achievement_id
      where a.user_id = p_user), '[]'::jsonb)
  );
end;
$$;

revoke all on function public.track_session_start(text, text, jsonb) from public;
revoke all on function public.track_session_ping(uuid, text, integer) from public;
revoke all on function public.is_floats_admin() from public, anon;
revoke all on function public.admin_overview(integer, text) from public, anon;
revoke all on function public.admin_player(uuid) from public, anon;
grant execute on function public.track_session_start(text, text, jsonb) to anon, authenticated;
grant execute on function public.track_session_ping(uuid, text, integer) to anon, authenticated;
grant execute on function public.is_floats_admin() to authenticated;
grant execute on function public.admin_overview(integer, text) to authenticated;
grant execute on function public.admin_player(uuid) to authenticated;
