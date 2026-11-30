import { Page, Response } from "playwright";
import fs from "fs";
import { logger } from "../logger.ts";
import { COOKIES_PATH, TIMING } from "../config.ts";
import { SELECTORS, TEXT, IG, LIST_FETCH_URL, LIKERS_FETCH_URL } from "./selectors.ts";

// Thrown when Instagram rate-limits the followers/following list (HTTP 429 on a
// friendships endpoint, or the modal falling back to "Suggestions for you").
// Callers should stop the operation instead of hammering Instagram further.
export class RateLimitError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "RateLimitError";
    }
}

// Page Object that wraps a Playwright Page and encapsulates every interaction
// with Instagram. All Instagram-specific selectors/URLs live in selectors.ts,
// so UI changes only require editing that file, not the business logic.
export class InstagramPage {
    constructor(public readonly page: Page) {}

    // Usernames captured incrementally WHILE scrolling a list modal. Instagram
    // virtualizes the modal (it removes rows from the DOM as you scroll past
    // them), so reading the DOM only once at the end misses most of the list.
    // We read after every scroll step and union the results here instead.
    private scrolledUsernames = new Set<string>();

    // First-path segments that are not usernames (e.g. /explore/, /reels/).
    private static readonly RESERVED = new Set([
        "explore",
        "reels",
        "reel",
        "p",
        "stories",
        "direct",
        "accounts",
    ]);

    // -------------------------------------------------------------- session

    private async isLoggedIn(): Promise<boolean> {
        // If Instagram redirected us to the login page, the session is invalid.
        if (/\/accounts\/login/i.test(this.page.url())) return false;

        // If the login form shows up, we are not logged in.
        try {
            await this.page
                .locator(SELECTORS.loggedOut)
                .first()
                .waitFor({ state: "visible", timeout: TIMING.loginFormWaitMs });
            return false;
        } catch {
            return true;
        }
    }

    // Injects the exported cookies, opens the home page and verifies the session
    // is active. The program never logs in itself: you export your session from
    // a normal browser (see cookies.json / convert-cookies.mjs) and it reuses it.
    async ensureSession(): Promise<void> {
        if (!fs.existsSync(COOKIES_PATH)) {
            throw new Error(
                `cookies.json not found at ${COOKIES_PATH}. Export your Instagram ` +
                    "cookies with the Cookie-Editor extension into browser-cookies.json " +
                    "and run `node convert-cookies.mjs`. See the README."
            );
        }

        const cookies = JSON.parse(fs.readFileSync(COOKIES_PATH, "utf-8"));
        await this.page.context().addCookies(cookies);

        await this.page.goto(IG.home, { waitUntil: "domcontentloaded" });
        await this.page.waitForTimeout(TIMING.sessionSettleMs);

        if (await this.isLoggedIn()) {
            return;
        }

        throw new Error(
            "Instagram session invalid or expired. Re-export your cookies from a " +
                "browser where you are logged in (Cookie-Editor -> browser-cookies.json) " +
                "and run `node convert-cookies.mjs` again. See the README."
        );
    }

    // -------------------------------------------------------------- navigation

    // Ensures the session, then opens the profile and waits for it to load.
    // Retries on a transient failure (notably Chrome's own network-error page,
    // "chrome-error://...", from a momentary connectivity blip) so one hiccup no
    // longer times out for two minutes and crashes the whole run.
    async openProfile(username: string): Promise<void> {
        await this.ensureSession();

        const profileRe = new RegExp(
            `^https://www\\.instagram\\.com/${username}/?$`
        );
        const attempts = TIMING.profileLoadAttempts;

        for (let attempt = 1; attempt <= attempts; attempt++) {
            await this.gotoProfile(username);

            // Chrome landed on its network-error page: retry immediately rather
            // than waiting out the whole navigation timeout.
            if (/^chrome-error:/i.test(this.page.url())) {
                if (attempt < attempts) {
                    logger.warn(
                        `${username}: Chrome network-error page (attempt ${attempt}/${attempts}); retrying...`
                    );
                    await this.page.waitForTimeout(TIMING.loadRetryBackoffMs);
                    continue;
                }
                throw new Error(
                    `Could not load ${username}: stuck on Chrome's network-error page.`
                );
            }

            try {
                await Promise.race([
                    this.page.waitForURL(profileRe, {
                        timeout: TIMING.profileLoadTimeoutMs,
                    }),
                    this.page.waitForRequest(
                        (req) =>
                            req.method() === "GET" &&
                            (/\/api\/v1\/web\/get_profile_pic_props\/[^/]+\/?$/i.test(
                                req.url()
                            ) ||
                                /\/api\/v1\/web\/fxcal\/ig_sso_users\/?$/i.test(
                                    req.url()
                                ) ||
                                new RegExp(
                                    `^https://instagram\\.[^/]+/${username}/?$`,
                                    "i"
                                ).test(req.url())),
                        { timeout: TIMING.profileLoadTimeoutMs }
                    ),
                ]);
            } catch (err) {
                if (attempt < attempts) {
                    logger.warn(
                        `${username}: load attempt ${attempt}/${attempts} failed (${
                            (err as Error).message.split("\n")[0]
                        }); retrying...`
                    );
                    await this.page.waitForTimeout(TIMING.loadRetryBackoffMs);
                    continue;
                }
                throw err;
            }

            // The race can resolve while Chrome is still on its error page;
            // treat that as a failed attempt too.
            if (/^chrome-error:/i.test(this.page.url())) {
                if (attempt < attempts) {
                    logger.warn(
                        `${username}: Chrome network-error page (attempt ${attempt}/${attempts}); retrying...`
                    );
                    await this.page.waitForTimeout(TIMING.loadRetryBackoffMs);
                    continue;
                }
                throw new Error(
                    `Could not load ${username}: stuck on Chrome's network-error page.`
                );
            }

            await this.page.waitForTimeout(TIMING.profileSettleMs);
            return;
        }
    }

