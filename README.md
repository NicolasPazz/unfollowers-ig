# unfollow-ig

Scrapes your Instagram followers and following lists, computes who you follow
that doesn't follow you back ("unfollowers"), and lets you unfollow them —
either in bulk or one by one through an interactive review mode.

It drives the **real, installed Google Chrome** with Playwright and reuses a
session you export yourself from a normal browser — the program never logs in,
so Instagram's anti-automation login block (which rejects a correct password
from an automated browser) is never triggered. There is no use of unofficial
private APIs for the unfollow action itself; it clicks the actual Instagram UI.

> **Why cookie export and not "just use my Chrome profile"?** Since Chrome 136,
> Chrome refuses to enable remote debugging on its default profile directory (a
> security measure), so an automated browser cannot attach to your live profile.
> Exporting the session's cookies and injecting them into Playwright's own
> (non-default) browser is the reliable way to reuse your login.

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

Create a `.env` file in the project root:

```env
IG_USERNAME=your_instagram_username    # required
MAX_PER_HOUR=20                         # target pace: spacing = 3600/MAX_PER_HOUR s (±20% jitter)
MAX_PER_DAY=200                         # hard cap of EFFECTIVE actions per calendar day (resets at local 00:00)
STOP_USERNAME=                          # optional: stop the bulk run when this user is reached
```

`MAX_PER_HOUR` / `MAX_PER_DAY` apply to both bulk unfollow (5) and bulk follow
(7). Only actions that **actually took effect** count toward them (skips,
already-done and failures don't). The daily cap **resets at local 00:00** (not
24h after each action); when it's hit the run **sleeps until the next midnight**
(no busy loop); when Instagram shows "Action Blocked" it **backs off for a few
hours and retries** the same account. `200/day` and `20/hour` are conservative,
established-account defaults.

Only `IG_USERNAME` is required; the app throws on startup if it is missing.

## Session setup (export your cookies)

Do this once (and again whenever the session expires):

1. In a normal browser where you are **logged into Instagram**, install the
   **Cookie-Editor** extension.
2. Open **instagram.com**, click Cookie-Editor, then **Export → Export as JSON**
   (this copies the cookies to your clipboard).
3. Paste them into a file named **`browser-cookies.json`** in the project root.

That's it — on the next `npm run dev` the app automatically converts
`browser-cookies.json` into **`cookies.json`** (Playwright format) and injects
it. To convert manually you can still run `node convert-cookies.mjs`; it warns
if the important `sessionid` cookie is missing.

## Run

```bash
npm run dev
```

This runs `src/main.ts` through the `ts-node/esm` loader and shows an
interactive menu:

```
1) Get followers
2) Get following
3) Get unfollowers (build the list)
4) Run 1, 2 and 3 in a loop until the lists are complete
5) Unfollow the accounts marked to unfollow
6) Get accounts to follow back (build the list)
7) Follow the accounts marked to follow
8) Review who to unfollow (one by one)
9) Review who to follow back (one by one)
```

Enter the number and press Enter. A Chrome window opens; leave it open while the
task runs.

- **Unfollow side:** 3 builds the unfollowers list, 8 reviews it one by one,
  5 unfollows everyone still marked.
