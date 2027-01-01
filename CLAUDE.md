# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Commands

```bash
# Run the server (default port 8080)
node .

# Initialize the database (run once before first start)
node setup-db.js

# Add the handle columns to an existing database (safe to re-run)
node scripts/add-handle-columns.js

# Add the avatar column to an existing database (safe to re-run)
node scripts/add-avatar-column.js

# Add the billing column and table to an existing database (safe to re-run)
node scripts/add-billing.js

# Create the Stripe product, prices and portal settings for the key in .env
node scripts/setup-stripe.js

# Add the 1v1.lol account tables to an existing database (safe to re-run)
node scripts/add-1v1.js

# Add the digdig.io gold and skin tables by hand (the server also creates them as it starts; safe to re-run)
node scripts/add-digdig.js

# Add Last Stop Blackjack's chip, item and achievement tables by hand (the server also creates them as it starts; safe to re-run)
node scripts/add-blackjack.js

# Add 8 Ball Pool's league coin, item and achievement tables by hand (the server also creates them as it starts; safe to re-run)
node scripts/add-pool.js

# Clear every 1v1.lol competitive rating back to unranked (dry run; --apply)
node scripts/reset-1v1-ratings.js

# Add the Music page's library tables by hand (the server also creates them as it starts; safe to re-run)
node scripts/add-music-library.js

# Fill in the album and length of library songs saved without them (dry run; --apply)
node scripts/repair-music-albums.js

# Add the per-game cloud save tables to an existing database (safe to re-run)
node scripts/add-game-saves.js

# Fill the learned save-key table from the saves already in the cloud (safe to re-run)
node scripts/learn-save-keys.js

# Read progress again for saves already in the cloud, after adding or changing an adapter (safe to re-run)
node scripts/refresh-save-progress.js

# Split legacy full-browser backups into per-game saves (dry run; --apply, --rollback)
node scripts/migrate-legacy-saves.js

# After adding a game: regenerate the save registry, wire its pages to cloud saves
# and to 55GMS Ads' rewarded SDK (reads the game's files from ../assets)
node scripts/build-save-registry.js && node scripts/add-save-agent.js && node scripts/add-ads-sdk.js

# Put the shared loading screen on Construct 2 and 3 games' pages (--measure also
# opens each on a running copy of the site and records its download size)
node scripts/add-construct-loader.js [--measure http://localhost:8080] [<folder> ...]

# Download a game's hover clip from Poki into static/img/videos/preview/ (the catalog's "preview")
node scripts/poki-preview.js "<Game Name>" [<poki url or slug>]

# Make a key for the music API (prints the key and its MUSIC_API_KEYS entry)
node scripts/create-music-api-key.js <name>

# Install or update yt-dlp at bin/yt-dlp for the music player (deploys install it when missing)
node scripts/setup-yt-dlp.js

# Pin the game pages' jsDelivr URLs to 55gms/assets commits (after pushing game files there)
node scripts/pin-game-assets.js

# Load every catalogue game on the live site and report blocked or missing files
# (runs on GitHub's runners: gh workflow run "Game sweep")
node scripts/sweep-games.js --shard 1/6

# Build the obfuscated copy of static/ into dist/ (CI and every deploy run this)
npm run build

# Check that the build hides what it should (CI runs this after the build)
node scripts/build/check-output.js

# Check a Wisp server: handshake, a public site answers, local addresses are blocked
node scripts/wisp-check.js [ws://127.0.0.1:8080/api/live/]
```

The server serves `STATIC_ROOT` if set, else `dist/current/static` if it exists, else `static/`. So after a local `npm run build`, plain `node .` serves the built copy and edits under `static/` do not show until you rebuild. To serve the sources, run `STATIC_ROOT=static node .` or delete `dist/`.

## Environment Setup

Copy `EXAMPLE.env` to `.env` and fill in:

```
POSTGRES_URL=postgresql://username:password@localhost:5432/55gms_chat
workerAUTH=your_worker_auth_token
PORT=8080
```

