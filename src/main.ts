import "dotenv/config";
import readline from "readline";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { execSync } from "child_process";
import { chromium, type Page } from "playwright";
import { RateLimitError } from "./pages/instagramPage.ts";
import {
    getFollowers,
    getFollowing,
    getLikers,
    scanCircle,
    reviewCircleFollow,
    runCircleFollow,
    reviewCircleDiscover,
    runCircleDiscover,
    getUnfollowers,
    scrapeUntilStable,
    unfollow,
    reviewUnfollowers,
    getToFollow,
    reviewToFollow,
    followBack,
    getRemoveFollowerCandidates,
    reviewRemoveFollowers,
    runRemoveFollowers,
    getMutuals,
    reviewMutuals,
    runMutuals,
    recoverBackups,
    summaryLines,
    type ReviewScope,
    type RemoveGroup,
    type FollowGhostMode,
} from "./utils.ts";

const userName = process.env.IG_USERNAME;
if (!userName) throw new Error("IG_USERNAME is not defined in .env");

const projectRoot = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    ".."
);

// If you pasted a fresh Cookie-Editor export into browser-cookies.json, convert
// it to cookies.json automatically before launching, so you only edit one file.
function refreshCookies(): void {
    const exportPath = path.join(projectRoot, "browser-cookies.json");
    if (!fs.existsSync(exportPath)) return;
    try {
        execSync("node convert-cookies.mjs", {
            cwd: projectRoot,
            stdio: "inherit",
        });
    } catch {
        console.warn(
            "Could not refresh your saved session; using the existing one if present."
        );
    }
}

const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
});

function ask(prompt: string): Promise<string> {
    return new Promise((resolve) => {
        rl.question(prompt, (answer) => resolve(answer.trim()));
    });
}

// ===========================================================================
//  Menu (tree-shaped)
//
//  Instead of throwing 9 flat options at you, the menu is grouped into the
//  three real jobs - update your lists, unfollow people who don't follow back,
//  follow people back - and you drill down one clear step at a time. Every
//  sub-menu has a "back" choice, and a wrong key just re-asks instead of
//  quitting the program.
// ===========================================================================

// The concrete thing the user ended up choosing. The menu's only job is to
// return one of these (or "exit"); running it happens afterwards.
type Action =
    | { kind: "fullRefresh" }
    | { kind: "getFollowers" }
    | { kind: "getFollowing" }
    | { kind: "getLikers" }
    | { kind: "scanCircle" }
    | { kind: "rebuildUnfollowers" }
    | { kind: "rebuildToFollow" }
    | { kind: "rebuildRemove" }
    | { kind: "rebuildMutuals" }
    | { kind: "reviewUnfollow"; scope: ReviewScope }
    | { kind: "runUnfollow" }
    | { kind: "reviewFollow"; scope: ReviewScope; ghostMode: FollowGhostMode }
    | { kind: "runFollow" }
    | { kind: "reviewCircleFollow"; scope: ReviewScope }
    | { kind: "runCircleFollow" }
    | { kind: "reviewCircleDiscover"; scope: ReviewScope }
    | { kind: "runCircleDiscover" }
    | { kind: "reviewRemove"; group: RemoveGroup; scope: ReviewScope }
    | { kind: "runRemove" }
    | { kind: "reviewMutuals"; scope: ReviewScope; ghostsOnly: boolean }
    | { kind: "runMutuals" }
    | { kind: "summary" }
    | { kind: "exit" };

function title(text: string): void {
    const bar = "-".repeat(Math.max(text.length, 40));
    console.log(`\n${bar}\n${text}\n${bar}`);
}

// Prints a prompt and keeps asking until the answer is one of `valid` (case-
// insensitive). Returns the lowercased key, so callers never see bad input.
async function choose(prompt: string, valid: string[]): Promise<string> {
    const set = new Set(valid.map((v) => v.toLowerCase()));
    while (true) {
        const answer = (await ask(`\n${prompt} `)).toLowerCase();
        if (set.has(answer)) return answer;
        console.log(`Please type one of: ${valid.join(", ")}`);
    }
}

