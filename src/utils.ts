import { Page } from "playwright";
import fs from "fs";
import path from "path";
import { logger } from "./logger.ts";
import { InstagramPage, RateLimitError } from "./pages/instagramPage.ts";
import {
    MAX_PER_DAY,
    MAX_PER_HOUR,
    DAILY_RESET_HOUR,
    STOP_USERNAME,
    IG_USERNAME,
    TIMING,
} from "./config.ts";

// Decision files: usernames you chose to NOT act on. They outlive the
// regenerated CSVs, so your choices survive even when the candidate lists are
// rebuilt from scratch.
//   keep_following.txt -> unfollowers you decided to KEEP following
//   skip_follow.txt    -> "to follow" accounts you decided to SKIP
const KEEP_FILE = "keep_following.txt";
const SKIP_FILE = "skip_follow.txt";

// Review progress files: remember the last username you decided on during a
// "marked" review pass (option 8/9 -> 1). If you close the browser mid-review,
// running the same option again resumes right AFTER that username instead of
// re-showing everyone you already went through. Cleared automatically when a
// pass reaches the end; delete the file by hand to start a pass over from the top.
const PROGRESS_UNFOLLOW_FILE = "review_progress_unfollow.txt";
const PROGRESS_FOLLOW_FILE = "review_progress_follow.txt";

// Reviewed ledgers: every account you make a decision about during a review
// (whether you chose to act on it or to leave it) is recorded here with the
// date, one ledger per flow. This is what powers the "only the ones I haven't
// reviewed yet" scope - a decision can't be inferred from the CSV, because a
// fresh candidate defaults to marcado=true (pending) WITHOUT having been looked
// at, so true/false alone can't tell "reviewed -> act" from "new, untouched".
const REVIEWED_UNFOLLOW_FILE = "reviewed_unfollow.txt";
const REVIEWED_FOLLOW_FILE = "reviewed_follow.txt";
const REVIEWED_REMOVE_FILE = "reviewed_remove.txt";

// Remove-as-follower flow files. REMOVE_PICKS_FILE holds the followers you chose
// to remove (the non-default decision, since here a follower defaults to KEEP).
const REMOVE_PICKS_FILE = "remove_followers_picks.txt";
const PROGRESS_REMOVE_FILE = "review_progress_remove.txt";

// Mutuals flow files. mutuals.csv is 3-state (estado = none|unfollow|cut); the
// picks survive a rebuild via MUTUALS_DECISIONS_FILE (username<TAB>estado).
const REVIEWED_MUTUALS_FILE = "reviewed_mutuals.txt";
const MUTUALS_DECISIONS_FILE = "mutuals_decisions.txt";
const PROGRESS_MUTUALS_FILE = "review_progress_mutuals.txt";

// Ground-truth scrape outputs and the derived candidate CSVs. Centralised here
// (rather than as scattered string literals) so a rename only happens once and
// the review flows, run flows and rebuilders can never drift to different names.
const FOLLOWERS_FILE = "followers.txt"; // who follows me (scraped)
const FOLLOWING_FILE = "following.txt"; // who I follow (scraped)
const LIKERS_FILE = "likers.txt"; // everyone who liked >=1 of my posts (scraped, union)
const UNFOLLOWERS_CSV = "unfollowers.csv"; // following - followers (to unfollow)
const TO_FOLLOW_CSV = "to_follow.csv"; // followers - following (to follow back)
const REMOVE_CSV = "remove_followers.csv"; // all followers (to remove as follower)
const MUTUALS_CSV = "mutuals.csv"; // following ∩ followers (3-state estado)
const UNFOLLOWED_FILE = "unfollowed.txt"; // log of accounts a run unfollowed
const FOLLOWED_FILE = "followed.txt"; // log of accounts a run followed

// "Circle" discovery: for each of my MUTUALS (we follow each other - the most
// "personal" sources), scrape who THEY follow, and tally how many of my mutuals
// follow each account. A high tally = an account deeply embedded in my personal
// network. All files under data/.
const CIRCLE_CSV = "circle.csv"; // ranked: conexiones;usuario;url;relacion;conectado_por
// Cross-referenced with my followers (idea 3): the subset of the ranking that
// already follows me but I don't follow back - ideal "follow back" candidates,
// since they are both in my circle AND chose to follow me. Same format.
const CIRCLE_FOLLOWBACK_CSV = "circle_follow_back.csv";
const CIRCLE_COUNTS_FILE = "circle_counts.txt"; // running tally (usuario<TAB>count)
// Who connects me to each circle account: for every discovered account, the set
// of MY mutuals (the scanned sources) that follow it, as `cuenta<TAB>m1,m2,m3`.
// This is the record behind the count - it answers "which of the people I follow
// link me to this account". Count stays in circle_counts.txt (preserves any
// tally from before this file existed); the connectors here are recorded for
// every mutual scanned from now on.
const CIRCLE_LINKS_FILE = "circle_links.txt";
const CIRCLE_SCANNED_FILE = "circle_scanned.txt"; // my mutuals already scraped (resume)
// Review + run flow for the follow-back candidates. circle_follow.csv is a normal
// marcado;usuario;url candidate list (ranked by circle count, opt-in: a fresh row
// defaults to NOT follow), so you review it and only the ones you pick get
// followed by the run. Picks survive a rebuild via CIRCLE_FOLLOW_PICKS_FILE.
const CIRCLE_FOLLOW_CSV = "circle_follow.csv";
const CIRCLE_FOLLOW_PICKS_FILE = "circle_follow_picks.txt";
const REVIEWED_CIRCLE_FOLLOW_FILE = "reviewed_circle_follow.txt";
const PROGRESS_CIRCLE_FOLLOW_FILE = "review_progress_circle_follow.txt";
// Parallel "discover" flow: circle accounts you DON'T follow and that DON'T
// follow you yet (the `nuevo` ones) - pure discovery, ranked by circle count.
// Same opt-in review+run shape as the follow-back list, just a different source.
const CIRCLE_DISCOVER_CSV = "circle_discover.csv";
const CIRCLE_DISCOVER_PICKS_FILE = "circle_discover_picks.txt";
const REVIEWED_CIRCLE_DISCOVER_FILE = "reviewed_circle_discover.txt";
const PROGRESS_CIRCLE_DISCOVER_FILE = "review_progress_circle_discover.txt";
// Skip scraping the following-list of an account that itself follows more than
// this (mass-followers / brands: noisy and very expensive). 0 disables the cap.
const CIRCLE_MAX_FOLLOWING = 2000;
// Pause between scraping one source account's following-list and the next
// (jittered at use, so it never looks robotic).
const CIRCLE_BETWEEN_MS = 2500;
// Every this many accounts scanned, take a longer rest so a long scan doesn't
// hammer Instagram non-stop (reads get rate-limited / soft-blocked too).
const CIRCLE_REST_EVERY = 15;
// How long that periodic rest lasts (jittered). ~3 min.
const CIRCLE_REST_MS = 3 * 60 * 1000;

// ---------------------------------------------------------------------------
//  Scraping: followers / following / unfollowers
// ---------------------------------------------------------------------------

// Reads a newline-delimited username file under data/ into a Set.
function readUserSet(fileName: string): Set<string> {
    const p = path.resolve("data", fileName);
    if (!fs.existsSync(p)) return new Set();
    return new Set(
        fs
            .readFileSync(p, "utf-8")
            .split("\n")
            .map((s) => s.trim())
            .filter(Boolean)
    );
}

// Writes a username Set back to a data/ file.
function writeUserSet(fileName: string, set: Set<string>): void {
    const p = path.resolve("data", fileName);
    fs.mkdirSync("data", { recursive: true });
    fs.writeFileSync(p, set.size ? [...set].join("\n") + "\n" : "", "utf-8");
}

// A simple username -> count tally file (one "username<TAB>count" per line),
// used by the "circle" scan so its running totals survive a resume.
function readTally(fileName: string): Map<string, number> {
    const p = path.resolve("data", fileName);
    const m = new Map<string, number>();
    if (!fs.existsSync(p)) return m;
    for (const line of fs.readFileSync(p, "utf-8").split(/\r?\n/)) {
        if (!line) continue;
        const tab = line.indexOf("\t");
        if (tab < 0) continue;
        const user = line.slice(0, tab);
        const count = Number(line.slice(tab + 1));
        if (user && Number.isFinite(count)) m.set(user, count);
    }
    return m;
}

function writeTally(fileName: string, m: Map<string, number>): void {
    const p = path.resolve("data", fileName);
    fs.mkdirSync("data", { recursive: true });
    const lines = [...m.entries()].map(([u, c]) => `${u}\t${c}`);
    fs.writeFileSync(p, lines.length ? lines.join("\n") + "\n" : "", "utf-8");
}

// Reads/writes a "links" map (account -> set of my mutuals that follow it), one
// line per account as `cuenta<TAB>m1,m2,m3`. Usernames never contain commas or
// tabs, so the split is unambiguous. Used to record WHO connects me to each
// circle account, alongside the plain count in circle_counts.txt.
function readLinks(fileName: string): Map<string, Set<string>> {
    const p = path.resolve("data", fileName);
    const m = new Map<string, Set<string>>();
    if (!fs.existsSync(p)) return m;
    for (const line of fs.readFileSync(p, "utf-8").split(/\r?\n/)) {
        if (!line) continue;
        const tab = line.indexOf("\t");
        if (tab < 0) continue;
        const user = line.slice(0, tab);
        if (!user) continue;
        const sources = line
            .slice(tab + 1)
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean);
        m.set(user, new Set(sources));
    }
    return m;
}

function writeLinks(fileName: string, m: Map<string, Set<string>>): void {
    const p = path.resolve("data", fileName);
    fs.mkdirSync("data", { recursive: true });
    const lines = [...m.entries()].map(
        ([u, srcs]) => `${u}\t${[...srcs].sort().join(",")}`
    );
    fs.writeFileSync(p, lines.length ? lines.join("\n") + "\n" : "", "utf-8");
}

// Adds or removes a username from a ground-truth set file (followers.txt /
// following.txt). Used by the review consistency check to record a relationship
// change it saw directly on a profile (strong positive evidence, unlike the
// lossy scrape). A no-op if the file is already in the wanted state.
function setMembership(fileName: string, username: string, present: boolean): void {
    const set = readUserSet(fileName);
    if (present === set.has(username)) return;
    if (present) set.add(username);
    else set.delete(username);
    writeUserSet(fileName, set);
}

// --- Decision files (keep / skip) -----------------------------------------
// A decision file records the accounts you chose to keep following (or to skip
// following back), one per line, each with the date you last made that choice:
//     username<TAB>2026-11-25T18:45:33.000Z
// The timestamp lets the keep review show the stalest decisions first. Legacy
// lines that are just a username (no tab) are read with an UNKNOWN date, which
// sorts as the oldest - so pre-existing keeps get reviewed before dated ones.

// Reads a decision file as username -> ISO date ("" when unknown).
function readDecisions(fileName: string): Map<string, string> {
    const p = path.resolve("data", fileName);
    const map = new Map<string, string>();
    if (!fs.existsSync(p)) return map;
    for (const line of fs.readFileSync(p, "utf-8").split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const tab = trimmed.indexOf("\t");
        if (tab === -1) map.set(trimmed, "");
        else map.set(trimmed.slice(0, tab), trimmed.slice(tab + 1).trim());
    }
    return map;
}

// Writes a decision map back, keeping the "username<TAB>date" shape (a username
// with an unknown date is written bare, so the format stays human-readable).
function writeDecisions(fileName: string, map: Map<string, string>): void {
    const p = path.resolve("data", fileName);
    fs.mkdirSync("data", { recursive: true });
    const lines = [...map.entries()].map(([u, ts]) => (ts ? `${u}\t${ts}` : u));
    fs.writeFileSync(p, lines.length ? lines.join("\n") + "\n" : "", "utf-8");
}

// Adds (present=true) or removes (present=false) a decision. Adding stamps the
// current date as the "last reviewed" time (or `when`, when migrating).
function setDecision(
    fileName: string,
    username: string,
    present: boolean,
    when?: string
): void {
    const map = readDecisions(fileName);
    if (present) map.set(username, when ?? new Date().toISOString());
    else map.delete(username);
    writeDecisions(fileName, map);
}

// --- Review progress (resume support) -------------------------------------
// Last username decided in the current "marked" pass, or null if none saved.
function readProgress(fileName: string): string | null {
    const p = path.resolve("data", fileName);
    if (!fs.existsSync(p)) return null;
    const v = fs.readFileSync(p, "utf-8").trim();
    return v || null;
}

// Remember the last username decided, so a mid-review close can resume later.
function writeProgress(fileName: string, username: string): void {
    fs.mkdirSync("data", { recursive: true });
    fs.writeFileSync(path.resolve("data", fileName), username + "\n", "utf-8");
}

// Forget saved progress (called when a pass completes).
function clearProgress(fileName: string): void {
    const p = path.resolve("data", fileName);
    if (fs.existsSync(p)) fs.rmSync(p);
}

// Progress is tracked per (flow, scope): each sub-menu choice (1/2/3) keeps its
// own checkpoint, so resuming "set to unfollow" never interferes with "the ones
// you chose to keep". e.g. review_progress_unfollow.txt -> *_unfollow_marked.txt
function scopedProgressFile(base: string, scope: ReviewScope): string {
    return base.replace(/\.txt$/, `_${scope}.txt`);
}

// --- Reviewed ledger (powers the "only not-yet-reviewed" scope) ------------
// Records that you made a decision about `username` now. Reuses the decision-
// file shape (username<TAB>date), so the same readers/writers apply.
function stampReviewed(fileName: string, username: string): void {
    setDecision(fileName, username, true);
}

// Stamps many usernames reviewed in one write (used by the bulk actions).
function stampReviewedMany(fileName: string, usernames: string[]): void {
    if (usernames.length === 0) return;
    const map = readDecisions(fileName);
    const now = new Date().toISOString();
    for (const u of usernames) map.set(u, now);
    writeDecisions(fileName, map);
}

// True for an account that has NO decision recorded in the ledger yet.
function isUnreviewed(reviewedFile: string, username: string): boolean {
    return !readDecisions(reviewedFile).has(username);
}

// ---------------------------------------------------------------------------
//  Backups: protect the good snapshot when a destructive scan is interrupted
//
//  Option 4 (scrapeUntilStable) CLEARS followers.txt / following.txt to take a
//  fresh snapshot and rebuilds the candidate CSVs. If the program is cut off or
//  rate-limited mid-scan, those files are left PARTIAL and the previous good
//  data is gone. To protect against that:
//
//   - Every backup dir carries a status.json saying whether the snapshot it
//     holds was COMPLETED correctly (a clean, finished scan) or not.
//   - A scan writes a lock file while it runs. If it finishes (well or not) the
//     lock is cleared; if the program is KILLED hard mid-scan the lock survives.
//   - On startup, recoverBackups() sees a surviving lock and restores the last
//     COMPLETED snapshot over the partial files automatically - no manual copy.
//     It then keeps only the newest completed snapshot and deletes the rest.
// ---------------------------------------------------------------------------

const BACKUP_DIR = "backups";
const STATUS_FILE = "status.json"; // completion marker inside each backup dir
const LOCK_FILE = ".scan_in_progress.json"; // under data/backups while a scan runs

// Files that together make up a "good snapshot" worth protecting as a unit.
const SNAPSHOT_FILES = [
    FOLLOWERS_FILE,
    FOLLOWING_FILE,
    UNFOLLOWERS_CSV,
    TO_FOLLOW_CSV,
    REMOVE_CSV,
    MUTUALS_CSV,
    KEEP_FILE,
    SKIP_FILE,
    REMOVE_PICKS_FILE,
    MUTUALS_DECISIONS_FILE,
];

// Append-only log of decisions (kept / skipped) that a regeneration pruned, so
// a wrong prune can always be recovered by hand.
const REMOVED_DECISIONS_LOG = "removed_decisions.log";

const backupRoot = () => path.resolve("data", BACKUP_DIR);

// A filesystem-safe timestamp like 2026-11-24_15-42-07.
function backupStamp(): string {
    return new Date()
        .toISOString()
        .replace(/\..+$/, "")
        .replace(/:/g, "-")
        .replace("T", "_");
}

// Whether a backup dir holds a snapshot that was completed correctly.
function isBackupCompleted(dir: string): boolean {
    try {
        const raw = fs.readFileSync(path.resolve(dir, STATUS_FILE), "utf-8");
        return JSON.parse(raw).completed === true;
    } catch {
        return false;
    }
}

// All backup dirs, oldest first (names are timestamps, so lexical = chronological).
function listBackupDirs(): string[] {
    const root = backupRoot();
    if (!fs.existsSync(root)) return [];
    return fs
        .readdirSync(root, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => d.name)
        .sort()
        .map((name) => path.resolve(root, name));
}

// The newest backup marked completed, or null if there isn't one.
function latestCompletedBackup(): string | null {
    const completed = listBackupDirs().filter(isBackupCompleted);
    return completed.length ? (completed[completed.length - 1] as string) : null;
}

// Copies the current snapshot files into data/backups/<stamp>/, writes a
// status.json saying whether this snapshot is a completed one, and returns that
// directory (or null if there was nothing to copy). Missing files are skipped.
function backupSnapshot(completed: boolean): string | null {
    const stamp = backupStamp();
    const dir = path.resolve(backupRoot(), stamp);
    let copied = 0;
    for (const f of SNAPSHOT_FILES) {
        const src = path.resolve("data", f);
        if (!fs.existsSync(src)) continue;
        fs.mkdirSync(dir, { recursive: true });
        fs.copyFileSync(src, path.resolve(dir, f));
        copied++;
    }
    if (!copied) return null;
    fs.writeFileSync(
        path.resolve(dir, STATUS_FILE),
        JSON.stringify({ completed, at: new Date().toISOString() }, null, 2),
        "utf-8"
    );
    // Intentionally silent: saving a safe copy is internal bookkeeping the user
    // doesn't need to hear about. They only hear about outcomes (see callers).
    return dir;
}

