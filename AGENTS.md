# AGENTS.md

This file provides guidance to Codex (Codex.ai/code) when working with code in this repository.

## Commands

```bash
# Run the server (default port 8080)
node .

# Initialize the database (run once before first start)
node setup-db.js
```

No build step — the project uses ES6 modules served directly by Node.js.

## Environment Setup

Copy `EXAMPLE.env` to `.env` and fill in:

```
POSTGRES_URL=postgresql://username:password@localhost:5432/55gms_chat
workerAUTH=your_worker_auth_token
PORT=8080
```

Every value is optional: with none set, the server runs without accounts and chat. For those, run PostgreSQL and `node setup-db.js` after configuring `POSTGRES_URL`. The full guide is `docs/setup.md`.

## Architecture

**55GMS** is an unblocked-games/proxy site with a real-time chat system. The server is a single Fastify + Socket.IO app (`index.js`).

### Backend layout

| Path                     | Purpose                                                                                           |
| ------------------------ | ------------------------------------------------------------------------------------------------- |
| `index.js`               | Server entry point — Fastify routes, Socket.IO events, static file serving                        |
| `config/database.js`     | Sequelize PostgreSQL connection (pool: max 10)                                                    |
| `models/`                | Sequelize ORM models: `Chat`, `Message`, `ChatMember`, `Friend`, `UserStatus`, `User`, `UserSave` |
| `routes/auth.js`         | Login/signup, the handle check and the signup captcha challenge                                   |
| `utils/captcha.js`       | Self-hosted signup captcha: a signed proof of work bound to the handle                            |
| `routes/users.js`        | Premium checks, per-user save-data upload/download                                                |
| `services/accounts.js`   | Account/save store; `ACCOUNT_BACKEND` picks the Worker (default) or local Postgres                |
| `routes/messaging.js`    | Full chat REST API (~962 lines)                                                                   |
| `routes/music.js`        | Proxy routes for music/media                                                                      |
| `utils/userCache.js`     | In-memory user data cache                                                                         |
| `utils/blockingCache.js` | In-memory blocked-user cache                                                                      |

### Authentication flow

Accounts and saves go through `services/accounts.js`. By default it calls an external worker API (`https://db.55gms.com/api/`) authenticated with the `workerAUTH` token; with `ACCOUNT_BACKEND=postgres` it uses the local `users` and `user_saves` tables (passwords stored as bcrypt over SHA-256). UUIDs identify users. The migration plan is in `docs/superpowers/specs/2026-10-01-worker-to-postgres-migration-design.md`.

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
- `static/assets/harry-potter/` — Mercury Workshop proxy-cloaking libraries
- `static/misc/` — 200+ self-contained embedded game directories

### Game asset handling

`static/misc/` is huge and contains many full game ports. Be careful with context:

- Do not bulk-read, `cat`, or recursively dump large game folders.
- Prefer targeted `rg`, `find ... -maxdepth`, `ls -lh`, `du -sh`, and small `sed` ranges.
- When diagnosing one game, inspect only that game's folder plus the relevant catalog entry in `static/assets/json/load/g.json`.

For game pages, prefer the existing jsDelivr base pattern when possible because it is faster for end users and reduces load on the app server:

```html
<base
  href="https://cdn.jsdelivr.net/gh/55gms/assets@main/misc/<folder-name>/"
/>
```

Write a new page with `@main`, push its files to 55gms/assets, then run `node scripts/pin-game-assets.js` and commit the result: it pins every `55gms/assets` URL to the last commit that changed that game's folder. jsDelivr keeps a commit's files for good, while `@main` makes it keep asking GitHub, and GitHub's "429: Too Many Requests" page can then be cached in place of a file. Re-run it whenever a game's files change in 55gms/assets, or the page keeps loading the old ones.

Use relative asset paths inside the game page (`index.js`, `main.js`, `data/file.wasm`, etc.) so the `<base>` URL controls where game assets load from. Keep site-wide assets that should come from this server, such as `/assets/js/script.js`, as absolute paths, and put their tags before the `<base>`: after it, `/assets/...` resolves against `cdn.jsdelivr.net`. For the same reason a `/misc/...` path after the `<base>` must be written as the full jsDelivr URL.

jsDelivr serves the [55gms/assets](https://github.com/55gms/assets) repo. This repo keeps only the game pages under `static/misc/`; every other game file lives in that repo's `misc/<folder>/` and must be committed there, not here. A `/misc/` file requested from this server that is not on disk is relayed from the mirror (`utils/gameAssets.js`), but files over jsDelivr's size limit cannot be. The page itself (`index.html`) is always served by this server, since jsDelivr serves HTML as plain text.

Load `/assets/js/cdn-compat.js` before the `<base>` when a game starts Workers or draws images into WebGL or a canvas: it starts cross-origin Workers through a same-origin blob and requests CDN images and media with CORS so they do not taint the canvas.

Flash games play in Flint, 55GMS's own Flash player, not Ruffle or WAFlash: a Flash page loads `flint.js` from `https://cdn.jsdelivr.net/gh/55gms/assets@<commit>/lib/flint/<version>/` and calls `mount(<div>, { swf, gameId })`. Copy the import from an existing Flash page such as `static/misc/riddleschool/index.html`.

Before relying on jsDelivr, verify the actual game assets work there. jsDelivr/GitHub has practical file-size limits; individual files around 25 MB or larger may fail, be blocked, or behave inconsistently. Check large assets with `curl -I` or range requests before assuming they will load.

If a required game asset is too large for jsDelivr, split it into chunk files in the same game folder, for example:

```text
index.pck.part1
index.pck.part2
index.wasm.part1
index.wasm.part2
```

Then add a small loader script that fetches the relative chunk paths, combines them into a `Blob`, creates an object URL, and intercepts the game engine's fetch for the original large filename (`index.pck`, `index.wasm`, etc.). Keep chunk filenames stable and verify the final game in a browser, not only with HTTP status checks.

Helpful checks for game asset work:

- Search for accidental remote dependencies with `rg -n "githubusercontent|cdn\\.jsdelivr|<old-repo-or-folder>" static/misc/<folder>`.
- Validate JS syntax with `node --check` for edited `.js` loader files.
- Start the app locally with `PORT=8099 node .` and test the game through `http://localhost:8099/misc/<folder>/index.html`.
- Watch the browser console: Godot/Unity games can show harmless in-game warnings, but missing `.wasm`, `.pck`, `.data`, or chunk files are blockers.

### Proxy infrastructure

The site uses Mercury Workshop libraries for browser-based proxying:

- `@mercuryworkshop/bare-mux`, `wisp-js`, `epoxy-transport`, `scramjet`

These are served from `static/assets/sj/` and `static/assets/harry-potter/`.

## Deployment

Primary deployments target **Render** (`render.yaml`) and **Vercel** (`vercel.json`). The start command for both is `node .`.

## CI

GitHub Actions runs **Prettier** for formatting on every push/PR (`.github/workflows/main.yml`). There are no automated tests.
