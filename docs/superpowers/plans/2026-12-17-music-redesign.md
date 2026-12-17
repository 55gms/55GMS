# Music Redesign Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A TIDAL-style Music page at `/music` with account playlists, real songs and covers, working search and synced lyrics, plus music that keeps playing across every in-site navigation.

**Architecture:** Five parts, each its own branch and PR, merged with a rebase in this order: (1) catalogue backend, (2) account library, (3) page swap, (4) player core with the floating player and lyrics, (5) the Music page. Parts 1–3 don't depend on each other, so part 3 can run alongside 1–2. Part 4 needs 1 and 3. Part 5 needs everything.

**Tech Stack:** Fastify, Sequelize raw SQL on Postgres, youtubei.js, Deezer public API, MusicBrainz + Cover Art Archive, LRCLIB, sharp (new), plain HTML + classic scripts + ES modules in `static/`.

**Spec:** `docs/superpowers/specs/2026-12-17-music-redesign-design.md`

## Global Constraints

- **No automated tests and none run** (the owner's standing instruction). Each task ends with a hand check: `curl` against `STATIC_ROOT=static node .` or a browser, with the exact output that counts as passing.
- Commits are semantic (`feat:`, `fix:`, `chore:`, `docs:`), made as each task lands. PRs are merged with a rebase.
- Work in worktrees, never the shared `/home/jiayang/code/55GMS` checkout. Branch each part from the latest `origin/main`.
- New front-end scripts go directly in `static/assets/js/` as `music-*.js` or `swap.js`. The build reads no subfolders. Modules import each other with a literal `?v=N`.
- Every music colour derives from `--site-bg`, `--site-text`, `--site-muted`, `--site-accent`. No existing theme value changes. Legacy `--site-bg: #5e7594` is untouched.
- Icons are inline Lucide SVG. No emoji, gradient placeholder art or decorative borders.
- Accent only on: the Music tab, the playing song, likes, the open lyrics button, and the mini player's progress line. The play button is `--site-text` with a dark glyph.
- Outbound requests to Deezer, MusicBrainz, CAA and LRCLIB send `User-Agent: 55GMS-music/1.0 (+https://55gms.com)` and no account data.
- Cacheable music answers put every input in the path. Covers are public with no query string. Everything else stays account-only.
- Pages not rebuilt (`misc/play/index.html`, `misc/media/*.html`) get their `?v=` bumped by hand when a script they load changes.
- Update `docs/music.md` and `CLAUDE.md` tables in the task that changes the thing they describe.

## Review Focus

1. **Leaving a page that holds resources:** chat (socket), the play page (game iframe, `resize` listeners, cloud-save timers), media pages (video players). After swapping away, nothing from the old page should still run: no socket in the Network tab, no interval firing. Pinned by the Part 3 Task 3 check "leave chat/play/media and inspect".
2. **Back/Forward through a mix of swap and excluded pages** (`/g` → `/b` → Back → `/music/album/x` → Back): each step must show the right page, and none may be blank or doubled. Pinned in Part 3 Task 3 and Part 5 Task 2.
3. **A song whose ticket expires mid-song during a long game** (more than 20 minutes on the play page): it must renew and carry on with no audible gap or restart. Pinned in Part 4 Task 1.
4. **Searches with accents, typos and odd casing** (`São Paulo`, `SAO  PAULO`, `taylr swift`): they must share a cache entry when equal after cleanup, and still give sensible top results. Pinned in Part 1 Task 4.
5. **A public cover URL with a made-up id** (`/api/music/cover/album/MPREb_zzzzzzzzzzz/300.jpg`, or 10,000 random ids): it must be refused cheaply (404, negative-cached) without an upstream call storm. Pinned in Part 1 Task 3.

---

# Part 1 — Catalogue backend (branch `feat/music-catalogue`)

### Task 1: Prefer the song version of every track

**Files:**
- Modify: `services/music/ytmusic.js` (`normaliseTrack`, `search`, `chart`, `recommendations`, `artist`)

**Interfaces:**
- Produces: `normaliseTrack(item, extra)` adds `videoType: "song" | "video"`. Also `export async function preferSongs(tracks: Track[]): Promise<Track[]>`, which swaps each `videoType === "video"` track for its song counterpart where one exists, keeps order, and drops duplicates by id.
- Produces: `async function songCounterpart(videoId): Promise<Track|null>`, disk-cached with `kept("counterpart:<id>", 30 days)`.

- [ ] **Step 1:** In `normaliseTrack`, set `videoType` to `"video"` when `item.item_type === "video"` or `item.music_video_type` matches `/OMV|UGC|OFFICIAL_SOURCE_MUSIC/`, else `"song"`.
- [ ] **Step 2:** Implement `songCounterpart`. Use `client.music.getUpNext(videoId)`, then the first content item. If it is a `PlaylistPanelVideoWrapper` with a `counterpart` whose `music_video_type` is ATV, normalise that. Otherwise return `null`. Negative-cache `null` too.
- [ ] **Step 3:** Run `preferSongs` over the results of `search` (songs), `chart`, `recommendations` and `artist().popular`, at most 6 lookups in parallel.
- [ ] **Step 4: Check.** `STATIC_ROOT=static node .`, sign in, then `curl -s -H "X-GMS-Session: $S" localhost:8080/api/music/chart/us | jq '[.tracks[].videoType] | group_by(.) | map({(.[0]): length}) | add'`. Expected: `"song"` is at least 90 of 100.
- [ ] **Step 5: Commit.** `feat(music): play the song version of tracks that came back as videos`

### Task 2: Catalogue lookups (Deezer, then MusicBrainz)

**Files:**
- Create: `services/music/catalog.js`
- Modify: `services/music/ytmusic.js` (enrich normalised tracks), `docs/music.md`

**Interfaces:**
- Produces: `export async function deezerSearch(query: string, limit = 10): Promise<CatalogTrack[]>`
- Produces: `export async function matchTrack({title, artist, duration, isrc}): Promise<CatalogTrack|null>`
- Produces: `export async function albumArtUrl({artist, album}): Promise<string|null>` (1000px or larger)
- `CatalogTrack = {title, artists: string[], album, year, explicit, isrc, duration, coverUrl, deezerId, rank}`

- [ ] **Step 1:** Write `deezerSearch` against `https://api.deezer.com/search?q=` using the advanced form `artist:"…" track:"…"` when both are known. Map `album.cover_xl` to `coverUrl`. Run a queue of at most 40 requests per 5 seconds, and cache results 24h in a `TtlCache` and in `store.writeJson("deezer:<q>", …, {played:false})`.
- [ ] **Step 2:** Write `matchTrack`. Accept a match by ISRC (from `https://api.deezer.com/track/<id>` when needed), else by normalised title equality, at least one shared artist, and a duration within 3s. Fall back to MusicBrainz `https://musicbrainz.org/ws/2/recording?query=…&fmt=json` (queue at 1 req/s), with covers from `https://coverartarchive.org/release-group/<id>/front-1200`.
- [ ] **Step 3:** In `track()` and `album()`, fill `title`, `artists`, `album`, `year`, `explicit` and the cover source from `matchTrack` when it returns a match. Keep the YouTube id. List results (search, chart) are not enriched one by one. Search does its own merge in Task 4.
- [ ] **Step 4: Check.** `node -e 'import("./services/music/catalog.js").then(async c=>console.log(await c.matchTrack({title:"One Dance",artist:"Drake",duration:174})))'`. Expected: `album: "Views"`, an `isrc` starting `USCM5`, and a `coverUrl` on `cdn-images.dzcdn.net`.
- [ ] **Step 5: Commit.** `feat(music): check songs against Deezer and MusicBrainz for real titles, albums and covers`

### Task 3: Public covers by id, saved on disk

**Files:**
- Create: `services/music/covers.js`
- Modify: `routes/music.js` (new route), `services/music/ytmusic.js` (`normaliseTrack`/`Album`/`Artist` emit new URLs), `index.js` (Bunny public caching for `/api/music/cover/`), `static/assets/js/script.js` (shared-route regex gets `cover`), `package.json` (`sharp`), `docs/music.md`

**Interfaces:**
- Produces: `export function coverPaths(kind: "album"|"track"|"artist", id: string): {cover: string, art: string, big: string}`, giving `/api/music/cover/<kind>/<id>/300.jpg`, `/544.jpg` and `/1000.jpg`.
- Produces: `export function rememberSource(kind, id, upstreamUrl): void`. It's called during normalisation, and writes `store.writeJson("cover-src:<kind>:<id>", {url}, {played:false})` once per id per worker.
- Produces: `export async function sendCover(req, res, kind, id, size): Promise<void>`
- Route: `GET /api/music/cover/:kind/:id/:file`, where `file` matches `^(300|544|1000)\.jpg$`. Public, with no preHandler.

- [ ] **Step 1:** Add `sharp` to `package.json` and run `npm install`.
- [ ] **Step 2:** Implement `sendCover`. Validate `kind` and `id` (`album`: `^MPREb_[\w-]{6,40}$`; `track`: the existing `videoId` rule; `artist`: `^UC[\w-]{22}$`), and refuse `crossSite(req)`. If `art/<kind>-<id>-<size>.jpg` exists in the store, `store.sendFile` it with `public, max-age=31536000, immutable`. Otherwise, under a per-id in-flight lock, find the source in this order: `cover-src` → catalogue `albumArtUrl` → YouTube Music lookup by kind. Download the largest image, write all three sizes as JPEG q82 with `sharp`, and send. A miss with no source writes a negative marker (`cover-none:<kind>:<id>`, 1 day) and answers 404 with `public, max-age=3600`. Misses that need an upstream lookup count against `utils/rateLimit.js` per IP: 60 per minute.
- [ ] **Step 3:** Switch `normaliseTrack`, `normaliseAlbum` and `normaliseArtist` to `coverPaths(...)`. Tracks use `album` when `albumId` is set, else `track`. Each calls `rememberSource` with the best thumbnail URL it saw. Keep `/artwork/*` routes unchanged for the old player.
- [ ] **Step 4:** Make Bunny-cacheable public headers apply to `/api/music/cover/` in `index.js` (beside the existing `bunnyMusicRequest` logic), and add `cover` to the shared regex in `script.js:25`.
- [ ] **Step 5: Check.** `curl -sI localhost:8080/api/music/cover/album/<an album id from search>/544.jpg` gives `200`, `content-type: image/jpeg` and `cache-control: public, max-age=31536000, immutable`, with no cookie or session sent. A second request is served from disk (no upstream fetch in the log). `curl -sI …/cover/album/MPREb_zzzzzzzzzzzz/300.jpg` gives `404`, and repeating it 100 times makes at most 1 upstream lookup (count `cover lookup` log lines). With `-H "Sec-Fetch-Site: cross-site"`, the answer is `403`.
- [ ] **Step 6: Commit.** `feat(music): serve covers publicly by album, track or artist id from disk`

### Task 4: Search that finds the song people mean

**Files:**
- Create: `services/music/search.js`
- Modify: `routes/music.js` (new `/search/:q`; old forms kept for the old player), `docs/music.md`

**Interfaces:**
- Produces: `export function normaliseQuery(q: string): string` (NFC → lowercase → trim → collapse whitespace → at most 200 chars)
- Produces: `export async function searchAll(q: string): Promise<{top: {type: "track"|"album"|"artist", item}, tracks: Track[], albums: Album[], artists: Artist[]}>`
- Route: `GET /api/music/search/:q`, where `:q` is the base64url of `normaliseQuery(q)`, with `data` preHandler and `public` 30 min. If the decoded query isn't already normalised, it answers `301` to the normalised path.

- [ ] **Step 1:** `searchAll` runs these in parallel: the unfiltered `client.music.search(q)` (its top-result shelf, plus songs/albums/artists shelves), the songs-filtered search, and `deezerSearch(q, 15)`.
- [ ] **Step 2:** Rank tracks by this tuple, highest first: (title and artist both appear in the query after normalising, 0/1); `videoType === "song"`; Deezer rank of the matching Deezer track (matched by title and artist), else 0; YouTube order (lower is better). Drop tracks whose title has `/\b(remix|slowed|sped ?up|nightcore|karaoke|instrumental|cover|8d|reverb|type beat)\b/i`, or whose artist doesn't match any Deezer artist for that title, unless the query contains the same word. For a Deezer hit with no YouTube track, look it up with the songs search `"<title> <artist>"` and take the first song within 8s of its duration (Task 1's `preferSongs`).
- [ ] **Step 3:** `top` is the artist when the query equals an artist name from the results (after normalising). Otherwise it's the first ranked track, or the album when the query equals an album title plus artist.
- [ ] **Step 4: Check.** For each query, `curl -s -H "X-GMS-Session: $S" localhost:8080/api/music/search/$(node -e 'console.log(Buffer.from(process.argv[1]).toString("base64url"))' "<q>") | jq '{top: .top.type, t: (.top.item.title // .top.item.name), a: .top.item.artist}'`. Expected:
  - `drake one dance` → `track`, `One Dance`, artist containing `Drake`
  - `taylor swift` → `artist`, `Taylor Swift`
  - `lil tecca ransom` → `track`, `Ransom`, `Lil Tecca`
  - `sao paulo zak p` → `track`, `são paulo`
  - `blinding lights` → `track`, `Blinding Lights`, `The Weeknd`
  - `kendrick humble` → `track`, `HUMBLE.`
  - Also: `São Paulo` and `SAO  PAULO` give the same normalised path (one redirects, `301`).
