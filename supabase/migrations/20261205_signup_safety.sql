-- Sign-up safety.
--
-- 1. A handle clash never blocks sign-up. A mistyped, never-confirmed sign-up kept @hillary#8320,
--    so every later attempt with that handle failed with "Database error saving new user".
--    The profile trigger now picks a free tag when the requested one is taken.
-- 2. The sign-up form can check a handle before submitting (handle_taken).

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
end;
$$;

-- Is this handle#tag already someone's? (Handles are public on profiles anyway.)
create or replace function public.handle_taken(p_username text, p_tag text)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (select 1 from public.profiles where username = lower(p_username) and tag = p_tag);
$$;
revoke all on function public.handle_taken(text, text) from public;
grant execute on function public.handle_taken(text, text) to anon, authenticated;
