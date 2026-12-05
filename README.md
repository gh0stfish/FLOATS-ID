# FLOATS-ID

The Floats launcher: one Floats ID for every Floats game. Sign in here and you are signed in to
[Hyperton](https://gh0stfish.github.io/Hyperton/) and [Repercussion](https://gh0stfish.github.io/Repercussions/)
too, because all three are served from the same origin (`gh0stfish.github.io`) and share the Supabase session.

The launcher shows each game's cloud save and every achievement, locked ones included, with how to earn them
and an **Up next** list of the goals you are closest to. It refreshes when you come back from a game tab.

## Pieces

| path | what |
| --- | --- |
| `index.html` | the launcher (single file) |
| `sdk/floats-sdk.js` | **Floats SDK**, the canonical copy. Sign-in page, corner account button, sign-in popup, "sign in or play as a guest" prompt, achievement toasts, cloud saves. Each game ships its own copy (`Repercussions/js/floats-sdk.js`, `Hyperton/public/floats-sdk.js`); update them together. |
| `sdk/supabase.js` | supabase-js 2 (UMD), served from Floats itself so no CDN sees players' IP addresses. The SDK loads the `supabase.js` next to it, so each game ships a copy too. |
| `assets/fonts/` | self-hosted fonts (no Google Fonts requests) |
| `legal/` | **Privacy Policy** and **Terms of Service** (`privacy.html`, `terms.html`) |
| `admin/` | **Analytics dashboard**, owner only: players, sign-ins, play sessions, time played, guests, devices |
| `supabase/migrations/` | database schema for cloud saves, achievements and analytics (already applied to the Floats project) |

## Data (Supabase project "Floats")

- `profiles`: the Floats ID (display name, handle, tag, avatar).
- `hyperton_saves`: one row per Hyperton life (a player can have several).
- `game_saves`: one cloud save per player per game (Repercussion).
- `achievement_defs`: the achievement catalog for every game (title, how to earn it, target). Public read.
- `player_achievements`: each player's progress and unlocks. Games write through `report_achievements(game, items)`,
  which only ever raises progress and keeps the earliest unlock, so devices can't overwrite each other.

All player tables use row-level security: a player can only read and write their own rows.

**Only confirmed accounts are Floats IDs.** Supabase stores a sign-up as soon as the form is sent, but the
profile (display name and handle#tag) is only created once the email code is confirmed. Analytics only count
confirmed accounts. Sign-ups that are never confirmed are deleted after 24 hours by the hourly
`floats-purge-unconfirmed` pg_cron job. Keep **Confirm email** switched on in Supabase (Authentication → Sign In /
Providers → Email), or every sign-up counts as confirmed straight away.

### Adding an achievement

Add a row to `achievement_defs` (new migration) and the same id, title and target to the game's catalog
(`Repercussions/js/floats.js` or `Hyperton/src/helpers/floats.ts`), plus a progress value for it.

## Analytics

Open **`/FLOATS-ID/admin/`**, or **Analytics** in the account menu (only admins see it).

What is recorded:

- **Sign-ups and sign-ins** (`account_events`): a database trigger on Supabase Auth logs every real sign-in, from the
  launcher or any game. Token refreshes are not counted.
- **Play sessions** (`play_sessions`): the SDK opens a session whenever the launcher or a game is opened, guests included,
  and reports play time about once a minute and when the tab is hidden or closed. Only time the page is on screen and in
  use counts: after 3 minutes without a tap, key or mouse move it stops counting, and after 30 minutes away the next
  visit is a new session. Each session keeps the game, device type, browser, OS, time zone (a rough location),
  language and the site that sent the visitor. No IP addresses.
- Guests get a random visitor id in `localStorage`, so the same device counts as one visitor across the launcher and
  both games.

Nobody can read these tables directly (row-level security with no policies). The SDK writes through
`track_session_start` / `track_session_ping`, and the dashboard reads through `admin_overview` / `admin_player`,
which refuse anyone who is not in `floats_admins`. To add an admin, in the SQL editor:

```sql
insert into public.floats_admins (user_id) select id from auth.users where email = 'friend@example.com';
```

A game can opt out with `Floats.init({ ..., track: false })`.

## Privacy and legal

- **Consent first.** Play statistics only start after the player taps *Allow stats* on the privacy banner (shared by the launcher and every game). *No thanks*, or a browser sending Global Privacy Control, means nothing is tracked. Turning stats off later in *Privacy & data* deletes that device's recorded sessions (`forget_device`).
- **Privacy & data panel** (`Floats.privacy.open()`): stats on/off, *Download my data* (`export_my_data`, JSON) and *Delete my Floats ID* (`delete_my_account`). It is in every game's account popup, the launcher's Security page, the user menu and the legal pages.
- **Age and terms.** Sign-up asks for an age group (18+, 13–17 with a parent or guardian's OK, under 13 is refused) and a tick to agree to the Terms and Privacy Policy. Both are saved in `legal_acceptances` when the email is confirmed. Players who signed up earlier are asked once, after they sign in.
- **Changing the policies.** Edit `legal/privacy.html` / `legal/terms.html`. If players must agree again, set `TERMS_VERSION` in `sdk/floats-sdk.js` to the new date (and sync the game copies).
- **Contact details.** Fill in the contact email (and, optionally, the operator's name) with `bash legal/set-details.sh 'contact@example.com' 'Name'`.
- **Retention.** Unconfirmed sign-ups: 24 hours. Play statistics and sign-in records: 13 months (`purge_old_analytics`, daily).

## Google sign-in

"Continue with Google" returns to the page it was started from. Add the game URLs
(`https://gh0stfish.github.io/Hyperton/**`, `https://gh0stfish.github.io/Repercussions/**`) to
Supabase → Authentication → URL Configuration → Redirect URLs, or Google sign-ins from a game land on the Site URL.

## One domain for everything

The launcher and both games build their links from the address they are served from, so they work unchanged on
`gh0stfish.github.io` or on a custom domain. One domain covers all three, as long as it is the custom domain of
the **user site** (the repository named `gh0stfish.github.io`). GitHub Pages then serves every project site under it:

| page | address |
| --- | --- |
| launcher | `https://YOURDOMAIN/FLOATS-ID/` (the bare domain forwards here) |
| Hyperton | `https://YOURDOMAIN/Hyperton/` |
| Repercussion | `https://YOURDOMAIN/Repercussions/` |

Do not set the domain on `FLOATS-ID` itself: a project site with its own domain does not take the other games with
it, and the games would land on a different origin with a separate sign-in.

1. Buy the domain.
2. Create a **public** repository named `gh0stfish.github.io` and copy `custom-domain/index.html` into it as
   `index.html` (it forwards the bare domain to the launcher). Turn on Pages for it (Settings → Pages → deploy
   from the `main` branch).
3. In that repository, Settings → Pages → Custom domain: enter the domain and save. This writes a `CNAME` file.
4. At the registrar, point the domain at GitHub Pages: `A` records for the apex to `185.199.108.153`,
   `185.199.109.153`, `185.199.110.153`, `185.199.111.153` (and `AAAA` to `2606:50c0:8000::153` to `…8003::153`),
   plus `CNAME www → gh0stfish.github.io`. Verify the domain under GitHub → Settings → Pages so nobody else can
   claim it.
5. Once the certificate is issued, tick **Enforce HTTPS**.
6. Supabase → Authentication → URL Configuration: set the Site URL to `https://YOURDOMAIN/FLOATS-ID/` and add
   `https://YOURDOMAIN/**` to Redirect URLs (keep the `gh0stfish.github.io` entries while old links are around).
   In Google Cloud, the OAuth client's redirect URI stays the Supabase callback, so it needs no change.

Old `gh0stfish.github.io/...` links redirect to the custom domain automatically. Players are signed out once
when moving to the new domain (browsers keep sign-ins per domain); cloud saves are unaffected.
