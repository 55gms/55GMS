# Page swap

`static/assets/js/swap.js` turns in-site navigation into swaps: a link to another 55GMS page fetches that page, replaces the current page's content in place, and runs its scripts, without loading a new document. What lives outside the page (the music player's `<audio>`, the floating player) keeps running. A page it cannot handle loads normally.

It is the first script in `<head>` of every swap page, before any page script, so it sees everything those scripts register.

## Which pages

Swap pages: `/`, `/g`, `/a`, `/s`, `/-`, `/m`, `/d`, `/chat` and `/chat/<id>`, `/c`, `/profile`, `/premium`, `/login`, `/signup`, `/handles`, `/choose-handle`, `/privacy`, `/music` and `/music/*`, `/misc/play/` and `/misc/media/*.html`. Everything else loads normally: `/b`, `/embed.html`, `/stream/*`, `/admin`, game documents under `/misc/<folder>/`, other sites. A page that redirects somewhere that is not a swap page, or whose `<head>` holds `<meta name="gms-swap" content="off">`, loads normally too.

It takes a left click with no modifier on an `<a>` to a swap page with no `target` or `download`, once the page's own handlers have run (a link they `preventDefault()` stays theirs). Scripts navigate through `GMSSwap.go(url)` (Apps does for in-site apps).

## A swap

1. The page's HTML is fetched (hovering a link for 65 ms, or pressing on it, fetches it early; up to 8 pages are kept for 60 s).
2. Its stylesheets that are not shared load switched off (`media="not all"`), for at most 3 s. They ask for `fetchpriority="high"`: Chrome otherwise fetches a stylesheet whose media does not match at its lowest priority, behind the page's images, and it could miss the 3 s. Hovering a link preloads its page's stylesheets too. A shared stylesheet the current page lacks is added (and waited for) as it is.
3. The old page is left (see "Page scope"), then in one step (a View Transition where supported and motion is not reduced): the old page's styles go and the new ones switch on, the `<title>` and description change, every `<body>` child except `[data-gms-keep]` elements is replaced, and the URL is pushed.
4. The new page's scripts run in document order: external ones as new `<script>` elements (awaited), inline ones inside a `{ }` block (so their `const` and `let` can be declared again on a later visit) with a `sourceURL`. Shared scripts already loaded are skipped.
5. `DOMContentLoaded` and `load` listeners those scripts added are called, then `gmsPageReady()` (`script.js`: tab title and icon, the play page's analytics event, ad slots), then `gms:swap` is dispatched on `window`.

Any error fetching, parsing or running the page logs `[swap]` and loads the URL normally.

Shared, never reloaded: `script.js`, `swap.js`, `font.js`, `easteregg.min.js`, `assets/sj/hiring.js`, socket.io, SweetAlert, `cloud-saves.js` and `music-*.js`; styles `style.css`, `nav.css`, `music-player.css`, Font Awesome and Google Fonts. URLs are compared without their query or `/assets/v/<token>/` prefix, as the build versions asset paths.

Stylesheets must not `@import` from another site: the browser holds the whole sheet back until the import answers, so on a network that blocks or stalls it the page stays blank, or swaps in unstyled after `STYLE_TIMEOUT`. Roboto, Geist and Geist Mono are `@font-face` rules in `style.css` (and `browser.css`) whose files load from jsDelivr at a pinned version; a font file that is slow or blocked only leaves the fallback font showing.

## Page scope

While a page is shown, `swap.js` records what its code registers: `setTimeout`, `setInterval`, `requestAnimationFrame`, listeners on `window` and `document`, and `MutationObserver`, `ResizeObserver` and `IntersectionObserver`. Leaving the page runs its `GMSPage.onLeave(fn)` callbacks, then clears and disconnects all of it. Listeners on elements go with the elements, and so do game and player iframes.

"The page's code" is decided by the call stack: a frame in one of this site's scripts that is not shared, or in the page's inline scripts. Shared and third-party code (the ads embed, analytics, the music player) is left alone. Code that must outlive the page uses `GMSSwap.native` (unwrapped timers and `addEventListener`).

Pages clean up what the scope cannot see with `GMSPage.onLeave(fn)`: `chat.js` disconnects its socket.

## Writing page scripts

- A script may run many times in one document. Wrap it in an IIFE (or have no top-level `const`, `let` or `class`), and put on `window` anything an inline `on…=` handler or another script calls (`chat.js` keeps `initializeChat`).
- Start on `DOMContentLoaded` as usual; it is called after a swap too.
- Close sockets and stop media in `GMSPage.onLeave`.
- A page that must always load normally puts `<meta name="gms-swap" content="off">` in its `<head>`.

## Back and Forward

Each entry `swap.js` makes holds `{gmsSwap: true, scroll}`. On `popstate` it swaps only when the URL shows a different document from the one on screen (`GMSSwap.pageKey`): chat rooms, TV episodes and the Music page's views change the URL within one page and handle Back themselves. Scroll is restored. Back to a page that is not a swap page reloads it.

## API

`window.GMSSwap = {go(url, {replace}), prefetch(url), native, music(), isSwapPage(url), pageKey(url)}`. `prefetch()` fetches a page and preloads its stylesheets and own scripts; hovering a link calls it. `music()` imports `/assets/js/music-player.js` once and resolves to the player; it runs at boot when `sessionStorage["gms-music-session"]` exists.

## The Games page, ahead of the click

`assets/js/games-list.js` holds the game list in `window.GMSGames` for 10 minutes, across swaps. On the homepage, once it is loaded and idle (or at once when a link to `/g` is hovered, focused or touched), it prefetches `/g`, the list and the first 24 covers. With data saver on or a 2G connection, only hovering, focusing or touching does so, and without the covers. When the list is in memory, `games.js` builds the grid with no loading bar.