// Restores every file saved in a backup dir back over data/. Returns the count.
function restoreSnapshot(dir: string): number {
    let restored = 0;
    for (const f of SNAPSHOT_FILES) {
        const src = path.resolve(dir, f);
        if (!fs.existsSync(src)) continue;
        fs.copyFileSync(src, path.resolve("data", f));
        restored++;
    }
    return restored;
}

// Lock file written while a scan runs, naming the snapshot to restore to if the
// scan never finishes (a hard kill leaves the lock in place for next startup).
function writeScanLock(restoreDir: string | null): void {
    fs.mkdirSync(backupRoot(), { recursive: true });
    fs.writeFileSync(
        path.resolve(backupRoot(), LOCK_FILE),
        JSON.stringify(
            { restoreDir, startedAt: new Date().toISOString() },
            null,
            2
        ),
        "utf-8"
    );
}

function readScanLock(): { restoreDir: string | null } | null {
    try {
        return JSON.parse(
            fs.readFileSync(path.resolve(backupRoot(), LOCK_FILE), "utf-8")
        );
    } catch {
        return null;
    }
}

function clearScanLock(): void {
    fs.rmSync(path.resolve(backupRoot(), LOCK_FILE), { force: true });
}

// Delete every backup dir except the newest completed one, so backups never
// grow without bound and incomplete snapshots don't linger.
function keepOnlyLatestCompletedBackup(): void {
    const latest = latestCompletedBackup();
    for (const dir of listBackupDirs()) {
        if (dir !== latest)
            fs.rmSync(dir, { recursive: true, force: true });
    }
}

// Called once at program startup. If a previous scan was killed before it could
// clean up (its lock survives), restore the last completed snapshot over the
// now-partial files automatically. Then keep only the newest completed backup.
export function recoverBackups(): void {
    const lock = readScanLock();
    if (lock) {
        const restoreDir = lock.restoreDir ?? latestCompletedBackup();
        if (restoreDir && fs.existsSync(restoreDir)) {
            restoreSnapshot(restoreDir);
            logger.warn(
                "Your last update didn't finish, so your lists have been put " +
                    "back to how they were before it. Run the update again whenever you want."
            );
        } else {
            logger.warn(
                "Your last update didn't finish and your lists may be incomplete. " +
                    "Run the update again to rebuild them."
            );
        }
        clearScanLock();
    }
    keepOnlyLatestCompletedBackup();
}

// Append the usernames a regeneration pruned from a decision file to the
// recovery log, with a timestamp and which list they came from.
function logRemovedDecisions(decisionFile: string, removed: string[]): void {
    if (!removed.length) return;
    const p = path.resolve(backupRoot(), REMOVED_DECISIONS_LOG);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    const stamp = new Date().toISOString();
    fs.appendFileSync(
        p,
        removed.map((u) => `${stamp}\t${decisionFile}\t${u}`).join("\n") + "\n",
        "utf-8"
    );
}

// Usernames currently present in column 2 of a review CSV.
function readCsvUsernames(csvPath: string): Set<string> {
    if (!fs.existsSync(csvPath)) return new Set();
    const set = new Set<string>();
    for (const line of fs
        .readFileSync(csvPath, "utf-8")
        .split(/\r?\n/)
        .filter(Boolean)
        .slice(1)) {
        const cols = line.split(";");
        if (cols[1]) set.add(cols[1]);
    }
    return set;
}

// Removes one username's row from a candidate CSV (matched on the usuario
// column). No-op if the file or the row is absent.
function removeUserFromCsv(csvFile: string, user: string): void {
    const csvPath = path.resolve("data", csvFile);
    if (!fs.existsSync(csvPath)) return;
    const lines = fs
        .readFileSync(csvPath, "utf-8")
        .split(/\r?\n/)
        .filter(Boolean);
    if (lines.length === 0) return;
    const [header, ...data] = lines;
    const kept = data.filter((row) => row.split(";")[1] !== user);
    if (kept.length === data.length) return;
    fs.writeFileSync(
        csvPath,
        [header, ...kept].join("\n") + (kept.length ? "\n" : ""),
        "utf-8"
    );
}

// Positive evidence an account no longer exists (its profile is "page not
// available" / "Esta página no está disponible"): purge it from EVERYTHING - the
// ground-truth snapshots, every decision/ledger file, and every candidate CSV -
// so it disappears from all lists and never comes back on a rebuild. This is the
// one case where dropping on absence is safe: a dead profile is hard proof, not
// a lossy scrape. (likers.txt is intentionally left untouched - it's an
// append-only historical union and a stale entry there is harmless.)
function purgeDeletedAccount(user: string): void {
    setMembership(FOLLOWERS_FILE, user, false);
    setMembership(FOLLOWING_FILE, user, false);
    for (const f of [
        KEEP_FILE,
        SKIP_FILE,
        REMOVE_PICKS_FILE,
        MUTUALS_DECISIONS_FILE,
        REVIEWED_UNFOLLOW_FILE,
        REVIEWED_FOLLOW_FILE,
        REVIEWED_REMOVE_FILE,
        REVIEWED_MUTUALS_FILE,
    ]) {
        const m = readDecisions(f);
        if (m.delete(user)) writeDecisions(f, m);
    }
    for (const csv of [UNFOLLOWERS_CSV, TO_FOLLOW_CSV, REMOVE_CSV, MUTUALS_CSV]) {
        removeUserFromCsv(csv, user);
    }
}

// Merges freshly scraped usernames into the file as a UNION (append-only), so
// what a round misses (Instagram recycles rows in long lists) gets filled in by
// later rounds. Returns how many usernames were NEW this call.
function mergeUsernames(fileName: string, scraped: string[]): number {
    const outputPath = path.resolve("data", fileName);
    fs.mkdirSync("data", { recursive: true });

    const existing = fs.existsSync(outputPath)
        ? fs
              .readFileSync(outputPath, "utf-8")
              .split("\n")
              .map((s) => s.trim())
              .filter(Boolean)
        : [];
    const known = new Set(existing);

    let added = 0;
    for (const user of scraped) {
        if (!known.has(user)) {
            known.add(user);
            existing.push(user);
            added++;
        }
    }

    fs.writeFileSync(
        outputPath,
        existing.length ? existing.join("\n") + "\n" : "",
        "utf-8"
    );
    const who = fileName.includes("followers")
        ? "followers"
        : fileName.includes("following")
        ? "following"
        : fileName.includes("likers")
        ? "likers"
        : fileName;
    logger.info(
        `${who}: ${added} new (${existing.length} so far).`
    );
    return added;
}

// Result of one scrape pass: how many NEW accounts it added to the file, and
// whether the list scrolled all the way to a clean bottom (complete) or was cut
// short (incomplete - a wedged loader or the safety cap). The caller uses
// `complete` to tell "nothing new because there's nothing left" (complete) apart
// from "nothing new because the pass got interrupted" (incomplete).
export interface ScrapePass {
    added: number;
    complete: boolean;
}

// Scrapes who you follow into following.txt (one pass).
export async function getFollowing(
    page: Page,
    username: string
): Promise<ScrapePass> {
    const ig = new InstagramPage(page);
    const complete = await ig.openFollowingList(username);
    const added = mergeUsernames(FOLLOWING_FILE, await ig.extractListUsernames());
    return { added, complete };
}

// Scrapes who follows you into followers.txt (one pass).
export async function getFollowers(
    page: Page,
    username: string
): Promise<ScrapePass> {
    const ig = new InstagramPage(page);
    const complete = await ig.openFollowersList(username);
    const added = mergeUsernames(FOLLOWERS_FILE, await ig.extractListUsernames());
    return { added, complete };
}

// Returns how many NEW unfollowers were appended to the CSV this call.
// Regenerates a candidate CSV (unfollowers or to-follow) FRESH from the current
// followers.txt / following.txt, so accounts whose relationship changed since
// last run drop in/out automatically. Your "don't act on this one" decisions are
// preserved via the decision file (false rows), which is also seeded from any
// pre-existing false rows in the CSV so older decisions aren't lost. Returns how
// many candidates are NEW vs the previous CSV.
interface CandidateSpec {
    csvFile: string;
    decisionFile: string;
    listName: string; // user-facing list name, e.g. "to-unfollow"
    choiceName: string; // what keeping a row means to the user, e.g. "keep"
    compute: (following: Set<string>, followers: Set<string>) => string[];
    // Positive, reliable evidence that a kept/skipped decision is genuinely
    // resolved and safe to drop: the account crossed to the other side (they
    // now follow you back / you now follow them). We deliberately do NOT drop a
    // decision just because the account is ABSENT from a scraped list: the
    // scrape is lossy (Instagram recycles rows and drops a few real accounts),
    // so absence is not proof the relationship changed — treating it as proof
    // wrongly deleted keeps for people the user still follows.
    isResolved: (
        user: string,
        following: Set<string>,
        followers: Set<string>
    ) => boolean;
    // What a FRESH candidate defaults to. true (default) = "act on it" (marcado
    // true), with the decision file holding the exceptions you chose NOT to act
    // on (keeps/skips) - fits "unfollow everyone who doesn't follow back". false
    // = "leave it" (marcado false), with the decision file holding the ones you
    // DID pick to act on - fits "remove followers", where acting on all of them
    // by default would be absurd (and dangerous on an un-reviewed run).
    defaultAct?: boolean;
}

// `prune` controls whether stale decisions (keeps/skips that are no longer
// candidates) are dropped. It must be FALSE while the followers/following
// snapshot is still partial (e.g. mid-scan in option 4): on partial data an
// account you still follow can look like "no longer a candidate" and get a
// real decision wrongly removed. Prune only once the snapshot is complete.
function regenerateCandidates(spec: CandidateSpec, prune = true): number {
    const followingPath = path.resolve("data", FOLLOWING_FILE);
    const followersPath = path.resolve("data", FOLLOWERS_FILE);
    if (!fs.existsSync(followingPath) || !fs.existsSync(followersPath)) {
        logger.error(
            'I don\'t know who follows you / who you follow yet. Run "Update my lists" first.'
        );
        return 0;
    }

    const following = readUserSet(FOLLOWING_FILE);
    const followers = readUserSet(FOLLOWERS_FILE);
    const candidates = spec.compute(following, followers);
    const candidateSet = new Set(candidates);

    const csvPath = path.resolve("data", spec.csvFile);
    fs.mkdirSync("data", { recursive: true });

    const prev = readCsvUsernames(csvPath);

    // The decision file holds the rows whose flag is the NON-default one, so they
    // survive a rebuild. With defaultAct=true that's the "false" rows (keeps);
    // with defaultAct=false that's the "true" rows (the ones picked to act on).
    const defaultAct = spec.defaultAct ?? true;
    const decided = readDecisions(spec.decisionFile);
    if (fs.existsSync(csvPath)) {
        for (const line of fs
            .readFileSync(csvPath, "utf-8")
            .split(/\r?\n/)
            .filter(Boolean)
            .slice(1)) {
            const cols = line.split(";");
            const isTrue = (cols[0]?.trim().toLowerCase() ?? "") === "true";
            // Seed the decision file from rows carrying the non-default flag.
            const carriesDecision = defaultAct ? !isTrue : isTrue;
            if (cols[1] && carriesDecision && !decided.has(cols[1]))
                decided.set(cols[1], "");
        }
    }

    // Keep the decision file fresh, but SAFELY: drop a kept/skipped account
    // only when there's positive evidence the relationship changed (it crossed
    // to the other side), never just because it's missing from this scrape —
    // the scrape is lossy and absence would wrongly delete decisions for people
    // the user still follows. Guarded against an empty snapshot.
    const prunedDecisions: string[] = [];
    if (prune && following.size > 0 && followers.size > 0) {
        for (const u of [...decided.keys()]) {
            if (spec.isResolved(u, following, followers)) {
                decided.delete(u);
                prunedDecisions.push(u);
            }
        }
    }
    // Never silently lose a decision: back up whatever we're about to drop so a
    // wrong prune is always recoverable from data/backups/.
    logRemovedDecisions(spec.decisionFile, prunedDecisions);
    writeDecisions(spec.decisionFile, decided);

    // Rebuild the CSV fresh. A user in the decision file carries the non-default
    // flag; everyone else gets the default. (defaultAct=true: decided => false;
    // defaultAct=false: decided => true.)
    const rows = candidates.map((u) => {
        const flag = decided.has(u) ? !defaultAct : defaultAct;
        return `${flag ? "true" : "false"};${u};https://www.instagram.com/${u}/`;
    });
    fs.writeFileSync(
        csvPath,
        "marcado;usuario;url\n" + (rows.length ? rows.join("\n") + "\n" : ""),
        "utf-8"
    );

    const added = candidates.filter((u) => !prev.has(u)).length;
    const removed = [...prev].filter((u) => !candidateSet.has(u)).length;
    logger.info(
        `Your "${spec.listName}" list: ${candidates.length} account(s) ` +
            `(${added} new, ${removed} no longer apply).`
    );
    if (prunedDecisions.length) {
        logger.info(
            `${prunedDecisions.length} account(s) changed relationship, so I removed ` +
                `them from your "${spec.choiceName}" choices: ${prunedDecisions.join(", ")}.`
        );
    }
    return added;
}

// Accounts you follow who don't follow you back (following - followers).
// Returns how many NEW unfollowers appeared vs the previous CSV.
export async function getUnfollowers(prune = true): Promise<number> {
    return regenerateCandidates(
        {
            csvFile: UNFOLLOWERS_CSV,
            decisionFile: KEEP_FILE,
            listName: "to-unfollow",
            choiceName: "keep",
            compute: (following, followers) =>
                [...following].filter((u) => !followers.has(u)),
            // A kept account is resolved only when they now follow you back.
            isResolved: (u, _following, followers) => followers.has(u),
        },
        prune
    );
}

// Knobs for the full-scan loop. All optional; sensible defaults below.
export interface ScrapeLoopOptions {
    // How many consecutive rounds where every not-yet-complete list adds nothing
    // new before we give up on them. Default 2.
    requiredStableRounds?: number;
    // Hard cap on rounds so it can never loop forever. Default 10.
    maxRounds?: number;
    // Pause between rounds (ms) to space out requests so Instagram's 429
    // rate-limit takes longer to trigger. Default 75000 (75 s). 0 disables it.
    cooldownBetweenRoundsMs?: number;
}

// A list is "complete" ONLY once its collected count reaches the number shown on
// the profile. It is NOT marked complete just because a round added nothing -
// a round can legitimately add 0 while still below the real count (Instagram
// loaded a partial/overlapping page), and stopping then would under-collect.
// Stopping at the target is also what prevents over-collecting (re-opening the
// followers modal many times makes Instagram inject "suggested" accounts).
// If the profile count couldn't be read (target null), a list is never marked
// complete here; the loop's "N empty rounds in a row" rule stops it instead.
function categoryComplete(size: number, target: number | null): boolean {
    return target != null && size >= target;
}

