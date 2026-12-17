# Music redesign: a TIDAL-style Music page and music that never stops

Date: 2026-12-17. Status: design, waiting for approval.

## Why

The music player people reach from Apps (`/misc/musicplayer/`, a fork of Monochrome in the 55gms/assets repo) looks bad and searches badly. The owner wants a Music page that is a real part of 55GMS: in the navbar, laid out like TIDAL's web player but in 55GMS's own style, with playlists, liked songs, and synced lyrics. Music must keep playing with **no gap at all** while the visitor moves around the site, and while a game is running.

Success is a visitor who starts a playlist on Music, goes to Games, opens a game, plays it, and hears the song continue the whole time. They can control it from a small player in the corner, and find their playlists on any computer they sign in on.

## Goals

- A Music page at `/music`, linked from the navbar on every page, with Home ("For you"), Explore, Search, Collection, playlist, album and artist views.
- Playback that survives every in-site navigation without a pause: no reload, no re-buffering.
- A full player bar on the Music page and a small floating player on every other page.
- A full-screen lyrics view with synced lyrics where they exist.
- Playlists, liked songs, saved albums, followed artists and recently played stored on the 55GMS account.
- The old player's playlists imported once into the account.
- Each song is the official studio recording, with its real title, artists, album, and the album's real cover. It is never a music video thumbnail.
- Search that finds the song people mean ("drake one dance" finds One Dance by Drake).
- Covers served by id from the server's disk, public, with no query string, so Bunny keeps one copy for everyone.

## Non-goals

- Sharing playlists with other users or making them public.
- Any change to existing themes' colours. The Legacy theme's background `#5e7594` must stay exactly as it is.
- A rewrite of the site into a single-page framework.
- Changing how audio is resolved and relayed (yt-dlp, tickets, the disk cache). Those stay as built in #467/#468.

## Anti-goals (would be failure even if it "works")

- A page swap that breaks any existing page: settings that stop saving, a chat that opens two sockets, games that no longer load, ads that stop filling.
- A Music page that "looks like AI": emoji icons, gradient placeholder art, boxes inside bordered boxes, decorative glow, accent colour used as decoration.
- Navigation that feels slower than today's full page loads.

## What exists today

- **Backend** (`routes/music.js`, `services/music/*`, see `docs/music.md`): YouTube Music metadata through `youtubei.js`; audio through yt-dlp, sealed in per-account tickets at `/api/music/stream/<ticket>`; a disk cache on the Netcup server (`services/music/store.js`). Every JSON route needs a signed-in account. Covers are `/api/music/artwork/<base64 of the Google URL>` and need a `?k=` key that is per account and per hour.
- **Search** (`ytmusic.search`) asks YouTube Music for one type only (`songs`, `albums` or `artists`). This drops the top result and the artist and album matches. Tested 2026-12-17: `drake one dance` returns a "Fortnite Amapiano Remixx" by another uploader first, and the real One Dance does not appear. `taylor swift` returns no artist and a random mix of songs.
- **Lyrics** are plain text from YouTube Music.
- **The site** is plain HTML pages (18 in `static/` plus `misc/play/index.html` and `misc/media/*.html`), each a full page load. `assets/js/script.js` loads on every page. Most page scripts are IIFEs. `games.js` (14) and `chat.js` (24) declare top-level `const`/`let`/`class`. `settings.js`, `games.js`, `apps.js`, `motd.js` and `randomSentence.js` start on `DOMContentLoaded`, as do parts of `script.js`. `index.html` (9) and `settings.html` (11) call global functions from inline `on…=` handlers.
- **about:blank mode** already runs the whole site inside a full-screen iframe (`script.js`), and the panic key uses `window.top`.
- **The old player** keeps playlists in `localStorage["monochrome-playlists"]` (`[{id, name, createdAt, updatedAt, tracks: [...]}]`, with tracks that are old TIDAL objects or new YouTube ones) and recent albums/artists in `monochrome-recent-activity`. It has no liked songs. It lives on the same origin, so the new page can read both.

