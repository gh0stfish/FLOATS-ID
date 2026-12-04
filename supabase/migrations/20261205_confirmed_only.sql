-- Only confirmed accounts are Floats IDs.
--
-- Supabase Auth stores a sign-up as soon as the form is sent, before the email code is entered.
-- Until now that unconfirmed row already got a profile (and its handle), showed up in analytics
-- and could block later sign-ups. Now:
--   1. The profile is created when the email is confirmed (or straight away for Google sign-in,
--      which arrives confirmed).
--   2. The "sign_up" analytics event is logged at confirmation.
--   3. Analytics count and list confirmed accounts only.
--   4. Sign-ups never confirmed within 24 hours are deleted every hour (pg_cron).

create or replace function public.handle_new_floats_user()
returns trigger
language plpgsql
security definer
set search_path to 'public'
as $$
declare
  clean_name text;
  base_handle text;
  rand_tag text;
  stable_floats_id text;
  tries integer := 0;
begin
  -- Only a confirmed account becomes a Floats ID. Email sign-ups run this again when confirmed.
  if new.email_confirmed_at is null and new.phone_confirmed_at is null then
    return new;
  end if;

  clean_name := coalesce(
    nullif(trim(new.raw_user_meta_data->>'display_name'), ''),
    nullif(trim(new.raw_user_meta_data->>'full_name'), ''),
    split_part(coalesce(new.email, 'player'), '@', 1)
  );

  base_handle := lower(regexp_replace(
    coalesce(nullif(trim(new.raw_user_meta_data->>'username'), ''), clean_name),
    '[^a-zA-Z0-9_]', '', 'g'
  ));
  base_handle := left(coalesce(nullif(base_handle, ''), 'player'), 18);
  if length(base_handle) < 3 then
    base_handle := 'flt_' || base_handle;
  end if;

  rand_tag := regexp_replace(coalesce(new.raw_user_meta_data->>'tag', ''), '[^0-9]', '', 'g');
  if length(rand_tag) <> 4 then
    rand_tag := lpad((floor(random() * 9000) + 1000)::int::text, 4, '0');
  end if;

  -- The handle#tag pair is unique: if it is taken, roll new tags instead of failing the sign-up.
  while exists (select 1 from public.profiles where username = base_handle and tag = rand_tag) loop
    tries := tries + 1;
    rand_tag := lpad((floor(random() * 9000) + 1000)::int::text, 4, '0');
    if tries > 40 then
      base_handle := left(base_handle, 14) || substr(md5(new.id::text), 1, 4);
    end if;
  end loop;

  stable_floats_id := 'FLT-' || upper(substr(replace(new.id::text, '-', ''), 1, 16));

  insert into public.profiles
    (id, floats_id, display_name, username, tag, avatar_url)
  values
    (new.id, stable_floats_id, left(clean_name, 24), base_handle, rand_tag,
     nullif(trim(new.raw_user_meta_data->>'avatar_url'), ''))
  on conflict (id) do nothing;

  return new;
exception when others then
  return new; -- never block a confirmation; the launcher creates a fallback profile on first sign-in
end;
$$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_floats_user();

drop trigger if exists on_auth_user_confirmed on auth.users;
create trigger on_auth_user_confirmed
  after update of email_confirmed_at, phone_confirmed_at on auth.users
  for each row
  when ((old.email_confirmed_at is null and new.email_confirmed_at is not null)
     or (old.phone_confirmed_at is null and new.phone_confirmed_at is not null))
  execute function public.handle_new_floats_user();

create or replace function public.log_account_event()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  was_confirmed boolean := false;
  is_confirmed boolean := new.email_confirmed_at is not null or new.phone_confirmed_at is not null;
begin
  if tg_op = 'UPDATE' then
    was_confirmed := old.email_confirmed_at is not null or old.phone_confirmed_at is not null;
  end if;
  if is_confirmed and not was_confirmed then
    insert into public.account_events (user_id, kind, at)
    values (new.id, 'sign_up', coalesce(new.email_confirmed_at, new.phone_confirmed_at, now()));
  end if;
  if tg_op = 'UPDATE' and new.last_sign_in_at is not null and new.last_sign_in_at is distinct from old.last_sign_in_at then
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
  after insert or update of last_sign_in_at, email_confirmed_at, phone_confirmed_at on auth.users
  for each row execute function public.log_account_event();

-- Remove sign-ups that never confirmed within 24 hours.
create or replace function public.purge_unconfirmed_accounts()
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare n integer;
begin
  delete from auth.users u
   where u.email_confirmed_at is null
     and u.phone_confirmed_at is null
     and u.last_sign_in_at is null
     and u.created_at < now() - interval '24 hours'
     and not exists (select 1 from public.floats_admins a where a.user_id = u.id);
  get diagnostics n = row_count;
  return n;
end;
$$;
revoke all on function public.purge_unconfirmed_accounts() from public, anon, authenticated;

create extension if not exists pg_cron;
select cron.unschedule(jobid) from cron.job where jobname = 'floats-purge-unconfirmed';
select cron.schedule('floats-purge-unconfirmed', '17 * * * *', 'select public.purge_unconfirmed_accounts()');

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
      'accounts', (select count(*) from auth.users u where (u.email_confirmed_at is not null or u.phone_confirmed_at is not null)),
      'new_accounts', (select count(*) from auth.users u where (u.email_confirmed_at is not null or u.phone_confirmed_at is not null) and u.created_at >= v_since),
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
        where (u.email_confirmed_at is not null or u.phone_confirmed_at is not null)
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
