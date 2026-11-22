import { Page } from "playwright";
import fs from "fs";
import { logger } from "../logger.ts";
import { COOKIES_PATH } from "../config.ts";
import { SELECTORS, TEXT, IG } from "./selectors.ts";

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
                .waitFor({ state: "visible", timeout: 4000 });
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
        await this.page.waitForTimeout(2000);

        if (await this.isLoggedIn()) {
            logger.info("✅ Valid session (cookies accepted).");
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
    async openProfile(username: string): Promise<void> {
        await this.ensureSession();
        await this.gotoProfile(username);

        await Promise.race([
            this.page.waitForURL(
                new RegExp(`^https://www\\.instagram\\.com/${username}/?$`),
                { timeout: 120000 }
            ),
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
                { timeout: 120000 }
            ),
        ]);

        logger.info("✅ Profile loaded");
        await this.page.waitForTimeout(1000);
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

    async openFollowersList(username: string): Promise<void> {
        await this.openProfile(username);
        await this.openListModal(SELECTORS.followersLink);
    }

    async openFollowingList(username: string): Promise<void> {
        await this.openProfile(username);
        await this.openListModal(SELECTORS.followingLink);
    }

    // Opens a followers/following modal and guards against the "Suggestions for
    // you" rate-limit fallback — but ONLY by the modal's TEXT, never by a 429.
    //
    // Why not 429: the real list loads via GET /api/v1/friendships/{id}/
    // followers|following/, but each visible row also triggers a POST
    // /api/v1/friendships/show_many/ that batch-fetches the follow-button state.
    // That `show_many` POST returns 429 very easily and INDEPENDENTLY of the
    // list, so a 429 there does NOT mean the list is suggestions — Instagram
    // keeps showing the real followers. We don't use those follow states anyway
    // (usernames come from each row's href), so we ignore friendships 429s
    // entirely and decide purely from the fallback UI text + per-row filtering.
    private async openListModal(linkSelector: string): Promise<void> {
        await this.page.waitForSelector(linkSelector, { timeout: 30000 });
        await this.page.click(linkSelector);
        // Wait for the modal's first rows (or the suggestions fallback).
        await this.page
            .waitForSelector(SELECTORS.listUsernameLinks, { timeout: 30000 })
            .catch(() => {});
        await this.page.waitForTimeout(1500);

        // Real fallback signal: the empty-state text ("Aquí verás a todas las
        // personas…") that Instagram shows INSTEAD of the real list when it
        // truly degraded to suggestions. If real rows are present, this is false.
        if (await this.isSuggestionsFallback()) {
            throw new RateLimitError(
                "The list opened as 'Suggestions for you' (no real results) — Instagram's rate-limit fallback. Wait a while and try again."
            );
        }

        await this.scrollListToBottom();

        // If it degraded to the suggestions/empty state while loading more rows,
        // stop. (Individual suggestion rows appended to a real list are dropped
        // by extractListUsernames' per-row text filter instead.)
        if (await this.isSuggestionsFallback()) {
            throw new RateLimitError(
                "The list degraded to 'Suggestions for you' while loading — Instagram rate-limited it mid-scroll. Wait a while and try again."
            );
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

    private async scrollListToBottom(): Promise<void> {
        // Fresh accumulator for this modal: we capture usernames on every scroll
        // step below so virtualized (recycled) rows aren't lost.
        this.scrolledUsernames = new Set<string>();

        // Wait for the modal and its first rows to render.
        await this.page.waitForSelector(SELECTORS.listUsernameLinks, {
            timeout: 30000,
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
        const REQUIRED_STABLE = 8; // ~8 s of no change at the bottom = done

        for (let i = 0; i < 6000; i++) {
            // Every few stalled rounds, jiggle up then back down to wake up
            // Instagram's loader instead of sitting pinned at the bottom.
            if (stableRounds > 0 && stableRounds % 3 === 0) {
                await scrollStep(true);
                await this.page.waitForTimeout(300);
            }
            const atBottom = await scrollStep(false);
            await this.page.waitForTimeout(800);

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
                // New unique users appeared: keep going.
                lastCount = captured;
                stableRounds = 0;
                continue;
            }
            if (loading || !atBottom) {
                // Still fetching, or not truly at the bottom yet.
                stableRounds = 0;
                continue;
            }
            // No new unique users, nothing loading, and we are at the bottom.
            stableRounds++;
            if (stableRounds >= REQUIRED_STABLE) {
                logger.info(
                    `✅ Reached end of scroll (${captured} unique accounts captured, ${count} rows in DOM)`
                );
                await this.page.waitForTimeout(1000);
                return;
            }
        }
        logger.warn(
            "⚠️ Scroll safety limit reached; continuing with what loaded."
        );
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
                linkSel: 'a[role="link"][href^="/"]',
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

    // -------------------------------------------------------------- unfollow

    async waitForFollowButton(): Promise<void> {
        await this.page.waitForSelector(SELECTORS.followButton);
    }

    async isProfileUnavailable(): Promise<boolean> {
        const text =
            (await this.page
                .locator(SELECTORS.unavailableText)
                .textContent()
                .catch(() => null)) ?? "";
        return TEXT.unavailable.test(text);
    }

    // True when Instagram is showing its "Action Blocked" / "Try again later"
    // dialog. The caller must stop acting and back off when this is true.
    async isActionBlocked(): Promise<boolean> {
        const texts = await this.page
            .locator('div[role="dialog"]')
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
            return (
                (await this.page
                    .locator(SELECTORS.followButtonLabel)
                    .first()
                    .textContent({ timeout: 3000 })) ?? ""
            ).trim();
        } catch {
            return "";
        }
    }

    // True when you currently follow this account (button says Following /
    // Siguiendo / Requested). Used as the pre-check before unfollowing, so a
    // stale CSV never makes us act on someone we don't actually follow.
    async isFollowing(): Promise<boolean> {
        return TEXT.following.test(await this.followButtonLabel());
    }

    // Opens the follow-button menu and confirms the unfollow action.
    async clickUnfollow(): Promise<void> {
        await this.page.click(SELECTORS.followButton);
        await this.page.waitForSelector(SELECTORS.unfollowConfirm);
        await this.page.locator(SELECTORS.unfollowConfirm).last().click();
    }

    // Clicks the "Follow" button. Following has no confirmation dialog.
    async clickFollow(): Promise<void> {
        await this.page.click(SELECTORS.followButton);
    }

    // Instagram shows NO popup after follow/unfollow — the button simply flips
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
            await this.page.waitForTimeout(500);
        }
    }

    // Confirms an unfollow took effect: button flipped to "Follow"/"Seguir".
    async waitUntilNotFollowing(timeoutMs = 20000): Promise<boolean> {
        return this.waitForButtonState(TEXT.notFollowing, timeoutMs);
    }

    // Confirms a follow took effect: button flipped to "Following"/"Siguiendo"
    // (or "Requested"/"Solicitado" for private accounts).
    async waitUntilFollowing(timeoutMs = 20000): Promise<boolean> {
        return this.waitForButtonState(TEXT.following, timeoutMs);
    }
}
