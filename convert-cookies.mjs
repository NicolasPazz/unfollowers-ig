// Converts a Cookie-Editor JSON export (from any browser logged into Instagram)
// into the cookies.json format Playwright expects.
//
// Usage:
//   1. In a browser where you are logged into Instagram, export the
//      instagram.com cookies with the "Cookie-Editor" extension:
//      open instagram.com -> Cookie-Editor -> Export -> "Export as JSON".
//   2. Save/paste that JSON into:  browser-cookies.json  (project root).
//   3. Run:  node convert-cookies.mjs
//   -> writes cookies.json, ready for `npm run dev`.

import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const INPUT = path.resolve(__dirname, "browser-cookies.json");
const OUTPUT = path.resolve(__dirname, "cookies.json");

if (!fs.existsSync(INPUT)) {
    console.error(`❌ Could not find ${INPUT}`);
    console.error(
        "   Export your Instagram cookies with Cookie-Editor and save them there."
    );
    process.exit(1);
}

const raw = JSON.parse(fs.readFileSync(INPUT, "utf-8"));
// Cookie-Editor can export either a bare array or { cookies: [...] }.
const source = Array.isArray(raw) ? raw : raw.cookies ?? [];

function mapSameSite(value, secure) {
    switch ((value ?? "").toLowerCase()) {
        case "no_restriction":
        case "none":
            // Playwright requires secure=true for SameSite=None.
            return secure ? "None" : "Lax";
        case "strict":
            return "Strict";
        case "lax":
            return "Lax";
        default:
            return "Lax";
    }
}

const cookies = source
    .filter((c) => (c.domain ?? "").includes("instagram.com"))
    .map((c) => {
        const secure = Boolean(c.secure);
        return {
            name: c.name,
            value: c.value,
            domain: c.domain,
            path: c.path || "/",
            expires:
                c.session || !c.expirationDate
                    ? -1
                    : Math.round(Number(c.expirationDate)),
            httpOnly: Boolean(c.httpOnly),
            secure,
            sameSite: mapSameSite(c.sameSite, secure),
        };
    });

if (cookies.length === 0) {
    console.error("❌ No instagram.com cookies found in the export.");
    process.exit(1);
}

fs.writeFileSync(OUTPUT, JSON.stringify(cookies, null, 2));

const hasSession = cookies.some((c) => c.name === "sessionid");
console.log(`✅ Wrote ${cookies.length} cookies to ${OUTPUT}`);
console.log(
    hasSession
        ? "✅ Includes 'sessionid' (the main session cookie)."
        : "⚠️  WARNING: no 'sessionid' found. Make sure you exported while logged in."
);
