-- Legal records and data export (Nigeria Data Protection Act 2023, GDPR / UK GDPR, CCPA).
--
--   1. legal_acceptances: which Terms / Privacy Policy version each player agreed to, when,
--      and their age statement (13-17 with a parent or guardian's OK, or 18+).
--      Written at email confirmation from the sign-up form, or later by accept_terms().
--   2. export_my_data(): everything Floats stores about the signed-in player, as JSON
--      (right of access / portability).

create table if not exists public.legal_acceptances (
  id bigint generated always as identity primary key,
  user_id uuid not null references auth.users (id) on delete cascade,
  terms_version text not null,
  age_group text not null check (age_group in ('adult', 'teen_with_guardian')),
  accepted_at timestamptz not null default now(),
  source text not null default 'sign_up' check (source in ('sign_up', 'update'))
);
create index if not exists legal_acceptances_user_idx on public.legal_acceptances (user_id, accepted_at desc);
alter table public.legal_acceptances enable row level security;
-- No policies: read and written only through the functions below.

-- Record the agreement given on the sign-up form once the account is confirmed.
create or replace function public.record_signup_terms()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_version text := nullif(trim(new.raw_user_meta_data->>'terms_version'), '');
  v_age text := new.raw_user_meta_data->>'age_group';
begin
  if new.email_confirmed_at is null and new.phone_confirmed_at is null then return new; end if;
  if v_version is null or v_age not in ('adult', 'teen_with_guardian') then return new; end if;
  if exists (select 1 from public.legal_acceptances where user_id = new.id and terms_version = v_version) then return new; end if;
  insert into public.legal_acceptances (user_id, terms_version, age_group, accepted_at, source)
  values (new.id, left(v_version, 32), v_age, coalesce(new.email_confirmed_at, new.phone_confirmed_at, now()), 'sign_up');
  return new;
exception when others then
  return new; -- never block a confirmation
end;
$$;
revoke all on function public.record_signup_terms() from public, anon, authenticated;

drop trigger if exists floats_record_terms_insert on auth.users;
create trigger floats_record_terms_insert
  after insert on auth.users
  for each row execute function public.record_signup_terms();

drop trigger if exists floats_record_terms_confirm on auth.users;
create trigger floats_record_terms_confirm
  after update of email_confirmed_at, phone_confirmed_at on auth.users
  for each row
  when ((old.email_confirmed_at is null and new.email_confirmed_at is not null)
     or (old.phone_confirmed_at is null and new.phone_confirmed_at is not null))
  execute function public.record_signup_terms();

-- The latest terms the signed-in player agreed to (null if none).
create or replace function public.my_terms()
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select (select jsonb_build_object('version', terms_version, 'age_group', age_group, 'accepted_at', accepted_at)
            from public.legal_acceptances where user_id = auth.uid()
           order by accepted_at desc limit 1);
$$;
revoke all on function public.my_terms() from public, anon;
grant execute on function public.my_terms() to authenticated;

-- Agree to a new version of the Terms and Privacy Policy (players who signed up before it).
create or replace function public.accept_terms(p_version text, p_age_group text)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
begin
  if auth.uid() is null then raise exception 'Sign in first' using errcode = '42501'; end if;
  if p_age_group not in ('adult', 'teen_with_guardian') then raise exception 'Unknown age group' using errcode = '22023'; end if;
  if coalesce(trim(p_version), '') = '' then raise exception 'Missing version' using errcode = '22023'; end if;
  insert into public.legal_acceptances (user_id, terms_version, age_group, source)
  values (auth.uid(), left(trim(p_version), 32), p_age_group, 'update');
  return true;
end;
$$;
revoke all on function public.accept_terms(text, text) from public, anon;
grant execute on function public.accept_terms(text, text) to authenticated;

-- Everything Floats stores about the signed-in player.
create or replace function public.export_my_data()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_out jsonb;
begin
  if v_uid is null then raise exception 'Sign in first' using errcode = '42501'; end if;
  select jsonb_build_object(
    'exported_at', now(),
    'about', 'Everything Floats stores about your Floats ID. Games also keep progress in your browser''s local storage on each device; that copy is not included here.',
    'account', (select jsonb_build_object(
        'id', u.id, 'email', u.email, 'created_at', u.created_at, 'email_confirmed_at', u.email_confirmed_at,
        'last_sign_in_at', u.last_sign_in_at, 'sign_in_methods', u.raw_app_meta_data->'providers')
      from auth.users u where u.id = v_uid),
    'profile', (select to_jsonb(p) from public.profiles p where p.id = v_uid),
    'legal_acceptances', coalesce((select jsonb_agg(jsonb_build_object('terms_version', terms_version, 'age_group', age_group,
        'accepted_at', accepted_at, 'source', source) order by accepted_at)
      from public.legal_acceptances where user_id = v_uid), '[]'::jsonb),
    'cloud_saves', coalesce((select jsonb_agg(jsonb_build_object('game', game, 'save', save_data, 'meta', meta, 'updated_at', updated_at))
      from public.game_saves where user_id = v_uid), '[]'::jsonb),
    'hyperton_lives', coalesce((select jsonb_agg(jsonb_build_object('id', id, 'save', save_data, 'meta', meta, 'updated_at', updated_at))
      from public.hyperton_saves where user_id = v_uid), '[]'::jsonb),
    'achievements', coalesce((select jsonb_agg(jsonb_build_object('game', game, 'achievement', achievement_id, 'progress', progress,
        'unlocked_at', unlocked_at, 'updated_at', updated_at) order by game, achievement_id)
      from public.player_achievements where user_id = v_uid), '[]'::jsonb),
    'play_sessions', coalesce((select jsonb_agg(jsonb_build_object('game', game, 'started_at', started_at, 'last_seen_at', last_seen_at,
        'active_seconds', active_seconds, 'device', device, 'browser', browser, 'os', os, 'timezone', timezone,
        'language', language, 'referrer', referrer, 'page', page) order by started_at)
      from public.play_sessions where user_id = v_uid), '[]'::jsonb),
    'account_events', coalesce((select jsonb_agg(jsonb_build_object('kind', kind, 'at', at) order by at)
      from public.account_events where user_id = v_uid), '[]'::jsonb),
    'is_admin', exists (select 1 from public.floats_admins where user_id = v_uid)
  ) into v_out;
  return v_out;
end;
$$;
revoke all on function public.export_my_data() from public, anon;
grant execute on function public.export_my_data() to authenticated;
