-- Right to erasure, withdrawing consent, and retention.
--
--   1. delete_my_account(): deletes the player's account and every row about them,
--      including play sessions from their devices.
--   2. forget_device(): deletes play statistics recorded for one device's visitor id when a
--      player turns analytics off.
--   3. Retention: play statistics and sign-in records older than 13 months are deleted daily.

-- Delete the signed-in player's account and everything about them.
-- p_confirm must be 'DELETE' so a stray call cannot do it.
create or replace function public.delete_my_account(p_confirm text)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
begin
  if v_uid is null then raise exception 'Sign in first' using errcode = '42501'; end if;
  if p_confirm is distinct from 'DELETE' then raise exception 'Confirmation missing' using errcode = '22023'; end if;
  -- Play sessions are kept with user_id set to null on account delete, so remove them first,
  -- including guest sessions from the same devices (same visitor id).
  delete from public.play_sessions
   where user_id = v_uid
      or (user_id is null and visitor_id in (select distinct visitor_id from public.play_sessions where user_id = v_uid));
  -- Everything else references auth.users with on delete cascade.
  delete from auth.users where id = v_uid;
  return true;
end;
$$;
revoke all on function public.delete_my_account(text) from public, anon;
grant execute on function public.delete_my_account(text) to authenticated;

-- A player turned analytics off on this device: delete what was recorded for it.
-- Guests can only remove guest rows; signed-in players also remove their own rows for that device.
create or replace function public.forget_device(p_visitor text)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare n integer;
begin
  if p_visitor is null or p_visitor !~ '^[A-Za-z0-9_-]{8,64}$' then return 0; end if;
  delete from public.play_sessions
   where visitor_id = p_visitor
     and (user_id is null or user_id = auth.uid());
  get diagnostics n = row_count;
  return n;
end;
$$;
revoke all on function public.forget_device(text) from public;
grant execute on function public.forget_device(text) to anon, authenticated;

-- Keep play statistics and sign-in records for 13 months.
create or replace function public.purge_old_analytics()
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare a integer; b integer;
begin
  delete from public.play_sessions where last_seen_at < now() - interval '13 months';
  get diagnostics a = row_count;
  delete from public.account_events where at < now() - interval '13 months';
  get diagnostics b = row_count;
  return a + b;
end;
$$;
revoke all on function public.purge_old_analytics() from public, anon, authenticated;

create extension if not exists pg_cron;
select cron.unschedule(jobid) from cron.job where jobname = 'floats-purge-old-analytics';
select cron.schedule('floats-purge-old-analytics', '41 3 * * *', 'select public.purge_old_analytics()');