// Scrapes followers + following + unfollowers, repeating because Instagram loads
// these long lists in chunks and recycles rows, so one pass misses some. Starts
// FRESH (clears the files) for a current snapshot, reads the profile's declared
// counts up front, and stops re-scraping each list once it reaches that count -
// which also stops it from accumulating "suggested" junk. The loop ends when
// both lists are complete, or after `requiredStableRounds` empty rounds, or at
// the `maxRounds` safety cap. Verbose logging makes the repetition clearly
// intentional, not a freeze.
//
// Returns TRUE only if the scan finished well - it stopped because both lists
// reached their targets or stabilised, NOT because Instagram rate-limited us or
// we hit the safety cap. The caller uses this to decide whether to keep the new
// snapshot or roll back to the backup. Decisions are NOT pruned here (prune =
// false on the per-round getUnfollowers): on a partial snapshot that would drop
// keeps wrongly. Pruning happens once, after a clean finish, in scrapeUntilStable.
async function runFullScan(
    page: Page,
    username: string,
    options: ScrapeLoopOptions = {}
): Promise<boolean> {
    const requiredStableRounds = options.requiredStableRounds ?? 2;
    const maxRounds = options.maxRounds ?? 10;
    const cooldownMs = options.cooldownBetweenRoundsMs ?? 75000;

    // Fresh snapshot.
    for (const f of [FOLLOWERS_FILE, FOLLOWING_FILE]) {
        const p = path.resolve("data", f);
        if (fs.existsSync(p)) fs.writeFileSync(p, "", "utf-8");
    }
    logger.info("Updating your lists. This can take a few minutes - let it run.");

    // Ground truth: the counts on the profile header. Used as per-list targets.
    const ig = new InstagramPage(page);
    await ig.openProfile(username);
    const target = await ig.declaredCounts();
    if (target.followers != null && target.following != null) {
        logger.info(
            `You have ${target.followers} followers and ${target.following} following.`
        );
    }

    let zeroRounds = 0;
    let round = 0;
    let doneFollowers = false;
    let doneFollowing = false;
    let rateLimited = false;
    // How many times we've hit a rate-limit this scan and waited it out. Capped
    // so the automatic waiting can't go on literally forever.
    let rateLimitSleeps = 0;

    while (
        !(doneFollowers && doneFollowing) &&
        zeroRounds < requiredStableRounds &&
        round < maxRounds
    ) {
        round++;

        let fAdded = 0;
        let gAdded = 0;
        // True if any list we scraped this round was cut short before reaching
        // its clean bottom (a wedged loader or the scroll safety cap). An
        // incomplete pass that adds 0 is NOT evidence the list is exhausted, so
        // it must not count toward the "stopped changing" stop limit below.
        let roundIncomplete = false;
        try {
            if (!doneFollowers) {
                const pass = await getFollowers(page, username);
                fAdded = pass.added;
                if (!pass.complete) roundIncomplete = true;
                const size = readUserSet(FOLLOWERS_FILE).size;
                if (categoryComplete(size, target.followers)) {
                    doneFollowers = true;
                    logger.info("Got all your followers.");
                }
            }

            if (!doneFollowing) {
                const pass = await getFollowing(page, username);
                gAdded = pass.added;
                if (!pass.complete) roundIncomplete = true;
                const size = readUserSet(FOLLOWING_FILE).size;
                if (categoryComplete(size, target.following)) {
                    doneFollowing = true;
                    logger.info("Got everyone you follow.");
                }
            }
        } catch (err) {
            if (err instanceof RateLimitError) {
                // A real rate-limit (429 on the list fetch, or the suggestions
                // fallback). Don't stop - wait it out and retry automatically, so
                // the update can be left running unattended until Instagram lets
                // the list through again.
                rateLimitSleeps++;
                if (rateLimitSleeps > MAX_BLOCK_SLEEPS) {
                    rateLimited = true;
                    logger.warn(
                        "Instagram is still rate-limiting after a long wait, so I stopped. Try the update again later."
                    );
                    break;
                }
                // Park on a blank page while we wait (same as the unfollow sleep):
                // it drops the heavy Instagram list from memory and leaves Chrome
                // sitting idle on about:blank instead of a frozen, spinning modal.
                await longSleep(
                    page,
                    withJitter(BLOCK_BACKOFF_MS),
                    "Instagram rate-limited your lists (a cool-down); I'll continue automatically afterward - you can leave this running."
                );
                // A forced wait isn't a productive attempt: don't spend a round of
                // the budget on it, and skip the between-rounds cooldown below.
                round--;
                continue;
            }
            // Any other failure here (most often a list modal whose rows never
            // loaded in time) is treated as an INCOMPLETE round, not a fatal
            // error: we skip this attempt and let the loop try again next round
            // (maxRounds still caps total attempts). Marking the round incomplete
            // keeps an empty result from counting toward the stop limit, and not
            // re-throwing keeps a stack trace off the console.
            roundIncomplete = true;
            logger.warn(
                "Instagram was slow to respond while loading your lists; I'll try that part again."
            );
        }

        // NOTE: the candidate lists are NOT rebuilt here. Doing it mid-scan
        // would rewrite them from a half-scraped "following" (showing bogus
        // "no longer apply" counts) for no benefit - scrapeUntilStable rebuilds
        // them once at the end, only if the scan finished cleanly.

        // The stop counter looks ONLY at the lists that still haven't reached
        // their target (the ones actually being scraped this round). A list that
        // is already complete contributes 0 because it is skipped.
        //
        //  - Added something new    -> real progress, reset the counter.
        //  - Added nothing, clean   -> a true empty round; count it. Enough of
        //                              these in a row means the lists stopped
        //                              changing and we can stop.
        //  - Added nothing, but the pass was cut short (wedged loader / safety
        //    cap) -> inconclusive. Leave the counter untouched and try again;
        //    the empty result doesn't mean the list is exhausted, so it must not
        //    push us toward stopping. (maxRounds still caps total attempts.)
        const activeNew = fAdded + gAdded;
        if (activeNew > 0) {
            zeroRounds = 0;
        } else if (!roundIncomplete) {
            zeroRounds++;
        }

        const willRunAnother =
            !(doneFollowers && doneFollowing) &&
            zeroRounds < requiredStableRounds &&
            round < maxRounds;

        if (willRunAnother && cooldownMs > 0) {
            logger.info("Working... (pausing briefly to stay under Instagram's limits)");
            await page.waitForTimeout(cooldownMs);
        }
    }

    if (rateLimited) {
        // message already shown above when it happened
    } else if (doneFollowers && doneFollowing) {
        logger.info("Done - got your full followers and following lists.");
    } else if (zeroRounds >= requiredStableRounds) {
        logger.info("Done checking (the lists stopped changing).");
    } else {
        logger.warn(
            "Stopped at a safety limit; some accounts may be missing. Run the update again to fill the gaps."
        );
    }

    // If we collected noticeably fewer than the profile shows, tell the user so
    // they can run it again - but only as a plain heads-up, not internals. Skip
    // it when we stopped early (rate-limit): the rollback message already covers
    // it and the partial counts here would just be noise.
    if (!rateLimited) {
        const savedFollowers = readUserSet(FOLLOWERS_FILE).size;
        const savedFollowing = readUserSet(FOLLOWING_FILE).size;
        const note = (label: string, saved: number, shown: number | null) => {
            if (shown != null && saved < shown) {
                logger.warn(
                    `Heads up: got ${saved} of ${shown} ${label}; run the update again to catch the rest.`
                );
            }
        };
        note("followers", savedFollowers, target.followers);
        note("following", savedFollowing, target.following);
    }

    // "Finished well" = stopped for a good reason (complete or stabilised), not
    // because Instagram rate-limited us or we hit the safety cap mid-collection.
    return (
        !rateLimited &&
        (doneFollowers && doneFollowing || zeroRounds >= requiredStableRounds)
    );
}

// Public entry point for option 4. Protects your data around the destructive
// scan: it backs up the current good files first, runs the scan, and only KEEPS
// the freshly-scraped files when the scan finished well. If the program is cut
// off, rate-limited or errors out, the previous good snapshot is restored, so a
// bad run never replaces good data with partial data. Only on a clean finish -
// when followers/following are complete - does it prune stale keep/skip
// decisions and rebuild BOTH candidate lists (unfollowers + to_follow).
export async function scrapeUntilStable(
    page: Page,
    username: string,
    options: ScrapeLoopOptions = {}
) {
    // What we roll back to if this scan fails: the last COMPLETED snapshot. On
    // the very first run there's none yet, so take a completed baseline copy of
    // whatever good data you already have.
    let restoreDir = latestCompletedBackup();
    if (!restoreDir) restoreDir = backupSnapshot(true);

    // Mark a scan as in progress. If the program is killed hard before the
    // finally block runs, this lock survives and recoverBackups() restores the
    // last completed snapshot on the next startup.
    writeScanLock(restoreDir);

    let finishedWell = false;
    try {
        finishedWell = await runFullScan(page, username, options);
        if (finishedWell) {
            // Snapshot is complete: now it's safe to prune stale decisions and
            // rebuild both candidate lists from the final followers/following,
            // then save this as a new COMPLETED backup.
            logger.info("Update finished - refreshing your lists...");
            await getUnfollowers(true);
            await getToFollow(true);
            await getRemoveFollowerCandidates(true);
            await getMutuals(true);
            backupSnapshot(true);
            logger.info("Your lists are up to date.");

            // Ghost detection is best-effort and runs LAST, after the snapshot is
            // safely backed up: it scans every post's likes, which is slow and the
            // likeliest step to hit a rate-limit. A failure here must NOT roll back
            // the good followers/following snapshot we just saved, so it's caught
            // locally instead of bubbling to the finally's rollback. likers.txt is
            // a union, so a partial scan still helps and the next refresh fills in.
            try {
                await getLikers(page, username);
            } catch (err) {
                if (err instanceof RateLimitError) {
                    logger.warn(
                        "Instagram rate-limited the likes scan, so ghost detection is partial. " +
                            "Your other lists are fully up to date; run \"Update who liked my posts\" again later to finish it."
                    );
                } else {
                    logger.warn(
                        "Couldn't finish scanning who liked your posts; ghost detection may be partial. Your other lists are up to date."
                    );
                }
            }
        }
    } finally {
        // Restore on ANY non-clean outcome (rate-limit, error/throw, safety cap)
        // so a bad run never replaces good data with partial data.
        if (!finishedWell) {
            if (restoreDir && fs.existsSync(restoreDir)) {
                restoreSnapshot(restoreDir);
                logger.warn(
                    "The update didn't finish, so your lists are unchanged. Try again when you can."
                );
            } else {
                logger.warn(
                    "The update didn't finish and your lists may be incomplete. Run it again to rebuild them."
                );
            }
        }
        clearScanLock();
        keepOnlyLatestCompletedBackup();
    }
}

// Opposite of getUnfollowers: accounts that follow you that you do NOT follow
// back (followers - following). Regenerated fresh each run from the current
// followers/following; your "skip" decisions survive via the skip file.
export async function getToFollow(prune = true): Promise<number> {
    return regenerateCandidates(
        {
            csvFile: TO_FOLLOW_CSV,
            decisionFile: SKIP_FILE,
            listName: "to-follow-back",
            choiceName: "skip",
            compute: (following, followers) =>
                [...followers].filter((u) => !following.has(u)),
            // A skipped account is resolved only when you now follow them.
            isResolved: (u, following, _followers) => following.has(u),
        },
        prune
    );
}

// Candidate list for "follow back from my circle" = accounts that follow me, I
// don't follow back, AND appeared in the circle scan (i.e. at least one of my
// mutuals follows them), ranked by that circle count descending so the most
// embedded candidates come first. Opt-in (defaultAct=false): a fresh candidate
// is NOT marked to follow, so the run only follows the ones you pick in review.
// Needs the circle scan to have run (circle_counts.txt); empty otherwise.
export async function getCircleFollowCandidates(prune = true): Promise<number> {
    const counts = readTally(CIRCLE_COUNTS_FILE);
    return regenerateCandidates(
        {
            csvFile: CIRCLE_FOLLOW_CSV,
            decisionFile: CIRCLE_FOLLOW_PICKS_FILE,
            listName: "circle-follow-back",
            choiceName: "follow",
            compute: (following, followers) =>
                [...followers]
                    .filter((u) => !following.has(u) && (counts.get(u) ?? 0) > 0)
                    .sort(
                        (a, b) =>
                            (counts.get(b) ?? 0) - (counts.get(a) ?? 0) ||
                            a.localeCompare(b)
                    ),
            // Resolved once you actually follow them (then it drops off the list).
            isResolved: (u, following, _followers) => following.has(u),
            defaultAct: false,
        },
        prune
    );
}

// Candidate list for "discover from my circle" = accounts that appeared in the
// circle scan that I DON'T follow and that DON'T follow me yet (the `nuevo`
// ones), ranked by circle count descending. Pure discovery (following one is a
// cold follow, not a follow-back). Opt-in, same shape as the follow-back list.
export async function getCircleDiscoverCandidates(prune = true): Promise<number> {
    const counts = readTally(CIRCLE_COUNTS_FILE);
    return regenerateCandidates(
        {
            csvFile: CIRCLE_DISCOVER_CSV,
            decisionFile: CIRCLE_DISCOVER_PICKS_FILE,
            listName: "circle-discover",
            choiceName: "follow",
            compute: (following, followers) =>
                [...counts.keys()]
                    .filter(
                        (u) =>
                            u &&
                            !following.has(u) &&
                            !followers.has(u) &&
                            (counts.get(u) ?? 0) > 0
                    )
                    .sort(
                        (a, b) =>
                            (counts.get(b) ?? 0) - (counts.get(a) ?? 0) ||
                            a.localeCompare(b)
                    ),
            // Resolved once you follow them (then it drops off the list).
            isResolved: (u, following, _followers) => following.has(u),
            defaultAct: false,
        },
        prune
    );
}

// Candidate list for "remove as follower" = ALL your current followers. Unlike
// the unfollow/to-follow lists, a fresh follower defaults to KEEP (marcado
// false): removing is the exception you pick during review, so an un-reviewed
// run never removes anyone. The picks survive a rebuild via REMOVE_PICKS_FILE.
export async function getRemoveFollowerCandidates(prune = true): Promise<number> {
    return regenerateCandidates(
        {
            csvFile: REMOVE_CSV,
            decisionFile: REMOVE_PICKS_FILE,
            listName: "followers",
            choiceName: "remove",
            compute: (_following, followers) => [...followers],
            // Never auto-prune a remove-pick: the only "resolved" signal would be
            // "no longer a follower", which is absence from a lossy scrape - the
            // exact thing the project refuses to treat as proof. A departed
            // follower simply stops being a candidate row; the pick is cleaned up
            // when the removal actually runs. So pruning here is a no-op.
            isResolved: () => false,
            defaultAct: false,
        },
        prune
    );
}

// Mutuals = accounts you BOTH follow (following ∩ followers). Its CSV is 3-state
// (estado = none | unfollow | cut), default "none". Picks survive a rebuild via
// MUTUALS_DECISIONS_FILE. Like the remove list, it is never auto-pruned on
// absence (a departed mutual just stops being a row); `prune` is accepted for
// API symmetry but unused.
export async function getMutuals(prune = true): Promise<number> {
    void prune;
    const followingPath = path.resolve("data", FOLLOWING_FILE);
    const followersPath = path.resolve("data", FOLLOWERS_FILE);
    if (!fs.existsSync(followingPath) || !fs.existsSync(followersPath)) {
        logger.error(
            'I don\'t know who follows you / who you follow yet. Run "Update my lists" first.'
        );
        return 0;
    }
    const following = readUserSet(FOLLOWING_FILE);
    const followers = readUserSet(FOLLOWERS_FILE);
    const mutuals = [...following].filter((u) => followers.has(u));

    const csvPath = path.resolve("data", MUTUALS_CSV);
    fs.mkdirSync("data", { recursive: true });
    const prev = readCsvUsernames(csvPath);

    // Persisted estado picks, seeded from any existing CSV rows so older picks
    // survive even the first rebuild after this file appears.
    const decisions = readDecisions(MUTUALS_DECISIONS_FILE);
    if (fs.existsSync(csvPath)) {
        for (const line of fs
            .readFileSync(csvPath, "utf-8")
            .split(/\r?\n/)
            .filter(Boolean)
            .slice(1)) {
            const cols = line.split(";");
            const estado = cols[0]?.trim().toLowerCase() ?? "none";
            if (
                cols[1] &&
                (estado === "unfollow" || estado === "cut") &&
                !decisions.has(cols[1])
            )
                decisions.set(cols[1], estado);
        }
    }
    writeDecisions(MUTUALS_DECISIONS_FILE, decisions);

    const rows = mutuals.map((u) => {
        const estado = decisions.get(u) || "none";
        return `${estado};${u};https://www.instagram.com/${u}/`;
    });
    fs.writeFileSync(
        csvPath,
        "estado;usuario;url\n" + (rows.length ? rows.join("\n") + "\n" : ""),
        "utf-8"
    );

    const added = mutuals.filter((u) => !prev.has(u)).length;
    logger.info(
        `Your "mutuals" list: ${mutuals.length} account(s) (${added} new).`
    );
    return added;
}

// Ghost detection - scrape who liked your posts into likers.txt.
//
// Opens your profile, enumerates every post, and for each one scrapes the
// accounts that liked it, unioning them all into likers.txt. A "ghost" is then
// any follower absent from that union - computed live by the review flows (the
// "ghosts" group of the remove-follower review and the ghost filter in the
// mutuals review), so there is no separate ghosts.csv to keep in sync.
//
// likers.txt is MERGED (append-only union), never overwritten: in the same
// lossy-scrape spirit as followers/following, absence from one run is never
// treated as proof someone never liked you, and a run cut short by a rate-limit
// still keeps the likers it found. Throws RateLimitError if Instagram rate-limits
// the likes list; whatever was collected up to that point is saved first.
export async function getLikers(page: Page, username: string): Promise<number> {
    const ig = new InstagramPage(page);
    logger.info("Looking at who liked your posts (for ghost detection)...");

    const refs = await ig.collectMyPostShortcodes(username);
    if (refs.length === 0) {
        logger.warn(
            "Couldn't find any of your posts to check, so I can't tell who the ghosts are."
        );
        return 0;
    }
    logger.info(
        `Found ${refs.length} of your posts. Checking each one's likes (this takes a while)...`
    );

    const likers = new Set<string>();
    const save = () => mergeUsernames(LIKERS_FILE, [...likers]);

    let done = 0;
    try {
        for (const ref of refs) {
            await ig.openLikersModal(ref);
            for (const u of await ig.extractLikerUsernames()) likers.add(u);
            done++;
            if (done % 5 === 0 || done === refs.length) {
                logger.info(
                    `Checked ${done}/${refs.length} posts; ${likers.size} unique likers so far.`
                );
            }
            await page.waitForTimeout(TIMING.likersBetweenPostsMs);
        }
    } catch (err) {
        // Save partial progress before bubbling (especially a rate-limit backoff),
        // so a cut-short run still contributes to the union.
        save();
        throw err;
    }

    save();
    const total = readUserSet(LIKERS_FILE).size;
    logger.info(
        `Done scanning likes: ${total} people have liked at least one of your posts.`
    );
    return likers.size;
}

// Build the ranked circle.csv from the tally. `relacion` annotates whether I
// already follow / am followed by each account, so NEW discoveries stand out.
// Also writes circle_follow_back.csv: the "me-sigue" subset (they follow me, I
// don't follow back) ranked by circle count - the ideal follow-back candidates.
// Returns both counts so the caller can report them.
function buildCircleCsv(
    counts: Map<string, number>,
    myUsername: string,
    links?: Map<string, Set<string>>
): { total: number; followBack: number } {
    const following = readUserSet(FOLLOWING_FILE);
    const followers = readUserSet(FOLLOWERS_FILE);
    // The connectors (which of my mutuals follow each account) go in their own
    // column, joined with "," - never ";" (the CSV delimiter). Empty when this
    // account only came from mutuals scanned before connector-tracking existed.
    const linkMap = links ?? readLinks(CIRCLE_LINKS_FILE);
    const connectorsOf = (u: string) =>
        [...(linkMap.get(u) ?? [])].sort().join(",");
    const ranked = [...counts.entries()]
        .filter(([u]) => u && u !== myUsername)
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .map(([u, c]) => {
            const rel =
                following.has(u) && followers.has(u)
                    ? "mutuo"
                    : following.has(u)
                    ? "sigo"
                    : followers.has(u)
                    ? "me-sigue"
                    : "nuevo";
            return { u, c, rel };
        });

    const rows = ranked.map(
        ({ u, c, rel }) =>
            `${c};${u};https://www.instagram.com/${u}/;${rel};${connectorsOf(u)}`
    );
    fs.writeFileSync(
        path.resolve("data", CIRCLE_CSV),
        "conexiones;usuario;url;relacion;conectado_por\n" +
            (rows.length ? rows.join("\n") + "\n" : ""),
        "utf-8"
    );

    // Idea 3: cross with followers -> accounts that follow me but I don't follow
    // back, ranked by how embedded they are in my circle.
    const fbRows = ranked
        .filter(({ rel }) => rel === "me-sigue")
        .map(
            ({ u, c }) =>
                `${c};${u};https://www.instagram.com/${u}/;${connectorsOf(u)}`
        );
    fs.writeFileSync(
        path.resolve("data", CIRCLE_FOLLOWBACK_CSV),
        "conexiones;usuario;url;conectado_por\n" +
            (fbRows.length ? fbRows.join("\n") + "\n" : ""),
        "utf-8"
    );

    return { total: rows.length, followBack: fbRows.length };
}