## Approaches considered (navigation)

1. **A shell page holds the player, with the site in a full-size frame.** Every page works unchanged, but games sit one frame deeper (fullscreen, top-window checks).
2. **Swap pages without reloading.** Catch in-site link clicks, fetch the next page, swap its content in, run its scripts, and leave the player where it is. There are no extra frames, and it's the fastest, but every page assumes a fresh start.
3. **Rebuild the site as one React app.** Persistence comes naturally, but it means rewriting all of 55GMS.

**Chosen: 2**, by the owner, who asked that it be made faster and more efficient without breaking anything. How it stays safe is the "Page swap" section below. A page the swap cannot handle safely falls back to a normal load and never breaks.

## Look (decided with mockups)

**Music page.** The 55GMS navbar on top with a new Music link (Lucide `music` icon). Under it is one rounded panel (radius 14px, same side margins as the navbar) holding a sidebar (about 236px) and the content area, then the full player bar in its own rounded panel at the bottom.

- Sidebar: Home, Explore, Search, Collection ›, then "Playlists" with ＋ (new) and sort, then Liked songs (an accent-tinted square with a filled heart) and the playlists with their covers and song counts. The playlist currently playing has its name in the accent colour.
- Home ("For you" tab, with Explore beside it, and a rounded search field at the top right): a 3×2 grid of quick tiles (Liked songs, playlists, Top 100 · US) → **Recently played** as a 3-column list (cover, title, artist, ⋯) → **Your mixes** row of 5 square cards → Top 100.
- Explore: charts (US, global) and YouTube Music's moods and genres, each opening a list of playlists.
- Search: a Top result card, then Songs, Albums and Artists rows.

**Colours follow the visitor's theme.** Music adds no theme. Every music colour is derived from the active theme's `--site-bg`, `--site-text`, `--site-muted` and `--site-accent`:

```css
--music-panel: color-mix(in srgb, var(--site-bg) 82%, #000);
--music-side: color-mix(in srgb, var(--site-bg) 74%, #000);
--music-raise: color-mix(in srgb, var(--site-text) 7%, transparent);
--music-raise-2: color-mix(in srgb, var(--site-text) 12%, transparent);
--music-dim: color-mix(in srgb, var(--site-muted) 82%, transparent);
```

AMOLED-style themes (`--site-bg` black) get a 1px border on the panels, because black mixed with black gives no separation. Style rules:

- The accent colour marks only something active or yours: the Music tab, the song that's playing, likes, the lyrics button while open, and the floating player's progress line. The play button is plain white (the text colour) with a dark glyph.
- Line icons from Lucide (inline SVG), never emoji.
- Covers have small radii (3–6px). Song text is 14px weight 500 with the artist in dim 13px. Section titles are 20px bold. Sections are separated by shade and spacing, not borders.

Mockups: `.superpowers/brainstorm/3910176-1797528006/content/music-look-v2.html` and `player-lyrics.html` (local only, not committed).

**Player on other pages.** A small floating card in the bottom-left corner (about 360px wide), shown only while something is playing or paused. It has the cover, title and artist, back/play/skip, and a 3px accent progress line along its bottom edge. Clicking the cover opens the lyrics view, and clicking the title goes to Music. It can shrink to just the cover, and that choice is remembered. It hides while a game is fullscreen and on pages excluded from swapping. The page layout never changes for it.

**Lyrics view.** Opened from the cover or the lyrics button in either player, and covers the whole site, navbar included. The background is the current album cover, blurred (about 70px) at about 55% opacity, over a gradient of `--music-side` that darkens to the right. On the left is a 400px cover with the title and "artist · album" under it. On the right are synced lines: the current one large and white (about 38px bold), the ones already sung faded, the coming ones dimmer, and the list masked at top and bottom. Clicking a line seeks to it. Plain (unsynced) lyrics scroll as text with a small "Lyrics not synced" note. Tabs at the top right are Up next, Similar and Lyrics, plus a collapse chevron. The full player bar runs along the bottom.