- [ ] **Step 5: Commit.** `feat(music): one search with a top result, catalogue ranking and junk filtering`

### Task 5: Synced lyrics

**Files:**
- Create: `services/music/lyrics.js`
- Modify: `routes/music.js` (`/lyrics/:id` answers the new shape), `services/music/ytmusic.js` (`lyrics` becomes the plain fallback), `docs/music.md`

**Interfaces:**
- Produces: `export async function lyricsFor(id): Promise<{synced: {time: number, text: string}[] | null, plain: string | null, source: "lrclib"|"youtube"|null}>`
- Produces: `export function parseLrc(text): {time, text}[]` (`time` in seconds, sorted, blank lines kept as `""`)

- [ ] **Step 1:** `lyricsFor` gets the track (catalogue-enriched title, artist, album, duration). It calls `https://lrclib.net/api/get?track_name=&artist_name=&album_name=&duration=`, then `/api/search?track_name=&artist_name=` (taking the first result within 3s), then YouTube Music plain. It caches like today (24h public plus `kept`).
- [ ] **Step 2: Check.** `curl … /api/music/lyrics/<One Dance id> | jq '.source, (.synced|length), .synced[5]'`. Expected: `"lrclib"`, at least 30, and an object with a numeric `time`.
- [ ] **Step 3: Commit.** `feat(music): synced lyrics from LRCLIB with plain lyrics as the fallback`