// "Circle" discovery scan. For each of my MUTUALS (the sources - the people I
// follow who also follow me, the most "personal" slice of my graph), scrape who
// THEY follow and tally it, so circle.csv ends up ranked by how many of my
// mutuals follow each account - the ones most embedded in my personal network.
// Mutuals-only keeps the ranking tight and is far cheaper than scanning every
// following. Resumable: sources already done live in circle_scanned.txt and the
// running tally in circle_counts.txt, so a rate-limit (or closing the program)
// just means re-running continues where it left off. Read-only: it never
// changes who you follow or any other list.
export async function scanCircle(page: Page, username: string): Promise<void> {
    const following = readUserSet(FOLLOWING_FILE);
    const followers = readUserSet(FOLLOWERS_FILE);
    if (following.size === 0 || followers.size === 0) {
        logger.error(
            'I don\'t know your mutuals yet. Run "Update my lists" first.'
        );
        return;
    }
    const mutuals = [...following].filter((u) => followers.has(u));
    if (mutuals.length === 0) {
        logger.error('You have no mutuals to scan. Run "Update my lists" first.');
        return;
    }

    const scanned = readUserSet(CIRCLE_SCANNED_FILE);
    const counts = readTally(CIRCLE_COUNTS_FILE);
    const links = readLinks(CIRCLE_LINKS_FILE);
    const sources = mutuals.filter((s) => !scanned.has(s));

    const ig = new InstagramPage(page);
    logger.info(
        `Circle scan: ${sources.length} of your ${mutuals.length} mutual(s) still to scan ` +
            `(skipping any that follow more than ${CIRCLE_MAX_FOLLOWING}). This is slow - let it run.`
    );

    const persist = () => {
        writeTally(CIRCLE_COUNTS_FILE, counts);
        writeLinks(CIRCLE_LINKS_FILE, links);
        writeUserSet(CIRCLE_SCANNED_FILE, scanned);
    };

    let done = 0;
    let rateSleeps = 0;
    let i = 0;
    while (i < sources.length) {
        const src = sources[i] as string;
        try {
            const r = await ig.scrapeFollowingOf(src, CIRCLE_MAX_FOLLOWING);
            if (r.skipped) {
                logger.info(
                    `Skipped ${src} (follows ${r.following ?? "?"} - over cap or unavailable).`
                );
            } else {
                for (const x of r.users) {
                    if (x === username) continue;
                    let srcs = links.get(x);
                    if (!srcs) {
                        srcs = new Set<string>();
                        links.set(x, srcs);
                    }
                    // Count each source once (re-scanning a mutual must not
                    // inflate the count), so the count tracks the connector set.
                    if (!srcs.has(src)) {
                        srcs.add(src);
                        counts.set(x, (counts.get(x) ?? 0) + 1);
                    }
                }
                if (!r.complete)
                    logger.info(`${src}: their following list may be partial.`);
            }
            scanned.add(src);
            rateSleeps = 0;
            done++;
            i++;
            // Persist after EVERY account so closing/crashing loses nothing but
            // the one in progress (the file writes are tiny next to a scrape).
            persist();
            if (done % 5 === 0 || i === sources.length) {
                logger.info(
                    `Scanned ${done}/${sources.length}; ${counts.size} distinct accounts seen so far.`
                );
            }
            // Periodic longer rest so a long read-heavy scan doesn't hammer
            // Instagram non-stop (reads get soft-blocked too). Skip it on the
            // very last one. Progress is already persisted above.
            if (done % CIRCLE_REST_EVERY === 0 && i < sources.length) {
                persist();
                const restMs = withJitter(CIRCLE_REST_MS);
                await longSleep(
                    page,
                    restMs,
                    `Taking a ~${Math.round(restMs / 60000)} min break to stay under Instagram's radar (scanned ${done}/${sources.length}); I'll continue automatically - you can leave this running.`
                );
            } else {
                await page.waitForTimeout(withJitter(CIRCLE_BETWEEN_MS));
            }
        } catch (err) {
            if (err instanceof RateLimitError) {
                persist(); // keep progress before the wait
                rateSleeps++;
                if (rateSleeps > MAX_BLOCK_SLEEPS) {
                    logger.warn(
                        "Still rate-limited after a long wait - stopping the circle scan. Run it again later to continue where it left off."
                    );
                    break;
                }
                await longSleep(
                    page,
                    withJitter(BLOCK_BACKOFF_MS),
                    "Instagram rate-limited the circle scan (a cool-down); I'll continue automatically - you can leave this running."
                );
                continue; // retry the SAME source (it was not marked scanned)
            }
            // The browser/page/context was closed (you closed Chrome, or it
            // crashed). Every remaining source would throw the same way, so
            // STOP here WITHOUT marking this one scanned - otherwise we'd burn
            // through the whole queue marking un-scanned accounts as done and
            // corrupt the resume. The ones not yet scanned stay pending.
            const msg = (err as Error).message ?? "";
            if (/has been closed|Target (page|closed)|browser has been closed/i.test(msg)) {
                persist();
                logger.warn(
                    `Browser was closed - stopping the circle scan at ${done}/${sources.length}. ` +
                        'Re-run "Scan my circle" to continue where it left off.'
                );
                break;
            }
            logger.warn(
                `${src}: couldn't read who they follow (${
                    msg.split("\n")[0]
                }) - skipping.`
            );
            scanned.add(src);
            done++;
            i++;
        }
    }

    persist();
    const { total, followBack } = buildCircleCsv(counts, username, links);
    // Build the reviewable candidate lists (ranked, opt-in) so they're ready for
    // "Follow back from my circle" and "Discover from my circle".
    await getCircleFollowCandidates(true);
    await getCircleDiscoverCandidates(true);
    logger.info(
        `Circle ranking ready: ${total} account(s) in data/${CIRCLE_CSV} ` +
            `(${followBack} follow-back candidate(s) in data/${CIRCLE_FOLLOWBACK_CSV}).`
    );

    // Print the top of the ranking so you see it without opening the file.
    const ranked = [...counts.entries()]
        .filter(([u]) => u && u !== username)
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    const top = ranked.slice(0, 30);
    if (top.length) {
        logger.info("Top of your circle (most followed by your mutuals):");
        for (const [u, c] of top) {
            const tag = following.has(u)
                ? ""
                : followers.has(u)
                ? "   <- follows you, you don't follow back"
                : "   <- new - you don't follow them yet";
            logger.info(`   ${c}  ${u}${tag}`);
        }
    }

    // Idea 3: surface the best follow-back candidates (in your circle AND they
    // already follow you) on their own, since those are the actionable ones.
    const fbTop = ranked
        .filter(([u]) => !following.has(u) && followers.has(u))
        .slice(0, 20);
    if (fbTop.length) {
        logger.info(
            "Top follow-back candidates (in your circle and already follow you):"
        );
        for (const [u, c] of fbTop) logger.info(`   ${c}  ${u}`);
    }
}

// A browser-free snapshot of every list's counts, read straight from the files,
// for the menu "Summary" option. Returns display lines; main.ts prints them.
export function summaryLines(): string[] {
    const readRows = (file: string): string[][] | null => {
        const p = path.resolve("data", file);
        if (!fs.existsSync(p)) return null;
        return fs
            .readFileSync(p, "utf-8")
            .split(/\r?\n/)
            .filter(Boolean)
            .slice(1)
            .map((l) => l.split(";"));
    };
    const col0 = (rows: string[][], value: string) =>
        rows.filter((c) => (c[0] ?? "").trim().toLowerCase() === value).length;

    const lines: string[] = [];
    lines.push(
        `Followers: ${readUserSet(FOLLOWERS_FILE).size}   Following: ${
            readUserSet(FOLLOWING_FILE).size
        }`
    );

    const unf = readRows(UNFOLLOWERS_CSV);
    lines.push(
        unf
            ? `To unfollow:     ${col0(unf, "true")} pending, ${col0(unf, "false")} kept  (of ${unf.length})`
            : "To unfollow:     (not built yet - run \"Update my lists\")"
    );

    const tof = readRows(TO_FOLLOW_CSV);
    lines.push(
        tof
            ? `To follow back:  ${col0(tof, "true")} pending, ${col0(tof, "false")} skipped  (of ${tof.length})`
            : "To follow back:  (not built yet)"
    );

    const rem = readRows(REMOVE_CSV);
    lines.push(
        rem
            ? `Remove follower: ${col0(rem, "true")} picked  (of ${rem.length} followers)`
            : "Remove follower: (not built yet)"
    );

    const mut = readRows(MUTUALS_CSV);
    lines.push(
        mut
            ? `Mutuals:         ${mut.length} total - ${col0(mut, "unfollow")} unfollow, ${col0(mut, "cut")} cut, ${mut.length - col0(mut, "unfollow") - col0(mut, "cut")} leave`
            : "Mutuals:         (not built yet)"
    );

    // Ghosts = followers who never liked a post. Needs likers.txt (built by
    // "Update who liked my posts" / a full refresh); until then it's unknown.
    const likers = readUserSet(LIKERS_FILE);
    if (likers.size > 0) {
        const followers = readUserSet(FOLLOWERS_FILE);
        const ghosts = [...followers].filter((u) => !likers.has(u)).length;
        lines.push(
            `Ghosts:          ${ghosts} follower(s) who never liked a post  (from ${likers.size} seen liking)`
        );
    } else {
        lines.push(
            'Ghosts:          (not scanned yet - run "Update who liked my posts")'
        );
    }

    // Circle: how many accounts the discovery scan has ranked + its progress.
    const circle = readTally(CIRCLE_COUNTS_FILE);
    if (circle.size > 0) {
        const scanned = readUserSet(CIRCLE_SCANNED_FILE).size;
        const following = readUserSet(FOLLOWING_FILE);
        const followers = readUserSet(FOLLOWERS_FILE);
        const totalMutuals = [...following].filter((u) => followers.has(u)).length;
        lines.push(
            `Circle:          ${circle.size} accounts ranked (scanned ${scanned}/${totalMutuals} mutuals) - data/circle.csv`
        );
    } else {
        lines.push(
            'Circle:          (not scanned yet - Advanced -> "Scan my circle")'
        );
    }

    return lines;
}

// Persist a mutuals choice: estado in the CSV, the decisions file and the
// reviewed ledger. estado "none" clears the pick; "unfollow"/"cut" set it.
function setMutualEstado(csvPath: string, username: string, estado: string) {
    const lines = fs
        .readFileSync(csvPath, "utf-8")
        .split(/\r?\n/)
        .filter(Boolean);
    if (lines.length !== 0) {
        const header = lines[0];
        const data = lines.slice(1).map((line) => {
            const cols = line.split(";");
            if (cols[1] === username) cols[0] = estado;
            return cols.join(";");
        });
        fs.writeFileSync(csvPath, [header, ...data].join("\n") + "\n", "utf-8");
    }
    const decisions = readDecisions(MUTUALS_DECISIONS_FILE);
    if (estado === "none") decisions.delete(username);
    else decisions.set(username, estado);
    writeDecisions(MUTUALS_DECISIONS_FILE, decisions);
    stampReviewed(REVIEWED_MUTUALS_FILE, username);
}

function setMutualEstadoMany(
    csvPath: string,
    usernames: string[],
    estado: string
) {
    if (usernames.length === 0) return;
    const target = new Set(usernames);
    const lines = fs
        .readFileSync(csvPath, "utf-8")
        .split(/\r?\n/)
        .filter(Boolean);
    if (lines.length !== 0) {
        const header = lines[0];
        const data = lines.slice(1).map((line) => {
            const cols = line.split(";");
            if (cols[1] && target.has(cols[1])) cols[0] = estado;
            return cols.join(";");
        });
        fs.writeFileSync(csvPath, [header, ...data].join("\n") + "\n", "utf-8");
    }
    const decisions = readDecisions(MUTUALS_DECISIONS_FILE);
    for (const u of usernames) {
        if (estado === "none") decisions.delete(u);
        else decisions.set(u, estado);
    }
    writeDecisions(MUTUALS_DECISIONS_FILE, decisions);
    stampReviewedMany(REVIEWED_MUTUALS_FILE, usernames);
}

// ---------------------------------------------------------------------------
//  Rate limiting: pacing, calendar-day cap and action-block back-off
// ---------------------------------------------------------------------------

const HOUR_MS = 60 * 60 * 1000;

// Timestamp logs of EFFECTIVE actions only (a real unfollow/follow that took
// effect). Used to enforce the daily cap across restarts. *.log git-ignored.
const UNFOLLOW_HISTORY_FILE = "unfollow_history.log";
const FOLLOW_HISTORY_FILE = "follow_history.log";
const REMOVE_HISTORY_FILE = "remove_history.log";

// When Instagram action-blocks us, wait this long (+/- jitter) before retrying
// the same account, up to this many times (~ covers a multi-hour/day block).
const BLOCK_BACKOFF_MS = 3 * HOUR_MS; // 3 h
const MAX_BLOCK_SLEEPS = 16; // ~48 h of patient waiting

// Spacing between consecutive effective actions, derived from MAX_PER_HOUR with
// +/-20% jitter so it never looks robotic. MAX_PER_DAY is NOT used here - it is a
// hard cap enforced separately (see msUntilCapResets).
function getRandomSleepMs(): number {
    if (!(MAX_PER_HOUR > 0)) return 0;
    const base = HOUR_MS / MAX_PER_HOUR; // e.g. 20/h -> 180 s
    return Math.floor(base * (0.8 + Math.random() * 0.4));
}

function withJitter(ms: number): number {
    return Math.floor(ms * (0.8 + Math.random() * 0.4));
}

// Appends "now" to an action-history log (only ever called for a real action).
function recordAction(fileName: string): void {
    fs.mkdirSync("data", { recursive: true });
    fs.appendFileSync(
        path.resolve("data", fileName),
        new Date().toISOString() + "\n",
        "utf-8"
    );
}

// Start of the current cap-window: the most recent local DAILY_RESET_HOUR. If
// it's now before that hour, the window opened at that hour the previous day.
// (Default DAILY_RESET_HOUR = 0 makes this plain local midnight.)
function capWindowStart(now: Date): number {
    const start = new Date(
        now.getFullYear(),
        now.getMonth(),
        now.getDate(),
        DAILY_RESET_HOUR,
        0,
        0,
        0
    );
    if (start.getTime() > now.getTime()) start.setDate(start.getDate() - 1);
    return start.getTime();
}

// A "HH:00" label for the reset hour, used in the sleep messages.
const RESET_LABEL = `${String(DAILY_RESET_HOUR).padStart(2, "0")}:00`;

// Count of EFFECTIVE actions logged in the current cap-window (since the last
// local DAILY_RESET_HOUR).
function actionsToday(fileName: string): number {
    const p = path.resolve("data", fileName);
    if (!fs.existsSync(p)) return 0;
    const windowStart = capWindowStart(new Date());
    return fs
        .readFileSync(p, "utf-8")
        .split(/\r?\n/)
        .map((s) => Date.parse(s.trim()))
        .filter((t) => !Number.isNaN(t) && t >= windowStart).length;
}

// Every effective-action log that counts toward the shared daily cap. The cap
// is ACCOUNT-WIDE (combined across unfollow + follow + remove), because
// Instagram's write limits are roughly per-account, not per-action-type - three
// separate 200/day caps would let a single day do ~600 writes and raise the
// block risk.
const ACTION_HISTORY_FILES = [
    UNFOLLOW_HISTORY_FILE,
    FOLLOW_HISTORY_FILE,
    REMOVE_HISTORY_FILE,
];

// Total EFFECTIVE actions (of any type) in the current cap-window.
function actionsTodayTotal(): number {
    return ACTION_HISTORY_FILES.reduce((sum, f) => sum + actionsToday(f), 0);
}

// Calendar-day cap: the shared limit resets at the local DAILY_RESET_HOUR, NOT
// 24h after each action. Returns 0 if another action is allowed now, else the
// time until the next reset hour (plus a 1-min buffer) so the caller sleeps
// exactly until reset.
function msUntilCapResets(): number {
    if (!(MAX_PER_DAY > 0)) return 0;
    if (actionsTodayTotal() < MAX_PER_DAY) return 0;
    const n = new Date();
    const nextReset = new Date(capWindowStart(n));
    nextReset.setDate(nextReset.getDate() + 1);
    return nextReset.getTime() - n.getTime() + 60 * 1000;
}

// One genuine long sleep (never a busy loop): drop the heavy Instagram page to
// free memory, wait, and let the caller re-check afterwards.
async function longSleep(
    page: Page,
    ms: number,
    reason: string
): Promise<void> {
    logger.info(`${reason} Sleeping ${(ms / HOUR_MS).toFixed(2)} h...`);
    await page.goto("about:blank").catch(() => {});
    await page.waitForTimeout(ms);
}

// ---------------------------------------------------------------------------
//  Bulk unfollow
// ---------------------------------------------------------------------------