**Small screens (under 860px, where the navbar already changes layout).** The sidebar becomes a row of tabs, and the full bar drops shuffle, repeat and volume.

## Page swap (site-wide navigation)

A new script, `static/assets/js/swap.js`, loaded once by every page right after `script.js`. It turns in-site navigation into content swaps.

### Which clicks it takes

It takes a left click, with no modifier keys, on an `<a>` whose URL is same-origin, has no `target` or `download`, isn't a hash-only change, and whose path is a **swap page**: `/`, `/g`, `/a`, `/s`, `/-`, `/m`, `/music` and `/music/*`, `/chat`, `/c`, `/profile`, `/premium`, `/login`, `/signup`, `/handles`, `/choose-handle`, `/d`, `/privacy`, `/misc/play/` and `/misc/media/*.html`. It also takes `popstate` and programmatic navigations the site does itself (for example `window.location.href = app.url` in `apps.js`), through `GMSSwap.go(url)`, which the builder points those call sites at. Game cards (`games.js`, `game-page.js`) are already `<a>` links; `apps.js` sets `window.location.href` and must call `GMSSwap.go` instead.

**Excluded (normal load):** `/b` (the proxy browser), `/embed.html`, `/stream/*`, `/admin`, game documents under `/misc/<folder>/`, and any external URL. Leaving to an excluded page stops the music. The player saves its position so the next page offers to resume.

### Speed

- **Prefetch on intent:** after 65ms of hover, or immediately on `pointerdown`/`touchstart`, fetch the page's HTML. Keep up to 8 fetched pages in memory for 60 seconds. A click usually finds the page already fetched.
- **Preload the next page's styles** in parallel with the fetch, and swap only after they've loaded, so there's no flash of unstyled content.
- **Shared things never reload:** `script.js`, `nav.css`, `style.css`, fonts, Font Awesome, the socket.io library and SweetAlert are recognised by URL (ignoring `?v=`) and kept. Catalogue JSON already fetched (`g.json` and others) stays in the HTTP cache. The builder may add an in-memory cache in `readCatalogue` callers.
- **One frame:** parse with `DOMParser`, then swap `<main>`, the page's non-shared `<link rel=stylesheet>` and `<style>`, `<title>` and `<meta name=description>` in one task. Use the View Transitions API for a short cross-fade where supported, and skip it under `prefers-reduced-motion`.
- **Scroll:** scroll to the top on a new navigation and restore the saved position on Back/Forward.

### Keeping pages from breaking

Each swapped-in page runs inside a **page scope** that `swap.js` sets up and tears down:

- While a page's scripts run and for its lifetime, `swap.js` records what the page registers: `setInterval`, `setTimeout`, `requestAnimationFrame`, listeners added to `window` and `document`, and `MutationObserver`/`ResizeObserver`/`IntersectionObserver` instances. On leaving, it clears and removes them all. Listeners on elements inside the old `<main>` are dropped along with the elements.
- `DOMContentLoaded` and `load` listeners a page script adds while the document is already loaded are queued, and called once that page's scripts have run. So `settings.js`, `games.js`, `apps.js`, `motd.js` and `randomSentence.js` start as they do today.
- **Scripts:** a page's external scripts that aren't shared run fresh on every visit (inserted as new `<script>` elements, in document order, awaiting each). Inline scripts are run the same way.
- **Top-level `const`/`let`/`class` collide on a second run.** `games.js` and `chat.js` are converted to IIFEs. They must keep their global functions (anything an inline handler or another script calls) on `window`. Any other script with top-level lexical declarations is converted the same way. The builder audits every script that a swap page loads, `misc/media/*` included.
- **`GMSPage.onLeave(fn)`** lets a page clean up what `swap.js` can't see. `chat.js` disconnects its socket, and media pages stop their players. Game iframes are destroyed when the old `<main>` is removed.
- **`script.js` per-page work** (the navbar active state, tab cloak and title, ad slots, cloud saves start, premium refresh, play tracking) is split into a function that runs on first load and again after every swap. The once-only parts (theme, fetch wrapper, panic key) stay once only.
- **Ads:** after a swap, the new page's `[data-55gms-ad]` slots are passed to the ad embed's fill call the same way a first load fills them. The builder confirms with the gms-ads embed that slots can be added after load.
- **Safety net:** if fetching, parsing or running a page's scripts throws, `swap.js` logs it and does a normal navigation to that URL. A page can opt out by putting `<meta name="gms-swap" content="off">` in its head.
- **Build:** `swap.js` goes through the `javascript` stage like other app scripts. Its global names stay readable (global renaming is already off). The `asset-version` stage's `?v=` rewriting means "same script" must be compared by path without the query.

