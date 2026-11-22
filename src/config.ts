import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Rate-limit knobs for the bulk unfollow (read from .env).
export const MAX_PER_DAY = Number(process.env.MAX_PER_DAY);
export const MAX_PER_HOUR = Number(process.env.MAX_PER_HOUR);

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