// Outcome of trying to unfollow one account:
//   unfollowed            -> we followed them and the button flipped to "Follow"
//   already-not-following -> we didn't actually follow them (stale CSV)
//   unavailable           -> the profile page isn't available
//   action-blocked        -> Instagram blocked the action (must back off)
//   failed                -> clicked unfollow but could not confirm it
type UnfollowResult =
    | "unfollowed"
    | "already-not-following"
    | "unavailable"
    | "action-blocked"
    | "pending" // a private account with a still-pending follow request
    | "failed";

async function unfollowUser(
    userName: string,
    ig: InstagramPage,
    retries = 1
): Promise<UnfollowResult> {
    logger.info(`Unfollowing ${userName}...`);

    await ig.openProfile(userName);

    if (await ig.isActionBlocked()) return "action-blocked";

    try {
        await ig.waitForFollowButton();
    } catch (err) {
        if (await ig.isProfileUnavailable()) {
            logger.warn(`${userName}: profile not available - skipping.`);
            return "unavailable";
        }
        if (await ig.isActionBlocked()) return "action-blocked";
        throw err;
    }

    // Pre-check the REAL button state before acting. The CSV can be out of date
    // (you may have already unfollowed them, or never followed them), so never
    // trust the file alone - but WAIT for the button to settle into a definitive
    // label first. Reading it while it's still a blank placeholder used to look
    // like "not following" and wrongly dropped accounts you DO follow.
    const state = await ig.waitForFollowState();
    if (state === "not-following") {
        logger.warn(
            `${userName}: you are not following them (already unfollowed / list stale) - skipping.`
        );
        return "already-not-following";
    }
    if (state === "unknown") {
        // Button never became readable: do NOT assume anything. Check for a
        // block, otherwise keep the account in the CSV to retry later.
        if (await ig.isActionBlocked()) return "action-blocked";
        logger.warn(
            `${userName}: follow-button state unreadable - keeping to retry later.`
        );
        return "failed";
    }
    // state === "following", but it may be a PENDING request to a private
    // account (the button reads "Pendiente"/"Requested"). Clicking that cancels
    // the request instead of opening the unfollow dialog, so skip it cleanly
    // rather than hang waiting for a confirm that never shows.
    if (await ig.isRequestPending()) {
        logger.warn(
            `${userName}: your follow request is still pending (private account) - skipping.`
        );
        return "pending";
    }

    try {
        await ig.clickUnfollow();
    } catch (err) {
        if (await ig.isActionBlocked()) return "action-blocked";
        throw err;
    }

    // No popup appears; the only reliable signal is the button flipping to
    // "Follow"/"Seguir". Poll for it instead of waiting on a network request.
    if (await ig.waitUntilNotFollowing()) {
        logger.info(`Unfollowed ${userName}`);
        return "unfollowed";
    }

    // Didn't flip: an action block is the most likely reason - check for it.
    if (await ig.isActionBlocked()) return "action-blocked";

    if (retries > 0) {
        logger.warn(`${userName}: still shows as following - retrying once...`);
        return unfollowUser(userName, ig, retries - 1);
    }

    logger.error(`Could not confirm the unfollow of ${userName}.`);
    return "failed";
}

// Rebuilds every derived list (unfollowers / to-follow / remove / mutuals) from
// the current followers.txt / following.txt WITHOUT a fresh scan. The run flows
// keep followers/following in sync as they act (see setMembership calls), then
// call this once at the end, so you never have to re-run "Update my lists" just
// to see the effect of an unfollow/follow/remove. prune=false: this is an
// incremental fix-up, so it must not drop keep/skip/pick decisions.
async function refreshDerivedLists(): Promise<void> {
    logger.info("Updating your other lists from what changed...");
    await getUnfollowers(false);
    await getToFollow(false);
    await getRemoveFollowerCandidates(false);
    await getMutuals(false);
    logger.info("Lists updated.");
}

export async function unfollow(page: Page) {
    const stopUserName = STOP_USERNAME;
    const ig = new InstagramPage(page);

    const csvPath = path.resolve("data", UNFOLLOWERS_CSV);
    if (!fs.existsSync(csvPath)) {
        logger.error(
            'You don\'t have a "to unfollow" list yet. Build it from "Update my lists" first.'
        );
        return;
    }

    const lines = fs
        .readFileSync(csvPath, "utf-8")
        .split(/\r?\n/)
        .filter(Boolean);
    if (lines.length <= 1) {
        logger.error('Your "to unfollow" list is empty - nothing to do.');
        return;
    }

    const dataLines = lines.slice(1);

    const usersToUnfollow = dataLines
        .map((line) => line.split(";"))
        .filter(
            (cols) =>
                cols.length >= 2 &&
                cols[0] !== undefined &&
                cols[1] !== undefined
        )
        .map(
            (cols) =>
                [
                    cols[0]?.trim().toLowerCase() ?? "false",
                    cols[1] ?? "error",
                ] as const
        )
        .filter(([marked, user]) => marked === "true" && user)
        .map(([, user]) => user);
    logger.info(`${usersToUnfollow.length} account(s) marked for unfollow.`);
    logger.info(
        `Pace ~${MAX_PER_HOUR}/h, cap ${MAX_PER_DAY}/day (effective unfollows only).`
    );

    const unfollowedPath = path.resolve("data", UNFOLLOWED_FILE);
    if (!fs.existsSync(unfollowedPath))
        fs.writeFileSync(unfollowedPath, "", "utf-8");

    const removeFromCsv = (user: string) => {
        const cur = fs
            .readFileSync(csvPath, "utf-8")
            .split(/\r?\n/)
            .filter(Boolean);
        const [curHeader, ...curData] = cur;
        const updatedLines = curData.filter((row) => row.split(";")[1] !== user);
        fs.writeFileSync(
            csvPath,
            [curHeader, ...updatedLines].join("\n") + "\n",
            "utf-8"
        );
    };

    let blockSleeps = 0;
    let changed = false;
    let i = 0;
    while (i < usersToUnfollow.length) {
        // Rolling daily cap: wait (one long sleep, not a poll) until a slot
        // frees. Only EFFECTIVE actions count, shared across all action types.
        let waitMs: number;
        while ((waitMs = msUntilCapResets()) > 0) {
            await longSleep(
                page,
                waitMs,
                `Daily cap of ${MAX_PER_DAY} effective actions reached; resuming at ${RESET_LABEL}.`
            );
        }

        const user = usersToUnfollow[i] as string;
        let result: UnfollowResult;
        try {
            result = await unfollowUser(user, ig);
        } catch (err) {
            // One account's navigation/DOM failure must never kill the whole
            // run. Log it, keep it in the CSV ("failed"), and move on.
            logger.error(
                `${user}: unexpected error (${
                    (err as Error).message.split("\n")[0]
                }) - keeping for retry, continuing.`
            );
            result = "failed";
        }

        // Action-blocked: do NOT advance and do NOT count it - back off for a
        // few hours and retry the same account.
        if (result === "action-blocked") {
            blockSleeps++;
            if (blockSleeps > MAX_BLOCK_SLEEPS) {
                logger.error(
                    `Still action-blocked after ${MAX_BLOCK_SLEEPS} long waits - stopping. Check the account manually before retrying.`
                );
                break;
            }
            await longSleep(
                page,
                withJitter(BLOCK_BACKOFF_MS),
                `Instagram action-blocked us (back-off ${blockSleeps}/${MAX_BLOCK_SLEEPS}); will retry ${user}.`
            );
            continue;
        }
        blockSleeps = 0; // any non-block outcome clears the streak

        // "failed" stays in the CSV so it can be retried later. Every other
        // outcome means the account is resolved, so drop it from the CSV.
        if (result !== "failed") removeFromCsv(user);

        // Deleted account ("page not available"): purge it from every list so it
        // never comes back, and refresh the derived lists at the end.
        if (result === "unavailable") {
            purgeDeletedAccount(user);
            changed = true;
        }

        // Only a real unfollow performed THIS run counts for limits + logs.
        if (result === "unfollowed") {
            recordAction(UNFOLLOW_HISTORY_FILE);
            fs.appendFileSync(unfollowedPath, user + "\n", "utf-8");
            // Keep the ground truth current: I no longer follow them.
            setMembership(FOLLOWING_FILE, user, false);
            changed = true;
        }

        logger.info(`Done with ${user} (${result}).`);
        i++;

        if (user === stopUserName) {
            logger.info(`Stopping unfollow at ${stopUserName}`);
            break;
        }

        // Pace only after a real unfollow; skips/unavailables cost nothing.
        if (result === "unfollowed") {
            const sleepMs = getRandomSleepMs();
            if (sleepMs > 0) {
                logger.info(
                    `Waiting ${(sleepMs / 60000).toFixed(2)} minutes...`
                );
                await page.waitForTimeout(sleepMs);
            }
        }
    }

    logger.info("Unfollow process finished for all users.");
    if (changed) await refreshDerivedLists();
}

// ---------------------------------------------------------------------------
//  Bulk remove-follower (make accounts stop following you)
// ---------------------------------------------------------------------------

// Outcome of trying to remove one follower from YOUR followers list.
type RemoveResult = "removed" | "not-in-list" | "action-blocked" | "failed";

// Opens your own followers list and scrolls until `user` shows up, then removes
// them via the row's inline Remove button. Returns "not-in-list" if the account
// isn't found after scrolling the whole list (they no longer follow you, or the
// row was missed). Used by the mutuals "cut" flow for a single account; the bulk
// remove flow scans the list once for many accounts at a time.
async function removeOneViaFollowersList(
    page: Page,
    ig: InstagramPage,
    myUsername: string,
    user: string
): Promise<RemoveResult> {
    try {
        await ig.openFollowersForRemoval(myUsername);
    } catch (err) {
        if (err instanceof RateLimitError) {
            logger.warn(err.message);
            return "failed"; // keep for retry
        }
        throw err;
    }
    await ig.scrollListReset();
    let stable = 0;
    let lastSeen = -1;
    const seen = new Set<string>();
    for (let round = 0; round < TIMING.scrollMaxRounds; round++) {
        const visible = await ig.visibleListUsernames();
        for (const u of visible) seen.add(u);
        if (visible.includes(user)) {
            return ig.removeFollowerFromRow(user);
        }
        const atBottom = await ig.scrollListStep();
        if (seen.size !== lastSeen) {
            lastSeen = seen.size;
            stable = 0;
        } else if (atBottom) {
            stable++;
            if (stable >= TIMING.scrollStableRounds) break;
        }
    }
    return "not-in-list";
}

export async function runRemoveFollowers(page: Page) {
    const ig = new InstagramPage(page);
    const csvPath = path.resolve("data", REMOVE_CSV);
    if (!fs.existsSync(csvPath)) {
        logger.error(
            'You don\'t have a followers list yet. Build it from "Update my lists" first.'
        );
        return;
    }

    const lines = fs
        .readFileSync(csvPath, "utf-8")
        .split(/\r?\n/)
        .filter(Boolean);
    const marked = lines
        .slice(1)
        .map((l) => l.split(";"))
        .filter((c) => (c[0]?.trim().toLowerCase() ?? "") === "true" && c[1])
        .map((c) => c[1] as string);
    if (marked.length === 0) {
        logger.error(
            'No followers are marked to remove. Pick some in "Review" first.'
        );
        return;
    }
    if (!IG_USERNAME) {
        logger.error(
            "IG_USERNAME is not set in .env - can't open your followers list to remove from."
        );
        return;
    }

    const remaining = new Set(marked);
    const total = remaining.size;
    logger.info(`${total} follower(s) marked to remove.`);
    logger.info(
        `Pace ~${MAX_PER_HOUR}/h, cap ${MAX_PER_DAY}/day (effective removals only). Removing from your Followers list.`
    );

    const removeFromCsv = (user: string) => {
        const cur = fs
            .readFileSync(csvPath, "utf-8")
            .split(/\r?\n/)
            .filter(Boolean);
        const [curHeader, ...curData] = cur;
        const updated = curData.filter((row) => row.split(";")[1] !== user);
        fs.writeFileSync(
            csvPath,
            [curHeader, ...updated].join("\n") + "\n",
            "utf-8"
        );
    };

    let blockSleeps = 0;
    let changed = false;

    // Each pass re-opens your Followers list and scrolls it top-to-bottom,
    // removing every still-pending account it comes across (the real Instagram
    // "Remove" button lives on these rows). After a full pass that removes nobody
    // - the rest aren't reachable in the list - we stop and log who's left. A
    // pass that removes some but not all is followed by another pass, so a few
    // accounts missed by the virtualized list get a second chance.
    while (remaining.size > 0) {
        let removedThisPass = 0;
        let reopen = false; // a long sleep parked the browser; rescan from the top

        logger.info(`Scanning your Followers list; ${remaining.size} still to remove.`);
        try {
            await ig.openFollowersForRemoval(IG_USERNAME);
        } catch (err) {
            if (err instanceof RateLimitError) {
                logger.error(err.message);
                break;
            }
            throw err;
        }
        await ig.scrollListReset();

        const skipThisPass = new Set<string>(); // visible but couldn't remove now
        const seen = new Set<string>();
        let lastSeen = -1;
        let stable = 0;

        for (let round = 0; round < TIMING.scrollMaxRounds && !reopen; round++) {
            // Remove every target currently rendered, one at a time (the list
            // re-flows after each removal, so re-read what's visible each time).
            for (;;) {
                const visible = await ig.visibleListUsernames();
                for (const u of visible) seen.add(u);
                const target = visible.find(
                    (u) => remaining.has(u) && !skipThisPass.has(u)
                );
                if (!target) break;

                // Daily cap: park and wait for the reset, then rescan from the
                // top (parking navigates away and closes the modal).
                if (msUntilCapResets() > 0) {
                    let w: number;
                    while ((w = msUntilCapResets()) > 0) {
                        await longSleep(
                            page,
                            w,
                            `Daily cap of ${MAX_PER_DAY} effective actions reached; resuming at ${RESET_LABEL}.`
                        );
                    }
                    reopen = true;
                    break;
                }

                let res: RemoveResult;
                try {
                    res = await ig.removeFollowerFromRow(target);
                } catch (err) {
                    logger.error(
                        `${target}: unexpected error (${
                            (err as Error).message.split("\n")[0]
                        }) - will retry.`
                    );
                    res = "failed";
                }

                if (res === "action-blocked") {
                    blockSleeps++;
                    if (blockSleeps > MAX_BLOCK_SLEEPS) {
                        logger.error(
                            `Still action-blocked after ${MAX_BLOCK_SLEEPS} long waits - stopping. Check the account manually before retrying.`
                        );
                        if (changed) await refreshDerivedLists();
                        return;
                    }
                    await longSleep(
                        page,
                        withJitter(BLOCK_BACKOFF_MS),
                        `Instagram action-blocked us (back-off ${blockSleeps}/${MAX_BLOCK_SLEEPS}); will retry ${target}.`
                    );
                    reopen = true;
                    break;
                }
                blockSleeps = 0;

                if (res === "removed") {
                    remaining.delete(target);
                    removeFromCsv(target);
                    // Clear the pick too, so a later list rebuild won't re-add it.
                    setDecision(REMOVE_PICKS_FILE, target, false);
                    recordAction(REMOVE_HISTORY_FILE);
                    // Keep the ground truth current: they no longer follow me.
                    setMembership(FOLLOWERS_FILE, target, false);
                    changed = true;
                    removedThisPass++;
                    logger.info(`Removed ${target} (${total - remaining.size}/${total}).`);
                    // Pace only after an effective removal.
                    const sleepMs = getRandomSleepMs();
                    if (sleepMs > 0) {
                        logger.info(
                            `Waiting ${(sleepMs / 60000).toFixed(2)} minutes...`
                        );
                        await page.waitForTimeout(sleepMs);
                    }
                } else {
                    // "not-in-list" (row has no Remove button) or "failed" (didn't
                    // confirm): can't act on it now. Skip it for THIS pass so we
                    // don't loop on it; it stays marked and is retried next pass,
                    // or logged at the end if it never becomes removable.
                    skipThisPass.add(target);
                    logger.warn(
                        res === "not-in-list"
                            ? `${target}: no Remove button on the row (deactivated/private, or already gone) - skipping this pass.`
                            : `${target}: remove didn't confirm - will retry in another pass.`
                    );
                }

                if (remaining.size === 0) break;
            }

            if (reopen || remaining.size === 0) break;

            const atBottom = await ig.scrollListStep();
            if (seen.size !== lastSeen) {
                lastSeen = seen.size;
                stable = 0;
            } else if (atBottom) {
                stable++;
                if (stable >= TIMING.scrollStableRounds) break;
            }
        }

        if (reopen) continue; // a sleep happened: start a fresh scan
        if (removedThisPass === 0) break; // a full scan removed nobody: stop
    }

    if (remaining.size > 0) {
        logger.warn(
            `Couldn't remove ${remaining.size} account(s) - not reachable in your Followers list after scrolling: ${[
                ...remaining,
            ].join(", ")}. They stay marked; re-run after an "Update my lists" if you expect them there.`
        );
    }
    logger.info("Remove-follower process finished.");
    if (changed) await refreshDerivedLists();
}

// ---------------------------------------------------------------------------
//  Run mutuals decisions (unfollow and/or remove-follower per account)
// ---------------------------------------------------------------------------

