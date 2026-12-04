-- Floats: shared cloud saves and achievements for every Floats game.

-- 1. Hyperton keeps one cloud slot per life, so a player can have several rows.
alter table public.hyperton_saves drop constraint if exists hyperton_saves_user_id_key;

-- 2. One cloud save per player per game (used by Repercussion).
create table if not exists public.game_saves (
  user_id uuid not null references auth.users(id) on delete cascade,
  game text not null check (game ~ '^[a-z0-9_-]{2,32}$'),
  save_data jsonb not null default '{}'::jsonb,
  meta jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now(),
  primary key (user_id, game)
);
alter table public.game_saves enable row level security;
create policy "Players read own game saves" on public.game_saves for select to authenticated using ((select auth.uid()) = user_id);
create policy "Players insert own game saves" on public.game_saves for insert to authenticated with check ((select auth.uid()) = user_id);
create policy "Players update own game saves" on public.game_saves for update to authenticated using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);
create policy "Players delete own game saves" on public.game_saves for delete to authenticated using ((select auth.uid()) = user_id);

-- 3. Achievement catalog: what every game's achievements are and how to earn them.
create table if not exists public.achievement_defs (
  game text not null,
  id text not null,
  title text not null,
  description text not null,
  hint text not null default '',
  target integer not null default 1 check (target >= 1),
  icon text not null default 'trophy',
  sort integer not null default 0,
  primary key (game, id)
);
alter table public.achievement_defs enable row level security;
create policy "Achievement catalog is public" on public.achievement_defs for select to anon, authenticated using (true);

-- 4. Each player's progress and unlocks.
create table if not exists public.player_achievements (
  user_id uuid not null references auth.users(id) on delete cascade,
  game text not null,
  achievement_id text not null,
  progress integer not null default 0,
  unlocked_at timestamptz,
  updated_at timestamptz not null default now(),
  primary key (user_id, game, achievement_id),
  foreign key (game, achievement_id) references public.achievement_defs(game, id) on delete cascade
);
alter table public.player_achievements enable row level security;
create policy "Players read own achievements" on public.player_achievements for select to authenticated using ((select auth.uid()) = user_id);
create policy "Players insert own achievements" on public.player_achievements for insert to authenticated with check ((select auth.uid()) = user_id);
create policy "Players update own achievements" on public.player_achievements for update to authenticated using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);

-- Games report progress here. Progress only goes up and an unlock is never lost,
-- whichever device reports first. Unknown achievement ids are ignored.
-- p_items: [{ "id": "first_blood", "progress": 1, "unlocked_at": "2026-12-03T20:00:00Z" | null }]
create or replace function public.report_achievements(p_game text, p_items jsonb)
returns setof public.player_achievements
language sql
security invoker
set search_path = ''
as $$
  insert into public.player_achievements as pa (user_id, game, achievement_id, progress, unlocked_at, updated_at)
  select auth.uid(), d.game, d.id,
         least(greatest(coalesce((i->>'progress')::numeric, 0), 0), d.target)::int,
         case when i->>'unlocked_at' is not null then least((i->>'unlocked_at')::timestamptz, now()) end,
         now()
  from jsonb_array_elements(case when jsonb_typeof(p_items) = 'array' then p_items else '[]'::jsonb end) as i
  join public.achievement_defs d on d.game = p_game and d.id = i->>'id'
  where auth.uid() is not null
  on conflict (user_id, game, achievement_id) do update
    set progress = greatest(pa.progress, excluded.progress),
        unlocked_at = least(pa.unlocked_at, excluded.unlocked_at),
        updated_at = now()
  returning pa.*;
$$;
revoke execute on function public.report_achievements(text, jsonb) from public, anon;
grant execute on function public.report_achievements(text, jsonb) to authenticated;