- **Follow-back side (mirror):** 6 builds the "to follow" list (people who
  follow you that you don't follow back), 9 reviews it one by one, 7 follows
  everyone still marked.

Choosing a review (**8** or **9**) opens a short sub-menu to pick which accounts
to go through:

```
1) Only the ones currently set to unfollow/follow
2) Only the ones you chose to keep/skip
3) All of them
```

### Login

The program does **not** log in. It injects the cookies from `cookies.json` (see
"Session setup" above) and verifies the session by loading Instagram and checking
for the login form. If the session is missing or expired, the app stops with a
message telling you to re-export your cookies and run `node convert-cookies.mjs`
again.

## Typical workflow

1. **Option 4** — scrape followers + following and build the unfollowers CSV.
2. **Option 8** — review each unfollower and decide who to keep.
3. **Option 5** — unfollow everyone still marked `true`.

(Mirror for following back: **6** to build the list, **9** to review, **7** to
follow.)

## Menu options

| Option | Action | Output |
| --- | --- | --- |
| 1 | Scrape accounts that follow you (merged into the file) | `data/followers.txt` |
| 2 | Scrape accounts you follow (merged into the file) | `data/following.txt` |
| 3 | Compute unfollowers (`following` − `followers`) | `data/unfollowers.csv` |
| 4 | Loop 1 + 2 + 3 until two rounds in a row add nothing new | all of the above |
| 5 | Bulk unfollow every row marked `true` | updates CSV, appends `data/unfollowed.txt` |
| 6 | Compute accounts to follow back (`followers` − `following`) | `data/to_follow.csv` |
| 7 | Bulk follow every row marked `true` | updates CSV, appends `data/followed.txt` |
| 8 | Review the unfollowers list one by one (Unfollow / Keep) | updates `unfollowers.csv` |
| 9 | Review the "to follow" list one by one (Follow / Skip) | updates `to_follow.csv` |

Options 8 and 9 first ask **which** accounts to review: only the ones set to
act on, only the ones you chose to keep/skip, or all of them.

> **Why option 4 loops.** Instagram loads the followers/following modals in
> chunks and recycles rows out of the DOM as you scroll. The scraper now
> **captures usernames incrementally on every scroll step** (not just once at the
> bottom), so a single pass gets almost the whole list; the loop is the safety
> net that fills any remainder. Option 4 **clears `followers.txt` /
> `following.txt` first** (fresh
> snapshot), reads the **follower/following counts from the profile header as
> targets**, then repeats the cycle, accumulating the union across rounds. It
> **stops re-scraping each list once it reaches its target count** — this both
> guarantees completeness and prevents over-collecting (re-opening the followers
> modal many times makes Instagram inject rotating "suggested" accounts that
> would otherwise pollute the union). The loop ends when both lists hit their
> targets, or after **N rounds in a row where every still-incomplete list adds
> nothing new** (default 2), or at the **safety cap** (default 10 rounds). It
> also **pauses ~75 s between rounds** (`cooldownBetweenRoundsMs`, 0 disables) to
> space out requests and delay Instagram's 429 rate-limit.
> `requiredStableRounds` / `maxRounds` are parametrizable on
> `scrapeUntilStable`. It logs every round's totals (so you can see it
> progressing, not stuck) and warns at the end if the collected totals still
> don't match the profile counts.
>
> **Crash-safe (backup + commit-or-rollback + auto-recovery).** Because option 4
> clears your lists, every backup under `data/backups/<timestamp>/` carries a
> `status.json` marking whether that snapshot was **completed correctly**, and a
> scan writes a lock file while it runs. The protected files are `followers.txt`,
> `following.txt`, `unfollowers.csv`, `to_follow.csv`, `keep_following.txt` and
> `skip_follow.txt`. The freshly-scraped files are kept **only if the scan
> finished well** (both lists completed or stabilised) — then they're saved as a
> new *completed* snapshot. If the scan is cut off, rate-limited, or errors out,
> the last completed snapshot is **restored** — a bad run never replaces good
> data with partial data. Only on a clean finish does it prune stale keep/skip
> decisions and rebuild **both** candidate lists (unfollowers **and** to-follow);
> pruned decisions are appended to `data/backups/removed_decisions.log` so a wrong
> prune is always recoverable.
>
> **Hard kills are handled too.** If you close the terminal / kill the process
> mid-scan, the restore can't run — but the lock file survives, so **on the next
> startup the program automatically restores the last completed snapshot** over
> the partial files. It then keeps only the newest completed snapshot and deletes
> the rest, so backups never pile up. No manual copying needed.

### Option 3 — unfollowers CSV

`data/unfollowers.csv` uses `;` as the separator and has the header
`marcado;usuario;url`:

```
marcado;usuario;url
true;some_user;https://www.instagram.com/some_user/
```

- `marcado` is the boolean deciding whether the user will be unfollowed.
- **New rows default to `marcado=true`** (everyone is an unfollow candidate until
  you decide otherwise).
- The CSV is **regenerated fresh** from the current `following − followers` each
  time, so accounts that started following you back drop out automatically. Your
  "keep" decisions (rows set to `false`) are preserved in `data/keep_following.txt`
  and re-applied on every regeneration. (The follow-back side works the same via
  `data/skip_follow.txt`.)