export async function runMutuals(page: Page) {
    const ig = new InstagramPage(page);
    const csvPath = path.resolve("data", MUTUALS_CSV);
    if (!fs.existsSync(csvPath)) {
        logger.error(
            'You don\'t have a mutuals list yet. Build it from "Update my lists" first.'
        );
        return;
    }

    const jobs = fs
        .readFileSync(csvPath, "utf-8")
        .split(/\r?\n/)
        .filter(Boolean)
        .slice(1)
        .map((l) => l.split(";"))
        .filter(
            (c) => c[1] && (c[0] === "unfollow" || c[0] === "cut")
        )
        .map((c) => ({ user: c[1] as string, estado: c[0] as string }));
    if (jobs.length === 0) {
        logger.error(
            'No mutuals are marked to act on. Pick some in "Review" first.'
        );
        return;
    }
    logger.info(`${jobs.length} mutual(s) marked (unfollow / cut).`);
    logger.info(
        `Pace ~${MAX_PER_HOUR}/h, cap ${MAX_PER_DAY}/day per action type.`
    );

    const clearRow = (user: string) => {
        const cur = fs
            .readFileSync(csvPath, "utf-8")
            .split(/\r?\n/)
            .filter(Boolean);
        const [curHeader, ...curData] = cur;
        const updated = curData.filter((row) => row.split(";")[1] !== user);
        fs.writeFileSync(
            csvPath,
            [curHeader, ...updated].join("\n") + "\n",
            "utf-8"
        );
        setDecision(MUTUALS_DECISIONS_FILE, user, false);
    };

    const waitCap = async () => {
        let w: number;
        while ((w = msUntilCapResets()) > 0) {
            await longSleep(
                page,
                w,
                `Daily cap of ${MAX_PER_DAY} effective actions reached; resuming at ${RESET_LABEL}.`
            );
        }
    };
    const pace = async () => {
        const s = getRandomSleepMs();
        if (s > 0) {
            logger.info(`Waiting ${(s / 60000).toFixed(2)} minutes...`);
            await page.waitForTimeout(s);
        }
    };

    let blockSleeps = 0;
    let changed = false;
    let i = 0;
    while (i < jobs.length) {
        const { user, estado } = jobs[i] as { user: string; estado: string };
        let keep = false; // leave the row for retry if a step didn't resolve
        try {
            // Step 1: unfollow (both "unfollow" and "cut" start here).
            await waitCap();
            const r1 = await unfollowUser(user, ig);
            if (r1 === "action-blocked") {
                blockSleeps++;
                if (blockSleeps > MAX_BLOCK_SLEEPS) {
                    logger.error(
                        `Still action-blocked after ${MAX_BLOCK_SLEEPS} long waits - stopping. Check the account manually before retrying.`
                    );
                    break;
                }
                await longSleep(
                    page,
                    withJitter(BLOCK_BACKOFF_MS),
                    `Instagram action-blocked us (back-off ${blockSleeps}/${MAX_BLOCK_SLEEPS}); will retry ${user}.`
                );
                continue; // retry the whole user
            }
            blockSleeps = 0;
            if (r1 === "unfollowed") {
                recordAction(UNFOLLOW_HISTORY_FILE);
                setMembership(FOLLOWING_FILE, user, false); // I no longer follow them
                changed = true;
                await pace();
            }
            // Deleted account ("page not available"): purge it from every list
            // and move on - there's nothing left to unfollow or cut.
            if (r1 === "unavailable") {
                purgeDeletedAccount(user);
                changed = true;
                logger.info(
                    `${user}: account no longer exists - removed from your lists.`
                );
                i++;
                continue;
            }
            // Unfollow unresolved (e.g. "failed"/"unknown"): keep for retry.
            if (r1 === "failed") keep = true;

            // Step 2: for "cut", also remove them as a follower.
            if (estado === "cut" && !keep) {
                await waitCap();
                const r2 = await removeOneViaFollowersList(
                    page,
                    ig,
                    IG_USERNAME,
                    user
                );
                if (r2 === "action-blocked") {
                    blockSleeps++;
                    if (blockSleeps > MAX_BLOCK_SLEEPS) {
                        logger.error(
                            `Still action-blocked after ${MAX_BLOCK_SLEEPS} long waits - stopping. Check the account manually before retrying.`
                        );
                        break;
                    }
                    await longSleep(
                        page,
                        withJitter(BLOCK_BACKOFF_MS),
                        `Instagram action-blocked us (back-off ${blockSleeps}/${MAX_BLOCK_SLEEPS}); will retry ${user}.`
                    );
                    continue; // retry; the unfollow above is a no-op now
                }
                blockSleeps = 0;
                if (r2 === "removed") {
                    recordAction(REMOVE_HISTORY_FILE);
                    setMembership(FOLLOWERS_FILE, user, false); // they no longer follow me
                    changed = true;
                    await pace();
                } else if (r2 === "not-in-list") {
                    // After unfollowing, they weren't found in your followers
                    // list - they don't follow you back, so there's nothing left
                    // to remove. The "cut" is effectively complete.
                    logger.info(
                        `${user}: not in your followers list (they don't follow you back) - nothing to remove.`
                    );
                } else if (r2 === "failed") {
                    keep = true;
                }
            }
        } catch (err) {
            logger.error(
                `${user}: unexpected error (${
                    (err as Error).message.split("\n")[0]
                }) - keeping for retry, continuing.`
            );
            i++;
            continue;
        }

        if (!keep) clearRow(user);
        else logger.info(`${user}: not fully done - will retry next run.`);
        logger.info(`Done with ${user} (${estado}${keep ? ", partial" : ""}).`);
        i++;
    }

    logger.info("Mutuals process finished.");
    if (changed) await refreshDerivedLists();
}

// ---------------------------------------------------------------------------
//  Bulk follow (opposite of bulk unfollow)
// ---------------------------------------------------------------------------

// Mirrors UnfollowResult for the follow flow.
type FollowResult =
    | "followed"
    | "already-following"
    | "unavailable"
    | "action-blocked"
    | "failed";

async function followUser(
    userName: string,
    ig: InstagramPage,
    retries = 1
): Promise<FollowResult> {
    logger.info(`Following ${userName}...`);

    await ig.openProfile(userName);

    if (await ig.isActionBlocked()) return "action-blocked";

    try {
        await ig.waitForFollowButton();
    } catch (err) {
        if (await ig.isProfileUnavailable()) {
            logger.warn(`${userName}: profile not available - skipping.`);
            return "unavailable";
        }
        if (await ig.isActionBlocked()) return "action-blocked";
        throw err;
    }

    // Wait for a definitive button state (see unfollowUser for why) before
    // deciding, so a half-rendered button never causes a wrong skip.
    const state = await ig.waitForFollowState();
    if (state === "following") {
        logger.warn(`${userName}: you already follow them - skipping.`);
        return "already-following";
    }
    if (state === "unknown") {
        if (await ig.isActionBlocked()) return "action-blocked";
        logger.warn(
            `${userName}: follow-button state unreadable - keeping to retry later.`
        );
        return "failed";
    }

    await ig.clickFollow();

    // Like unfollow, there's no popup: confirm by the button flipping to
    // "Following"/"Siguiendo" - or, for a PRIVATE account, to "Requested"/
    // "Solicitado" (a pending request, which still counts as done). Both are
    // covered by TEXT.following.
    if (await ig.waitUntilFollowing()) {
        logger.info(`Followed ${userName}`);
        return "followed";
    }

    // Private accounts sometimes settle to "Solicitado" a beat after the poll
    // window; re-read the button once directly before giving up/retrying, so a
    // pending request isn't mislabelled as "not confirmed".
    if (await ig.isFollowing()) {
        logger.info(`Followed ${userName} (request sent - private account).`);
        return "followed";
    }

    if (await ig.isActionBlocked()) return "action-blocked";

    if (retries > 0) {
        logger.warn(`${userName}: follow not confirmed - retrying once...`);
        return followUser(userName, ig, retries - 1);
    }

    logger.error(`Could not confirm the follow of ${userName}.`);
    return "failed";
}

export async function followBack(
    page: Page,
    csvFile: string = TO_FOLLOW_CSV,
    listLabel = "to follow back"
) {
    const stopUserName = STOP_USERNAME;
    const ig = new InstagramPage(page);

    const csvPath = path.resolve("data", csvFile);
    if (!fs.existsSync(csvPath)) {
        logger.error(
            `You don't have a "${listLabel}" list yet. Build it first.`
        );
        return;
    }

    const lines = fs
        .readFileSync(csvPath, "utf-8")
        .split(/\r?\n/)
        .filter(Boolean);
    if (lines.length <= 1) {
        logger.error(`Your "${listLabel}" list is empty - nothing to do.`);
        return;
    }

    const usersToFollow = lines
        .slice(1)
        .map((line) => line.split(";"))
        .filter(
            (cols) =>
                cols.length >= 2 &&
                cols[0] !== undefined &&
                cols[1] !== undefined
        )
        .map(
            (cols) =>
                [
                    cols[0]?.trim().toLowerCase() ?? "false",
                    cols[1] ?? "error",
                ] as const
        )
        .filter(([marked, user]) => marked === "true" && user)
        .map(([, user]) => user);
    logger.info(`${usersToFollow.length} account(s) marked to follow.`);
    logger.info(
        `Pace ~${MAX_PER_HOUR}/h, cap ${MAX_PER_DAY}/day (effective follows only).`
    );

    const followedPath = path.resolve("data", FOLLOWED_FILE);
    if (!fs.existsSync(followedPath))
        fs.writeFileSync(followedPath, "", "utf-8");

    const removeFromCsv = (user: string) => {
        const cur = fs
            .readFileSync(csvPath, "utf-8")
            .split(/\r?\n/)
            .filter(Boolean);
        const [curHeader, ...curData] = cur;
        const updatedLines = curData.filter((row) => row.split(";")[1] !== user);
        fs.writeFileSync(
            csvPath,
            [curHeader, ...updatedLines].join("\n") + "\n",
            "utf-8"
        );
    };

    let blockSleeps = 0;
    let changed = false;
    let i = 0;
    while (i < usersToFollow.length) {
        let waitMs: number;
        while ((waitMs = msUntilCapResets()) > 0) {
            await longSleep(
                page,
                waitMs,
                `Daily cap of ${MAX_PER_DAY} effective actions reached; resuming at ${RESET_LABEL}.`
            );
        }

        const user = usersToFollow[i] as string;
        let result: FollowResult;
        try {
            result = await followUser(user, ig);
        } catch (err) {
            logger.error(
                `${user}: unexpected error (${
                    (err as Error).message.split("\n")[0]
                }) - keeping for retry, continuing.`
            );
            result = "failed";
        }

        if (result === "action-blocked") {
            blockSleeps++;
            if (blockSleeps > MAX_BLOCK_SLEEPS) {
                logger.error(
                    `Still action-blocked after ${MAX_BLOCK_SLEEPS} long waits - stopping. Check the account manually before retrying.`
                );
                break;
            }
            await longSleep(
                page,
                withJitter(BLOCK_BACKOFF_MS),
                `Instagram action-blocked us (back-off ${blockSleeps}/${MAX_BLOCK_SLEEPS}); will retry ${user}.`
            );
            continue;
        }
        blockSleeps = 0;

        if (result !== "failed") removeFromCsv(user);

        // Deleted account ("page not available"): purge it from every list.
        if (result === "unavailable") {
            purgeDeletedAccount(user);
            changed = true;
        }

        if (result === "followed") {
            recordAction(FOLLOW_HISTORY_FILE);
            fs.appendFileSync(followedPath, user + "\n", "utf-8");
            // Keep the ground truth current: I now follow them.
            setMembership(FOLLOWING_FILE, user, true);
            changed = true;
        } else if (result === "already-following") {
            // The profile shows I already follow (or requested) them, but they
            // were still in the to-follow list, so following.txt was stale. Fix
            // it, otherwise they'd reappear on the next rebuild. (Not an
            // effective action, so it isn't paced or counted.)
            setMembership(FOLLOWING_FILE, user, true);
            changed = true;
        }

        logger.info(`Done with ${user} (${result}).`);
        i++;

        if (user === stopUserName) {
            logger.info(`Stopping follow at ${stopUserName}`);
            break;
        }

        if (result === "followed") {
            const sleepMs = getRandomSleepMs();
            if (sleepMs > 0) {
                logger.info(
                    `Waiting ${(sleepMs / 60000).toFixed(2)} minutes...`
                );
                await page.waitForTimeout(sleepMs);
            }
        }
    }

    logger.info("Follow process finished for all users.");
    if (changed) await refreshDerivedLists();
}

// ===========================================================================
//  REVIEW MODE (Tinder-style)
// ===========================================================================

// Which rows of a review CSV to go through.
//   "marked"     -> only rows with marcado = true
//   "unmarked"   -> only rows with marcado = false (the ones you chose to keep/skip)
//   "all"        -> every row
//   "unreviewed" -> only rows with NO decision in the reviewed ledger yet, so a
//                   review can be stopped partway and resumed on just what's left
export type ReviewScope = "marked" | "unmarked" | "all" | "unreviewed";

// Usernames from the CSV matching the requested scope. For the "unmarked" scope
// (the accounts you chose to keep / skip) the list is ordered oldest-reviewed
// first, using the dates in `decisionFile`, so re-reviewing starts with the
// decisions you haven't looked at in the longest - an unknown date counts as the
// oldest. "marked" and "all" keep the CSV's own order.
function getUsersByScope(
    csvPath: string,
    scope: ReviewScope,
    decisionFile?: string,
    reviewedFile?: string,
    extraFilter?: (username: string) => boolean
): string[] {
    // For the "unreviewed" scope, the set of already-decided accounts comes from
    // the ledger (read once here, not per row).
    const reviewed =
        scope === "unreviewed" && reviewedFile
            ? readDecisions(reviewedFile)
            : null;

    const lines = fs
        .readFileSync(csvPath, "utf-8")
        .split(/\r?\n/)
        .filter(Boolean);
    const users = lines
        .slice(1)
        .map((l) => l.split(";"))
        .filter((c) => {
            if (!c[1]) return false;
            const flag = (c[0]?.trim().toLowerCase() ?? "") === "true";
            if (scope === "marked") return flag;
            if (scope === "unmarked") return !flag;
            if (scope === "unreviewed") return !(reviewed?.has(c[1]) ?? false);
            return true; // "all"
        })
        .map((c) => c[1] as string)
        .filter((u) => (extraFilter ? extraFilter(u) : true));

    if (scope === "unmarked" && decisionFile) {
        const dates = readDecisions(decisionFile); // username -> ISO date ("" unknown)
        // ISO-8601 strings sort chronologically as plain text, and "" sorts before
        // any real date, so empty (unknown) dates come first (oldest). Ties broken
        // by username for a stable, repeatable order.
        users.sort((a, b) => {
            const da = dates.get(a) ?? "";
            const db = dates.get(b) ?? "";
            if (da !== db) return da < db ? -1 : 1;
            return a.localeCompare(b);
        });
    }
    return users;
}

// Changes a user's "marcado" flag in the CSV (true = will be acted on).
// Updates the in-place CSV flag AND the decision file, so the choice survives a
// fresh regeneration of the CSV. mark=false (keep/skip) => in the decision file;
// mark=true (act on it) => removed from the decision file.
function updateMarcado(
    csvPath: string,
    username: string,
    mark: boolean,
    decisionFile: string,
    reviewedFile?: string,
    decisionHoldsAct = false
) {
    const lines = fs
        .readFileSync(csvPath, "utf-8")
        .split(/\r?\n/)
        .filter(Boolean);
    if (lines.length !== 0) {
        const header = lines[0];
        const data = lines.slice(1).map((line) => {
            const cols = line.split(";");
            if (cols[1] === username) cols[0] = mark ? "true" : "false";
            return cols.join(";");
        });
        fs.writeFileSync(csvPath, [header, ...data].join("\n") + "\n", "utf-8");
    }
    // The decision file stores whichever flag is NOT the default, so the choice
    // survives a rebuild. Legacy flows (decisionHoldsAct=false) store the keeps
    // (mark=false); the remove flow (decisionHoldsAct=true) stores the picks to
    // act on (mark=true). Stamps today's date as the last-reviewed time.
    setDecision(decisionFile, username, decisionHoldsAct ? mark : !mark);
    // Either way, you DID review this account, so record it in the ledger (this
    // is what the "only not-yet-reviewed" scope filters on).
    if (reviewedFile) stampReviewed(reviewedFile, username);
}

// Marks many accounts at once (used by the bulk "apply to all remaining"
// actions): one CSV rewrite, one decision-file write, one ledger write - far
// cheaper than calling updateMarcado in a loop.
function markMany(
    csvPath: string,
    usernames: string[],
    mark: boolean,
    decisionFile: string,
    reviewedFile?: string,
    decisionHoldsAct = false
) {
    if (usernames.length === 0) return;
    const target = new Set(usernames);
    const lines = fs
        .readFileSync(csvPath, "utf-8")
        .split(/\r?\n/)
        .filter(Boolean);
    if (lines.length !== 0) {
        const header = lines[0];
        const data = lines.slice(1).map((line) => {
            const cols = line.split(";");
            if (cols[1] && target.has(cols[1])) cols[0] = mark ? "true" : "false";
            return cols.join(";");
        });
        fs.writeFileSync(csvPath, [header, ...data].join("\n") + "\n", "utf-8");
    }
    // Present-in-decision-file follows the same rule as updateMarcado.
    const present = decisionHoldsAct ? mark : !mark;
    const decided = readDecisions(decisionFile);
    const now = new Date().toISOString();
    for (const u of usernames) {
        if (present) decided.set(u, now);
        else decided.delete(u);
    }
    writeDecisions(decisionFile, decided);
    if (reviewedFile) stampReviewedMany(reviewedFile, usernames);
}

// One choice offered in a review (a button in the floating bar). `key` is the
// id sent back over the bridge; a bulk "apply to all" uses "all:<key>".
interface ReviewAction {
    key: string; // bridge id, e.g. "yes"/"no" or "leave"/"unfollow"/"cut"
    label: string; // button text
    color: string; // button background
    log: string; // log verb when this choice is made
}