    // Plain navigation to a profile (no waits). Used for background preloading.
    async gotoProfile(username: string): Promise<void> {
        await this.page
            .goto(IG.profile(username), { waitUntil: "domcontentloaded" })
            .catch(() => {});
    }

    // Reads the follower/following counts shown on the profile header. Prefers
    // the exact number in the count span's `title` (Instagram abbreviates the
    // visible text for big numbers but keeps the full value there). Returns null
    // for a count it could not read. Must be on the profile page.
    async declaredCounts(): Promise<{
        followers: number | null;
        following: number | null;
    }> {
        const parse = async (selector: string): Promise<number | null> => {
            const link = this.page.locator(selector).first();
            let raw: string | null = await link
                .locator("span[title]")
                .first()
                .getAttribute("title")
                .catch(() => null);
            if (!raw) raw = await link.innerText().catch(() => null);
            if (!raw) return null;
            const digits = raw.replace(/[^\d]/g, "");
            return digits ? parseInt(digits, 10) : null;
        };
        return {
            followers: await parse(SELECTORS.followersLink),
            following: await parse(SELECTORS.followingLink),
        };
    }

    // -------------------------------------------------------------- lists

    // Returns whether the list scrolled all the way to a clean bottom.
    async openFollowersList(username: string): Promise<boolean> {
        await this.openProfile(username);
        return this.openListModal(SELECTORS.followersLink);
    }

    // Returns whether the list scrolled all the way to a clean bottom.
    async openFollowingList(username: string): Promise<boolean> {
        await this.openProfile(username);
        return this.openListModal(SELECTORS.followingLink);
    }

    // Scrapes WHO `username` follows, for the "circle" discovery scan. Reads
    // their profile counts first and SKIPS (without scraping) an account that
    // follows more than `maxFollowing` (mass-followers / brands add noise and are
    // hugely expensive to scrape) or whose profile is unavailable. Returns the
    // usernames they follow (empty when skipped). A 429 inside raises
    // RateLimitError (via openListModal) so the caller can back off and resume.
    async scrapeFollowingOf(
        username: string,
        maxFollowing = 0
    ): Promise<{
        skipped: boolean;
        following: number | null;
        users: string[];
        complete: boolean;
    }> {
        await this.openProfile(username);
        if (await this.isProfileUnavailable()) {
            return { skipped: true, following: null, users: [], complete: true };
        }
        const counts = await this.declaredCounts();
        if (
            maxFollowing > 0 &&
            counts.following != null &&
            counts.following > maxFollowing
        ) {
            return {
                skipped: true,
                following: counts.following,
                users: [],
                complete: true,
            };
        }
        const complete = await this.openListModal(SELECTORS.followingLink);
        const users = await this.extractListUsernames();
        return { skipped: false, following: counts.following, users, complete };
    }

    // Opens a followers/following modal and detects a real rate-limit two ways:
    // the "Suggestions for you" fallback TEXT, and a 429 on the list-fetch GET.
    //
    // About the 429: the real list loads via GET /api/v1/friendships/{id}/
    // followers|following/, but each visible row also triggers a POST
    // /api/v1/friendships/show_many/ that batch-fetches the follow-button state.
    // The `show_many` POST 429s very easily and INDEPENDENTLY of the list, and we
    // don't use its follow states anyway (usernames come from each row's href),
    // so we ignore it. A 429 on the list-fetch GET itself is different: the modal
    // just spins forever with no rows and no fallback text, so we watch for that
    // specific response (LIST_FETCH_URL) and treat it as a rate-limit to back off.
    // Returns whether the scroll finished cleanly (see scrollListToBottom).
    private async openListModal(linkSelector: string): Promise<boolean> {
        // Watch the network for a 429 on the real list-fetch GET. When Instagram
        // rate-limits that endpoint the modal just shows a spinner forever (no
        // empty-state text), so without this the pass would only ever look like a
        // generic slow-load timeout - and get retried in minutes - instead of the
        // hours-long backoff a real rate-limit needs.
        let rateLimitedUrl: string | null = null;
        const onResponse = (resp: Response) => {
            try {
                if (resp.status() === 429 && LIST_FETCH_URL.test(resp.url())) {
                    rateLimitedUrl = resp.url();
                }
            } catch {
                /* ignore malformed response events */
            }
        };
        this.page.on("response", onResponse);

        const rateLimit = () =>
            new RateLimitError(
                "Instagram rate-limited your followers/following list (HTTP 429). " +
                    "This is a cool-down, not a quick hiccup - wait a few hours before trying again."
            );

        try {
            await this.page.waitForSelector(linkSelector, { timeout: TIMING.listWaitMs });
            await this.page.click(linkSelector);
            // Wait for the modal's first rows (or the suggestions fallback).
            await this.page
                .waitForSelector(SELECTORS.listUsernameLinks, { timeout: TIMING.listWaitMs })
                .catch(() => {});
            await this.page.waitForTimeout(TIMING.listModalSettleMs);

            if (rateLimitedUrl) throw rateLimit();

            // Real fallback signal: the empty-state text ("Aquí verás a todas las
            // personas...") that Instagram shows INSTEAD of the real list when it
            // truly degraded to suggestions. If real rows are present, this is false.
            if (await this.isSuggestionsFallback()) {
                throw new RateLimitError(
                    "The list opened as 'Suggestions for you' (no real results) - Instagram's rate-limit fallback. Wait a few hours before trying again."
                );
            }

            const complete = await this.scrollListToBottom();

            if (rateLimitedUrl) throw rateLimit();

            // If it degraded to the suggestions/empty state while loading more rows,
            // stop. (Individual suggestion rows appended to a real list are dropped
            // by extractListUsernames' per-row text filter instead.)
            if (await this.isSuggestionsFallback()) {
                throw new RateLimitError(
                    "The list degraded to 'Suggestions for you' while loading - Instagram rate-limited it mid-scroll. Wait a few hours before trying again."
                );
            }
            return complete;
        } catch (err) {
            // However the failure surfaced (most often a timeout waiting for rows
            // that never came), if we saw a 429 on the list fetch it IS a rate
            // limit - report it as one so the scan backs off instead of retrying.
            if (rateLimitedUrl && !(err instanceof RateLimitError)) {
                throw rateLimit();
            }
            throw err;
        } finally {
            this.page.off("response", onResponse);
        }
    }

