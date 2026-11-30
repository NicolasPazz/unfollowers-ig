// ===========================================================================
//  Single source of truth for everything that depends on Instagram's markup.
//
//  Instagram ships obfuscated, frequently-changing CSS classes. When a run
//  stops finding an element, this is the ONLY file that should need updating.
// ===========================================================================

export const SELECTORS = {
    // Logged-out signal: the login screen. Instagram uses name="email" for the
    // user field and name="pass" for the password, inside <form id="login_form">.
    // Older variants (username / loginForm) are covered too.
    loggedOut:
        'form#login_form, form#loginForm, input[name="pass"], input[name="password"], input[name="email"][autocomplete~="username"], input[name="username"]',

    // Profile list links. Instagram no longer uses /username/followers/ hrefs;
    // the links are now <a href="#" role="link"> distinguished only by their
    // text ("seguidores"/"followers", "seguidos"/"following"). Matched by text,
    // tolerant to Spanish/English. ("seguidos" is not a substring of
    // "seguidores", and "following" is not a substring of "followers", so the
    // two never collide.)
    followersLink:
        'a[role="link"]:has-text("seguidores"), a[role="link"]:has-text("followers")',
    followingLink:
        'a[role="link"]:has-text("seguidos"), a[role="link"]:has-text("following")',

    // Any modal/dialog root. Used both for the followers/following list and to
    // detect Instagram's "Action Blocked" dialog.
    dialog: 'div[role="dialog"]',

    // The followers/following modal root (same element as `dialog`, named for
    // the list-scraping call sites).
    listDialog: 'div[role="dialog"]',

    // Profile links inside the modal (each row has two with the same href: the
    // avatar and the username). We read the username from the href, which is a
    // real /username/ URL - far more stable than Instagram's obfuscated classes.
    // Deduping and filtering happen in extractListUsernames().
    listUsernameLinks: 'div[role="dialog"] a[role="link"][href^="/"]',

    // Per-row wrapper inside the modal (same class in the real list and in the
    // rate-limited "Suggestions" fallback). Used to read one row at a time so we
    // can skip suggestion rows by their subtitle text.
    listRow: 'div[role="dialog"] div.x1qnrgzn',

    // A profile link inside a single list row (read relative to that row, hence
    // no dialog prefix). Its href is the stable source of each username.
    listRowLink: 'a[role="link"][href^="/"]',

    // Loading spinner shown while the list is still fetching more rows.
    // aria-label is localized, so match both Spanish and English UIs.
    loadingSpinner:
        'svg[aria-label="Cargando..."], svg[aria-label="Loading..."]',

    // Follow / unfollow controls on a profile page. The label is read from the
    // button's own text (see followButtonLabel()), not a separate node, because
    // Instagram nests and renders it inconsistently across profiles.
    followButton: "button._aswp",
    unfollowConfirm:
        "div.html-div.xdj266r.x14z9mp.xat24cr.x1lziwak.xexx8yu.xyri2b.x18d9i69.x1c1uobl.x9f619.xjbqb8w.x78zum5.x15mokao.x1ga7v0g.x16uus16.xbiv7yw.x1uhb9sk.x1plvlek.xryxfnj.x1iyjqo2.x2lwn1j.xeuugli.xdt5ytf.xqjyukv.x1cy8zhl.x1oa3qoh.x1nhvcw1",

    // Container of the "page not available" message.
    unavailableText: "span.x4zkp8e",

    // The "..." options button in a profile header. Instagram renders it as an
    // svg with a localized aria-label inside a clickable button/div; match the
    // clickable wrapper first (clicking the bare svg can miss), then the svg as a
    // fallback. Opening it reveals Report / Block / ... / Remove follower.
    profileOptionsButton:
        'div[role="button"]:has(svg[aria-label="Opciones"]), div[role="button"]:has(svg[aria-label="Options"]), button:has(svg[aria-label="Opciones"]), button:has(svg[aria-label="Options"]), svg[aria-label="Opciones"], svg[aria-label="Options"]',

    // Clickable entries inside an open menu/dialog (used to find the
    // "Remove follower" item by its text - see TEXT.removeFollower).
    menuItem: 'div[role="dialog"] [role="button"], div[role="dialog"] button',

    // A row in the post "likes" list. Navigating straight to /p/<code>/liked_by/
    // renders the likers as a FULL PAGE inside <main> (not a role="dialog" modal
    // like the followers list), so this is NOT scoped to a dialog. Same row class
    // as the followers modal, matched under either container.
    likersRow: 'main div.x1qnrgzn, div[role="dialog"] div.x1qnrgzn',

    // Links to your own posts/reels in the profile grid (ghost detection reads
    // these to enumerate every post, then scrapes each post's likers). Each grid
    // cell is an <a href="/<user>/p/<code>/"> or ".../reel/<code>/"; we read the
    // href (the stable shortcode) rather than Instagram's obfuscated classes.
    // Scoped to <main> so the nav/suggestions rails don't contribute stray links.
    postGridLinks: 'main a[href*="/p/"], main a[href*="/reel/"]',
} as const;

