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
    getUnfollowers,
    scrapeUntilStable,
    unfollow,
    reviewUnfollowers,
    getToFollow,
    reviewToFollow,
    followBack,
    recoverBackups,
    type ReviewScope,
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
    | { kind: "rebuildUnfollowers" }
    | { kind: "rebuildToFollow" }
    | { kind: "reviewUnfollow"; scope: ReviewScope }
    | { kind: "runUnfollow" }
    | { kind: "reviewFollow"; scope: ReviewScope }
    | { kind: "runFollow" }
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

// Top level: the three jobs. Returns a concrete Action to run, or exit.
async function mainMenu(): Promise<Action> {
    while (true) {
        title("Instagram tool - what do you want to do?");
        console.log(`
  1) Update my lists
     Scan Instagram and rebuild who doesn't follow you back and who you
     don't follow back. Do this first, and whenever you want fresh data.

  2) Unfollow people who don't follow me back
     Look through them and/or actually unfollow the ones you picked.

  3) Follow back people who follow me
     Look through them and/or actually follow the ones you picked.

  0) Exit`);
        const c = await choose("Choose (0-3):", ["0", "1", "2", "3"]);
        if (c === "0") return { kind: "exit" };
        const action =
            c === "1"
                ? await updateMenu()
                : c === "2"
                ? await unfollowMenu()
                : await followMenu();
        if (action) return action; // null = the sub-menu was left with "back"
    }
}

// Job 1: updating the lists.
async function updateMenu(): Promise<Action | null> {
    while (true) {
        title("Update my lists");
        console.log(`
  1) Full refresh  (recommended)
     Updates everything: who follows you, who you follow, and both lists
     (to-unfollow and to-follow-back). If it gets interrupted, your lists
     are left exactly as they were.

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

  b) Back`);
        const c = await choose("Choose (1-4, b):", ["1", "2", "3", "4", "b"]);
        if (c === "b") return null;
        if (c === "1") return { kind: "getFollowers" };
        if (c === "2") return { kind: "getFollowing" };
        if (c === "3") return { kind: "rebuildUnfollowers" };
        return { kind: "rebuildToFollow" };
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

// Job 3: follow back people who follow you.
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
        const scope = await scopeMenu("follow");
        if (scope) return { kind: "reviewFollow", scope };
    }
}

// Shared by both reviews: which accounts to go through. Returns the scope, or
// null if the user chose "back".
async function scopeMenu(kind: "unfollow" | "follow"): Promise<ReviewScope | null> {
    const act = kind === "unfollow" ? "unfollow" : "follow";
    const other = kind === "unfollow" ? "keep" : "skip";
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
        case "rebuildUnfollowers":
            await getUnfollowers();
            return;
        case "rebuildToFollow":
            await getToFollow();
            return;
        case "reviewUnfollow":
            return reviewUnfollowers(page as Page, action.scope);
        case "runUnfollow":
            return unfollow(page as Page);
        case "reviewFollow":
            return reviewToFollow(page as Page, action.scope);
        case "runFollow":
            return followBack(page as Page);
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
