import "dotenv/config";
import readline from "readline";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { execSync } from "child_process";
import { chromium } from "playwright";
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

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// If you pasted a fresh Cookie-Editor export into browser-cookies.json, convert
// it to cookies.json automatically before launching, so you only edit one file.
function refreshCookies(): void {
    const exportPath = path.join(projectRoot, "browser-cookies.json");
    if (!fs.existsSync(exportPath)) return;
    try {
        console.log("🔄 Converting browser-cookies.json -> cookies.json ...");
        execSync("node convert-cookies.mjs", {
            cwd: projectRoot,
            stdio: "inherit",
        });
    } catch {
        console.warn(
            "⚠️  Cookie conversion failed; using the existing cookies.json if present."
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

function printMainMenu(): void {
    console.log(`\nWhich action do you want to run?\n`);
    console.log(`1) Get followers`);
    console.log(`2) Get following`);
    console.log(`3) Get unfollowers (build the list)`);
    console.log(
        `4) Full refresh: scrape followers/following until complete, then rebuild`
    );
    console.log(
        `   unfollowers + to-follow (backs up first; keeps new data only if it finished well)`
    );
    console.log(`5) Unfollow the accounts marked to unfollow`);
    console.log(`6) Get accounts to follow back (build the list)`);
    console.log(`7) Follow the accounts marked to follow`);
    console.log(`8) Review who to unfollow (one by one)`);
    console.log(`9) Review who to follow back (one by one)`);
}

// Sub-menu shown after choosing a review (8 or 9): pick which accounts to go
// through. Texts are plain-language (no true/false jargon). Returns the scope.
async function askReviewScope(
    kind: "unfollow" | "follow"
): Promise<ReviewScope | null> {
    const act = kind === "unfollow" ? "unfollow" : "follow";
    const other = kind === "unfollow" ? "keep" : "skip";
    console.log(`\nWhich accounts do you want to review?\n`);
    console.log(`1) Only the ones currently set to ${act}`);
    console.log(`2) Only the ones you chose to ${other}`);
    console.log(`3) All of them`);
    const answer = await ask("Choose an option (1-3): ");
    if (answer === "1") return "marked";
    if (answer === "2") return "unmarked";
    if (answer === "3") return "all";
    return null;
}

(async () => {
    // Repair first: if a previous scan (option 4) was killed before it could
    // clean up, restore the last completed snapshot over any partial files.
    recoverBackups();

    printMainMenu();
    const option = await ask("Choose an option (1-9): ");

    // Reviews (8/9) open a sub-menu to choose which accounts to go through.
    let scope: ReviewScope | null = null;
    if (option === "8" || option === "9") {
        scope = await askReviewScope(option === "8" ? "unfollow" : "follow");
        if (!scope) {
            console.log("❌ Invalid option. Exiting...");
            rl.close();
            return;
        }
    }

    rl.close();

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
        switch (option) {
            case "1":
                await getFollowers(page, userName);
                break;
            case "2":
                await getFollowing(page, userName);
                break;
            case "3":
                await getUnfollowers();
                break;
            case "4":
                await scrapeUntilStable(page, userName);
                break;
            case "5":
                await unfollow(page);
                break;
            case "6":
                await getToFollow();
                break;
            case "7":
                await followBack(page);
                break;
            case "8":
                await reviewUnfollowers(page, scope ?? "marked");
                break;
            case "9":
                await reviewToFollow(page, scope ?? "marked");
                break;
            default:
                console.log("❌ Invalid option. Exiting...");
                break;
        }
    } catch (err) {
        if (err instanceof RateLimitError) {
            console.log(
                `\n🛑 Instagram is rate-limiting you (429). ${err.message}\n` +
                    `   Nothing was saved from the blocked list. Wait a while and try again.`
            );
        } else {
            throw err;
        }
    } finally {
        await browser.close();
    }
})();