// Text matchers for Instagram's own labels/messages, tolerant to the UI
// language (Spanish / English) so detection works without the user noticing.
export const TEXT = {
    // "You follow them" states. Includes the pending follow-request label a
    // PRIVATE account shows after you ask to follow: Instagram renders this as
    // "Solicitado" or "Pendiente" (ES) / "Requested" or "Pending" (EN) depending
    // on the UI variant - all mean the request is in and must count as following.
    following: /^(siguiendo|following|solicitado|requested|pendiente|pending)/i,
    // Just the PENDING follow-request state (a private account you asked to
    // follow that hasn't accepted). It counts as "following" above, but clicking
    // it cancels the request rather than opening the unfollow dialog - so the
    // unfollow flow detects this and skips instead of hanging on a dialog that
    // never appears.
    requested: /^(solicitado|pendiente|requested|pending)/i,
    notFollowing: /^(seguir|follow)/i,
    // The follow button offers to follow them BACK, which only appears when THEY
    // already follow you. Distinguishes "Seguir también"/"Follow back" (they
    // follow me) from a plain "Seguir"/"Follow" (they don't). Checked before
    // notFollowing, since "Seguir" is a prefix of "Seguir también".
    followsBack: /seguir tambi[eé]n|follow back/i,
    unavailable: /no está disponible|isn't available|not available/i,

    // Instagram's "Action Blocked" / "Try again later" dialog - the signal that
    // we must stop acting right now. Matches the distinctive phrases in both
    // Spanish and English (avoids generic words like "límite" to prevent false
    // positives from unrelated UI text).
    actionBlocked:
        /acci[oó]n bloqueada|action blocked|try again later|vuelve a intentarlo m[aá]s tarde|int[eé]nta(?:lo)? de nuevo m[aá]s tarde|we restrict certain activity|restringimos cierta actividad/i,

    // Empty-state shown when the real followers/following list failed to load
    // (e.g. a 429 on friendships): Instagram shows this + "Suggestions for you"
    // instead of the real data. Reliable "this load failed" marker.
    listEmptyState:
        /ver[áa]s a todas las personas|you['’]?ll see all the (people|accounts)|aquí\s*verás/i,

    // Subtitle that marks a SUGGESTION row (never present on a real follower /
    // following row), so such rows can be filtered out of the extraction.
    suggestionRow:
        /sugerencias?\s+para\s+ti|siguen esta cuenta|sigue esta cuenta|suggested for you|follows? you|followed by/i,

    // The "Remove follower" entry inside the profile "..." options menu (makes
    // the account stop following you, without blocking and without changing who
    // you follow). Tolerant to the Spanish / English wording.
    removeFollower: /eliminar seguidor|quitar seguidor|remove follower/i,

    // The confirm button in the "Remove this follower?" dialog that follows.
    removeConfirm: /^(eliminar|suprimir|quitar|remove)$/i,

    // The inline Remove button on each row of YOUR OWN followers list, and the
    // confirm button in the dialog it opens. Instagram's Spanish UI labels it
    // "Suprimir" on some builds and "Eliminar" on others, so match both.
    removeFollowerRowButton: /^(suprimir|eliminar|quitar|remove)$/i,

    // The Cancel button. Only the confirm dialog has one (the followers-list
    // rows don't), so it's how we tell that dialog apart from the list itself.
    cancel: /^(cancelar|cancel)$/i,

    // The "Follows you" / "Te sigue" chip shown on a profile that follows you.
    // Used to verify a removal took effect (the chip disappears).
    followsYou: /te sigue|follows you/i,
} as const;

// The GET request that actually loads a followers/following list. A 429 on THIS
// is a reliable "Instagram rate-limited the real list" signal and means we
// should back off for hours. It deliberately does NOT match the separate
// /api/v1/friendships/show_many/ POST (per-row follow-button state), which 429s
// easily and independently of the list and must be ignored.
export const LIST_FETCH_URL =
    /\/api\/v1\/friendships\/\d+\/(followers|following)\//i;

// The GET request that actually loads a post's "likes" list (ghost detection).
// A 429 on this is the reliable "Instagram rate-limited the likers list" signal,
// analogous to LIST_FETCH_URL for followers/following. The media id is numeric.
export const LIKERS_FETCH_URL = /\/api\/v1\/media\/\d+\/likers\//i;

// Instagram endpoints the automation relies on.
export const IG = {
    home: "https://www.instagram.com/",
    profile: (username: string) => `https://www.instagram.com/${username}/`,
    graphql: "https://www.instagram.com/graphql/query",
} as const;
