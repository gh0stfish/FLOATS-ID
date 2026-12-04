# FLOATS-ID

The Floats launcher: one Floats ID for every Floats game. Sign in here and you are signed in to
[Hyperton](https://gh0stfish.github.io/Hyperton/) and [Repercussion](https://gh0stfish.github.io/Repercussions/)
too, because all three are served from the same origin (`gh0stfish.github.io`) and share the Supabase session.

The launcher shows each game's cloud save and every achievement, locked ones included, with how to earn them
and an **Up next** list of the goals you are closest to. It refreshes when you come back from a game tab.

## Pieces

| path | what |
| --- | --- |
| `index.html` | the launcher (single file, Supabase JS from the CDN) |
| `sdk/floats-sdk.js` | **Floats SDK**, the canonical copy. Sign-in page, corner account button, sign-in popup, "sign in or play as a guest" prompt, achievement toasts, cloud saves. Each game ships its own copy (`Repercussions/js/floats-sdk.js`, `Hyperton/public/floats-sdk.js`); update them together. |
| `supabase/migrations/` | database schema for cloud saves and achievements (already applied to the Floats project) |

## Data (Supabase project "Floats")

- `profiles`: the Floats ID (display name, handle, tag, avatar).
- `hyperton_saves`: one row per Hyperton life (a player can have several).
- `game_saves`: one cloud save per player per game (Repercussion).
- `achievement_defs`: the achievement catalog for every game (title, how to earn it, target). Public read.
- `player_achievements`: each player's progress and unlocks. Games write through `report_achievements(game, items)`,
  which only ever raises progress and keeps the earliest unlock, so devices can't overwrite each other.

All player tables use row-level security: a player can only read and write their own rows.

### Adding an achievement

Add a row to `achievement_defs` (new migration) and the same id, title and target to the game's catalog
(`Repercussions/js/floats.js` or `Hyperton/src/helpers/floats.ts`), plus a progress value for it.

## Google sign-in

"Continue with Google" returns to the page it was started from. Add the game URLs
(`https://gh0stfish.github.io/Hyperton/**`, `https://gh0stfish.github.io/Repercussions/**`) to
Supabase → Authentication → URL Configuration → Redirect URLs, or Google sign-ins from a game land on the Site URL.