// What the consistency check learned about a profile that no longer belongs in
// the list being reviewed, so the ground-truth lists can be corrected.
interface RelTruth {
    followerOfMe?: boolean; // they follow me (true) / they don't (false)
    iFollowThem?: boolean; // I follow them (true) / I don't (false)
}
// Verdict of checking one profile against the list's invariant.
interface Verdict {
    ok: boolean; // true = still belongs, review it normally
    reason?: string; // why it no longer belongs (for the log)
    truth?: RelTruth; // the correction to apply to followers/following
}
type ReviewVerify = (ig: InstagramPage) => Promise<Verdict>;

// UI/behaviour differences between the review flows. Generalised to N actions:
// the unfollow/follow flows pass two (act / leave); mutuals passes three. How a
// choice is persisted is up to each flow via `apply`/`applyMany`, so reviewList
// stays agnostic to whether it writes a marcado flag or a 3-state column.
interface ReviewUI {
    csvFile: string; // CSV under data/
    reviewedFile: string; // ledger of every reviewed account (unreviewed scope)
    progressFile: string; // file remembering the last-decided username (resume)
    missingMsg: string; // shown when the CSV doesn't exist
    emptyMsg: string; // shown when nothing is marked
    heading: string; // log line + modal label
    decisionFile?: string; // keep/skip file (only used to order the "unmarked" scope)
    actions: ReviewAction[]; // the choices (2 for unfollow/follow, 3 for mutuals)
    apply: (username: string, key: string) => void; // persist ONE decision
    applyMany: (usernames: string[], key: string) => void; // persist a bulk decision
    extraFilter?: ((username: string) => boolean) | undefined; // extra subset filter (e.g. fans only)
    // Checked when each profile opens: if it no longer fits this list, the
    // account is auto-skipped and the correction is pushed to every list.
    verify?: ReviewVerify | undefined;
}

// Tinder-style review shared by the unfollow and follow flows. "yes" marks the
// user true (will be acted on later), "no" marks them false. `scope` selects
// which rows to go through (marked / unmarked / all).
async function reviewList(page: Page, ui: ReviewUI, scope: ReviewScope) {
    const csvPath = path.resolve("data", ui.csvFile);
    if (!fs.existsSync(csvPath)) {
        logger.error(ui.missingMsg);
        return;
    }

    const users = getUsersByScope(
        csvPath,
        scope,
        ui.decisionFile,
        ui.reviewedFile,
        ui.extraFilter
    );
    if (users.length === 0) {
        logger.info(ui.emptyMsg);
        return;
    }

    // Resume: if a previous pass over this same scope was interrupted, pick up
    // right after the last account you decided on, so you never re-review what
    // you already went through. The checkpoint is resolved against the FULL CSV
    // order (not the filtered list), so it still works even when your last
    // action before closing flipped that account out of the current filter.
    //
    // This positional resume assumes the review order matches the CSV order, so
    // it's skipped for the "unmarked" (keep/skip) scope, which is instead ordered
    // oldest-reviewed-first. There it isn't needed: a reviewed decision gets
    // today's date and sorts to the end, so a fresh run naturally continues with
    // the still-stale ones at the top.
    // Positional resume is for the "marked" (pending) scope only - the one you
    // run over and over until it's empty, where picking up where you left off is
    // what you want. The other scopes deliberately do NOT resume:
    //   - "unmarked"   is ordered stalest-first (re-review your keeps/skips);
    //   - "unreviewed" already filters out everything you've decided (the ledger
    //                  IS the resume) - it's the explicit "stop & resume" option;
    //   - "all"        means ALL of them, from the top, every time. Without this
    //                  it would silently resume from the checkpoint and look
    //                  identical to "unreviewed", which is confusing.
    const progressFile = scopedProgressFile(ui.progressFile, scope);
    let startIndex = 0;
    const last =
        scope === "unmarked" || scope === "unreviewed" || scope === "all"
            ? null
            : readProgress(progressFile);
    if (last) {
        const allUsers = fs
            .readFileSync(csvPath, "utf-8")
            .split(/\r?\n/)
            .filter(Boolean)
            .slice(1)
            .map((l) => l.split(";")[1] ?? "");
        const cpPos = allUsers.indexOf(last);
        if (cpPos >= 0) {
            const posOf = new Map(allUsers.map((u, i) => [u, i] as const));
            const firstPending = users.findIndex(
                (u) => (posOf.get(u) ?? -1) > cpPos
            );
            if (firstPending < 0) {
                logger.info(
                    `Nothing pending: you already went through this whole list (last: ${last}).`
                );
                clearProgress(progressFile);
                return;
            }
            startIndex = firstPending;
            if (startIndex > 0) {
                logger.info(
                    `Resuming after "${last}": ${
                        users.length - startIndex
                    } pending of ${users.length}.`
                );
            }
        }
    }

    logger.info(
        `${ui.heading}: reviewing ${users.length - startIndex} real profiles.`
    );
    // Spell out the keyboard controls up front (they also appear as buttons).
    // Arrows map to the first two choices; number keys 1..N to all of them.
    const keyHint = ui.actions
        .map((a, idx) => {
            const key = idx === 0 ? "←/1" : idx === 1 ? "→/2" : `${idx + 1}`;
            return `${key}=${a.label}`;
        })
        .join(", ");
    logger.info(
        `Keyboard: ${keyHint}, Backspace=Back, Esc=Quit. (The "All: ..." bulk buttons are click-only.)`
    );

    const barArgBase = {
        actions: ui.actions.map((a) => ({
            key: a.key,
            label: a.label,
            color: a.color,
        })),
    };

    await new InstagramPage(page).ensureSession();

    const context = page.context();
    const AHEAD = TIMING.reviewPreloadAhead; // profiles preloaded ahead (in background tabs)

    const pagesByIndex = new Map<number, Page>();
    let cursor = startIndex;
    let busy = false;
    let finished = false;
    let listsDirty = false; // a consistency check corrected a relationship
    const autoSkipped = new Set<number>(); // indices the consistency check skipped

    let resolveDone: () => void = () => {};
    const done = new Promise<void>((r) => (resolveDone = r));

    async function ensureLoaded(i: number) {
        if (i < 0 || i >= users.length || pagesByIndex.has(i)) return;
        const user = users[i] as string;
        const p = await context.newPage();
        pagesByIndex.set(i, p);
        await new InstagramPage(p).gotoProfile(user);
        await p
            .evaluate(injectBar, {
                ...barArgBase,
                username: user,
                index: i,
                total: users.length,
            })
            .catch(() => {});
    }

    async function preloadWindow() {
        for (let i = cursor; i <= cursor + AHEAD; i++) await ensureLoaded(i);
    }

    // Drop a username from the review's own CSV (so it's neither reviewed nor
    // acted on), used when a consistency check finds it no longer belongs.
    function dropFromCsv(username: string) {
        const cur = fs
            .readFileSync(csvPath, "utf-8")
            .split(/\r?\n/)
            .filter(Boolean);
        const [curHeader, ...curData] = cur;
        const kept = curData.filter((row) => row.split(";")[1] !== username);
        fs.writeFileSync(csvPath, [curHeader, ...kept].join("\n") + "\n", "utf-8");
    }

    // Apply a verdict's correction to the ground-truth lists + drop the row.
    function applyInconsistency(username: string, v: Verdict) {
        if (v.truth) {
            if (v.truth.followerOfMe !== undefined)
                setMembership(FOLLOWERS_FILE, username, v.truth.followerOfMe);
            if (v.truth.iFollowThem !== undefined)
                setMembership(FOLLOWING_FILE, username, v.truth.iFollowThem);
        }
        dropFromCsv(username);
        listsDirty = true;
        logger.info(
            `Skipped ${username}: ${v.reason ?? "no longer in this list"} - updating your lists.`
        );
    }

    // Checks the CURRENT profile against the list's invariant. Returns true to
    // review it, false if it was auto-skipped (correction applied). An unreadable
    // profile is treated as "still belongs" so a weak reading never drops a row.
    async function verifyCurrent(): Promise<boolean> {
        const p = pagesByIndex.get(cursor);
        if (!p) return true;
        const username = users[cursor] as string;
        // Deleted account ("page not available"): purge it from every list and
        // auto-skip. Checked for every review flow, even ones without a `verify`.
        try {
            if (await new InstagramPage(p).isProfileUnavailable()) {
                purgeDeletedAccount(username);
                dropFromCsv(username);
                listsDirty = true;
                logger.info(
                    `Skipped ${username}: account no longer exists - removed from your lists.`
                );
                return false;
            }
        } catch {
            /* couldn't read page state; fall through to the normal check */
        }
        if (!ui.verify) return true;
        try {
            const v = await ui.verify(new InstagramPage(p));
            if (v.ok) return true;
            applyInconsistency(username, v);
            return false;
        } catch {
            return true;
        }
    }

    // Brings the cursor to the next profile that still belongs, auto-skipping
    // (and correcting) any that don't. Finishes the review if the list ends.
    // Returns true when a consistent profile is shown and front, false if ended.
    async function settleCurrent(): Promise<boolean> {
        while (true) {
            if (cursor >= users.length) {
                clearProgress(progressFile);
                await finishReview();
                return false;
            }
            await preloadWindow();
            const cur = pagesByIndex.get(cursor);
            if (cur) await cur.bringToFront().catch(() => {});
            if (await verifyCurrent()) return true;
            // Inconsistent: remember it (so "back" steps over it), close its tab
            // (unless it's the main page) and advance.
            autoSkipped.add(cursor);
            const bad = pagesByIndex.get(cursor);
            pagesByIndex.delete(cursor);
            if (bad && bad !== page) bad.close().catch(() => {});
            cursor++;
        }
    }

    async function finishReview() {
        if (finished) return;
        finished = true;
        logger.info("Review finished.");
        resolveDone();
    }

    // Page -> Node bridge: each floating bar calls __igReview.
    await context.exposeFunction(
        "__igReview",
        async (action: string, username: string) => {
            if (finished || busy) return;
            busy = true;
            try {
                if (action === "quit") {
                    await finishReview();
                    return;
                }

                // Back: step to the previous profile to re-review a mistake. The
                // earlier decision stays until you choose again; re-deciding just
                // overwrites it. Doesn't re-run the auto-skip (it was already
                // shown), so a consistent profile isn't skipped forward again.
                if (action === "back") {
                    // Step back over any auto-skipped profiles to the previous
                    // one you actually saw.
                    let target = cursor - 1;
                    while (target >= startIndex && autoSkipped.has(target))
                        target--;
                    if (target < startIndex) {
                        logger.info(
                            "Already at the first profile - nothing to go back to."
                        );
                        return;
                    }
                    cursor = target;
                    await ensureLoaded(cursor);
                    const cur = pagesByIndex.get(cursor);
                    if (cur) await cur.bringToFront().catch(() => {});
                    logger.info(
                        `Back to ${users[cursor]} (${cursor + 1}/${users.length}) - re-review it.`
                    );
                    return;
                }

                // Bulk: "all:<key>" applies that choice to EVERY account still
                // ahead in this queue (cursor..end), then ends the review.
                if (action.startsWith("all:")) {
                    const key = action.slice(4);
                    const remaining = users.slice(cursor);
                    ui.applyMany(remaining, key);
                    const act = ui.actions.find((a) => a.key === key);
                    logger.info(
                        `${act ? act.log : key} (all remaining): ${
                            remaining.length
                        } account(s).`
                    );
                    clearProgress(progressFile);
                    await finishReview();
                    return;
                }

                const act = ui.actions.find((a) => a.key === action);
                if (!act) return; // unknown action: ignore rather than guess
                ui.apply(username, action);
                // Remember how far we got so a mid-review close can resume here.
                writeProgress(progressFile, username);
                logger.info(
                    `${act.log}: ${username} (${cursor + 1}/${users.length})`
                );

                const prev = pagesByIndex.get(cursor);
                pagesByIndex.delete(cursor);
                if (prev && prev !== page) prev.close().catch(() => {});

                cursor++;
                // Move to the next account that still belongs (auto-skipping and
                // correcting any whose relationship changed).
                await settleCurrent();
            } finally {
                busy = false;
            }
        }
    );

    // The first profile uses the main tab; the next ones are preloaded. When
    // resuming, "first" is the first pending profile (startIndex), not users[0].
    pagesByIndex.set(startIndex, page);
    await new InstagramPage(page).gotoProfile(users[startIndex] as string);
    await page
        .evaluate(injectBar, {
            ...barArgBase,
            username: users[startIndex] as string,
            index: startIndex,
            total: users.length,
        })
        .catch(() => {});
    // Show the first profile that still belongs (auto-skipping stale ones).
    await settleCurrent();

    await done;

    // Close any preload tabs still open.
    for (const [, p] of pagesByIndex) {
        if (p !== page) await p.close().catch(() => {});
    }

    // If the consistency check corrected any relationships, rebuild EVERY list
    // from the now-updated followers/following so all of them stay in sync.
    // prune=false: this is a targeted fix-up, not a full fresh scan, so we must
    // not drop keep/skip decisions here.
    if (listsDirty) await refreshDerivedLists();
}

// Review the unfollowers (people you follow who don't follow you back): decide
// who to actually unfollow (true) vs keep/whitelist (false).
export async function reviewUnfollowers(
    page: Page,
    scope: ReviewScope = "marked"
) {
    const csvPath = path.resolve("data", UNFOLLOWERS_CSV);
    await reviewList(
        page,
        {
            csvFile: UNFOLLOWERS_CSV,
            decisionFile: KEEP_FILE,
            reviewedFile: REVIEWED_UNFOLLOW_FILE,
            progressFile: PROGRESS_UNFOLLOW_FILE,
            missingMsg:
                'You don\'t have a "to unfollow" list yet. Build it from "Update my lists" first.',
            emptyMsg: "No accounts to review for this choice.",
            heading: "Unfollow / Keep",
            actions: [
                { key: "yes", label: "Unfollow", color: "#e0245e", log: "Unfollow" },
                { key: "no", label: "Keep", color: "#17bf63", log: "Keep (whitelist)" },
            ],
            apply: (u, key) =>
                updateMarcado(csvPath, u, key === "yes", KEEP_FILE, REVIEWED_UNFOLLOW_FILE),
            applyMany: (us, key) =>
                markMany(csvPath, us, key === "yes", KEEP_FILE, REVIEWED_UNFOLLOW_FILE),
            // Valid here = I follow them AND they don't follow me back.
            verify: async (ig) => {
                const r = await ig.relationshipSnapshot(TIMING.reviewVerifyTimeoutMs);
                if (r.iFollow === "no")
                    return { ok: false, reason: "you no longer follow them", truth: { iFollowThem: false } };
                if (r.theyFollowMe === "yes")
                    return { ok: false, reason: "they follow you back now", truth: { followerOfMe: true } };
                return { ok: true };
            },
        },
        scope
    );
}

// Review the "to follow" list (people who follow you that you don't follow
// back): decide who to actually follow (true) vs skip (false).
// Which fans (followers you don't follow back) the follow-back review shows:
//   "all"       -> every fan
//   "nonghosts" -> fans who liked >=1 of your posts (worth following back)
//   "ghosts"    -> fans who never liked a post
export type FollowGhostMode = "all" | "nonghosts" | "ghosts";

export async function reviewToFollow(
    page: Page,
    scope: ReviewScope = "marked",
    ghostMode: FollowGhostMode = "all"
) {
    const csvPath = path.resolve("data", TO_FOLLOW_CSV);

    // The ghost filters need the likes scan. Without it "liked / never liked"
    // can't be known, and an empty likers set would mislabel everyone - so
    // refuse rather than show a bogus split.
    const likers = readUserSet(LIKERS_FILE);
    if (ghostMode !== "all" && likers.size === 0) {
        logger.error(
            'I haven\'t scanned who liked your posts yet, so I can\'t tell non-ghosts from ghosts. ' +
                'Run "Update my lists" (full refresh) or the "Update who liked my posts" step first.'
        );
        return;
    }
    const extraFilter =
        ghostMode === "nonghosts"
            ? (u: string) => likers.has(u)
            : ghostMode === "ghosts"
            ? (u: string) => !likers.has(u)
            : undefined; // "all"
    const groupLabel =
        ghostMode === "nonghosts"
            ? " - non-ghosts (liked a post)"
            : ghostMode === "ghosts"
            ? " - ghosts (never liked a post)"
            : "";

    await reviewList(
        page,
        {
            csvFile: TO_FOLLOW_CSV,
            decisionFile: SKIP_FILE,
            reviewedFile: REVIEWED_FOLLOW_FILE,
            progressFile: PROGRESS_FOLLOW_FILE,
            missingMsg:
                'You don\'t have a "to follow back" list yet. Build it from "Update my lists" first.',
            emptyMsg: "No accounts to review for this choice.",
            heading: `Follow / Skip${groupLabel}`,
            extraFilter,
            actions: [
                { key: "yes", label: "Follow", color: "#17bf63", log: "Follow" },
                { key: "no", label: "Skip", color: "#8899a6", log: "Skip" },
            ],
            apply: (u, key) =>
                updateMarcado(csvPath, u, key === "yes", SKIP_FILE, REVIEWED_FOLLOW_FILE),
            applyMany: (us, key) =>
                markMany(csvPath, us, key === "yes", SKIP_FILE, REVIEWED_FOLLOW_FILE),
            // Valid here = they follow me AND I don't follow them yet.
            verify: async (ig) => {
                const r = await ig.relationshipSnapshot(TIMING.reviewVerifyTimeoutMs);
                if (r.iFollow === "yes")
                    return { ok: false, reason: "you already follow them", truth: { iFollowThem: true } };
                if (r.theyFollowMe === "no")
                    return { ok: false, reason: "they no longer follow you", truth: { followerOfMe: false } };
                return { ok: true };
            },
        },
        scope
    );
}