insert into public.achievement_defs (game, id, title, description, hint, target, icon, sort) values
  ($$hyperton$$, $$clock_in$$, $$Clock In$$, $$Get a job through Jobber and finish your first shift.$$, $$Open the phone, find a job on Jobber and go to work.$$, 1, $$briefcase$$, 1),
  ($$hyperton$$, $$hard_worker$$, $$Hard Worker$$, $$Complete 20 work shifts.$$, $$Show up for your shifts. Missed shifts don't count.$$, 20, $$clock$$, 2),
  ($$hyperton$$, $$moving_up$$, $$Moving Up$$, $$Earn a promotion at work.$$, $$Keep your work score high and accept the promotion when your boss offers it.$$, 1, $$bolt$$, 3),
  ($$hyperton$$, $$back_to_school$$, $$Back to School$$, $$Finish a career course and earn a qualification.$$, $$Courses unlock better jobs. Check the careers screen.$$, 1, $$book$$, 4),
  ($$hyperton$$, $$stacked$$, $$Stacked$$, $$Have $5,000 between cash and savings.$$, $$Work, freelance and spend carefully.$$, 5000, $$coin$$, 5),
  ($$hyperton$$, $$hyperton_rich$$, $$Hyperton Rich$$, $$Have $50,000 between cash and savings.$$, $$A business or a senior job gets you there faster.$$, 50000, $$diamond$$, 6),
  ($$hyperton$$, $$social_circle$$, $$Social Circle$$, $$Make 3 new friends in the city.$$, $$Talk to people you meet around Hyperton.$$, 3, $$user$$, 7),
  ($$hyperton$$, $$its_a_match$$, $$It's a Match$$, $$Join P.U.L.S.E and match with someone.$$, $$Set up your P.U.L.S.E profile on the phone and start swiping.$$, 1, $$heart$$, 8),
  ($$hyperton$$, $$going_steady$$, $$Going Steady$$, $$Make it official with someone you met on P.U.L.S.E.$$, $$Chat, go on dates and keep the spark alive.$$, 1, $$heart$$, 9),
  ($$hyperton$$, $$getting_good$$, $$Getting Good$$, $$Train any skill to level 5.$$, $$Practise at home, the gym, or on the job.$$, 5, $$spark$$, 10),
  ($$hyperton$$, $$local_legend$$, $$Local Legend$$, $$Reach player level 10.$$, $$Everything you do earns XP.$$, 10, $$trophy$$, 11),
  ($$hyperton$$, $$open_for_business$$, $$Open for Business$$, $$Start your own business.$$, $$Use the Entrepreneur app once you have savings.$$, 1, $$flag$$, 12),
  ($$hyperton$$, $$awakened$$, $$Awakened$$, $$Awaken a superpower of your own.$$, $$Rumour says the city's labs have strange side effects.$$, 1, $$star$$, 13),
  ($$hyperton$$, $$one_month_in$$, $$One Month In$$, $$Live 30 days in Hyperton.$$, $$Eat, sleep and stay healthy. Days pass as you play.$$, 30, $$calendar$$, 14),
  ($$repercussion$$, $$first_blood$$, $$First Blood$$, $$Win your first fight in any mode.$$, $$Start a campaign or a Versus match.$$, 1, $$sword$$, 1),
  ($$repercussion$$, $$flawless$$, $$Flawless$$, $$Win a match without dropping a round.$$, $$Block heavy attacks and punish with combos.$$, 1, $$shield$$, 2),
  ($$repercussion$$, $$champion_hunter$$, $$Champion Hunter$$, $$Defeat 5 of Vharzun's champions.$$, $$Every champion you beat in the campaign joins your collection.$$, 5, $$user$$, 3),
  ($$repercussion$$, $$half_the_vault$$, $$Half the Vault$$, $$Collect 10 of the 20 champions.$$, $$Clear a full campaign roster of 10 champions.$$, 10, $$grid$$, 4),
  ($$repercussion$$, $$full_vault$$, $$The Full Vault$$, $$Collect all 20 champions.$$, $$Each campaign draws 10 at random, so you'll need more than one run.$$, 20, $$diamond$$, 5),
  ($$repercussion$$, $$collector_falls$$, $$The Collector Falls$$, $$Defeat Vharzun at the end of a campaign.$$, $$Beat all 10 champions, then face The Collector himself.$$, 1, $$trophy$$, 6),
  ($$repercussion$$, $$untouchable$$, $$Untouchable$$, $$Clear a whole campaign without losing a fight.$$, $$Pick a fighter you know well before you start.$$, 1, $$star$$, 7),
  ($$repercussion$$, $$again$$, $$Again!$$, $$Clear the campaign 3 times.$$, $$Start a new campaign after you win for a fresh roster.$$, 3, $$refresh$$, 8),
  ($$repercussion$$, $$brutal$$, $$Brutal Honesty$$, $$Win a fight on Brutal difficulty.$$, $$Pick Brutal in Versus, or set it as your default in Settings.$$, 1, $$bolt$$, 9),
  ($$repercussion$$, $$arsenal$$, $$Arsenal$$, $$Own 12 weapons.$$, $$Each champion you defeat brings their weapon with them.$$, 12, $$sword$$, 10),
  ($$repercussion$$, $$veteran$$, $$Veteran$$, $$Win 25 fights.$$, $$Campaign and Versus wins both count.$$, 25, $$flag$$, 11)
on conflict (game, id) do update set title = excluded.title, description = excluded.description, hint = excluded.hint, target = excluded.target, icon = excluded.icon, sort = excluded.sort;
