# unfollow-ig

Manage your Instagram relationships from an interactive CLI: scrape who follows
you and who you follow, then review and act on four lists — **unfollow** people
who don't follow you back, **follow back** people who follow you, **remove**
people as your follower (so they stop following you), and curate your
**mutuals** (unfollow, or cut the tie both ways). Every action is reviewed first
(one by one, or in bulk) and executed later, paced to stay under Instagram's
limits.

It drives the **real, installed Google Chrome** with Playwright and reuses a
session you export yourself from a normal browser — the program never logs in,
so Instagram's anti-automation login block is never triggered. The follow /
unfollow / remove actions click the actual Instagram UI (no private APIs).

> **Why cookie export and not "just use my Chrome profile"?** Since Chrome 136,
> Chrome refuses to enable remote debugging on its default profile directory, so
> an automated browser cannot attach to your live profile. Exporting the
> session's cookies and injecting them into Playwright's own (non-default)
> browser is the reliable way to reuse your login.

## Requirements

- Node.js >= 18
- **Google Chrome installed** (used via Playwright's `channel: "chrome"` — no
  `npx playwright install` needed)
- An Instagram account you are logged into in a normal browser, plus the free
  **Cookie-Editor** browser extension

## Install

```bash
git clone https://github.com/NicolasPazz/unfollowers-ig.git
cd unfollowers-ig
npm install
```

Create a `.env` file in the project root (see `.env.example`):

```env
IG_USERNAME=your_instagram_username   # required
MAX_PER_HOUR=20                        # target pace: spacing = 3600/MAX_PER_HOUR s (±20% jitter)
MAX_PER_DAY=200                        # hard cap of EFFECTIVE actions per day
DAILY_RESET_HOUR=0                     # local hour (0-23) the daily cap resets at
STOP_USERNAME=NULL                     # optional: stop a run at this user (NULL = off)
# LOG_TZ=America/Argentina/Buenos_Aires  # optional: timezone for log timestamps
```

Only `IG_USERNAME` is required (the app throws on startup if it's missing).
`MAX_PER_HOUR` / `MAX_PER_DAY` apply to **every** bulk action, counting only
actions that **actually took effect**. Pacing is per action; the daily cap is
**account-wide** — the combined total of unfollows + follows + removes in a day
is what's compared to `MAX_PER_DAY` (Instagram's write limits are per-account,
so three separate caps would be too aggressive). The daily cap resets at the local
`DAILY_RESET_HOUR` (default `0` = midnight); set it to e.g. `14` so the "day"
runs 14:00→14:00 and you can hibernate the PC overnight without the cap resetting
while the program is asleep. When the cap is hit the run **sleeps** (parked on
`about:blank`, no busy loop) until the next reset; on an "Action Blocked" dialog
it **backs off for a few hours and retries** the same account.

## Session setup (export your cookies)

Do this once (and again whenever the session expires):

1. In a normal browser where you are **logged into Instagram**, install the
   **Cookie-Editor** extension.
2. Open **instagram.com**, click Cookie-Editor, then **Export → Export as JSON**.
3. Paste that JSON into a file named **`browser-cookies.json`** in the project
   root.

On the next `npm run dev` the app automatically converts `browser-cookies.json`
into **`cookies.json`** (Playwright format) and injects it. To convert manually:
`node convert-cookies.mjs` (it warns if the important `sessionid` cookie is
missing). The program never logs in and never reads Chrome's encrypted store.

## Run

```bash
npm run dev
```

This opens an interactive menu, grouped by **who** the accounts are:

```
1) Update my lists           Scan Instagram and rebuild every list below.
2) People I follow           → Unfollow the ones who don't follow me back.
3) People who follow me       → Follow them back, or remove them as a follower.
4) Mutuals (we follow each other) → Unfollow, or cut the tie both ways.
5) My circle                 → Follow back circle accounts, or discover new ones.
6) Summary                   How many accounts are in each list (no browser).
0) Exit
```

A Chrome window opens; leave it open while a task runs. Every job has a **Review**
step (choose what to do, nothing happens live) and a **Run** step (executes your
choices, paced).

### 1 — Update my lists