    // True when the modal is showing the rate-limit "Suggestions for you"
    // fallback / empty state instead of the real list.
    private async isSuggestionsFallback(): Promise<boolean> {
        const text =
            (await this.page
                .locator(SELECTORS.listDialog)
                .first()
                .innerText()
                .catch(() => "")) ?? "";
        return TEXT.listEmptyState.test(text);
    }

    // Returns TRUE only if it finished cleanly - it reached the real bottom of
    // the list and the row count held steady. Returns FALSE if the pass was cut
    // short (Instagram's loader wedged mid-list, or the safety cap hit), i.e. the
    // list is probably incomplete and worth another pass.
    private async scrollListToBottom(): Promise<boolean> {
        // Fresh accumulator for this modal: we capture usernames on every scroll
        // step below so virtualized (recycled) rows aren't lost.
        this.scrolledUsernames = new Set<string>();

        // Wait for the modal and its first rows to render.
        await this.page.waitForSelector(SELECTORS.listUsernameLinks, {
            timeout: TIMING.listWaitMs,
        });

        // Scrolls the dialog's real scrollable element to the bottom and reports
        // whether it is actually at the bottom. `jiggle` first nudges up a bit
        // then down, to re-trigger Instagram's lazy loading when it stalls.
        const scrollStep = (jiggle: boolean) =>
            this.page.evaluate(
                ({ dialogSel, jiggle }) => {
                    const dialog = document.querySelector(dialogSel);
                    if (!dialog) return true;
                    const scrollers = Array.from(
                        dialog.querySelectorAll<HTMLElement>("*")
                    ).filter((el) => {
                        const oy = getComputedStyle(el).overflowY;
                        return (
                            (oy === "auto" || oy === "scroll") &&
                            el.scrollHeight > el.clientHeight + 50
                        );
                    });
                    const s = scrollers.sort(
                        (a, b) => b.scrollHeight - a.scrollHeight
                    )[0];
                    if (!s) return false; // no scroller yet; don't treat as done
                    if (jiggle) s.scrollTop = Math.max(0, s.scrollTop - 800);
                    else s.scrollTop = s.scrollHeight;
                    return s.scrollTop + s.clientHeight >= s.scrollHeight - 5;
                },
                { dialogSel: SELECTORS.listDialog, jiggle }
            );

        let lastCount = -1;
        let stableRounds = 0;
        let noProgressRounds = 0;
        let sinceJiggle = 0;
        const REQUIRED_STABLE = TIMING.scrollStableRounds;
        const STALL_LIMIT = TIMING.scrollStallRounds;

        for (let i = 0; i < TIMING.scrollMaxRounds; i++) {
            // During a stall (no new accounts), every few rounds jiggle up then
            // back down to wake Instagram's loader instead of sitting pinned at
            // the bottom. Fires only mid-stall (noProgressRounds > 0), never
            // during a clean finish, and on its own cadence so it keeps trying
            // even though the jiggle round itself doesn't count as a stall round.
            sinceJiggle++;
            const didJiggle = noProgressRounds > 0 && sinceJiggle >= 3;
            if (didJiggle) {
                await scrollStep(true);
                await this.page.waitForTimeout(TIMING.scrollJiggleMs);
                sinceJiggle = 0;
            }
            const atBottom = await scrollStep(false);
            await this.page.waitForTimeout(TIMING.scrollStepMs);

            // Capture whatever rows are currently in the DOM BEFORE Instagram
            // recycles them out of the virtualized list. The union across steps
            // is what makes a single pass complete.
            this.addHrefsToSet(
                await this.collectRowHrefs(),
                this.scrolledUsernames
            );

            const count = (await this.page.$$(SELECTORS.listUsernameLinks))
                .length;
            const loading =
                (await this.page.$$(SELECTORS.loadingSpinner)).length > 0;

            // Drive the loop off the UNIQUE usernames captured so far, not the
            // raw DOM row count: a virtualized list keeps the DOM count roughly
            // constant while new users keep scrolling into view, so the DOM
            // count would look "stable" long before the list is actually done.
            const captured = this.scrolledUsernames.size;
            if (captured !== lastCount) {
                // New unique users appeared: real progress, reset every counter.
                lastCount = captured;
                stableRounds = 0;
                noProgressRounds = 0;
                continue;
            }

            if (loading || !atBottom) {
                // No new accounts and we're not cleanly done (still fetching, or
                // not at the bottom yet). A round where we just jiggled gets a
                // free pass: we only nudged the loader, so let it respond before
                // judging it - the jiggle round must NOT count as a stall round.
                stableRounds = 0;
                if (didJiggle) continue;
                noProgressRounds++;
                // If this many non-jiggle rounds pass with no new accounts while
                // it never settles, Instagram's spinner is wedged (spins forever
                // without fetching more). Stop waiting and move on with what
                // loaded instead of burning the whole round budget.
                if (noProgressRounds >= STALL_LIMIT) {
                    logger.info(
                        `List stopped loading new accounts (captured ${captured}); moving on.`
                    );
                    await this.page.waitForTimeout(TIMING.scrollEndSettleMs);
                    return false; // wedged: incomplete pass
                }
                continue;
            }
            // No new accounts, nothing loading, and we are at the bottom: done.
            noProgressRounds = 0;
            stableRounds++;
            if (stableRounds >= REQUIRED_STABLE) {
                logger.info(
                    `Reached end of scroll (${captured} unique accounts captured, ${count} rows in DOM)`
                );
                await this.page.waitForTimeout(TIMING.scrollEndSettleMs);
                return true; // reached the real bottom cleanly
            }
        }
        logger.warn(
            "Scroll safety limit reached; continuing with what loaded."
        );
        return false; // hit the safety cap: incomplete pass
    }