### Task 6: Explore and YouTube Music playlists

**Files:**
- Modify: `services/music/ytmusic.js`, `routes/music.js`, `docs/music.md`

**Interfaces:**
- Route `GET /api/music/explore` → `{categories: [{title, params, color}]}`, `data`, public 6h.
- Route `GET /api/music/explore/:params` → `{title, playlists: [{id, title, subtitle, cover, art}]}`, public 6h.
- Route `GET /api/music/playlists/:id` (YouTube Music playlist `VL…`/`PL…`/`RDCLAK…` ids) → `{playlist: {id, title, subtitle, cover, art}, tracks}`, public 6h. Tracks go through `preferSongs`.

- [ ] **Step 1:** Implement them with `client.music.getExplore()` and a browse of `FEmusic_moods_and_genres` (through `client.actions.execute("/browse", {browseId, params, client: "YTMUSIC"})` if youtubei.js has no helper), plus `client.music.getPlaylist(id)`. Playlist covers use `coverPaths("track", <first track id>)`.
- [ ] **Step 2: Check.** `curl … /api/music/explore | jq '.categories|length'` gives more than 10. Opening one `params` gives more than 5 playlists, and opening a playlist gives more than 10 tracks with `videoType: "song"` mostly.
- [ ] **Step 3: Commit, push, open the PR.** `feat(music): explore moods and genres and open YouTube Music playlists`. PR title: `feat(music): real songs, public covers by id, better search and synced lyrics`.