- **Full refresh (recommended):** scrapes followers + following and rebuilds all
  four candidate lists. Crash-safe: it clears `followers.txt` / `following.txt`
  for a fresh snapshot but keeps the new data **only if the scan finished well**;
  otherwise it **restores the last completed snapshot** (a bad run never replaces
  good data with partial data). A hard kill mid-scan is recovered automatically
  on the next startup via a lock file + `data/backups/<timestamp>/` snapshots.
- **Advanced:** run one granular step (update followers / following, or rebuild
  any single list) when you know you only need one. This is also where
  **"Update who liked my posts"** lives — the scan that powers ghost detection
  (see below). It's slow (it opens every post's likes), so it's a separate step;
  a full refresh runs it automatically at the end.

**Ghost detection.** A **ghost** is a follower who has **never liked any of your
posts**. To find them, the tool opens your profile, enumerates every post, and
scrapes each post's "likes" list, unioning everyone into `likers.txt`; a ghost
is then any follower absent from that union. The scan runs at the end of a full
refresh (best-effort — if Instagram rate-limits it, your other lists are still
up to date and you can finish it later from the Advanced menu). `likers.txt` is
append-only (a union across runs), so a partial scan still helps and is never
treated as proof someone didn't like you. Ghosts aren't a separate list — they
surface as a **filter**: a "ghosts" group in the Remove-as-follower review, and
a "ghosts only" filter in the Mutuals review (see below).

**Circle discovery (read-only).** The Advanced step **"Scan my circle"** finds
accounts in your personal network: for every one of your **mutuals** (people you
follow who also follow you — the most personal slice of your graph), it scrapes
who *they* follow and tallies it, so `circle.csv` comes out **ranked by how many
of your mutuals follow each account** (desc), with a `relacion` column
(`mutuo` / `sigo` / `me-sigue` / `nuevo`) so new discoveries stand out and a
`conectado_por` column listing **which of your mutuals follow that account** —
the people who connect you to it (the record behind the count). The
higher the count, the more embedded that account is in your circle. Using only
mutuals as the sources keeps the ranking tight and is far cheaper than scanning
every following. It also writes **`circle_follow_back.csv`**: the `me-sigue`
subset (accounts in your circle that already follow you but you don't follow
back) ranked by circle count — the ideal **follow-back candidates**, since
they're both in your circle *and* chose to follow you. It changes **nothing**
(no follows/unfollows). It's slow (it opens each mutual's following-list) and
resumable: progress lives in `circle_scanned.txt` + `circle_counts.txt` +
`circle_links.txt`, so a rate-limit or a close just means re-running continues
where it left off.
Accounts that themselves follow more than a cap (default 2000, a `const` in
`utils.ts`) are skipped as noise.

Once you've scanned your circle, the top-level **My circle** menu turns the
results into two actionable flows, each with a **Review** step (walk the
candidates ranked most-connected first, Follow / Skip, opt-in — nothing is
followed unless you pick it) and a **Run** step (follows the ones you picked,
paced and capped like every other run):

- **Follow back from my circle** — circle accounts that **already follow you**
  but you don't follow back (`circle_follow.csv` + `circle_follow_picks.txt`).
- **Discover new accounts** — circle accounts you **don't** follow and that
  **don't** follow you yet (`circle_discover.csv` + `circle_discover_picks.txt`);
  a cold follow, pure discovery.

Both keep their picks separate from the general "Follow them back" list, so
running one only follows the circle accounts you chose there.

The scan itself paces too: a jittered pause between accounts plus a ~3-minute
rest every 15 (both `const`s in `utils.ts`), so a long read-heavy scan doesn't
hammer Instagram.

### 2 — Unfollow people who don't follow me back

`unfollowers.csv` = `following − followers`. Review one by one (Unfollow / Keep;
keeps are whitelisted in `keep_following.txt`), then Run to unfollow everyone
still marked.

### 3 — People who follow me

- **Follow back:** `to_follow.csv` = `followers − following`. Review (Follow /
  Skip; skips stored in `skip_follow.txt`), then Run. You can narrow the review
  to **non-ghosts** (fans who liked ≥1 post — the ones worth following back) or
  **ghosts** (never liked); needs the likes scan first. Private accounts settle
  to a **"Pendiente" / "Requested"** button — that counts as a successful
  (pending) follow.
