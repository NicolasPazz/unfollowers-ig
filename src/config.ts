import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Your Instagram handle (read from .env). Required: main.ts throws on startup
// if it's missing. Used to open YOUR OWN followers list when removing followers.
export const IG_USERNAME = (process.env.IG_USERNAME ?? "").trim();

// Rate-limit knobs for the bulk unfollow (read from .env).
export const MAX_PER_DAY = Number(process.env.MAX_PER_DAY);
export const MAX_PER_HOUR = Number(process.env.MAX_PER_HOUR);

// The daily cap resets at this local hour (0-23). Default 0 = local midnight.
// Set DAILY_RESET_HOUR in .env to move the "day" boundary - e.g. 14 makes the
// window run 14:00 -> 14:00, so you can hibernate the PC overnight without the
// cap resetting while the program is asleep. Anything out of range falls back
// to 0.
export const DAILY_RESET_HOUR = (() => {
    const h = Number(process.env.DAILY_RESET_HOUR);
    return Number.isInteger(h) && h >= 0 && h <= 23 ? h : 0;
})();

// Optional: stop a bulk run when this username is reached. Empty or the literal
// "NULL" (the .env.example placeholder) both mean "disabled".
export const STOP_USERNAME = (() => {
    const v = (process.env.STOP_USERNAME ?? "").trim();
    return v && v.toUpperCase() !== "NULL" ? v : undefined;
})();

// Timezone for log timestamps (an IANA name, e.g. "America/Argentina/Buenos_Aires"
// or "UTC"). Override with LOG_TZ in .env.
export const LOG_TZ =
    process.env.LOG_TZ || "America/Argentina/Buenos_Aires";

// ---------------------------------------------------------------------------
//  Interaction timing
//
//  Every timeout / retry / poll interval used when driving the Instagram page
//  lives here (milliseconds unless noted), so tuning the automation's patience
//  never means hunting for magic numbers across the Page Object. Instagram's
//  markup lives in selectors.ts; its *timing* lives here.
// ---------------------------------------------------------------------------
export const TIMING = {
    // Session
    loginFormWaitMs: 4000, // wait for the login form before deciding "logged out"
    sessionSettleMs: 2000, // pause after loading home so the session can settle

    // Profile navigation
    profileLoadTimeoutMs: 45000, // per-attempt wait for a profile to finish loading
    profileLoadAttempts: 3, // retries on a transient / Chrome-error load failure
    loadRetryBackoffMs: 2000, // pause between load attempts
    profileSettleMs: 1000, // pause after a profile loads before reading it

    // Follow / unfollow button
    followStateTimeoutMs: 15000, // wait for the button to settle into a definite state
    actionConfirmTimeoutMs: 20000, // wait for the button to flip after a (un)follow
    buttonPollIntervalMs: 500, // how often to re-read the button while polling

    // Followers / following list scraping
    listWaitMs: 30000, // wait for a list link / its first rows to appear
    listModalSettleMs: 1500, // pause after opening a list modal
    scrollStepMs: 800, // pause after each scroll-to-bottom step
    scrollJiggleMs: 300, // pause after a "jiggle" nudge that re-triggers loading
    scrollEndSettleMs: 1000, // pause after reaching the end of a list
    scrollStableRounds: 8, // consecutive no-change rounds that mean "done"
    scrollStallRounds: 20, // no-new-account rounds while still "loading"/not at bottom before we assume the list is wedged and move on
    scrollMaxRounds: 6000, // hard safety cap on scroll iterations

    // Review
    reviewPreloadAhead: 3, // profiles preloaded ahead (in background tabs)
    reviewVerifyTimeoutMs: 6000, // how long the open-profile consistency check waits for the button state (shorter than a real action, so a slow/unreadable profile doesn't stall the review)

    // Likers scrape (ghost detection): pause after opening each post's "likes"
    // modal before moving to the next post, to space out requests so Instagram's
    // 429 rate-limit takes longer to trigger while scanning many posts in a row.
    likersBetweenPostsMs: 2500,
} as const;

// ---------------------------------------------------------------------------
//  Session
//
//  The program never logs in (Instagram blocks logins from automated browsers).
//  Instead it reuses a session you export yourself from a normal browser where
//  you are logged into Instagram:
//
//    1. In that browser, export the instagram.com cookies with the
//       "Cookie-Editor" extension (Export -> JSON) into browser-cookies.json.
//    2. Run:  node convert-cookies.mjs   (writes cookies.json for Playwright).
//
//  cookies.json is injected into a fresh Playwright browser (which uses its own
//  non-default profile directory, so Chrome 136+'s remote-debugging restriction
//  does not apply). No Chrome profile is copied and no encrypted store is read.
// ---------------------------------------------------------------------------
export const COOKIES_PATH = path.resolve(__dirname, "../cookies.json");