// Top level: grouped by WHO, so the growing set of jobs stays easy to scan.
// Returns a concrete Action to run, or exit.
async function mainMenu(): Promise<Action> {
    while (true) {
        title("Instagram tool - what do you want to do?");
        console.log(`
  1) Update my lists
     Scan Instagram and rebuild every list below. Do this first, and
     whenever you want fresh data.

  2) People I follow
     Unfollow the ones who don't follow me back.

  3) People who follow me
     Follow them back, or remove them so they stop following me.

  4) Mutuals (we follow each other)
     Unfollow them, or cut the tie both ways.

  5) My circle (accounts my mutuals follow)
     Follow back the ones who follow me, or discover new ones to follow.
     (Run "Scan my circle" under option 1 first.)

  6) Summary
     How many accounts are in each list right now (no browser).

  0) Exit`);
        const c = await choose("Choose (0-6):", ["0", "1", "2", "3", "4", "5", "6"]);
        if (c === "0") return { kind: "exit" };
        if (c === "6") return { kind: "summary" };
        const action =
            c === "1"
                ? await updateMenu()
                : c === "2"
                ? await unfollowMenu()
                : c === "3"
                ? await followersMenu()
                : c === "4"
                ? await mutualsMenu()
                : await myCircleMenu();
        if (action) return action; // null = the sub-menu was left with "back"
    }
}

// Job 1: updating the lists.
async function updateMenu(): Promise<Action | null> {
    while (true) {
        title("Update my lists");
        console.log(`
  1) Full refresh  (recommended)
     Updates everything: who follows you, who you follow, and all the lists
     (to-unfollow, to-follow-back, followers-to-remove and mutuals). If it
     gets interrupted, your lists are left exactly as they were.

  2) Advanced - run one step at a time
     The individual pieces, if you know you only need one.

  b) Back`);
        const c = await choose("Choose (1-2, b):", ["1", "2", "b"]);
        if (c === "b") return null;
        if (c === "1") return { kind: "fullRefresh" };
        const action = await updateAdvancedMenu();
        if (action) return action;
    }
}

// Job 1 -> advanced: the granular scrape/rebuild steps.
async function updateAdvancedMenu(): Promise<Action | null> {
    while (true) {
        title("Update my lists - advanced");
        console.log(`
  1) Update who follows me
  2) Update who I follow
  3) Rebuild my "to unfollow" list from the data I already have
  4) Rebuild my "to follow back" list from the data I already have
  5) Rebuild my followers list (for "remove as follower")
  6) Rebuild my mutuals list
  7) Update who liked my posts  (for ghost detection - slow)
  8) Scan my circle            (who my mutuals also follow - slow)

  b) Back`);
        const c = await choose("Choose (1-8, b):", [
            "1",
            "2",
            "3",
            "4",
            "5",
            "6",
            "7",
            "8",
            "b",
        ]);
        if (c === "b") return null;
        if (c === "1") return { kind: "getFollowers" };
        if (c === "2") return { kind: "getFollowing" };
        if (c === "3") return { kind: "rebuildUnfollowers" };
        if (c === "4") return { kind: "rebuildToFollow" };
        if (c === "5") return { kind: "rebuildRemove" };
        if (c === "6") return { kind: "rebuildMutuals" };
        if (c === "7") return { kind: "getLikers" };
        return { kind: "scanCircle" };
    }
}

// Job 2: unfollow people who don't follow you back.
async function unfollowMenu(): Promise<Action | null> {
    while (true) {
        title("Unfollow people who don't follow me back");
        console.log(`
  1) Review them one by one
     Open each profile and decide: unfollow it, or keep following it.
     Nothing is unfollowed here - you're just choosing.

  2) Run the unfollow now
     Actually unfollows everyone currently marked "unfollow" (paced to
     stay under Instagram's limits).

  b) Back`);
        const c = await choose("Choose (1-2, b):", ["1", "2", "b"]);
        if (c === "b") return null;
        if (c === "2") return { kind: "runUnfollow" };
        const scope = await scopeMenu("unfollow");
        if (scope) return { kind: "reviewUnfollow", scope };
    }
}

// Job 3: people who follow me - two things I can do with them.
async function followersMenu(): Promise<Action | null> {
    while (true) {
        title("People who follow me");
        console.log(`
  1) Follow them back
     Review who follows me that I don't follow, and follow the ones I pick.

  2) Remove them as my follower
     Make an account stop following me (Instagram's native "Remove
     follower" - it does NOT block them and does NOT change who I follow).

  b) Back`);
        const c = await choose("Choose (1-2, b):", ["1", "2", "b"]);
        if (c === "b") return null;
        const action = c === "1" ? await followMenu() : await removeMenu();
        if (action) return action;
    }
}