- **Remove as follower:** uses Instagram's native **"Remove follower"** (it does
  **not** block them and does **not** change who you follow). The candidate list
  is *all your followers*, defaulting to **Keep**, so an un-reviewed run never
  removes anyone. Review by group — **all followers**, **fans** (followers you
  don't follow back), your **skip list**, **ghosts** (followers who never liked
  a post), or **ghost fans** (never liked **and** you don't follow back — the
  usual pick; ghost groups need the likes scan first) — then Run. The Run opens **your own
  Followers list** and clicks the inline **Remove** button on each marked row
  (that's where Instagram puts the control — not in the other profile's "…"
  menu). It scrolls the list top-to-bottom removing the pending accounts, then
  makes another pass to catch any the virtualized list skipped, and finally logs
  anyone it couldn't reach.

### 4 — Mutuals (we follow each other)

`mutuals.csv` = `following ∩ followers`, a 3-state list. Review with three
choices per account — **Leave** / **Unfollow** (you stop following, they still
follow you) / **Cut both** (unfollow **and** remove them as a follower) — then
Run, which performs the chosen action(s) per account. You can narrow the review
to **ghosts only** (mutuals who never liked a post), which is the natural place
to unfollow or cut a ghost you also follow.

## Review mode (shared by every job)

Each review opens the **real Instagram profile** of each account (scroll the
grid, open posts/reels/stories normally). A floating bar sits on top with a
progress counter (`3 / 20`) and the choice buttons — each labelled with the key
that triggers it (`←`, `→`, or a number). It does **not** cover the content; only
the bar captures clicks.

- **Keyboard:** `←` / `1` = first choice, `→` / `2` = second (number keys `1..N`
  for all, e.g. mutuals' `3`), `Backspace` = **Back** (re-review the previous
  profile to fix a mistake), `Esc` = Quit. The start of each review logs the
  exact mapping.
- **Bulk:** an `All: <choice>` button per choice applies it to **every account
  still ahead** in the queue, after an inline Confirm, then ends the review.
- **Scopes** (which accounts to go through): the pending ones, the ones you
  already chose to keep/skip (to change your mind), **only the ones you haven't
  reviewed yet** (so you can stop partway and resume on just the rest), or all.
- **Consistency check:** when a profile opens, its real relationship is checked
  against the list's invariant. If it no longer fits (e.g. you're reviewing
  follow-backs but they've stopped following you), it is **auto-skipped**, the
  change is written to `followers.txt` / `following.txt`, and all lists are
  rebuilt at the end of the review — with a short log line. A profile that no
  longer exists (**"page not available"**) is likewise auto-skipped and
  **purged from every list** (ground-truth, decisions, candidate CSVs) — the one
  case where absence is treated as proof, since a dead profile is hard evidence.
  The Run flows (unfollow / follow / mutuals) do the same when they open a
  deleted profile.
- **Resume** is also checkpointed per flow/scope; a decision is written
  immediately and the next few profiles are preloaded in background tabs.

## Running actions (unfollow / follow / remove / mutuals)

Each Run processes the rows marked to act on and for each account performs the
UI action, then paces `~3600/MAX_PER_HOUR` s (±20% jitter) **after an effective
action only**. Unfollow / follow-back / mutuals open each profile and click its
follow button, confirming by the label flipping (Instagram shows no popup).
**Remove-as-follower** is different: it opens *your own Followers list* and
clicks the inline Remove button on each marked row, confirming in the dialog
that follows — scrolling the list, with one retry pass for rows the virtualized
list skipped, and logging anyone left unreachable. Effective actions are timestamped in a per-type history log
(`unfollow_history.log` / `follow_history.log` / `remove_history.log`) so the
daily cap survives restarts. Failures stay in the list to retry; resolved rows
are dropped.

**Lists stay in sync automatically.** As a run acts it updates the ground-truth
`followers.txt` / `following.txt`, and when it finishes it rebuilds every derived
list — so you don't have to re-run "Update my lists" to see the effect.

## Rate-limit handling

- **List scraping:** a real rate-limit is detected two ways — the modal falling
  back to **"Suggestions for you"** (detected by its UI text) and an **HTTP 429
  on the real list-fetch GET** (`/api/v1/friendships/{id}/followers|following/`).
  Either triggers a `RateLimitError` and an hours-long back-off. The per-row
  `show_many` POST (follow-button state, which this tool never uses) 429s easily
  and independently and is **ignored**.