### The play page

`/misc/play/` is a swap page, so music plays during games. `game-page.js` lays out its grid from the window size and listens to `resize`. On leave, its listeners are removed by the scope and its frame is removed with `<main>`. The floating player sits above the grid (`z-index` above the game frame) and hides while the game is fullscreen (`fullscreenchange`).

## Player core

`static/assets/js/music-player.js` (plain ES module, imported once per tab by `swap.js` through `GMSSwap.music()`: at boot when a saved session exists, otherwise when the Music page or a play button first asks for it).

- One `<audio>` element appended to `<body>` (outside `<main>`, so swaps never touch it).
- Queue with shuffle and repeat (off/all/one), up-next from `recommendations` when the queue runs out.
- Playback follows `docs/music.md` "Playing a track": `source` → `alternate` on 403 → renew the ticket after `expires` → `fresh=1` on 403/404, resuming at the same time.
- Media Session API (lock screen and media keys: title, artist, artwork, play/pause/next/previous/seek).
- State (queue, index, position, volume, shuffle, repeat) is saved to `sessionStorage` every few seconds and on `pagehide`. After a real reload or an excluded page, the floating player comes back paused at the saved position. Autoplay rules mean it never restarts by itself.
- Global `GMSMusic` with `play(tracks, index)`, `toggle()`, `next()`, `prev()`, `seek()`, `queue`, `on(event, fn)`. The Music page and the floating player use only this.
- The floating player and lyrics view are built by `music-mini.js` and `music-lyrics.js` (same rules), and appended to `<body>`. The full bar on `/music` is part of the Music page and also uses `GMSMusic`.
- Requires sign-in like the API does. Signed-out visitors see the Music page with a sign-in prompt, and the floating player never appears for them.

## Music page