- **Self-updating decisions.** On each regeneration, keep/skip entries that are
  no longer candidates (they now follow you back, or you no longer follow them)
  are **pruned** from the decision file, so the list stays current instead of
  carrying stale decisions forever. Guarded against empty snapshots.

### Option 5 — bulk unfollow

First it **cleans the keep-list**: any account you chose to keep
(`marcado=false`, stored in `data/keep_following.txt`) that you no longer follow
— i.e. not present in the current `data/following.txt` snapshot — is removed
from the keep-list (a stale "keep" is meaningless and would wrongly re-whitelist
the account if it ever came back as a candidate). This is skipped if
`following.txt` is empty/missing, so it never wipes the whole list by accident.

Then it processes every row with `marcado=true`, in order. For each user it:

1. Opens the profile and **pre-checks the real button state** — if you are not
   actually following them (stale CSV), it skips without acting.
2. Clicks "Following" → "Unfollow" and confirms by the button **flipping to
   "Follow"** (Instagram shows no popup), polling the label rather than waiting
   on a network request.
3. On a confirmed unfollow: removes the row from the CSV, appends the username
   to `data/unfollowed.txt`, and records a timestamp in
   `data/unfollow_history.log` (used for the daily cap). A skip/unavailable is
   also dropped from the CSV but **not** counted; a failure stays in the CSV to
   retry later.
4. Paces with a `~3600/MAX_PER_HOUR` s delay (±20% jitter) **after an effective
   unfollow only**.

**Daily cap (calendar day).** When `MAX_PER_DAY` effective unfollows have
happened **today**, the run does a single long **sleep** (dropping the page to
`about:blank` to free memory) until the next local **00:00**, then continues —
no polling, minimal CPU/RAM. The cap counts per calendar day, not a rolling 24h.

**Action-block back-off.** If Instagram shows its "Action Blocked" / "Try again
later" dialog, the run **sleeps a few hours and retries the same account**
(up to ~48h of patient waiting) instead of burning through the list.

If `STOP_USERNAME` is set, the loop stops after processing that user.

### Option 6 — accounts to follow back

Computes `followers − following` (accounts that follow you that you don't follow
back) into `data/to_follow.csv`, same format and append-only behaviour as the
unfollowers CSV.

### Options 8 and 9 — interactive review (Tinder-style)

Each first asks **which** accounts to go through (only the ones set to act on,
only the ones you chose to keep/skip, or all). Then it shows the **real
Instagram profile** of each one, so you can scroll the grid and open photos,
reels and stories normally. A floating bar sits on top with progress (`3 / 20`),
the current `@username`, two decision buttons and **Quit**:

- **Option 8 (unfollowers):** left button **✖ Unfollow** keeps the row `true`;
  right button **✓ Keep** sets it `false` (whitelist, you stay following).
- **Option 9 (to follow):** left button **✓ Follow** keeps the row `true`; right
  button **✖ Skip** sets it `false`.

Keyboard shortcuts: `←` = left button, `→` = right button, `Esc` = Quit.

Each decision is written to the CSV immediately. Advancing is near-instant: the
current profile and the next few are preloaded in background tabs, and the next
one is brought to the front once it is already loaded.

**Resume.** Progress is checkpointed per flow and per scope (e.g.
`data/review_progress_unfollow_marked.txt`). If you close the browser
mid-review, picking the same option again **resumes right after the last account
you decided on** instead of re-showing everyone — resolved against the full CSV
order, so it works even if your last action flipped that row out of the current
scope. A completed pass clears its checkpoint; delete the file to start over.

After reviewing, run **option 5** (unfollow) or **option 7** (follow) to apply
the decisions to everyone still marked `true`.

### Option 7 — bulk follow

Follows every row of `to_follow.csv` marked `true`, in order: it opens each
profile, confirms you don't already follow them, clicks **Follow**, and confirms
by the button flipping to "Following" (or "Requested"). On a confirmed follow it
removes the row from the CSV, appends the username to `data/followed.txt`, and
records a timestamp in `data/follow_history.log`. It honours the same pacing,
daily cap (sleep until 00:00) and action-block back-off as option 5, counting
only effective follows. `STOP_USERNAME` stops the loop.