- **Actions:** pacing + daily cap + "Action Blocked" back-off as described above.

## Generated files (all under `data/`, git-ignored)

| Path | Description |
| --- | --- |
| `cookies.json` (root) | Injected Instagram session (from `convert-cookies.mjs`) |
| `followers.txt` / `following.txt` | Who follows you / who you follow (scraped) |
| `likers.txt` | Everyone who liked ≥1 of your posts (scraped, append-only union; a follower absent from it is a "ghost") |
| `circle.csv` | Circle ranking (`conexiones;usuario;url;relacion;conectado_por`): how many of your mutuals follow each account, and which ones |
| `circle_follow_back.csv` | Follow-back candidates (`conexiones;usuario;url;conectado_por`): the `me-sigue` subset of the circle ranking (in your circle and already follow you) |
| `circle_follow.csv` | Reviewable circle follow-back list (`marcado;usuario;url`, ranked, opt-in); `circle_follow_picks.txt` keeps your "follow" picks across rebuilds |
| `circle_discover.csv` | Reviewable circle discovery list (accounts you don't follow and that don't follow you; ranked, opt-in); `circle_discover_picks.txt` keeps your picks |
| `circle_counts.txt` / `circle_links.txt` / `circle_scanned.txt` | Circle-scan running tally + which of your mutuals follow each account (connectors) + which of your mutuals are already scanned (resume) |
| `unfollowers.csv` | Unfollow candidates (`marcado;usuario;url`) |
| `to_follow.csv` | Follow-back candidates |
| `remove_followers.csv` | Remove-as-follower candidates (default Keep) |
| `mutuals.csv` | Mutuals, 3-state (`estado;usuario;url`) |
| `keep_following.txt` / `skip_follow.txt` | Keep / skip decisions (survive rebuilds) |
| `remove_followers_picks.txt` / `mutuals_decisions.txt` | Remove / mutuals picks |
| `reviewed_*.txt` | Per-flow "already reviewed" ledgers (the unreviewed scope) |
| `unfollowed.txt` / `followed.txt` | Append logs of accounts acted on |
| `*_history.log` | Timestamps of effective actions (daily cap) |
| `review_progress_*.txt` | Resume checkpoints per review flow/scope |
| `backups/<timestamp>/` | Crash-safe snapshots for "Update my lists" |
| `app.log` (root) | Runtime log |

## How it works

- **Playwright + your real Chrome** (`channel: "chrome"`, `headless: false`) in
  Playwright's own non-default profile dir, so Chrome 136+'s remote-debugging
  restriction doesn't apply. `bypassCSP: true` is set because Instagram's CSP
  forbids `unsafe-eval` (needed by `page.$$eval` / `waitForFunction`).
- The session comes only from injecting `cookies.json`.
- **Lossy-scrape safety:** the followers/following modals recycle rows, so a few
  accounts can be missed in a pass. Absence from a scrape is **never** treated as
  proof a relationship changed — decisions are pruned only on positive evidence
  (the account crossed to the other side). The scraper captures usernames
  incrementally on every scroll step and unions them across rounds.

## Project structure

```
src/
  main.ts              Interactive menu + browser setup
  config.ts            .env settings, timing table, cookie path
  utils.ts             Scraping, candidate lists, review + run flows
  logger.ts            Winston logger
  pages/
    instagramPage.ts   Page object: session, navigation, UI actions
    selectors.ts       All CSS selectors + UI text matchers
convert-cookies.mjs    Cookie-Editor export -> cookies.json
data/                  Generated lists, CSVs and backups (git-ignored)
```

Everything that depends on Instagram's markup lives in `src/pages/selectors.ts`;
all timing lives in `src/config.ts` (`TIMING`). If a run stops finding an
element, those are the files to update.

## Notes and limitations

- **Session expiry:** re-export cookies into `browser-cookies.json` and re-run;
  `sessionid` typically lasts weeks.
- **Instagram markup changes** can break selectors — update `selectors.ts`.
- `20/hour` + `200/day` are conservative community estimates for an established
  account (go lower for a new one). Instagram publishes no official numbers.
- Use at your own risk; automating Instagram may violate its Terms of Service.

## Scripts

- `npm run dev` — run the interactive app via `ts-node/esm`.
- `node convert-cookies.mjs` — convert `browser-cookies.json` to `cookies.json`.