---

# Part 2 — Account library (branch `feat/music-library`)

### Task 1: Tables and the feature switch

**Files:**
- Create: `services/music/librarySchema.js`, `scripts/add-music-library.js`
- Modify: `setup-db.js`, `utils/features.js`, `index.js`, `CLAUDE.md` (commands + backend table)

**Interfaces:**
- Produces: `MUSIC_LIBRARY_SCHEMA: string[]`, `ensureMusicLibrarySchema(sequelize)` (same advisory-lock pattern as `services/digdigSchema.js`, with its own lock number).
- Produces: `features.music`, true when the Postgres account backend is on and `ADMIN_TOKEN_SECRET` is set. `configuredFeatures()` reports it, so the build can drop links.

- [ ] **Step 1:** Write the six tables exactly as in the spec's table, with `user_uuid VARCHAR(255) NOT NULL REFERENCES users(uuid) ON DELETE CASCADE`. Primary keys: `music_likes (user_uuid, track_id)`, `music_saved_albums (user_uuid, album_id)`, `music_followed_artists (user_uuid, artist_id)`, `music_playlist_tracks (playlist_id, position)` with `ON DELETE CASCADE` to `music_playlists`, `music_history (id BIGSERIAL)` with an index on `(user_uuid, played_at DESC)`, and `music_playlists` unique on `(user_uuid, source_id)` where `source_id` is not null.
- [ ] **Step 2:** In `index.js`, when `features.music` is on, ensure the schema (logging and carrying on if it fails, like digdig), then register `routes/musicLibrary.js` at `/api/music/library` before `proxyRoutes`.
- [ ] **Step 3: Check.** `node scripts/add-music-library.js` prints `ok:` for each statement, twice in a row with no error. `\dt music_*` in psql lists 6 tables.
- [ ] **Step 4: Commit.** `feat(music): add the account library tables and the music feature switch`

### Task 2: Library service and routes

**Files:**
- Create: `services/music/library.js`, `routes/musicLibrary.js`
- Modify: `services/music/store.js` (`markPermanent`), `docs/music.md`

**Interfaces:**
- `store.markPermanent(kind: "audio"|"art"|"meta", name: string): Promise<void>`
- `library.summary(uuid) → {playlists: [{id, name, count, covers: string[≤4], updatedAt}], liked: {count}, albums: number, artists: number}`
- `library.getPlaylist(uuid, id) → {playlist: {id, name, count, covers, updatedAt}, tracks: [{position, track, addedAt, missing}]}`
- `createPlaylist(uuid, name, tracks?)`, `renamePlaylist(uuid, id, name)`, `deletePlaylist(uuid, id)`, `addTracks(uuid, id, tracks)`, `removeTrack(uuid, id, position)`, `moveTrack(uuid, id, from, to)`
- `like(uuid, track)`, `unlike(uuid, trackId)`, `liked(uuid, {before?, limit=100})`, `saveAlbum`, `unsaveAlbum`, `followArtist`, `unfollowArtist`, `addHistory(uuid, track)`, `history(uuid, limit=50)`
- Routes (all `player("data")`-style session preHandler, all `private, no-store`): `GET /`, `GET /playlists/:id`, `POST /playlists`, `PATCH /playlists/:id`, `DELETE /playlists/:id`, `POST /playlists/:id/tracks`, `DELETE /playlists/:id/tracks/:position`, `PATCH /playlists/:id/order` (`{from, to}`), `GET /liked`, `PUT /liked/:trackId` (body: track), `DELETE /liked/:trackId`, `PUT|DELETE /albums/:id`, `PUT|DELETE /artists/:id`, `POST /history`, `GET /history`.
- Limits: 200 playlists per account, 5,000 tracks per playlist, 10,000 likes, history trimmed to 200 on insert, names 1–100 characters. A body track is validated to the snapshot fields only (id passes `videoId`, strings at most 300 characters, `cover` must start with `/api/music/cover/`).