## How it works

- **Playwright + your real Chrome** (`channel: "chrome"`, `headless: false`)
  drives a visible browser in Playwright's own (non-default) profile directory,
  so Chrome 136+'s remote-debugging restriction does not apply.
- The Instagram session comes from injecting `cookies.json` (exported by you and
  converted with `convert-cookies.mjs`). The program never logs in and never
  reads or copies Chrome's encrypted cookie store.
- The context is created with `bypassCSP: true` because Instagram's Content
  Security Policy forbids `unsafe-eval`, which would otherwise break
  `page.waitForFunction` and `page.$$eval`.
- Logging uses Winston (Buenos Aires timezone) to the console and to `app.log`.
- **Rate-limit protection (text-based, not 429).** When Instagram truly
  rate-limits the list, the followers/following modal falls back to "Suggestions
  for you" (accounts to follow, not your real list). The program detects that
  **by the fallback's UI text** and **stops immediately** (`RateLimitError`) so
  suggestions can't contaminate your data; it also filters out any individual
  suggestion row by its subtitle. It deliberately **ignores HTTP 429s** on
  `/api/v1/friendships/`: the per-row `show_many` POST (which only fills the
  follow-button state, something this tool never uses) returns 429 very easily
  and independently while the real list keeps loading — so a 429 there is noise,
  not a reason to abort. If the real fallback does appear, wait a while (minutes
  to a few hours) and re-run.

## Generated files

| Path | Description |
| --- | --- |
| `cookies.json` | Injected Instagram session (from `convert-cookies.mjs`) |
| `data/followers.txt` | Accounts that follow you |
| `data/following.txt` | Accounts you follow |
| `data/unfollowers.csv` | Unfollow candidates (`marcado;usuario;url`) |
| `data/keep_following.txt` | Unfollowers you chose to keep (survive CSV rebuilds) |
| `data/unfollowed.txt` | Users already unfollowed (append log) |
| `data/unfollow_history.log` | Timestamps of effective unfollows (daily cap) |
| `data/to_follow.csv` | Follow-back candidates (`marcado;usuario;url`) |
| `data/skip_follow.txt` | "To follow" accounts you chose to skip |
| `data/followed.txt` | Users already followed (append log) |
| `data/follow_history.log` | Timestamps of effective follows (daily cap) |
| `data/review_progress_*.txt` | Resume checkpoints per review flow/scope |
| `app.log` | Runtime log |

## Notes and limitations

- **Session reset / expiry.** When the session expires (or you switch accounts),
  re-export the cookies with Cookie-Editor into `browser-cookies.json` and run
  `node convert-cookies.mjs` again. The `sessionid` cookie typically lasts weeks.
- **Instagram markup.** Scraping and the unfollow click rely on Instagram's
  (obfuscated, frequently changing) CSS classes and DOM structure. If a run
  fails to find an element, the selectors in `src/pages/selectors.ts` likely
  need updating.
- **Rate limits.** Unfollowing/following too fast can trigger action blocks.
  The app paces at `MAX_PER_HOUR`, enforces a per-calendar-day `MAX_PER_DAY` cap
  (resets at local 00:00; only effective actions count), sleeps until midnight
  when the cap is hit, and backs off for hours when it detects an "Action
  Blocked" dialog. Instagram publishes no official numbers; `20/hour` +
  `200/day` are conservative community estimates for an established account
  (lower for new accounts).
- **Multiple tabs.** Review mode opens a few background tabs at once to preload
  profiles.
- Use at your own risk; automating Instagram may violate its Terms of Service.

## Project structure

```
src/
  main.ts                Interactive menu and browser setup
  config.ts              Cookie path and settings read from .env
  utils.ts               Scraping, unfollow and review logic
  logger.ts              Winston logger
  pages/
    instagramPage.ts     Page object: session checks and UI actions
    selectors.ts         CSS selectors and UI texts
convert-cookies.mjs      Cookie-Editor export -> cookies.json converter
data/                    Generated lists and CSV
```

## Scripts

- `npm run dev` — run the interactive app via `ts-node/esm`.
- `node convert-cookies.mjs` — convert `browser-cookies.json` to `cookies.json`.