// Job 5: my circle - accounts several of my mutuals follow. Two flows, both
// opt-in review + run, kept separate from the general follow-back list.
async function myCircleMenu(): Promise<Action | null> {
    while (true) {
        title("My circle");
        console.log(`
  1) Follow back from my circle
     Accounts in my circle that already follow me but I don't follow back,
     ranked most-connected first. Review and follow the ones I pick.

  2) Discover new accounts
     Accounts in my circle that I don't follow AND that don't follow me
     yet, ranked most-connected first. Review and follow the ones I pick.

  b) Back
     (Both need "Scan my circle" first, under option 1 -> Advanced.)`);
        const c = await choose("Choose (1-2, b):", ["1", "2", "b"]);
        if (c === "b") return null;
        const action =
            c === "1" ? await circleFollowMenu() : await circleDiscoverMenu();
        if (action) return action;
    }
}

// Job 5 -> 1: follow back the circle candidates that already follow you. Its own
// review + run so the picks are isolated from the general follow-back list.
async function circleFollowMenu(): Promise<Action | null> {
    while (true) {
        title("Follow back from my circle");
        console.log(`
  1) Review them one by one
     Walk the candidates (ranked by how many of my mutuals follow them)
     and pick who to follow. Nothing is followed here.

  2) Run the follow now
     Actually follows everyone I marked "follow" here (paced to stay
     under Instagram's limits).

  b) Back`);
        const c = await choose("Choose (1-2, b):", ["1", "2", "b"]);
        if (c === "b") return null;
        if (c === "2") return { kind: "runCircleFollow" };
        const scope = await scopeMenu("circleFollow");
        if (scope) return { kind: "reviewCircleFollow", scope };
    }
}

// Job 5 -> 2: discover and follow circle accounts that don't follow you yet.
async function circleDiscoverMenu(): Promise<Action | null> {
    while (true) {
        title("Discover new accounts from my circle");
        console.log(`
  1) Review them one by one
     Walk the candidates (ranked by how many of my mutuals follow them)
     and pick who to follow. Nothing is followed here.

  2) Run the follow now
     Actually follows everyone I marked "follow" here (paced to stay
     under Instagram's limits).

  b) Back`);
        const c = await choose("Choose (1-2, b):", ["1", "2", "b"]);
        if (c === "b") return null;
        if (c === "2") return { kind: "runCircleDiscover" };
        const scope = await scopeMenu("circleDiscover");
        if (scope) return { kind: "reviewCircleDiscover", scope };
    }
}

// Job 3 -> 1: follow back people who follow you.
async function followMenu(): Promise<Action | null> {
    while (true) {
        title("Follow back people who follow me");
        console.log(`
  1) Review them one by one
     Open each profile and decide: follow it back, or skip it.
     Nothing is followed here - you're just choosing.

  2) Run the follow now
     Actually follows everyone currently marked "follow" (paced to stay
     under Instagram's limits).

  b) Back`);
        const c = await choose("Choose (1-2, b):", ["1", "2", "b"]);
        if (c === "b") return null;
        if (c === "2") return { kind: "runFollow" };
        const ghostMode = await followGhostMenu();
        if (!ghostMode) continue;
        const scope = await scopeMenu("follow");
        if (scope) return { kind: "reviewFollow", scope, ghostMode };
    }
}

// Which fans (followers I don't follow back) to walk through in the follow-back
// review: everyone, only the ones who liked a post (worth following back), or
// only the ghosts. Returns null if the user chose "back".
async function followGhostMenu(): Promise<FollowGhostMode | null> {
    while (true) {
        title("Which fans should I show you?");
        console.log(`
  1) All of them
  2) Only "non-ghosts"   (they liked at least one of my posts)
  3) Only "ghosts"       (never liked a post)

  b) Back`);
        const c = await choose("Choose (1-3, b):", ["1", "2", "3", "b"]);
        if (c === "1") return "all";
        if (c === "2") return "nonghosts";
        if (c === "3") return "ghosts";
        return null; // "b"
    }
}