- [ ] **Step 1:** Implement them in raw SQL. Positions are dense, starting at 0. Remove and move run in a transaction that renumbers. `like` also calls `store.markPermanent("audio", playId-style name for the track)` and `("meta", …)`, matching how `store.play` names items.
- [ ] **Step 2: Check (curl with a session).** Create a playlist `test`, add 3 tracks, move 2→0, remove 1, and `GET` it: the tracks are in the expected order with positions 0,1. `PUT /liked/<id>`, then `ls $MUSIC_CACHE_DIR/permanent | grep` the id: present. A request with no session gets `401 {"error":"sign_in"}`.
- [ ] **Step 3: Commit.** `feat(music): playlists, likes, saved albums, followed artists and history on the account`

### Task 3: Import from the old player, and mixes

**Files:**
- Modify: `services/music/library.js`, `routes/musicLibrary.js`, `docs/music.md`

**Interfaces:**
- `POST /import/playlist` body `{sourceId, name, tracks: LegacyTrack[]}` (at most 5,000) → `{id, matched, missing}`. Running it again with the same `sourceId` returns the existing playlist unchanged.
- `POST /import/recent` body `{albums: [], artists: []}` → `{albums: n, artists: n}`
- `GET /mixes` → `{mixes: [{id: <seed track id>, title: "<Artist> Mix", artists: string[≤3], cover}]}` (at most 5, from the top artists in the last 200 history rows, seeded with that artist's most-played track)
- `library.matchLegacy(t: LegacyTrack): Promise<Track|null>`. If `t.id` passes `videoId`, it is used as is (YouTube-era entries). Otherwise it calls `searchAll("<title> <artist>")` and takes the first track whose duration is within 8s (or the first track if `t.duration` is missing) and whose title matches after normalising.

- [ ] **Step 1:** Implement them, matching with at most 4 lookups in parallel per request. Unmatched tracks are stored with `missing = true` and a snapshot built from the legacy title, artist, album and duration (`id` = `"legacy:" + original id`).
- [ ] **Step 2: Check.** Post a playlist of 3 known songs plus 1 nonsense title: `{matched: 3, missing: 1}`. Post it again: the same `id` and no new rows.
- [ ] **Step 3: Commit, push, open the PR.** `feat(music): import old player playlists and build mixes from listening history`

---

# Part 3 — Page swap (branch `feat/page-swap`)

### Task 1: Split `script.js` into once-only and per-page work, and make page scripts safe to re-run

**Files:**
- Modify: `static/assets/js/script.js`, `static/assets/js/games.js`, `static/assets/js/chat.js`, plus any script found in Step 1
- Modify: `CLAUDE.md` (frontend notes)

**Interfaces:**
- Produces: global `function gmsPageReady()`. It runs everything `script.js` does per page: the `DOMContentLoaded` handlers at `script.js:156` and `:179`, `loadAds`'s slot fill, `startCloudSaves`'s `load` work and `refreshPremium`'s DOM updates. Called once on the first `DOMContentLoaded`, and by `swap.js` after each swap. Running it twice on one page must be harmless.
- Produces: `window.GMSPage = { onLeave(fn) }`, a stub that stores callbacks until `swap.js` takes over.

- [ ] **Step 1: Audit.** For every script loaded by a swap page (the spec's list, plus `misc/media/*.html` and `assets/sj/index.js`, `assets/sj/hiring.js`), record whether it declares top-level `const`/`let`/`class`, starts on `DOMContentLoaded`/`load`, and holds long-lived resources (sockets, intervals, media). Write the table into the commit message.
- [ ] **Step 2:** Wrap `games.js`, `chat.js` and any other script the audit flags in an IIFE. Assign to `window` every name that inline `on…=` handlers or other scripts use (search each page's HTML for `on[a-z]+="` and the other scripts for the names).
- [ ] **Step 3:** In `chat.js`, register `GMSPage.onLeave(() => socket.disconnect())`. In media scripts, register stopping their players.
- [ ] **Step 4: Check.** With no `swap.js` yet, open every swap page with a normal load: no console errors, and settings, chat, games search, apps, media and the play page all work as before.
- [ ] **Step 5: Commit.** `refactor: make page scripts safe to run again and split script.js per-page work`

### Task 2: `swap.js`

**Files:**
- Create: `static/assets/js/swap.js`

**Interfaces:**
- Produces: `window.GMSSwap = { go(url: string, {replace?: boolean}): Promise<void>, native: {setTimeout, setInterval, clearTimeout, clearInterval, requestAnimationFrame, addEventListener: (target, type, fn, opts) => void}, music(): Promise<GMSMusic>, isSwapPage(url): boolean }`
- Produces: `window.GMSPage.onLeave(fn)` (it replaces the stub and adopts the stored callbacks).
- Produces: the event `window.dispatchEvent(new CustomEvent("gms:swap", {detail: {url}}))` after each swap.
- Constants: `SWAP_PATHS` (exactly the spec's list), `SHARED_SCRIPTS` (`/assets/js/script.js`, `/assets/js/swap.js`, `/assets/js/font.js`, `/assets/js/easteregg.min.js`, `/assets/sj/hiring.js`, `/socket.io/socket.io.js`, `cdn.jsdelivr.net/npm/sweetalert2`, `/assets/js/cloud-saves.js`, and `/assets/js/music-*`), `SHARED_STYLES` (`/assets/css/style.css`, `/assets/css/nav.css`, the Font Awesome and Google Fonts URLs), `PREFETCH_DELAY = 65`, `CACHE_MAX = 8`, `CACHE_TTL = 60_000`. Compare URLs by path without the query.

- [ ] **Step 1: Page scope.** Wrap `setTimeout`, `setInterval`, `requestAnimationFrame`, `window/document.addEventListener` and the three observer constructors to record into `currentScope`. Leaving a page runs `onLeave` callbacks, clears and removes everything recorded, and starts a new scope. `DOMContentLoaded`/`load` listeners added while `document.readyState === "complete"` are queued and called after the page's scripts finish. `GMSSwap.native` exposes the unwrapped functions.
- [ ] **Step 2: Clicks and prefetch.** Use one capturing `click` listener (and `pointerdown`/`touchstart`/hover timers for prefetch) on `document`, attached with `native`. Apply the spec's rules for which links are taken. The fetch uses `credentials: "same-origin"` and an `Accept: text/html` header.
- [ ] **Step 3: Swap.** Parse with `DOMParser`. Start loading the new page's non-shared stylesheets and wait for them (timeout 3s). Then, in one task (inside `document.startViewTransition` when available and motion isn't reduced): replace `<main>`, swap the non-shared `<link rel=stylesheet>`/`<style>` elements, `<title>` and `meta[name=description]`, and set the navbar link `aria-current`. Next, run the new page's non-shared scripts in order (external scripts as new elements, awaiting `load`, plus inline ones), then the queued ready listeners, then `gmsPageReady()`, then dispatch `gms:swap`. `pushState`/`replaceState` with `{gmsSwap: true, scroll}`. `popstate` swaps to `location.href` and restores `scroll`.
- [ ] **Step 4: Fallback.** Any error in Steps 2–3 runs `console.error("[swap]", err)` and then `location.assign(url)`. A fetched page whose `<head>` has `meta[name=gms-swap][content=off]`, or whose final URL (after redirects) isn't a swap page, is also loaded normally.
- [ ] **Step 5:** `GMSSwap.music()` dynamic-imports `/assets/js/music-player.js?v=1` once and resolves to its `GMSMusic`. At boot it calls this if `sessionStorage["gms-music-session"]` exists. (The module is created in Part 4, so until then the call is skipped when the file 404s.)
- [ ] **Step 6: Commit.** `feat: swap pages in place so the site keeps state between pages`

### Task 3: Wire `swap.js` into every page, and fix the ads and apps

**Files:**
- Modify: every swap page in `static/*.html`, `static/misc/play/index.html` (bump its `?v=`), `static/misc/media/movie.html`, `static/misc/media/tv.html`, `static/assets/js/apps.js`, `script.js` (ads refill inside `gmsPageReady`), `CLAUDE.md`, `docs/deploy.md` if it lists page scripts

**Interfaces:**
- Consumes: `GMSSwap.go`, `gmsPageReady`.

- [ ] **Step 1:** Add `<script src="/assets/js/swap.js?v=1"></script>` right after `script.js` in each swap page. Excluded pages don't get it.
- [ ] **Step 2:** `apps.js:53` becomes `GMSSwap.isSwapPage(app.url) ? GMSSwap.go(app.url) : (window.location.href = app.url)`.
- [ ] **Step 3:** In `gmsPageReady`, fill new `[data-55gms-ad]` slots with whatever call the embed exposes for slots added after load. Read `utils/ads-edge/` and the embed's docs, and if there's no such call, ask the gms-ads owner before inventing one. The 160x600 rails and play-page boxes must fill after a swap as they do on a first load.
- [ ] **Step 4: Check by hand** (`npm run build && node .`, in Chrome and Firefox):
  - Click through `/` → `/g` → a game → `/a` → `/s` → `/chat` → `/profile` → `/-` → a movie → `/g`. Every page looks and works like a normal load, the console is clean, and the Network tab shows no repeat download of `script.js`/`style.css`.
  - Leave chat: its socket closes (WS frame list ends). Leave the play page: no `resize` handlers from `game-page.js` remain (`getEventListeners(window)`), and no game iframe remains. Leave a movie: the video stops.
  - Back/Forward across `/g` → `/b` → Back → `/a` → Back → Back: the right page every time, none blank or doubled, and scroll is restored.
  - Ads fill after a swap. Settings change the theme and the panic key works after a swap. about:blank mode still works.
  - Hovering a game card and then clicking it: the page appears with no visible wait (the fetch shows `from memory` or finished before the click).
- [ ] **Step 5: Commit, push, open the PR.** `feat: keep pages in one document as you move around 55GMS`

---

# Part 4 — Player core, floating player, lyrics view (branch `feat/music-player`, after Parts 1 and 3)

### Task 1: `music-player.js`

**Files:**
- Create: `static/assets/js/music-player.js`, `static/assets/js/music-api.js`

**Interfaces:**
- `music-api.js` exports `api(path, opts?)` (a fetch to `/api/music/…` that throws `{status, error}`; the `X-GMS-Session` header comes from the `script.js` wrapper), plus `searchPath(q)`, which applies the same normalising rule as the server and encodes base64url.
- `music-player.js` exports and sets `window.GMSMusic`:
  - `play(tracks: Track[], index = 0, context?: {type: "playlist"|"album"|"artist"|"liked"|"search"|"mix"|"chart", id?, title?})`
  - `toggle()`, `pause()`, `next()`, `prev()` (restarts the song if position > 3s), `seek(seconds)`, `setVolume(0..1)`, `setShuffle(bool)`, `setRepeat("off"|"all"|"one")`, `playNext(track)`, `enqueue(tracks)`
  - `state → {track, queue, index, position, duration, playing, buffering, shuffle, repeat, volume, context}`
  - `on(event: "state"|"time"|"track"|"queue"|"error", fn) → off()`
  - `signedIn: boolean`
- Uses only `GMSSwap.native` for timers and listeners.

- [ ] **Step 1:** Create one `<audio preload="auto">` on `<body>`. Follow `docs/music.md` "Playing a track": `source` → on 403 `alternate` (replace the queue entry with the returned track) → renew a ticket 60s before `expires` by preparing the next `source` and switching at the same `currentTime` on `timeupdate` → on an error after expiry or a 410, renew and resume → on 403/404 use `fresh=1` and resume. Queue `recommendations/<last id>` when the queue ends with repeat off.
- [ ] **Step 2:** Set up the Media Session (metadata with the `art` cover, plus action handlers). Post `POST /api/music/library/history` once a song has played 30s. Every 5s and on `pagehide`, save `{queue (ids plus snapshots, capped at 500), index, position, volume, shuffle, repeat, context}` to `sessionStorage["gms-music-session"]`. On load with a saved session, restore it paused.
- [ ] **Step 3: Check.** On `/g`, in the console: `(await GMSSwap.music()).play([<track from /api/music/chart/us>])` plays. Navigate `/g` → `/a` → a game → `/s`: the audio never stops, and `currentTime` keeps rising across swaps. Leave a game playing for over 25 minutes with music on repeat: no gap or restart at the ticket renewal (watch for `source` requests, with the audio still running). Reload: state comes back paused at the same position.
- [ ] **Step 4: Commit.** `feat(music): a site-wide player that keeps playing as you move between pages`

### Task 2: Floating player and lyrics view

**Files:**
- Create: `static/assets/js/music-mini.js`, `static/assets/js/music-lyrics.js`, `static/assets/css/music-player.css`
- Modify: `swap.js` (after `GMSSwap.music()` resolves, import `music-mini.js?v=1`; keep `music-player.css` as a shared style)

**Interfaces:**
- `music-mini.js` exports `mountMini(music: GMSMusic)`, which appends `#gms-mini` to `<body>`. It is hidden on `/music*` (the page has the full bar) and while `document.fullscreenElement` is set. Collapsed state is kept in `localStorage["gms-mini-collapsed"]`.
- `music-lyrics.js` exports `openLyrics(music)` and `closeLyrics()`. `Escape` and the chevron close it. It shows the Up next tab (the queue from `index+1`), Similar (`recommendations/<id>`) and Lyrics.

- [ ] **Step 1:** Build the mini player to the spec's "Player on other pages" (about 360px, bottom-left 20px, `--music-side` at 92% with a 14px blur, a 3px accent progress line, cover/title/artist, back/play/skip). Cover → `openLyrics`, title → `GMSSwap.go("/music")`. The `--music-*` tokens are defined in `music-player.css` on `:root` from the `--site-*` variables, exactly as in the spec.
- [ ] **Step 2:** Build the lyrics view to the spec's "Lyrics view". Highlight the active line from `time` events with a binary search over `synced`, and keep it at about 40% from the top with `scrollTo({behavior: "smooth"})`. Clicking a line calls `seek(line.time)`. A plain-only song shows the text and the note "Lyrics not synced". A song with neither shows "No lyrics for this song".
- [ ] **Step 3: Check by hand** in Legacy, Midnight and AMOLED: the look matches `.superpowers/brainstorm/3910176-1797528006/content/player-lyrics.html` (option B card, plus the lyrics view). Lines follow the song within about 0.3s. A fullscreen game hides the card. Collapsed stays collapsed across swaps and a reload.
- [ ] **Step 4: Commit, push, open the PR.** `feat(music): floating player on every page and a full-screen synced lyrics view`

---

# Part 5 — Music page (branch `feat/music-page`, after Parts 1, 2 and 4)

### Task 1: Route, navbar link, feature gating

**Files:**
- Create: `static/music.html` (shell only: navbar, `<main id="music">`)
- Modify: `index.js` (page routes `/music` and `/music/*` → `music.html`; redirect to `/` when `features.music` is off, the way `disabledPageRedirect` works), `scripts/build/html.js` (drop `a[href="/music"]` when music is off, like `/chat`), every page with a navbar (insert `<a href="/music"><i class="fa-solid fa-music">&nbsp;</i>Music</a>` after Apps), `swap.js` `SWAP_PATHS` already has `/music`
- [ ] **Step 1:** Make the changes. The navbar on `misc/play/index.html` and `misc/media/*.html` gets the link too, with their `?v=` bumped.
- [ ] **Step 2: Check.** With music on, `/music` and `/music/album/x` serve `music.html` (200). With `ADMIN_TOKEN_SECRET` unset, `/music` → 302 `/` and the built pages have no Music link (`grep -L 'href="/music"' dist/current/static/*.html` lists every page).
- [ ] **Step 3: Commit.** `feat(music): add the Music page route and navbar link`

### Task 2: Layout, router and views

**Files:**
- Create: `static/assets/css/music.css`, `static/assets/js/music-app.js`, `static/assets/js/music-views.js`, `static/assets/js/music-bar.js`
- Modify: `static/music.html`

**Interfaces:**
- `music-app.js`: `route(path)` for `/music`, `/music/explore`, `/music/explore/<params>`, `/music/search` (query `q` read client-side only), `/music/collection`, `/music/liked`, `/music/playlist/<id>` (account), `/music/yt/<playlistId>` (YouTube Music playlists and mixes), `/music/album/<id>`, `/music/artist/<id>`. Internal links use `history.pushState` with `{gmsSwap: true}` so `swap.js`'s `popstate` handler hands `/music*` URLs to `route` instead of swapping (add that branch in `swap.js`).
- `music-views.js`: one render function per view, `(el, params) → Promise<void>`, built from small helpers `trackRow(track, i, ctx)`, `card(item)`, `quickTile(item)`, `section(title, viewAllHref, children)`.
- `music-bar.js`: `mountBar(el, music)`, the full bar to the spec.

- [ ] **Step 1:** Build the layout to the spec's "Look" and `music-look-v2.html`: the panel, the 236px sidebar (Home, Explore, Search, Collection ›, Playlists ＋/sort, Liked songs, playlists), the content area (For you/Explore tabs plus a search field at the top right) and the bar. Use the `--music-*` tokens from `music-player.css`, AMOLED borders, and the under-860px layout.
- [ ] **Step 2:** Views:
  - Home: quick tiles (Liked, up to 4 playlists, Top 100 · US) → Recently played (`/library/history`, 3-column) → Your mixes (`/library/mixes`) → Top 100 (`/chart/us`).
  - Explore: `/explore` categories → `/explore/:params` playlists.
  - Search: `/search/:q` with the Top result card and Songs/Albums/Artists rows, debounced 250ms, with `q` kept in the URL via `replaceState`.
  - Album, artist, playlist and liked: a header with a big cover, Play and Shuffle, then a track table (number, title + artist, album, ♡, duration, ⋯).
  - Collection: saved albums, followed artists and playlists.
  - Signed out: one sign-in prompt in the panel, linking `/login`.
- [ ] **Step 3: Check by hand.** Every view loads with real data. Clicking a song plays it with the right context. Back/Forward moves between music views and across to `/g` and back correctly. The look matches the mockup in Legacy, Midnight and AMOLED.
- [ ] **Step 4: Commit.** `feat(music): the Music page with home, explore, search, albums, artists and playlists`

### Task 3: Editing, likes, menus

**Files:**
- Modify: `music-views.js`, `music-app.js`, `music.css`
- [ ] **Step 1:** Add: ＋ to create a playlist (inline name field); rename and delete from the playlist's ⋯ menu; the ⋯ menu on a song (Play next, Add to queue, Add to playlist ›, Go to album, Go to artist, Like/Unlike); drag to reorder in your own playlists (`PATCH /order`); ♡ on rows, the bar and the mini player (`PUT/DELETE /liked`); Save album and Follow artist buttons. All of these update optimistically and roll back with a small toast on error. Missing imported songs show greyed out with "Not found" and don't play.
- [ ] **Step 2: Check by hand.** Every action survives a reload and shows up on a second browser signed into the same account.
- [ ] **Step 3: Commit.** `feat(music): edit playlists, like songs, save albums and follow artists`

### Task 4: Import and retire the old player

**Files:**
- Modify: `music-app.js` (import on first signed-in load), `static/misc/musicplayer/index.html` (replace it with a redirect page to `/music` that keeps `localStorage` untouched), the Apps catalogue entry for Music (`static/assets/json/…`, url `/music`), `docs/music.md`, `CLAUDE.md`
- [ ] **Step 1:** On first load signed in, if `localStorage["gms-music-imported"]` is unset and `monochrome-playlists` or `monochrome-recent-activity` has entries, post each playlist to `/import/playlist` one at a time, then `/import/recent`. Show progress ("Bringing over your playlists… 3 of 7") in the sidebar, then set `gms-music-imported` to the date. Leave the old keys alone.
- [ ] **Step 2: Check.** In a browser with old player playlists (seed `monochrome-playlists` by hand from a real export), open `/music`: they appear in the sidebar with the right names and counts, and unmatched songs are greyed out. A reload doesn't import again. `/misc/musicplayer/` lands on `/music`.
- [ ] **Step 3: Commit, push, open the PR.** `feat(music): bring over old playlists and send the old player to the new Music page`