    // In-page: returns the hrefs of the REAL (non-suggestion) rows currently in
    // the modal DOM, one ROW at a time, skipping any row that is a "Suggestion"
    // (identified by its subtitle text) so rate-limit suggestions never infiltrate
    // the real list. Falls back to scanning all links if the row wrapper selector
    // ever stops matching.
    private async collectRowHrefs(): Promise<string[]> {
        return this.page.evaluate(
            ({ rowSel, linkSel, suggestionSrc }) => {
                const suggestionRe = new RegExp(suggestionSrc, "i");
                const collect = (root: Element | Document) =>
                    Array.from(root.querySelectorAll<HTMLAnchorElement>(linkSel))
                        .map((a) => a.getAttribute("href") || "")
                        .filter(Boolean);

                const rows = Array.from(
                    document.querySelectorAll<HTMLElement>(rowSel)
                );
                if (rows.length === 0) {
                    // Row wrapper changed: fall back to all links (no filtering).
                    return collect(document);
                }

                const out: string[] = [];
                for (const row of rows) {
                    // Skip suggestion rows by their subtitle text.
                    if (suggestionRe.test(row.innerText || "")) continue;
                    out.push(...collect(row));
                }
                return out;
            },
            {
                rowSel: SELECTORS.listRow,
                linkSel: SELECTORS.listRowLink,
                suggestionSrc: TEXT.suggestionRow.source,
            }
        );
    }

    // Parses /username/ hrefs into usernames and adds them to `target`, skipping
    // reserved paths. Dedup is handled by the Set.
    private addHrefsToSet(hrefs: string[], target: Set<string>): void {
        for (const href of hrefs) {
            const match = href.match(/^\/([^/]+)\/$/);
            if (!match) continue;
            const user = match[1] as string;
            if (InstagramPage.RESERVED.has(user)) continue;
            target.add(user);
        }
    }

    // Returns every username from the open list modal: the union of what was
    // captured incrementally during scrolling (see scrollListToBottom) plus a
    // final read of whatever is still in the DOM. Because the modal is
    // virtualized, the incremental capture is what makes this complete.
    async extractListUsernames(): Promise<string[]> {
        this.addHrefsToSet(await this.collectRowHrefs(), this.scrolledUsernames);
        return Array.from(this.scrolledUsernames);
    }

    // -------------------------------------------------------------- likers (ghosts)