// Job 3 -> 2: remove people as my follower.
async function removeMenu(): Promise<Action | null> {
    while (true) {
        title("Remove people as my follower");
        console.log(`
  1) Review them one by one
     Open each profile and decide: remove it as a follower, or keep it.
     Nothing is removed here - you're just choosing.

  2) Run the removal now
     Actually removes everyone currently marked "remove" (paced to stay
     under Instagram's limits).

  b) Back`);
        const c = await choose("Choose (1-2, b):", ["1", "2", "b"]);
        if (c === "b") return null;
        if (c === "2") return { kind: "runRemove" };
        const group = await groupMenu();
        if (!group) continue;
        const scope = await scopeMenu("remove");
        if (scope) return { kind: "reviewRemove", group, scope };
    }
}

// Job 4: mutuals (accounts you both follow).
async function mutualsMenu(): Promise<Action | null> {
    while (true) {
        title("Mutuals (we follow each other)");
        console.log(`
  1) Review them one by one
     Open each profile and decide: leave it, unfollow it (they still
     follow me), or cut both ways (unfollow + remove as follower).
     Nothing happens here - you're just choosing.

  2) Run my choices now
     Actually applies what I picked (paced to stay under Instagram's
     limits).

  b) Back`);
        const c = await choose("Choose (1-2, b):", ["1", "2", "b"]);
        if (c === "b") return null;
        if (c === "2") return { kind: "runMutuals" };
        const ghostsOnly = await mutualGroupMenu();
        if (ghostsOnly === null) continue;
        const scope = await mutualScopeMenu();
        if (scope) return { kind: "reviewMutuals", scope, ghostsOnly };
    }
}

// Which mutuals to walk through in the review: everyone, or only the "ghosts"
// (mutuals who never liked a post). Returns null if the user chose "back".
async function mutualGroupMenu(): Promise<boolean | null> {
    while (true) {
        title("Which mutuals should I show you?");
        console.log(`
  1) All mutuals
  2) Only "ghosts"   (mutuals who never liked a post)

  b) Back`);
        const c = await choose("Choose (1-2, b):", ["1", "2", "b"]);
        if (c === "1") return false;
        if (c === "2") return true;
        return null; // "b"
    }
}

// Which group of followers to walk through in the remove review. Returns null
// if the user chose "back".
async function groupMenu(): Promise<RemoveGroup | null> {
    while (true) {
        title("Which followers should I show you?");
        console.log(`
  1) All my followers
  2) Only "fans"            (followers I don't follow back)
  3) Only my skip list      (ones I marked "skip" when following back)
  4) Only "ghosts"          (followers who never liked a post)
  5) Only "ghost fans"      (never liked AND I don't follow back)

  b) Back`);
        const c = await choose("Choose (1-5, b):", ["1", "2", "3", "4", "5", "b"]);
        if (c === "1") return "all";
        if (c === "2") return "fans";
        if (c === "3") return "skip";
        if (c === "4") return "ghosts";
        if (c === "5") return "ghostfans";
        return null; // "b"
    }
}

// The mutuals review has no "pending/kept" axis (it's 3-state), so its scope is
// just resume-or-everyone.
async function mutualScopeMenu(): Promise<ReviewScope | null> {
    while (true) {
        title("Which accounts should I show you?");
        console.log(`
  1) Only the ones I haven't reviewed yet   (stop & resume later on the rest)
  2) All of them

  b) Back`);
        const c = await choose("Choose (1-2, b):", ["1", "2", "b"]);
        if (c === "1") return "unreviewed";
        if (c === "2") return "all";
        return null; // "b"
    }
}

// Shared by the unfollow / follow / remove reviews: which accounts to go
// through. Returns the scope, or null if the user chose "back".
async function scopeMenu(
    kind: "unfollow" | "follow" | "remove" | "circleFollow" | "circleDiscover"
): Promise<ReviewScope | null> {
    const isFollow =
        kind === "follow" || kind === "circleFollow" || kind === "circleDiscover";
    const act = kind === "unfollow" ? "unfollow" : isFollow ? "follow" : "remove";
    const other = isFollow ? "skip" : "keep";
    while (true) {
        title("Which accounts should I show you?");
        console.log(`
  1) Only the ones currently set to ${act}   (the pending ones - the usual pick)
  2) Only the ones I chose to ${other}            (to change my mind about them)
  3) Only the ones I haven't reviewed yet     (stop & resume later on the rest)
  4) All of them

  b) Back`);
        const c = await choose("Choose (1-4, b):", ["1", "2", "3", "4", "b"]);
        if (c === "1") return "marked";
        if (c === "2") return "unmarked";
        if (c === "3") return "unreviewed";
        if (c === "4") return "all";
        return null; // "b"
    }
}