// Review the follow-back candidates discovered by the circle scan: accounts that
// already follow you, you don't follow back, and that several of your mutuals
// follow - ranked most-embedded first. "Follow" marks the pick, "Skip" leaves
// them; opt-in, so the run only follows the ones you pick. Rebuilds the list
// first from the latest scan + lists, then walks it.
export async function reviewCircleFollow(
    page: Page,
    scope: ReviewScope = "all"
) {
    if (readTally(CIRCLE_COUNTS_FILE).size === 0) {
        logger.error(
            'No circle data yet. Run the Advanced step "Scan my circle" first.'
        );
        return;
    }
    // Rebuild from current scan + lists so new follow-backs drop off and fresh
    // candidates appear; picks you already made survive via the picks file.
    await getCircleFollowCandidates(true);

    const csvPath = path.resolve("data", CIRCLE_FOLLOW_CSV);
    await reviewList(
        page,
        {
            csvFile: CIRCLE_FOLLOW_CSV,
            decisionFile: CIRCLE_FOLLOW_PICKS_FILE,
            reviewedFile: REVIEWED_CIRCLE_FOLLOW_FILE,
            progressFile: PROGRESS_CIRCLE_FOLLOW_FILE,
            missingMsg:
                'No circle follow-back candidates yet. Run "Scan my circle" first.',
            emptyMsg: "No circle follow-back candidates to review.",
            heading: "Follow / Skip - circle follow-back (ranked)",
            actions: [
                { key: "yes", label: "Follow", color: "#17bf63", log: "Follow" },
                { key: "no", label: "Skip", color: "#8899a6", log: "Skip" },
            ],
            // decisionHoldsAct = true: the picks file stores the ones to follow.
            apply: (u, key) =>
                updateMarcado(csvPath, u, key === "yes", CIRCLE_FOLLOW_PICKS_FILE, REVIEWED_CIRCLE_FOLLOW_FILE, true),
            applyMany: (us, key) =>
                markMany(csvPath, us, key === "yes", CIRCLE_FOLLOW_PICKS_FILE, REVIEWED_CIRCLE_FOLLOW_FILE, true),
            // Valid here = they follow me AND I don't follow them yet.
            verify: async (ig) => {
                const r = await ig.relationshipSnapshot(TIMING.reviewVerifyTimeoutMs);
                if (r.iFollow === "yes")
                    return { ok: false, reason: "you already follow them", truth: { iFollowThem: true } };
                if (r.theyFollowMe === "no")
                    return { ok: false, reason: "they no longer follow you", truth: { followerOfMe: false } };
                return { ok: true };
            },
        },
        scope
    );
}

// Run the circle follow-back: follow everyone you marked "Follow" in the circle
// review. Same paced/capped/back-off machinery as the normal follow-back run.
export async function runCircleFollow(page: Page) {
    return followBack(page, CIRCLE_FOLLOW_CSV, "follow back from my circle");
}

// Review the DISCOVERY candidates from the circle scan: accounts that several of
// your mutuals follow, that you don't follow and that don't follow you yet -
// ranked most-connected first. "Follow" marks the pick, "Skip" leaves them.
// Opt-in, so the run only follows the ones you pick.
export async function reviewCircleDiscover(
    page: Page,
    scope: ReviewScope = "all"
) {
    if (readTally(CIRCLE_COUNTS_FILE).size === 0) {
        logger.error(
            'No circle data yet. Run the Advanced step "Scan my circle" first.'
        );
        return;
    }
    await getCircleDiscoverCandidates(true);

    const csvPath = path.resolve("data", CIRCLE_DISCOVER_CSV);
    await reviewList(
        page,
        {
            csvFile: CIRCLE_DISCOVER_CSV,
            decisionFile: CIRCLE_DISCOVER_PICKS_FILE,
            reviewedFile: REVIEWED_CIRCLE_DISCOVER_FILE,
            progressFile: PROGRESS_CIRCLE_DISCOVER_FILE,
            missingMsg:
                'No circle discovery candidates yet. Run "Scan my circle" first.',
            emptyMsg: "No circle discovery candidates to review.",
            heading: "Follow / Skip - circle discovery (ranked)",
            actions: [
                { key: "yes", label: "Follow", color: "#17bf63", log: "Follow" },
                { key: "no", label: "Skip", color: "#8899a6", log: "Skip" },
            ],
            // decisionHoldsAct = true: the picks file stores the ones to follow.
            apply: (u, key) =>
                updateMarcado(csvPath, u, key === "yes", CIRCLE_DISCOVER_PICKS_FILE, REVIEWED_CIRCLE_DISCOVER_FILE, true),
            applyMany: (us, key) =>
                markMany(csvPath, us, key === "yes", CIRCLE_DISCOVER_PICKS_FILE, REVIEWED_CIRCLE_DISCOVER_FILE, true),
            // Valid here = I don't already follow them. They need NOT follow me
            // (that's the whole point of discovery); only skip if I follow them.
            verify: async (ig) => {
                const r = await ig.relationshipSnapshot(TIMING.reviewVerifyTimeoutMs);
                if (r.iFollow === "yes")
                    return { ok: false, reason: "you already follow them", truth: { iFollowThem: true } };
                return { ok: true };
            },
        },
        scope
    );
}

// Run the circle discovery follow: follow everyone you marked "Follow" in the
// discovery review. Same paced/capped/back-off machinery as the follow-back run.
export async function runCircleDiscover(page: Page) {
    return followBack(page, CIRCLE_DISCOVER_CSV, "discover from my circle");
}

// Which followers the remove review walks through:
//   "all"    -> every follower
//   "fans"   -> followers you don't follow back (followers - following)
//   "skip"   -> the accounts you marked "skip" in the follow-back review
//   "ghosts"    -> followers who never liked a post (followers - likers.txt)
//   "ghostfans" -> ghosts you also don't follow back (ghost AND fan): the fans
//                  who never engage, the usual pick for "remove as follower"
export type RemoveGroup = "all" | "fans" | "skip" | "ghosts" | "ghostfans";

// Review your followers and pick who to remove (make them stop following you).
// Here "Remove" marks the pick (marcado true) and "Keep" leaves them; the
// default is Keep, so nothing is removed unless you pick it. `group` narrows the
// candidates; `scope` is the usual decision filter (pending / kept / unreviewed
// / all).
export async function reviewRemoveFollowers(
    page: Page,
    group: RemoveGroup = "all",
    scope: ReviewScope = "unreviewed"
) {
    const csvPath = path.resolve("data", REMOVE_CSV);
    const following = readUserSet(FOLLOWING_FILE);
    const skip = new Set(readDecisions(SKIP_FILE).keys());

    // The "ghosts" group needs the likers scan. Without it, "never liked a post"
    // can't be known, and an empty likers set would wrongly flag EVERY follower as
    // a ghost - so refuse rather than show a bogus list.
    const likers = readUserSet(LIKERS_FILE);
    if ((group === "ghosts" || group === "ghostfans") && likers.size === 0) {
        logger.error(
            'I haven\'t scanned who liked your posts yet, so I can\'t tell which followers are "ghosts". ' +
                'Run "Update my lists" (full refresh) or the "Update who liked my posts" step first.'
        );
        return;
    }

    const extraFilter =
        group === "fans"
            ? (u: string) => !following.has(u)
            : group === "skip"
            ? (u: string) => skip.has(u)
            : group === "ghosts"
            ? (u: string) => !likers.has(u)
            : group === "ghostfans"
            ? (u: string) => !likers.has(u) && !following.has(u)
            : undefined; // "all"
    const groupLabel =
        group === "fans"
            ? "fans (followers you don't follow back)"
            : group === "skip"
            ? "your skip list"
            : group === "ghosts"
            ? "ghosts (followers who never liked a post)"
            : group === "ghostfans"
            ? "ghost fans (never liked a post, you don't follow back)"
            : "all followers";

    await reviewList(
        page,
        {
            csvFile: REMOVE_CSV,
            reviewedFile: REVIEWED_REMOVE_FILE,
            progressFile: PROGRESS_REMOVE_FILE,
            missingMsg:
                'You don\'t have a followers list yet. Build it from "Update my lists" first.',
            emptyMsg: `No accounts to review (${groupLabel}).`,
            heading: `Remove follower / Keep - ${groupLabel}`,
            actions: [
                { key: "yes", label: "Remove", color: "#e0245e", log: "Remove follower" },
                { key: "no", label: "Keep", color: "#17bf63", log: "Keep follower" },
            ],
            // decisionHoldsAct = true: the picks file stores the ones to remove.
            apply: (u, key) =>
                updateMarcado(csvPath, u, key === "yes", REMOVE_PICKS_FILE, REVIEWED_REMOVE_FILE, true),
            applyMany: (us, key) =>
                markMany(csvPath, us, key === "yes", REMOVE_PICKS_FILE, REVIEWED_REMOVE_FILE, true),
            extraFilter,
            // Valid here = they still follow me (there's something to remove).
            // The "fans" and "ghost fans" groups carry a second invariant: both
            // require a follower I do NOT follow back, so if I've started
            // following them since the list was built they no longer belong (they
            // became a mutual) - skip and record that I follow them so the lists
            // get corrected. The plain "ghosts" group intentionally includes
            // ghost mutuals, so it does NOT apply this check.
            verify: async (ig) => {
                const r = await ig.relationshipSnapshot(TIMING.reviewVerifyTimeoutMs);
                if (r.theyFollowMe === "no")
                    return { ok: false, reason: "they no longer follow you", truth: { followerOfMe: false } };
                if ((group === "fans" || group === "ghostfans") && r.iFollow === "yes")
                    return { ok: false, reason: "you now follow them (no longer a fan)", truth: { iFollowThem: true } };
                return { ok: true };
            },
        },
        scope
    );
}

// Review your mutuals (accounts you both follow) with three choices per account:
//   Leave     -> keep the mutual follow as it is
//   Unfollow  -> you stop following them (they still follow you)
//   Cut both  -> unfollow AND remove them as a follower (end both directions)
// The run (runMutuals) performs the chosen actions later. Default is Leave, so
// nothing happens to a mutual you don't pick. Scope "unreviewed" (default) lets
// you stop and resume; "all" re-shows everyone.
export async function reviewMutuals(
    page: Page,
    scope: ReviewScope = "unreviewed",
    ghostsOnly = false
) {
    const csvPath = path.resolve("data", MUTUALS_CSV);

    // Optional ghost filter: only mutuals who never liked a post. Needs the
    // likers scan; an empty likers set would flag every mutual as a ghost, so
    // refuse rather than mislead.
    const likers = readUserSet(LIKERS_FILE);
    if (ghostsOnly && likers.size === 0) {
        logger.error(
            'I haven\'t scanned who liked your posts yet, so I can\'t tell which mutuals are "ghosts". ' +
                'Run "Update my lists" (full refresh) or the "Update who liked my posts" step first.'
        );
        return;
    }
    const extraFilter = ghostsOnly
        ? (u: string) => !likers.has(u)
        : undefined;

    await reviewList(
        page,
        {
            csvFile: MUTUALS_CSV,
            reviewedFile: REVIEWED_MUTUALS_FILE,
            progressFile: PROGRESS_MUTUALS_FILE,
            missingMsg:
                'You don\'t have a mutuals list yet. Build it from "Update my lists" first.',
            emptyMsg: ghostsOnly
                ? "No ghost mutuals to review for this choice."
                : "No mutuals to review for this choice.",
            heading: ghostsOnly ? "Mutuals (ghosts only)" : "Mutuals",
            extraFilter,
            // The action key IS the estado written to the CSV.
            actions: [
                { key: "none", label: "Leave", color: "#8899a6", log: "Leave (mutual)" },
                { key: "unfollow", label: "Unfollow", color: "#e0245e", log: "Unfollow (mutual)" },
                { key: "cut", label: "Cut both", color: "#b00020", log: "Cut both ways (mutual)" },
            ],
            apply: (u, key) => setMutualEstado(csvPath, u, key),
            applyMany: (us, key) => setMutualEstadoMany(csvPath, us, key),
            // Valid here = we still follow each other.
            verify: async (ig) => {
                const r = await ig.relationshipSnapshot(TIMING.reviewVerifyTimeoutMs);
                if (r.iFollow === "no")
                    return { ok: false, reason: "you no longer follow them", truth: { iFollowThem: false } };
                if (r.theyFollowMe === "no")
                    return { ok: false, reason: "they no longer follow you", truth: { followerOfMe: false } };
                return { ok: true };
            },
        },
        scope
    );
}

// Code that runs INSIDE each tab: adds a floating bar on top of the real
// profile with one button per choice, a matching "All: <choice>" bulk button
// per choice, and Quit. It does not cover the content: you can scroll the grid
// and open photos, reels and stories normally - only the bar captures clicks.
// Per-account buttons send their action key; a bulk button first swaps the bar
// to an inline Confirm/Cancel (so "apply to all" is never a single mis-click)
// and, on Confirm, sends "all:<key>".
function injectBar(arg: {
    username: string;
    index: number;
    total: number;
    actions: { key: string; label: string; color: string }[];
}) {
    const w = window as any;
    const username = arg.username;
    if (document.getElementById("__ig_review_bar")) return;
    const remaining = arg.total - arg.index; // this one + the ones still ahead

    const bar = document.createElement("div");
    bar.id = "__ig_review_bar";
    bar.setAttribute(
        "style",
        [
            "position:fixed",
            "left:0",
            "right:0",
            "bottom:0",
            "z-index:2147483647",
            "display:flex",
            "justify-content:center",
            "pointer-events:none",
            "padding:14px",
            "font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif",
        ].join(";")
    );
    const panel = document.createElement("div");
    panel.setAttribute(
        "style",
        "pointer-events:auto;display:flex;align-items:center;gap:8px;background:rgba(10,10,15,.92);border:1px solid #2a2a35;border-radius:16px;padding:10px 14px;box-shadow:0 10px 40px rgba(0,0,0,.55)"
    );
    bar.appendChild(panel);
    document.body.appendChild(bar);

    const call = (action: string) => {
        try {
            w.__igReview(action, username);
        } catch (e) {}
    };

    const solidBtn = (label: string, bg: string): HTMLButtonElement => {
        const b = document.createElement("button");
        b.textContent = label;
        b.setAttribute(
            "style",
            "border:none;border-radius:12px;background:" +
                bg +
                ";color:#fff;font-size:14px;font-weight:700;padding:10px 14px;cursor:pointer;white-space:nowrap"
        );
        return b;
    };
    const plainBtn = (label: string): HTMLButtonElement => {
        const b = document.createElement("button");
        b.textContent = label;
        b.setAttribute(
            "style",
            "border:1px solid #333;border-radius:12px;background:#1b1b22;color:#aaa;font-size:13px;padding:10px 12px;cursor:pointer;white-space:nowrap"
        );
        return b;
    };

    function renderMain() {
        panel.innerHTML = "";
        // Fixed-width counter and NO username: the profile already shows whose
        // account it is, and a constant width keeps the centered bar's buttons
        // in the exact same spot every time, so fast clicks never miss.
        const counter = document.createElement("span");
        counter.setAttribute(
            "style",
            "color:#aaa;font-size:13px;width:70px;text-align:center;display:inline-block"
        );
        counter.textContent = arg.index + 1 + " / " + arg.total;
        panel.appendChild(counter);

        arg.actions.forEach((a, idx) => {
            // Prefix each choice with the key that triggers it: arrows for the
            // first two, the number key for any beyond (e.g. mutuals' 3rd).
            const key = idx === 0 ? "←" : idx === 1 ? "→" : String(idx + 1);
            const b = solidBtn(key + "  " + a.label, a.color);
            b.addEventListener("click", () => call(a.key));
            panel.appendChild(b);
        });

        const divider = document.createElement("span");
        divider.setAttribute(
            "style",
            "width:1px;align-self:stretch;background:#2a2a35;margin:0 2px"
        );
        panel.appendChild(divider);

        for (const a of arg.actions) {
            const b = document.createElement("button");
            b.textContent = "All: " + a.label;
            b.setAttribute(
                "style",
                "border:1px solid " +
                    a.color +
                    ";border-radius:12px;background:transparent;color:" +
                    a.color +
                    ";font-size:12px;font-weight:700;padding:9px 11px;cursor:pointer;white-space:nowrap"
            );
            b.addEventListener("click", () => renderConfirm(a));
            panel.appendChild(b);
        }

        // Go back to the previous profile to re-review a mistake.
        const back = plainBtn("◀ Back");
        back.addEventListener("click", () => call("back"));
        panel.appendChild(back);

        const quit = plainBtn("Quit");
        quit.addEventListener("click", () => call("quit"));
        panel.appendChild(quit);
    }

    function renderConfirm(a: { key: string; label: string; color: string }) {
        panel.innerHTML = "";
        const msg = document.createElement("span");
        msg.setAttribute(
            "style",
            "color:#fff;font-size:13px;white-space:nowrap"
        );
        msg.textContent =
            'Apply "' + a.label + '" to all ' + remaining + " remaining?";
        panel.appendChild(msg);

        const ok = solidBtn("Confirm", a.color);
        ok.addEventListener("click", () => call("all:" + a.key));
        panel.appendChild(ok);

        const cancel = plainBtn("Cancel");
        cancel.addEventListener("click", renderMain);
        panel.appendChild(cancel);
    }

    renderMain();

    if (!w.__igKeyBound) {
        w.__igKeyBound = true;
        window.addEventListener(
            "keydown",
            (e: any) => {
                if (!document.getElementById("__ig_review_bar")) return;
                if (e.key === "Escape") {
                    e.preventDefault();
                    call("quit");
                    return;
                }
                if (e.key === "Backspace") {
                    e.preventDefault();
                    call("back");
                    return;
                }
                // Number keys 1..N pick the Nth choice; arrows map to the first
                // two (back-compat with the old left/right). Bulk stays click-
                // only, since it needs the Confirm step.
                let idx = -1;
                if (e.key === "ArrowLeft") idx = 0;
                else if (e.key === "ArrowRight") idx = 1;
                else if (/^[1-9]$/.test(e.key)) idx = parseInt(e.key, 10) - 1;
                const a = arg.actions[idx];
                if (a) {
                    e.preventDefault();
                    call(a.key);
                }
            },
            true
        );
    }
}