    // Opens YOUR profile and enumerates every post/reel in the grid, returning a
    // de-duplicated list of "<kind>/<shortcode>" refs (kind = "p" or "reel"),
    // e.g. "p/DdCEmF3FZWj". The grid is lazy-loaded, so this scrolls the page to
    // the bottom, collecting the post links on every step (new cells render as
    // you scroll) and stopping once the set stops growing. The href's shortcode
    // is stable; Instagram's grid classes are not, so we read only the href.
    async collectMyPostShortcodes(username: string): Promise<string[]> {
        await this.openProfile(username);

        const found = new Map<string, "p" | "reel">();
        const collect = async () => {
            const hrefs = await this.page.evaluate((sel: string) => {
                return Array.from(
                    document.querySelectorAll<HTMLAnchorElement>(sel)
                ).map((a) => a.getAttribute("href") || "");
            }, SELECTORS.postGridLinks);
            for (const h of hrefs) {
                // Accept only YOUR posts. Instagram sometimes appends a
                // "Suggested"/"Explore similar" rail of OTHER people's posts at
                // the bottom of a profile grid; scraping their likers would
                // pollute the set and wrongly clear real ghosts. Grid links are
                // "/<username>/p/<code>/"; a foreign suggestion is "/<other>/p/..".
                // A bare "/p/<code>/" (no owner segment) is the single-post form
                // and is accepted too.
                const owned = h.match(/^\/([^/]+)\/(p|reel)\/([^/?#]+)/);
                if (owned) {
                    if (owned[1] !== username) continue; // foreign suggestion
                    found.set(owned[3] as string, owned[2] as "p" | "reel");
                    continue;
                }
                const bare = h.match(/^\/(p|reel)\/([^/?#]+)/);
                if (bare && bare[2]) found.set(bare[2], bare[1] as "p" | "reel");
            }
        };

        let lastSize = -1;
        let stableRounds = 0;
        for (let i = 0; i < TIMING.scrollMaxRounds; i++) {
            await collect();
            await this.page.evaluate(() =>
                window.scrollTo(0, document.body.scrollHeight)
            );
            await this.page.waitForTimeout(TIMING.scrollStepMs);

            if (found.size !== lastSize) {
                lastSize = found.size;
                stableRounds = 0;
                continue;
            }
            stableRounds++;
            if (stableRounds >= TIMING.scrollStableRounds) break;
        }
        // One last read after the final scroll settled.
        await collect();

        return [...found.entries()].map(([code, kind]) => `${kind}/${code}`);
    }

    // Opens the "likes" list of one of your posts (ref = "<kind>/<shortcode>",
    // e.g. "p/DdCEmF3FZWj") by navigating straight to its /liked_by/ page.
    //
    // IMPORTANT: navigating directly to /liked_by/ renders the likers as a FULL
    // PAGE inside <main> - NOT a role="dialog" modal like the followers list. The
    // rows are the same virtualized `div.x1qnrgzn` wrappers, but the scrollable
    // element is a plain <div> in the page (or the window), not inside a dialog.
    // So this uses likers-specific scroll/collect that search the whole document,
    // not the dialog-scoped followers helpers. Call extractLikerUsernames() after.
    //
    // Returns whether the list scrolled to a clean bottom. A post with ZERO likes
    // (no rows ever appear) is a normal result, not an error: it returns true with
    // an empty capture. A 429 on the real likers GET (LIKERS_FETCH_URL) is a true
    // rate-limit and raises RateLimitError so the caller backs off.
    async openLikersModal(ref: string): Promise<boolean> {
        let rateLimitedUrl: string | null = null;
        const onResponse = (resp: Response) => {
            try {
                if (resp.status() === 429 && LIKERS_FETCH_URL.test(resp.url())) {
                    rateLimitedUrl = resp.url();
                }
            } catch {
                /* ignore malformed response events */
            }
        };
        this.page.on("response", onResponse);

        const rateLimit = () =>
            new RateLimitError(
                "Instagram rate-limited the likes list (HTTP 429). " +
                    "This is a cool-down, not a quick hiccup - wait a few hours before trying again."
            );

        try {
            await this.ensureSession();
            await this.page
                .goto(`${IG.home}${ref}/liked_by/`, {
                    waitUntil: "domcontentloaded",
                })
                .catch(() => {});
            // Wait for the first likers rows. A post with no likes never shows any,
            // so this is allowed to time out (handled as "empty" below).
            await this.page
                .waitForSelector(SELECTORS.likersRow, {
                    timeout: TIMING.listWaitMs,
                })
                .catch(() => {});
            await this.page.waitForTimeout(TIMING.listModalSettleMs);

            if (rateLimitedUrl) throw rateLimit();

            // No rows at all: a zero-like post (or the page didn't render the
            // list). Treat as an empty likers set - reset the accumulator.
            const hasRows = (await this.page.$$(SELECTORS.likersRow)).length > 0;
            if (!hasRows) {
                this.scrolledUsernames = new Set<string>();
                return true;
            }

            const complete = await this.scrollLikersToBottom();
            if (rateLimitedUrl) throw rateLimit();
            return complete;
        } catch (err) {
            if (rateLimitedUrl && !(err instanceof RateLimitError)) {
                throw rateLimit();
            }
            throw err;
        } finally {
            this.page.off("response", onResponse);
        }
    }

    // In-page: the hrefs of the likers rows currently in the DOM. Like
    // collectRowHrefs but NOT scoped to a dialog (the full-page likes list lives
    // under <main>), and it filters out suggestion rows the same way.
    private async collectLikerHrefs(): Promise<string[]> {
        return this.page.evaluate(
            ({ rowSel, linkSel, suggestionSrc }) => {
                const suggestionRe = new RegExp(suggestionSrc, "i");
                const collect = (root: Element) =>
                    Array.from(root.querySelectorAll<HTMLAnchorElement>(linkSel))
                        .map((a) => a.getAttribute("href") || "")
                        .filter(Boolean);
                const rows = Array.from(
                    document.querySelectorAll<HTMLElement>(rowSel)
                );
                const out: string[] = [];
                for (const row of rows) {
                    if (suggestionRe.test(row.innerText || "")) continue;
                    out.push(...collect(row));
                }
                return out;
            },
            {
                rowSel: SELECTORS.likersRow,
                linkSel: SELECTORS.listRowLink,
                suggestionSrc: TEXT.suggestionRow.source,
            }
        );
    }

    // Returns every liker captured from the open full-page likes list: the union
    // of what was captured while scrolling plus a final read of the DOM.
    async extractLikerUsernames(): Promise<string[]> {
        this.addHrefsToSet(await this.collectLikerHrefs(), this.scrolledUsernames);
        return Array.from(this.scrolledUsernames);
    }

    // Like scrollListToBottom, but for the FULL-PAGE likes list: it finds the
    // scrollable element anywhere in the document (the followers version only
    // looks inside a role="dialog"), and falls back to scrolling the window when
    // there is no inner scroller. Captures rows on every step (the list is
    // virtualized - old rows are dropped as you scroll) into scrolledUsernames.
    private async scrollLikersToBottom(): Promise<boolean> {
        this.scrolledUsernames = new Set<string>();

        // Scrolls the page's real scrollable element (or the window) to the
        // bottom and reports whether it is actually at the bottom. `jiggle` nudges
        // up a bit then down to re-trigger Instagram's lazy loading when stalled.
        const scrollStep = (jiggle: boolean) =>
            this.page.evaluate((jig: boolean) => {
                const scrollers = Array.from(
                    document.querySelectorAll<HTMLElement>("*")
                ).filter((el) => {
                    const oy = getComputedStyle(el).overflowY;
                    return (
                        (oy === "auto" || oy === "scroll") &&
                        el.scrollHeight > el.clientHeight + 50
                    );
                });
                const s = scrollers.sort(
                    (a, b) => b.scrollHeight - a.scrollHeight
                )[0];
                if (s) {
                    if (jig) s.scrollTop = Math.max(0, s.scrollTop - 800);
                    else s.scrollTop = s.scrollHeight;
                    return s.scrollTop + s.clientHeight >= s.scrollHeight - 5;
                }
                // No inner scroller: the page itself scrolls (window).
                const doc = document.scrollingElement || document.documentElement;
                if (jig)
                    window.scrollTo(0, Math.max(0, doc.scrollTop - 800));
                else window.scrollTo(0, doc.scrollHeight);
                return (
                    window.innerHeight + doc.scrollTop >= doc.scrollHeight - 5
                );
            }, jiggle);

        let lastCount = -1;
        let stableRounds = 0;
        let noProgressRounds = 0;
        let sinceJiggle = 0;
        const REQUIRED_STABLE = TIMING.scrollStableRounds;
        const STALL_LIMIT = TIMING.scrollStallRounds;

        for (let i = 0; i < TIMING.scrollMaxRounds; i++) {
            sinceJiggle++;
            const didJiggle = noProgressRounds > 0 && sinceJiggle >= 3;
            if (didJiggle) {
                await scrollStep(true);
                await this.page.waitForTimeout(TIMING.scrollJiggleMs);
                sinceJiggle = 0;
            }
            const atBottom = await scrollStep(false);
            await this.page.waitForTimeout(TIMING.scrollStepMs);

            this.addHrefsToSet(
                await this.collectLikerHrefs(),
                this.scrolledUsernames
            );

            const loading =
                (await this.page.$$(SELECTORS.loadingSpinner)).length > 0;
            const captured = this.scrolledUsernames.size;
            if (captured !== lastCount) {
                lastCount = captured;
                stableRounds = 0;
                noProgressRounds = 0;
                continue;
            }
            if (loading || !atBottom) {
                stableRounds = 0;
                if (didJiggle) continue;
                noProgressRounds++;
                if (noProgressRounds >= STALL_LIMIT) {
                    logger.info(
                        `Likes list stopped loading new accounts (captured ${captured}); moving on.`
                    );
                    await this.page.waitForTimeout(TIMING.scrollEndSettleMs);
                    return false;
                }
                continue;
            }
            noProgressRounds = 0;
            stableRounds++;
            if (stableRounds >= REQUIRED_STABLE) {
                await this.page.waitForTimeout(TIMING.scrollEndSettleMs);
                return true;
            }
        }
        logger.warn("Likes-list scroll safety limit reached; continuing.");
        return false;
    }

    // -------------------------------------------------------------- unfollow

    async waitForFollowButton(): Promise<void> {
        await this.page.waitForSelector(SELECTORS.followButton);
    }

    // Whether the profile shows the "page not available" message. Uses an
    // IMMEDIATE query ($$ returns [] at once when absent) instead of
    // locator.textContent(), which auto-waits up to the default timeout (30s) -
    // on a normal profile the element never appears, so that wait used to stall
    // every review profile by 30 seconds.
    async isProfileUnavailable(): Promise<boolean> {
        const els = await this.page.$$(SELECTORS.unavailableText);
        if (els.length === 0) return false;
        const text = (await els[0]!.textContent().catch(() => null)) ?? "";
        return TEXT.unavailable.test(text);
    }

    // True when Instagram is showing its "Action Blocked" / "Try again later"
    // dialog. The caller must stop acting and back off when this is true.
    async isActionBlocked(): Promise<boolean> {
        const texts = await this.page
            .locator(SELECTORS.dialog)
            .allInnerTexts()
            .catch(() => [] as string[]);
        return texts.some((t) => TEXT.actionBlocked.test(t));
    }

    // Current label of the main follow button ("Following"/"Siguiendo" when you
    // follow them, "Follow"/"Seguir" when you don't). Resilient: returns "" if
    // the button isn't there yet or the node detaches mid re-render, so callers
    // that poll it never crash.
    async followButtonLabel(): Promise<string> {
        try {
            // Instagram renders MORE THAN ONE `button._aswp` on a profile: the
            // real follow button AND others (notably the bio's external-link
            // button, e.g. "coarmi.com.ar y 1 más", which comes FIRST in the
            // DOM). So don't just take the first - scan them all and return the
            // one whose text is an actual follow-state word (Siguiendo / Seguir
            // / Solicitado / ...). innerText is used on purpose (it excludes the
            // hidden <svg><title> and skips display:none placeholder copies).
            return await this.page.evaluate(
                ({ sel, followingSrc, notFollowingSrc }) => {
                    const following = new RegExp(followingSrc, "i");
                    const notFollowing = new RegExp(notFollowingSrc, "i");
                    const btns = Array.from(
                        document.querySelectorAll<HTMLElement>(sel)
                    );
                    for (const b of btns) {
                        const t = (b.innerText || "").trim();
                        if (t && (following.test(t) || notFollowing.test(t)))
                            return t;
                    }
                    return "";
                },
                {
                    sel: SELECTORS.followButton,
                    followingSrc: TEXT.following.source,
                    notFollowingSrc: TEXT.notFollowing.source,
                }
            );
        } catch {
            return "";
        }
    }

    // True when the follow button shows a PENDING request (private account you
    // asked to follow, not yet accepted). Clicking it cancels the request - it
    // does NOT open the unfollow dialog - so the unfollow flow skips these.
    async isRequestPending(): Promise<boolean> {
        return TEXT.requested.test(await this.followButtonLabel());
    }

    // True when you currently follow this account (button says Following /
    // Siguiendo / Requested). Used as the pre-check before unfollowing, so a
    // stale CSV never makes us act on someone we don't actually follow.
    async isFollowing(): Promise<boolean> {
        return TEXT.following.test(await this.followButtonLabel());
    }

    // Waits until the follow button shows a DEFINITIVE label - a following
    // state ("Siguiendo"/"Requested") or a not-following state ("Seguir") -
    // instead of reading it once while it's still a blank placeholder. Right
    // after a profile loads Instagram paints an empty button for a beat, and
    // reading it too early wrongly looked like "not following" (which then
    // dropped the account from the CSV as a false "already-not-following").
    // Returns the settled state, or "unknown" if it never became readable
    // within timeoutMs - callers must NOT assume anything from "unknown".
    async waitForFollowState(
        timeoutMs: number = TIMING.followStateTimeoutMs
    ): Promise<"following" | "not-following" | "unknown"> {
        const deadline = Date.now() + timeoutMs;
        for (;;) {
            const label = await this.followButtonLabel();
            if (label) {
                if (TEXT.following.test(label)) return "following";
                if (TEXT.notFollowing.test(label)) return "not-following";
            }
            if (Date.now() >= deadline) return "unknown";
            await this.page.waitForTimeout(TIMING.buttonPollIntervalMs);
        }
    }

    // The real follow button to act on: the `button._aswp` whose text is a
    // follow-state word (`matcher`). Other `button._aswp` on the page - above
    // all the bio's external-link button - must NOT be clicked, so we filter by
    // text instead of taking `.first()`.
    private followButton(matcher: RegExp) {
        return this.page
            .locator(SELECTORS.followButton)
            .filter({ hasText: matcher })
            .first();
    }

    // Opens the follow-button menu and confirms the unfollow action. Targets
    // the button currently showing a following-state label.
    async clickUnfollow(): Promise<void> {
        await this.followButton(TEXT.following).click();
        await this.page.waitForSelector(SELECTORS.unfollowConfirm);
        await this.page.locator(SELECTORS.unfollowConfirm).last().click();
    }

    // Clicks the "Follow"/"Seguir" button. Following has no confirmation dialog.
    async clickFollow(): Promise<void> {
        await this.followButton(TEXT.notFollowing).click();
    }

    // Instagram shows NO popup after follow/unfollow - the button simply flips
    // its label. These poll that label (the real ground truth) until it reaches
    // the target state, or give up after timeoutMs and return false.
    private async waitForButtonState(
        matcher: RegExp,
        timeoutMs: number
    ): Promise<boolean> {
        const deadline = Date.now() + timeoutMs;
        for (;;) {
            const label = await this.followButtonLabel();
            if (label && matcher.test(label)) return true;
            if (Date.now() >= deadline) return false;
            await this.page.waitForTimeout(TIMING.buttonPollIntervalMs);
        }
    }

    // Confirms an unfollow took effect: button flipped to "Follow"/"Seguir".
    async waitUntilNotFollowing(timeoutMs = TIMING.actionConfirmTimeoutMs): Promise<boolean> {
        return this.waitForButtonState(TEXT.notFollowing, timeoutMs);
    }

    // Confirms a follow took effect: button flipped to "Following"/"Siguiendo"
    // (or "Requested"/"Solicitado" for private accounts).
    async waitUntilFollowing(timeoutMs = TIMING.actionConfirmTimeoutMs): Promise<boolean> {
        return this.waitForButtonState(TEXT.following, timeoutMs);
    }

    // A reliable-only snapshot of the relationship, read from the open profile,
    // for the review consistency check. Each field is "yes"/"no" only when there
    // is POSITIVE evidence; "unknown" when the page doesn't make it certain (so
    // callers never "correct" a list on a weak reading):
    //   iFollow      - do I follow them? (follow-button state)
    //   theyFollowMe - do they follow me? ("Follow back" label, or the chip)
    async relationshipSnapshot(
        timeoutMs: number = TIMING.followStateTimeoutMs
    ): Promise<{
        iFollow: "yes" | "no" | "unknown";
        theyFollowMe: "yes" | "no" | "unknown";
    }> {
        const state = await this.waitForFollowState(timeoutMs);
        const iFollow =
            state === "following" ? "yes" : state === "not-following" ? "no" : "unknown";
        const label = await this.followButtonLabel();

        let theyFollowMe: "yes" | "no" | "unknown" = "unknown";
        if (TEXT.followsBack.test(label)) {
            // "Follow back" only shows when they already follow me.
            theyFollowMe = "yes";
        } else if (iFollow === "no" && TEXT.notFollowing.test(label)) {
            // A plain "Follow" (not "Follow back") means they do NOT follow me.
            theyFollowMe = "no";
        } else if (iFollow === "yes") {
            // When I follow them the button can't tell; use the "Follows you"
            // chip. Its absence is inconclusive, so only "yes" is definite.
            theyFollowMe = (await this.followsYou()) ? "yes" : "unknown";
        }
        return { iFollow, theyFollowMe };
    }

    // ---------------------------------------------------------- remove follower

    // True when this profile shows the "Follows you" / "Te sigue" chip, i.e. the
    // account currently follows you. Resilient: returns false if it can't read
    // the header (callers must not treat false as hard proof on its own).
    async followsYou(): Promise<boolean> {
        const texts = await this.page
            .locator("header")
            .allInnerTexts()
            .catch(() => [] as string[]);
        return texts.some((t) => TEXT.followsYou.test(t));
    }

    // Instagram's native "Remove follower" lives in YOUR OWN followers list, as
    // an inline "Suprimir"/"Eliminar"/"Remove" button on each row - NOT in the
    // other profile's "..." menu. So removals are driven from the followers
    // modal: open it (openFollowersForRemoval), scroll through it (scrollListStep
    // / visibleListUsernames), and remove a row by username (removeFollowerFromRow).

    // Opens YOUR followers list ready for removals: navigates to your profile,
    // opens the followers modal and waits for its first rows. Unlike
    // openFollowersList it does NOT pre-scroll to the bottom (removals scroll it
    // incrementally). Throws RateLimitError if Instagram 429s the list fetch or
    // degrades it to the "Suggestions for you" fallback.
    async openFollowersForRemoval(username: string): Promise<void> {
        await this.openProfile(username);

        let rateLimitedUrl: string | null = null;
        const onResponse = (resp: Response) => {
            try {
                if (resp.status() === 429 && LIST_FETCH_URL.test(resp.url())) {
                    rateLimitedUrl = resp.url();
                }
            } catch {
                /* ignore malformed response events */
            }
        };
        this.page.on("response", onResponse);
        try {
            await this.page.waitForSelector(SELECTORS.followersLink, {
                timeout: TIMING.listWaitMs,
            });
            await this.page.click(SELECTORS.followersLink);
            await this.page
                .waitForSelector(SELECTORS.listUsernameLinks, {
                    timeout: TIMING.listWaitMs,
                })
                .catch(() => {});
            await this.page.waitForTimeout(TIMING.listModalSettleMs);
            if (rateLimitedUrl || (await this.isSuggestionsFallback())) {
                throw new RateLimitError(
                    "Instagram rate-limited your followers list (429 / 'Suggestions for you'). Wait a few hours before trying again."
                );
            }
        } finally {
            this.page.off("response", onResponse);
        }
    }

    // Usernames of the rows CURRENTLY in the open followers modal (suggestion
    // rows filtered out, same as the scraper). Because the list is virtualized,
    // this is only what's rendered right now - scroll to see more.
    async visibleListUsernames(): Promise<string[]> {
        const set = new Set<string>();
        this.addHrefsToSet(await this.collectRowHrefs(), set);
        return Array.from(set);
    }

    // Scrolls the open list modal down one step. Returns whether it reached the
    // bottom. Mirrors the scroller-finding logic used by the full scrape scroll.
    async scrollListStep(): Promise<boolean> {
        const atBottom = await this.page.evaluate((dialogSel: string) => {
            const dialog = document.querySelector(dialogSel);
            if (!dialog) return true;
            const scrollers = Array.from(
                dialog.querySelectorAll<HTMLElement>("*")
            ).filter((el) => {
                const oy = getComputedStyle(el).overflowY;
                return (
                    (oy === "auto" || oy === "scroll") &&
                    el.scrollHeight > el.clientHeight + 50
                );
            });
            const s = scrollers.sort(
                (a, b) => b.scrollHeight - a.scrollHeight
            )[0];
            if (!s) return false;
            s.scrollTop = s.scrollHeight;
            return s.scrollTop + s.clientHeight >= s.scrollHeight - 5;
        }, SELECTORS.listDialog);
        await this.page.waitForTimeout(TIMING.scrollStepMs);
        return atBottom;
    }

    // Scrolls the open list modal back to the top (start of a fresh pass).
    async scrollListReset(): Promise<void> {
        await this.page.evaluate((dialogSel: string) => {
            const dialog = document.querySelector(dialogSel);
            if (!dialog) return;
            const scrollers = Array.from(
                dialog.querySelectorAll<HTMLElement>("*")
            ).filter((el) => {
                const oy = getComputedStyle(el).overflowY;
                return (
                    (oy === "auto" || oy === "scroll") &&
                    el.scrollHeight > el.clientHeight + 50
                );
            });
            const s = scrollers.sort(
                (a, b) => b.scrollHeight - a.scrollHeight
            )[0];
            if (s) s.scrollTop = 0;
        }, SELECTORS.listDialog);
        await this.page.waitForTimeout(TIMING.scrollStepMs);
    }

    // Removes one follower by clicking the inline Remove button on THEIR row in
    // the open followers modal, then confirming. The row must be currently
    // rendered (scroll to it first). Returns:
    //   "removed"        -> clicked remove, confirmed, and the row's button is gone
    //   "not-in-list"    -> the row has no Remove button (deactivated/private, or
    //                       not really a follower row); nothing to click
    //   "action-blocked" -> Instagram's action-block dialog appeared
    //   "failed"         -> clicked but it didn't confirm (button still there)
    async removeFollowerFromRow(
        username: string
    ): Promise<"removed" | "not-in-list" | "action-blocked" | "failed"> {
        const row = this.page
            .locator(SELECTORS.listRow)
            .filter({ has: this.page.locator(`a[href="/${username}/"]`) })
            .first();
        const rowButton = () =>
            row
                .locator('[role="button"], button')
                .filter({ hasText: TEXT.removeFollowerRowButton })
                .first();

        const btn = rowButton();
        try {
            await btn.waitFor({
                state: "visible",
                timeout: TIMING.buttonPollIntervalMs * 4,
            });
        } catch {
            if (await this.isActionBlocked()) return "action-blocked";
            return "not-in-list";
        }
        await btn.scrollIntoViewIfNeeded().catch(() => {});
        await btn.click().catch(() => {});

        // The confirm dialog is the one that has BOTH a Cancel button and a
        // Remove button (the followers list rows have a Remove button but no
        // Cancel, so this tells the two apart). Click its Remove button.
        const confirmDialog = this.page
            .locator(SELECTORS.dialog)
            .filter({
                has: this.page
                    .locator('button, [role="button"]')
                    .filter({ hasText: TEXT.cancel }),
            })
            .filter({
                has: this.page
                    .locator('button, [role="button"]')
                    .filter({ hasText: TEXT.removeFollowerRowButton }),
            })
            .last();
        await confirmDialog
            .locator('button, [role="button"]')
            .filter({ hasText: TEXT.removeFollowerRowButton })
            .last()
            .click({ timeout: TIMING.actionConfirmTimeoutMs })
            .catch(() => {
                /* no confirm dialog (some builds remove inline) - verify below */
            });

        if (await this.isActionBlocked()) return "action-blocked";

        // Verify: the row's Remove button should be gone now.
        await this.page.waitForTimeout(TIMING.scrollEndSettleMs);
        const stillThere = await rowButton()
            .count()
            .catch(() => 0);
        return stillThere > 0 ? "failed" : "removed";
    }
}