The full setup guide and settings list is `docs/setup.md`. Every value is optional. `utils/features.js` decides at boot which optional features run: accounts need their backend (`POSTGRES_URL` with `ACCOUNT_BACKEND=postgres`, or `workerAUTH` for the Worker), and chat needs `POSTGRES_URL` plus accounts. With no `.env`, or one still holding the `EXAMPLE.env` placeholders, the server boots with both off and serves games, apps and the proxy: their API routes and models are never loaded, `/api/*` calls to them return 503 JSON, their pages redirect to `/`, and the build's `html` stage leaves their navbar links (`/chat`, `/profile`) out of the built pages. The build reads the same env as the server (`configuredFeatures()`), so it must run where the server's `.env` is; served straight from `static/`, the links stay and redirect home. Paid premium (`billing`) is a third switch: it needs `STRIPE`, `STRIPE_WEBHOOK_SECRET`, `ADMIN_TOKEN_SECRET` and the Postgres account backend, and with any missing its routes return 503, `/premium` redirects home and the build drops links to `/premium`. Per-game cloud saves (`saves`) are a fourth: they need the Postgres account backend and `ADMIN_TOKEN_SECRET`; without them `/api/saves*` returns 503 and `/profile` falls back to the old full-browser backup card. 1v1.lol on 55GMS accounts (`onev1`) is a fifth: it needs the Postgres account backend, `ADMIN_TOKEN_SECRET` and `MP_SHARED_SECRET` (the same value as the multiplayer server's); without them `/api/1v1/*` returns 503 and the game is guests only. digdig.io's gold and skins (`digdig`) are a sixth, with the same needs; without them `/api/digdig/*` returns 503 and digdig.io is guests only. Last Stop Blackjack's chips, shop and achievements (`blackjack`) have the same needs too; without them `/api/blackjack/*` returns 503 and the game treats everyone as a guest. So does 8 Ball Pool's Lucky Cat league (`pool`: coins, the rival ladder, shop and achievements); without it `/api/pool/*` returns 503 and the game plays everyone as a guest. The Music page's library (`music`) is a seventh: it needs the Postgres account backend and `ADMIN_TOKEN_SECRET`; without them `/api/music/library/*` returns 503. A configured database that cannot be reached is fatal, except in GitHub Codespaces (`CODESPACES=true`), where the server starts without it. `.devcontainer/devcontainer.json` installs dependencies, builds, and runs `node .` in a Codespace.

For chat, run a PostgreSQL instance and `node setup-db.js` after configuring `POSTGRES_URL` to create schema.

## Architecture

**55GMS** is an unblocked-games/proxy site with a real-time chat system. The server is a single Fastify + Socket.IO app (`index.js`).

### Backend layout

| Path                          | Purpose                                                                                                                                                                                                                                                                       |
| ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `index.js`                    | Server entry point — Fastify routes, Socket.IO events, static file serving                                                                                                                                                                                                    |
| `config/database.js`          | Sequelize PostgreSQL connection (pool: max 10)                                                                                                                                                                                                                                |
| `models/`                     | Sequelize ORM models: `Chat`, `Message`, `ChatMember`, `Friend`, `UserStatus`, `User`, `UserSave`, `Subscription`, `GameSave`, `GameSaveVersion`                                                                                                                              |
| `routes/auth.js`              | Login/signup, the handle check and the signup captcha challenge                                                                                                                                                                                                               |
| `utils/captcha.js`            | Self-hosted signup captcha: a signed proof of work bound to the handle                                                                                                                                                                                                        |
| `routes/users.js`             | Premium checks, the legacy full-browser backup (read-only while per-game saves are on)                                                                                                                                                                                        |
| `routes/saves.js`             | Per-game cloud saves API (`/api/saves*`), session-only; see `docs/cloud-saves.md`                                                                                                                                                                                             |
| `services/gameSaves.js`       | Per-game save storage, conflict resolution (higher progress, else latest), history, legacy import, retention                                                                                                                                                                  |
| `services/learnedSaveKeys.js` | Storage names learned from uploads (never values), so a browser finds saves from before the agent ran                                                                                                                                                                         |
| `services/saveBlobs.js`       | Save bytes: gzip in Postgres, or a BunnyCDN storage zone above `SAVE_INLINE_MAX_BYTES`                                                                                                                                                                                        |
| `utils/saveRegistry.js`       | The game id rule, the site keys a game save may never hold, and `static/assets/json/saves.json`                                                                                                                                                                               |
| `utils/saveProgress.js`       | Progress adapters (read from the save, never guessed) and how two saves compare                                                                                                                                                                                               |
| `routes/onev1.js`             | 1v1.lol's backend on 55GMS accounts (`/api/1v1/*`): game tokens, its config, the game's own calls, and the multiplayer server's internal calls; see `docs/1v1-backend.md`                                                                                                     |
| `services/onev1.js`           | 1v1.lol profiles, cosmetics, LOL Pass, leaderboards, and match results the multiplayer server decides (`applyMatch`)                                                                                                                                                          |
| `services/onev1Coins.js`      | 1v1.lol coins: Stripe Checkout for coin packs, refunds and disputes, rewarded-ad grants                                                                                                                                                                                       |
| `services/onev1Config.js`     | The 1v1.lol remote config (`utils/1v1-config.json`): prices, coin packs, LOL Pass tiers, readable competitive modes                                                                                                                                                           |
| `services/onev1Schema.js`     | The `onev1_*` tables, created by `setup-db.js` and `scripts/add-1v1.js`                                                                                                                                                                                                       |
| `routes/digdig.js`            | digdig.io on 55GMS accounts (`/api/digdig/*`): game tokens, and the multiplayer server's token checks, gold grants and skin purchases; see `docs/multiplayer.md`                                                                                                              |
| `services/digdig.js`          | digdig.io gold (a ledger) and skins, at the prices in `utils/digdig-skins.json`; tables in `services/digdigSchema.js`                                                                                                                                                         |
| `routes/blackjack.js`         | Last Stop Blackjack on 55GMS accounts (`/api/blackjack/*`): game tokens, the profile, shop, daily ticket, reboard and leaderboard, and the multiplayer server's token checks, bets, settled rounds and race prizes; see `docs/multiplayer.md`                                 |
| `services/blackjack.js`       | Last Stop Blackjack chips (a ledger), peak and stops, items and achievements, at the prices and rewards in `static/assets/json/blackjack-shop.json`; tables in `services/blackjackSchema.js`                                                                                  |
| `routes/pool.js`              | 8 Ball Pool's Lucky Cat league on 55GMS accounts (`/api/pool/*`): game tokens, the profile, shop, daily ticket and leaderboard, and the multiplayer server's token checks and finished games (`/internal/result`, where 55GMS works out the coins); see `docs/multiplayer.md` |
| `services/pool.js`            | 8 Ball Pool coins (a ledger), rivals beaten and opened, items and achievements, at the purses mirrored from the game's `league.js` and the prices in `static/assets/json/pool-shop.json`; tables in `services/poolSchema.js`                                                  |
| `routes/musicLibrary.js`      | The Music page's library on 55GMS accounts (`/api/music/library/*`): playlists, likes, saved albums, followed artists, history, import; see `docs/music.md`                                                                                                                   |
| `services/music/library.js`   | The library's storage in raw SQL; tables in `services/music/librarySchema.js`                                                                                                                                                                                                 |
| `utils/mpInternal.js`         | The check on routes only the multiplayer server may call (loopback, no proxy, `MP_SHARED_SECRET`)                                                                                                                                                                             |
| `routes/admin.js`             | Premium management for `/admin` and the game bot's Add games calls (`/api/admin/games/*`); allowed only for the session cookie of user `jiayang`                                                                                                                              |
| `routes/billing.js`           | Stripe checkout, portal and status routes, and the webhook; loaded only with billing on                                                                                                                                                                                       |
| `services/billing.js`         | Every Stripe call and the rule for who is premium (`recomputePremium`); see `docs/billing.md`                                                                                                                                                                                 |
| `services/accounts.js`        | Account/save store; `ACCOUNT_BACKEND` picks the Worker (default) or local Postgres                                                                                                                                                                                            |
| `routes/messaging.js`         | Full chat REST API (~962 lines)                                                                                                                                                                                                                                               |
| `routes/music.js`             | The music player API on YouTube Music (`/api/music/*`), plus the pass-through proxy the movie pages use for TMDB; see `docs/music.md`                                                                                                                                         |
| `routes/musicApi.js`          | The keyed music API for code outside the site (`/api/v1/music/*`): search, ids and signed links that play anywhere for an hour; keys in `MUSIC_API_KEYS` (`services/music/apiKeys.js`); see `docs/music-api.md`                                                               |
| `services/music/`             | `ytmusic.js` (metadata through youtubei.js), `streams.js` (audio through yt-dlp at `bin/yt-dlp`, sealed media tokens), `store.js` (played songs, covers and data kept on disk)                                                                                                |
| `utils/features.js`           | Turns accounts and chat on or off at boot from the env; see Environment Setup                                                                                                                                                                                                 |
| `utils/userCache.js`          | In-memory user data cache                                                                                                                                                                                                                                                     |
| `utils/handle.js`             | The handle rule (`@handle`: lowercase letters, numbers, dashes, 3 to 16) and the choose-by deadline                                                                                                                                                                           |
| `utils/avatars.js`            | The preset avatar ids an account can pick; images are `static/img/avatars/<id>.svg`                                                                                                                                                                                           |
| `scripts/migrate-handles.js`  | One-off username-to-handle migration; steps in `docs/handles-rollout.md`                                                                                                                                                                                                      |
| `utils/blockingCache.js`      | In-memory blocked-user cache                                                                                                                                                                                                                                                  |
| `utils/saveKeys.js`           | Which localStorage keys stay out of a cloud save (the proxy's `host@key` storage); mirrored in `account.html`                                                                                                                                                                 |
| `utils/ads.js`                | Mounts 55GMS Ads at `/_ads` (and `/api/_ads`, where the session tells the edge who is Premium) when `ADS_SERVER_URL` and `ADS_API_KEY` are set                                                                                                                                |
| `utils/gameAssets.js`         | Relays `/misc/` files that are not on disk from the 55gms/assets mirror on jsDelivr                                                                                                                                                                                           |
| `utils/legacyPlayPages.js`    | 301s the old per-game play pages (`/misc/play/<name>.html`) to the shared play page                                                                                                                                                                                           |
| `utils/ads-edge/`             | Vendored edge module from the gms-ads repo; do not edit here                                                                                                                                                                                                                  |
| `scripts/build.js`            | `npm run build`: builds `static/` into `dist/builds/<id>/` and points `dist/current` at it                                                                                                                                                                                    |
| `scripts/build/`              | The build stages, and `check-output.js`, the check CI runs on the built tree                                                                                                                                                                                                  |
| `deploy/`                     | Server-side deploy scripts run by the GitHub Actions deploy key (`docs/deploy.md`)                                                                                                                                                                                            |
| `ecosystem.config.cjs`        | pm2 settings for production (cluster, 10 workers, `STATIC_ROOT`)                                                                                                                                                                                                              |

### Authentication flow

Accounts and saves go through `services/accounts.js`. By default it calls an external worker API (`https://db.55gms.com/api/`) authenticated with the `workerAUTH` token; with `ACCOUNT_BACKEND=postgres` it uses the local `users` and `user_saves` tables (passwords stored as bcrypt over SHA-256). UUIDs identify users. A login sets an HttpOnly session cookie and also returns its token, which pages keep as `gms-session` and send as the `X-GMS-Session` header (`utils/sessionToken.js`), because Bunny pull zones strip cookies; routes that need a real login read either. A username is a handle: lowercase letters, numbers and dashes, 3 to 16 characters, shown as `@handle`; `utils/handle.js` is the only definition of the rule. `users.legacy_username` keeps the pre-migration username, which still signs in; `users.handle_pending` marks an account that must pick a handle at `/choose-handle` and cannot write to chat until it does, or until `HANDLE_MIGRATION_DEADLINE` passes and its placeholder becomes final. `/handles` explains this and looks up a handle from an old username. An account may also pick a preset avatar (`users.avatar`, an id from `utils/avatars.js`, set on `/profile` through `POST /api/avatar`); with none, the server sends the preset its uuid maps to (`defaultAvatar`), so only group chats and unknown users show an initial on a colour. Chat payloads also carry each account's `premium` flag, shown as a badge after the handle. `users.premium` is derived: it is true for an admin grant (`users.premium_granted`) or a live Stripe subscription (the `subscriptions` table), and only `recomputePremium` in `services/billing.js` and `setPremium` write it. There are no uploaded pictures. The images are the DiceBear "Sprouts" style, CC0 1.0; the column must exist before a build that reads it is deployed. The migration plan is in `docs/superpowers/specs/2026-10-01-worker-to-postgres-migration-design.md`.

### Real-time (Socket.IO)

Key events handled in `index.js`:

- `authenticate` — associates a socket with a user UUID
- `join_chat` / `leave_chat` — room management
- `send_message` — persists to DB and broadcasts
- `typing_start` / `typing_stop` — indicators
- `mark_read` — read receipts
- `heartbeat` — keeps `UserStatus` updated for online presence

### Frontend

All frontend code is static files under `static/`:

- `static/*.html` — page templates (no templating engine; plain HTML)
- `static/assets/js/` — client-side JS (chat, auth, games UI)
- `static/assets/json/` — game/app catalog data
- `static/assets/harry-potter/` — preset tab favicons (Canvas, Gmail, Google Drive, etc.)
- `static/assets/sj/` — small proxy helper scripts (URL handling, service-worker registration)
- 55GMS Ads on the other pages are slots written in the page markup: `<div class="site-ad"><div data-55gms-ad></div></div>`, with `site-ad--billboard`, `--box` or `--small` to cap the width, and `site-ad-rail` pairs (160x600, wide screens only) after the navbar. The styles are at the end of `assets/css/style.css`; `script.js` loads the embed, and hides every slot when the visitor has banners off. An unfilled slot takes no space. Premium, chat, admin and the proxy pages have none. Play pages load the embed even with banners off (never their slots), for rewarded ads: every game document carries the in-game SDK (`sdk.min.js` from gms-ads, pinned with SRI, after the save agent) with `data-compat` naming the portal stand-ins whose rewarded calls it routes to GMSAds, and the play page marks its frame `data-gms-game` with the cloud saves game id. `scripts/add-ads-sdk.js` writes the tag (its version and hash are at the top of the script); stand-ins must not grant a reward on their own.
- The Music page is `/music` (`static/music.html`; `/music/*` are its client-side views in `assets/js/music-app.js`, `music-views.js`, `music-edit.js`, styles in `assets/css/music.css`). It redirects home and its navbar link is left out of the build when the `music` feature is off. The old player at `/misc/musicplayer/` redirects to it, and the page brings over the old player's playlists once per browser; see `docs/music.md`.
- Music plays across pages: `swap.js` imports `assets/js/music-player.js` (`window.GMSMusic`, one `<audio data-gms-keep>`), which adds the floating player (`music-mini.js`) and the lyrics view (`music-lyrics.js`) for signed-in visitors; see "The site-wide player" in `docs/music.md`. The `?v=` in `swap.js`'s `import()` calls and in `music-icons.js`'s stylesheet link is not rebuilt: bump it when the file changes.
- Pages swap in place (`static/assets/js/swap.js`, `docs/page-swap.md`): a link to another swap page fetches it and replaces the `<body>` (except `[data-gms-keep]` elements) without a new document, so the music player keeps playing. `swap.js` is the first script in `<head>` of every swap page. Page scripts may run many times in one document: wrap them in an IIFE, keep globals that inline handlers call on `window`, and clean up sockets and media in `GMSPage.onLeave(fn)`. Timers, listeners on `window`/`document` and observers a page's own scripts register are cleared when it is left. `script.js`'s per-page work is `gmsPageReady()`, run at load and after each swap.
- `assets/js/chat-notify.js`, loaded by `script.js` on every page for signed-in visitors and kept across page swaps, shows chat pop-ups and the unread count and reports online status and activity ("Playing …", shown to friends in chat; never the site open in the proxy). Its `?v=` is in `script.js`. The server side is `services/presence.js`. See "Online status" and "Notifications" in `docs/chat-setup.md`.
- Cloud saves are per game (`docs/cloud-saves.md`). Every game document under `static/misc/` loads `/assets/js/save-agent.js` first in `<head>`, and every play page starts its frame from `data-src` through `GMSSaves.launch()` (`assets/js/cloud-saves.js`), which restores a newer cloud save before the game loads. `scripts/add-save-agent.js` adds both to new pages; `scripts/build-save-registry.js` regenerates the game registry `assets/json/saves.json`. Games that share a storage name with another game are in its `RENAMED` table: the agent keeps their keys as `<game id>:<key>` and their shared databases as `<game id>:<name>` (the script writes the table into `save-agent.js`; see "Renamed storage" in `docs/cloud-saves.md`).
- Every game opens on one shared play page, `static/misc/play/index.html`, at `/misc/play/?title=…&author=…&link=…`. `link` is a folder under `misc/` (framing `<folder>/index.html`) or a path such as `papas/papas-burgeria` or `flash/index.html?swf=hobo.swf` (a last part with no extension opens its `index.html`); `game-page.js` shows the cover the catalogue gives the game with that title, else `<folder>/img.webp`. A catalogue entry with an `author` and no `url` gets this link built from its cover's folder; the others write it out in `url`. The old one-file-per-game pages (`/misc/play/<name>.html`) are gone and 301 to their new link from `utils/legacy-play-pages.json` (`utils/legacyPlayPages.js`). The page ships only the game frame inside `#gamepage`. `assets/js/game-page.js` lays the page out as a grid of square cells sized from the window's width and height: the game, three 55GMS ad boxes (160x600 on wide screens, or a second 250x250 in its place on narrower ones such as a 1366px Chromebook; a 250x250 scaled to the size of a big tile; and 728x90 in the last row) and tiles of random games from `g.json`, which reuse `hover-preview.js` for the clips. The game is centred and takes about two thirds of the columns, with tiles on both sides and at most four rows under it. Under 1150px wide it takes every column and the rest stacks below it. The 160x600 and 728x90 ads shrink with the window's width (full size at 1700px), the 250x250s fill their big-tile frames, while the tiles keep their size, and a window that fits only four rows gives them all to the game, with the banner in the row below the fold. An unfilled or switched-off ad gives its cells to tiles. The look is in `assets/css/gameframe.css`. The play page is never rebuilt, so bump the `?v=` on `gameframe.css`, `script.js` or `game-page.js` in it when one changes.
- Construct 2 and 3 games draw nothing until their engine and WebGL are up, so their pages load `loader-ui.js` and `assets/js/construct-loader.js` before `<base>` (`scripts/add-construct-loader.js` writes the tags). It shows the shared loading screen until the engine says it is ready: Construct 3's `runtime-ready` message, Construct 2's splash-screen or `C2_RegisterSW` call. `data-bytes` is the measured download; games whose engine runs in a worker have none and show no progress. Its animations are off on purpose: they slow Construct's shader compile. Bump `VERSION` in that script and re-run it when `construct-loader.js` changes.
- Flash games play in [Flint](https://github.com/55gms/flint), 55GMS's own Flash player (Rust/WebAssembly), which replaced Ruffle and WAFlash. Its release files are in 55gms/assets under `lib/flint/<version>/`, and every Flash page loads `flint.js` from there pinned to that assets commit, then calls `mount(<div>, { swf, gameId })`. The folder games' pages give the SWF relative to their `<base>`; the shared page `misc/flash/index.html?swf=<file>` plays the SWFs in assets' `misc/flash/swf/` and gives Flint `movieUrl` `/misc/flash/movie.swf`, the address Ruffle gave them, so old saves keep their keys. `scripts/use-flint.js` did the switch (it runs once); to move to a new Flint release, change the commit and version in every page's import. Saves Ruffle made load as they are, and WAFlash's are imported once per game.
- `static/misc/` — 400+ embedded game directories holding only the game pages (`*.html`). The game files themselves live in the [55gms/assets](https://github.com/55gms/assets) repo under `misc/<folder>/` and are served from jsDelivr; see `AGENTS.md` for the `<base>` pattern. Every `55gms/assets` URL (pages, `<base>`, catalogue covers) names a commit, not `@main`: `scripts/pin-game-assets.js` pins each folder to its last change, as jsDelivr can cache GitHub's 429 page for a branch URL. The split-file downloaders (`game-loader.js`, `game-parts.js`, `unity-cdn-assets.js`) retry a failed part, or one that came back as that page, from `fastly.jsdelivr.net` and `gcore.jsdelivr.net`. A `/misc/` file requested from this server that is not on disk is relayed from that mirror by `utils/gameAssets.js`. `static/misc/media/` (the media player's scripts and styles) is site code and stays here in full. `.gitignore` keeps other non-HTML files out of `static/misc/`. Three files over jsDelivr's size limit also stay here: `fruit-ninja/vendors.bundle.js`, `misc/packs/skyline/§bSkyline.zip`, `fnf/assets/videos/videos/toyCommercial.mp4`

### Build

`static/` is the source. `npm run build` writes a transformed copy to `dist/builds/<id>/static/` and swaps the `dist/current` symlink to it; production serves that copy. `dist/` is git-ignored. Stages, in order (`scripts/build/`):

1. `prepare` — copies `static/`; `img/` and each game folder in `misc/` are symlinked, never copied or rebuilt; `misc/media/` (`BUILT_MISC`) is copied
2. `javascript` — minifies and obfuscates the scripts directly in `assets/js/`, and every script under `misc/media/`
3. `catalogue` — encodes `assets/json/load/*.json`; before stage 2 it gives each a random per-build file name (in `manifest.json`'s `catalogues`) and rewrites the pages and scripts that fetch it, keeping every name a build gave it in the last 8 days as copies (`catalogueAliases`), since never-rebuilt pages load scripts cached that long
4. `html` — obfuscates inline scripts, minifies, and entity-encodes visible text in `static/*.html` and `misc/media/**/*.html`
5. `asset-version` — rewrites `/assets/*.js|css` references to a per-build `?v=`

What this means when editing the frontend:

- Byte-for-byte untouched: `sw.js`, `assets/sj/`, `assets/js/frame-runtime.js`, `assets/js/easteregg.min.js`, `assets/js/captcha-worker.js`, `assets/js/save-agent.js`, `assets/js/sdks/`. CSS and the other JSON files are copied as they are.
- Top-level function names in app scripts stay readable (global renaming is off) because pages call them from inline handlers; so does `<meta name="description">` content.
- A built catalogue is base64url of a 16-byte key followed by the JSON XORed with that key. `games-list.js`, `apps.js`, `packs.js`, `loader-ui.js` and `game-page.js` each carry the decoder (`readCatalogue`) and still accept plain JSON; any new code that fetches a catalogue needs it too.
- `unity-cdn-loader.js` and `unity-cdn-assets.js` are ES modules loaded by game pages under `static/misc/`, which are never rebuilt: keep their file names and export names stable. The same goes for `save-agent.js` and `cloud-saves.js` (and its global `GMSSaves`): bump the `?v=1` on them in the game pages, `script.js` and `save-agent.js` when they change.
- Whatever `?v=` a page puts on an `/assets/*.js|css` reference is replaced by the per-build one. `/assets/lib/vendor-*` and `/assets/js/sdks/*` keep their own versions, and so do URLs built at runtime inside app scripts (the loader `VERSION` in `loader-ui.js`, still bumped with `scripts/bump-loader-version.js`) and the game pages under `static/misc/`.

The proxy surface (phases 3–5) is not built: see `docs/superpowers/specs/2026-10-08-build-phases-3-5.md`. Details, the `dist/` layout and how to check a build are in `docs/deploy.md`.

### Proxy infrastructure

The site uses Mercury Workshop libraries for browser-based proxying, pinned in `package.json`:

- `@mercuryworkshop/scramjet`, `scramjet-controller`, `scramjet-utils` (versions only; the bundles come from jsDelivr), `epoxy-transport`, `wisp-js`

The Scramjet bundles load from jsDelivr: the renamed `jet.*` build from [TongSherbet/storage](https://github.com/TongSherbet/storage/tree/main/sj), patched by `scripts/build-proxy-cdn.js` and committed under neutral names to `lib/` in 55gms/assets, pinned to a commit (`https://cdn.jsdelivr.net/gh/55gms/assets@<commit>/lib/`). Their globals are `$jet`, `$jetController` and `$jetUtils`.

| File               | Source          |
| ------------------ | --------------- |
| `vendor-core.js`   | `jet.core.js`   |
| `vendor-core.wasm` | `jet.wasm`      |
| `vendor-frame.js`  | `jet.api.js`    |
| `vendor-page.js`   | `jet.inject.js` |
| `vendor-worker.js` | `jet.sw.js`     |
| `vendor-util.js`   | `jet.utils.js`  |

The commit appears in `static/embed.html`, `static/sw.js`, `CDN_BASE` in `static/assets/js/frame-runtime.js` and `scripts/smoke.mjs`; change all four together. Only the Epoxy transport is still served from `node_modules`, by `utils/proxyAssets.js` (`mountProxyAssets(app)`) at `/assets/lib/vendor-net.js`.

The rest of the stack:

- `static/embed.html` — the proxy page shared by the browser shell and media players; loads the bundles and `static/assets/js/frame-runtime.js`
- `static/sw.js` — service worker served at `/sw.js`, registered with scope `/stream/` (the proxied-URL prefix)
- Wisp transport — websocket upgrades on `/api/live/` (used by the site) or `/wisp/` (external clients). By default `index.js` routes them to the wisp-js server (Codespaces, local, forks). Production runs the Rust epoxy-server instead (`deploy/setup-epoxy.sh`, config `deploy/epoxy-server.toml`, systemd service on `127.0.0.1:8091`); Caddy sends both paths to it and the app runs with `WISP_SERVER=external`, which leaves wisp-js unloaded. Its config must keep loopback and private addresses blocked; epoxy-server's defaults allow them

See `docs/proxy-stack.md` for versions, caching, the neutral-naming rules, and upgrade notes.

### Multiplayer server

Games whose multiplayer servers are gone play against [55gms/multiplayer](https://github.com/55gms/multiplayer): a separate process (`gms-multiplayer`, `127.0.0.1:8093`) that Caddy reaches at `/api/mp/*` on every hostname, with endpoints per game speaking that game's own protocol. 1v1.lol (`static/misc/nowgg/`) is the first: an inline script in its page sends Photon's addresses to `/api/mp/1v1/…` on the page's host. Signed-in 55GMS players are logged in to the game (`docs/1v1-backend.md`): ranked is accounts only, and the multiplayer server decides results and posts them to `/api/1v1/internal/match`. BasketBros, SoccerBros, BaseballBros, FootballBros, HockeyBros, Fight Bros and Wrestle Bros reach it through `assets/js/bros-mp.js`, which their pages load before the game. Kart Bros (`static/misc/kart-bros/`) has its whole session server there: an inline script in its page sends its socket and region pings to `/api/mp/kartbros/…`. Fartnership (`static/misc/fartnership/`) runs on it too: an inline script in its page sends the socket and presence calls for its developer's server to `/api/mp/fartnership/…`, where the game's own world, cut from its bundle, runs the match. Ducklings.io (`static/misc/ducklings-io/`) is relayed to its own server through `/api/mp/ducklings/play` by an inline script in its page. Smash Karts (`static/misc/smashkarts/`) plays on Photon: an inline script in its page points its name server at `/api/mp/smashkarts/ns`, private games and parties are rooms on the multiplayer server, and a PLAY that finds no room there is passed on to the official Photon cloud with the player's own Firebase login. Ripped games whose own servers still run (Slither.io first) keep using them through `assets/js/game-net.js`: loaded before the page's `<base>`, it sends the WebSockets, `fetch` and XHR for the hosts in its `data-sockets` / `data-fetch` through the site's Wisp server, with the `Origin` from `data-origin`; no multiplayer server is involved. See `docs/multiplayer.md`.

## Deployment

Production is a single server (SSH host `55gms`, `/root/55gms`) running pm2 behind Caddy. A push to `main` is deployed by the `Deploy` GitHub Actions workflow, which SSHes in with a key limited to `/root/deploy/entry.sh`; that runs the commit's `deploy/deploy.sh` (checkout, install, build, preflight boot, rolling reload, health check, restore on failure). Rollback is the workflow's manual `rollback` run. Do not edit files on the server by hand: the deploy refuses to run over local changes. See `docs/deploy.md`.

### Game bot

The `add-game` skill lives in this repo, at `.claude/skills/add-game/`, so Claude Code loads it in any checkout of 55GMS and `git pull` updates it everywhere, the game bot included (it runs every job in a fresh checkout of `main`). Change it here, not in a copy under `~/.claude/skills`.

The [game-bot](https://github.com/55gms/game-bot) service runs the `add-game` skill unattended: give it links on `/admin` ("Add games", `static/assets/js/admin-games.js`) or in an "Add games" issue (`.github/ISSUE_TEMPLATE/add-games.yml`, label `add-games`), and for each link it pushes the game files to 55gms/assets and opens a `bot/add-<folder>` PR here with a screenshot. `routes/admin.js` passes the admin page's calls on to it with `GAME_BOT_URL` and `GAME_BOT_TOKEN`; without them the section stays hidden. Setup and the security model are in that repo's README.

`render.yaml` and `vercel.json` remain for forks; their start command is `node .`.

## CI

`.github/workflows/deploy.yml` runs on every push to `main`: Prettier (auto-commits), syntax checks, the build, a check that the built tree exposes no readable catalogue or page text (`scripts/build/check-output.js`), then the deploy. `.github/workflows/main.yml` runs Prettier on pull requests. There are no automated tests in CI.