`static/music.html` served at `/music` and `/music/*` (new entries in `index.js` page routes; `/m` stays Media). Its own small router handles `/music`, `/music/explore`, `/music/search?q=` (client-side only; the API call uses the path form), `/music/collection`, `/music/liked`, `/music/playlist/<id>`, `/music/album/<id>` and `/music/artist/<id>`. It uses `history.pushState` like the swap does, so Back works across both. Scripts are plain ES modules directly in `static/assets/js/` named `music-*.js` (the build's `javascript` stage reads only that folder, not subfolders); they import each other with a literal `?v=N` that is bumped on change. Styles are in `static/assets/css/music.css`.

The navbar gets a Music link on every page (`static/*.html`, `misc/play/index.html`, `misc/media/*.html`). The build's `html` stage drops it, like `/chat`, when music is not available (no accounts or no `ADMIN_TOKEN_SECRET`; add a `music` entry to `utils/features.js`). The Apps card for the old player points to `/music`, and `/misc/musicplayer/` redirects to `/music` once the import has shipped.

## Account library (backend)

New tables (created by `setup-db.js` and a safe-to-rerun `scripts/add-music-library.js`, schema in `services/music/librarySchema.js`):

| Table | Holds |
| --- | --- |
| `music_playlists` | `id` (uuid), `user_uuid`, `name`, `position`, `source_id` (old player id, for an import that's safe to re-run), `created_at`, `updated_at` |
| `music_playlist_tracks` | `playlist_id`, `position`, `track_id`, `snapshot` (jsonb), `added_at`, `missing` (bool, for unmatched imports) |
| `music_likes` | `user_uuid`, `track_id`, `snapshot`, `liked_at` |
| `music_saved_albums` | `user_uuid`, `album_id`, `snapshot`, `saved_at` |
| `music_followed_artists` | `user_uuid`, `artist_id`, `snapshot`, `followed_at` |
| `music_history` | `user_uuid`, `track_id`, `snapshot`, `played_at` (keep the last 200 per account) |

A **snapshot** is the track object (id, title, artist, artists, album, albumId, duration, cover, explicit), so a list renders with no per-song lookups.

Routes in `routes/musicLibrary.js`, mounted under `/api/music/library`, session only, `private, no-store`:
`GET /` (sidebar summary), `GET|POST|PATCH|DELETE /playlists[/:id]`, `POST /playlists/:id/tracks`, `DELETE /playlists/:id/tracks/:position`, `PATCH /playlists/:id/order`, `PUT|DELETE /liked/:trackId`, `GET /liked`, `PUT|DELETE /albums/:id`, `PUT|DELETE /artists/:id`, `POST /history`, `GET /history`, `POST /import`. Limits are the builder's call (suggested: 200 playlists, 5,000 songs each, 10,000 likes).

**Liking a song makes it permanent in the disk cache.** `store.js` gains a `markPermanent(id)` that the like route calls. Today only 10 plays make a song permanent.

**Import.** On first load of `/music` while signed in, the page reads `monochrome-playlists` and `monochrome-recent-activity`. If they're not empty and haven't been imported yet (`localStorage["gms-music-imported"]`), it posts them to `/import`. The server matches each old TIDAL track by title, artist and duration (±8s) through search, the way the old player did. Matched tracks are stored with a fresh snapshot. Unmatched ones are kept with `missing = true` and shown greyed out as "Not found". Old recent albums and artists become saved albums and followed artists when they match. The old data in `localStorage` is left as it is. The import is safe to re-run (`source_id`).

## Catalogue, covers, search and lyrics (backend)

### Real songs

- **Song version first.** When a track comes back as a video (`item_type: "video"`, or a music-video type) and YouTube Music has a "song" counterpart (the ATV upload), use the counterpart's id, title, album and cover. This happens everywhere tracks are normalised: search, chart, recommendations, artist popular.
- **Catalogue check.** `services/music/catalog.js` looks up the song on **Deezer's public API** (no key) by title and artist, and accepts a match by ISRC where there is one, else by title, artist and duration within 3s. From it come the canonical title, artists, album, album id, year, explicit flag and the 1000px cover. **MusicBrainz plus the Cover Art Archive** fill gaps Deezer has. Their 1 req/s limit is respected with a queue, and the User-Agent is a generic `55GMS-music/1.0` with the site URL, never a personal contact. Results are cached in `TtlCache` and on disk with the track metadata (`store.js` `meta`).
- **Filling holes.** When search finds the song on Deezer but no YouTube Music result matches it, look it up by "title artist" and choose the best playable upload: the song (ATV) version, then the official video, then any upload whose duration is within 8s and whose title doesn't add remix/slowed/sped up/karaoke/cover/8D unless the query asked for one.

### Covers by id

- New public route `GET /api/music/cover/:kind/:id/:size.jpg`. `kind` is `album` (a YouTube `MPREb_…` id) or `track` (a video id, for songs with no album), and `size` is `300`, `544` or `1000`. There is no query string and no account. It's `public, max-age=31536000, immutable` and still refuses `Sec-Fetch-Site: cross-site`.
- The first request finds the cover (from the catalogue's album art, else the best YouTube Music thumbnail for that album or track), downloads the largest version once, saves it under `store.js` `art/` by kind and id, and writes the three sizes with `sharp` (a new dependency; it is in the owner's usual stack). After that it's served from disk. Covers are kept like played items.
- Track, album and artist objects return `cover`/`art` as these URLs. The old `/artwork/<b64>` and `?k=` key flow are removed from the player. The old routes stay for one release, answering as now, then go.
- Artist pictures use the same scheme with `kind = artist` (`UC…` id).

### Search

- `GET /api/music/search/:q` (the path form only). The query is normalised (Unicode NFC, lowercased, trimmed, whitespace collapsed) before it's base64url-encoded, so different spellings share one Bunny copy. Old `?q=&type=` forms are redirected to the path form.
- One unfiltered YouTube Music search plus the songs-filtered search, run together, plus the Deezer search. The answer is `{top, tracks, albums, artists}`, where `top` is one song, album or artist.
- Ranking: an exact or near-exact match of title and artist with the query first, then official song versions, then Deezer's ranking (its search is popularity-weighted), then YouTube Music's order. Other people's remixes, slowed or sped-up versions, karaoke, covers and "type beat" uploads are dropped unless the query names them.
- Kept: `public` caching for 30 minutes (as today), and the per-account limits.
- Acceptance examples for the builder: `drake one dance` (top: One Dance, Drake), `taylor swift` (top: the artist), `lil tecca ransom`, `sao paulo zak p`, `blinding lights`, `kendrick humble`.

### Lyrics

- `GET /api/music/lyrics/:id` answers `{synced: [{time, text}] | null, plain: string | null, source}`.
- Synced lyrics come from **LRCLIB** (`/api/get` with track, artist, album and duration from the catalogue, else `/api/search`), with plain text from LRCLIB or YouTube Music as the fallback. Cached 24h on Bunny as today, and on disk with the track.

### Home and Explore data

- **Mixes:** `GET /api/music/library/mixes` (session) chooses up to 5 seeds from the account's most-played artists in `music_history` and returns `{id, title: "<Artist> Mix", artists, cover}`. Opening a mix calls `recommendations/:seed`. With no history, Home shows Top 100 and Explore picks instead.
- **Explore:** `GET /api/music/explore` (public-cacheable, 6h) returns YouTube Music's moods and genres. `GET /api/music/explore/:params` returns that category's playlists. `GET /api/music/playlists/:id` returns a YouTube Music playlist's tracks.

## Order of work

1. **Backend catalogue:** song-version mapping, `catalog.js`, covers by id (public), search rewrite, LRCLIB lyrics, explore and playlist routes. These can ship alone, and the old player benefits.
2. **Account library:** schema, routes, `markPermanent`, import endpoint.
3. **Page swap:** `swap.js`, the `script.js` split, the `games.js`/`chat.js` IIFE conversions, the onLeave hooks and the ads refill. These ship with no music changes, and every page is checked by hand.
4. **Player core and floating player and lyrics view.**
5. **Music page,** the navbar link on all pages, the feature flag, the Apps card, then the `/misc/musicplayer/` redirect.

Each step is a commit series on its own branch and PR, merged with a rebase.

## Constraints

- Plain HTML/JS in `static/`, no new build tool. Follow `CLAUDE.md`'s build notes: bump `?v=` where a page isn't rebuilt (`misc/play/index.html`, `misc/media/*`), keep global function names used by inline handlers, and new catalogue fetches use `readCatalogue`.
- The server is Fastify (`index.js`). Routes follow `routes/music.js`'s patterns (`data`/`sources` preHandlers, Redis-shared limits).
- Bunny strips cookies, so the player sends `X-GMS-Session` (already handled by the `script.js` fetch wrapper for `/api/music/*`).
- No personal details in requests to Deezer, MusicBrainz or LRCLIB.
- No tests unless asked (owner's standing instruction). Each step is checked by hand in a browser.
- Prettier runs in CI.

## Left to the builder

- Exact limits for library routes, the history cap, and the TTLs for catalogue matches.
- The ranking weights in search, as long as the acceptance examples pass.
- How the ad embed is told about new slots after a swap (confirm the API in gms-ads).
- The exact list of scripts that need IIFE conversion, from the audit.
- Empty, loading and error states, in the same visual rules.
- Whether to keep a tiny in-memory catalogue cache across swaps.