// These actions only read/rewrite local files, so they never open a browser.
function needsBrowser(action: Action): boolean {
    return (
        action.kind !== "rebuildUnfollowers" &&
        action.kind !== "rebuildToFollow" &&
        action.kind !== "rebuildRemove" &&
        action.kind !== "rebuildMutuals" &&
        action.kind !== "summary" &&
        action.kind !== "exit"
    );
}

// Runs the chosen action. `page` is present only when needsBrowser() is true.
async function runAction(action: Action, page: Page | null): Promise<void> {
    switch (action.kind) {
        case "fullRefresh":
            return scrapeUntilStable(page as Page, userName as string);
        case "getFollowers":
            await getFollowers(page as Page, userName as string);
            return;
        case "getFollowing":
            await getFollowing(page as Page, userName as string);
            return;
        case "getLikers":
            await getLikers(page as Page, userName as string);
            return;
        case "scanCircle":
            await scanCircle(page as Page, userName as string);
            return;
        case "rebuildUnfollowers":
            await getUnfollowers();
            return;
        case "rebuildToFollow":
            await getToFollow();
            return;
        case "rebuildRemove":
            await getRemoveFollowerCandidates();
            return;
        case "rebuildMutuals":
            await getMutuals();
            return;
        case "reviewUnfollow":
            return reviewUnfollowers(page as Page, action.scope);
        case "runUnfollow":
            return unfollow(page as Page);
        case "reviewFollow":
            return reviewToFollow(page as Page, action.scope, action.ghostMode);
        case "runFollow":
            return followBack(page as Page);
        case "reviewCircleFollow":
            return reviewCircleFollow(page as Page, action.scope);
        case "runCircleFollow":
            return runCircleFollow(page as Page);
        case "reviewCircleDiscover":
            return reviewCircleDiscover(page as Page, action.scope);
        case "runCircleDiscover":
            return runCircleDiscover(page as Page);
        case "reviewRemove":
            return reviewRemoveFollowers(page as Page, action.group, action.scope);
        case "runRemove":
            return runRemoveFollowers(page as Page);
        case "reviewMutuals":
            return reviewMutuals(page as Page, action.scope, action.ghostsOnly);
        case "runMutuals":
            return runMutuals(page as Page);
        case "summary":
            title("Your lists at a glance");
            for (const line of summaryLines()) console.log(`  ${line}`);
            return;
    }
}

(async () => {
    // Repair first: if a previous scan (option 4) was killed before it could
    // clean up, restore the last completed snapshot over any partial files.
    recoverBackups();

    const action = await mainMenu();
    rl.close();

    if (action.kind === "exit") {
        console.log("Nothing to do. Bye!");
        return;
    }

    // File-only actions skip the browser entirely (no need to open Chrome just
    // to recompute a CSV).
    if (!needsBrowser(action)) {
        await runAction(action, null);
        return;
    }

    refreshCookies();

    // Launch the real installed Google Chrome (channel: "chrome") in Playwright's
    // own temporary, non-default profile directory. Because it is NOT the
    // default user-data dir, Chrome 136+ allows remote debugging. The Instagram
    // session is provided by injecting your exported cookies (see ensureSession
    // / cookies.json); the program never logs in.
    //
    // bypassCSP: Instagram's CSP forbids 'unsafe-eval', which would otherwise
    // break page.waitForFunction / page.$$eval.
    const browser = await chromium.launch({
        headless: false,
        channel: "chrome",
    });
    const context = await browser.newContext({ bypassCSP: true });
    const page = await context.newPage();

    try {
        await runAction(action, page);
    } catch (err) {
        if (err instanceof RateLimitError) {
            console.log(
                "\nInstagram rate-limited you, so the action stopped before finishing. " +
                    "Nothing was changed. This is a cool-down - wait a few hours before trying again."
            );
        } else {
            // Catch-all so an unexpected hiccup ends with a plain sentence, not a
            // raw stack trace. Anything that touches your lists (option 1) rolls
            // itself back before reaching here, so your saved data is safe.
            console.log(
                "\nSomething interrupted that before it could finish. Try again in a bit."
            );
        }
    } finally {
        await browser.close();
    }
})();
