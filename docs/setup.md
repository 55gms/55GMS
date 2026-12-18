# Setup

How to install 55GMS, run it, and turn on its optional features. To put a copy online, see [Self-hosting](self-hosting.md).

- [Requirements](#requirements)
- [Install and run](#install-and-run)
- [Run modes](#run-modes)
- [Accounts and chat](#accounts-and-chat)
- [Optional features](#optional-features)
- [Settings](#settings)
- [Upgrading a database](#upgrading-a-database)
- [Troubleshooting](#troubleshooting)

## Requirements

| Software   | Needed for                                     | Notes                             |
| ---------- | ---------------------------------------------- | --------------------------------- |
| Git        | Downloading the code                           |                                   |
| Node.js    | Everything                                     | Version 24 (22.12 is the minimum) |
| PostgreSQL | Accounts, chat, cloud saves, music and premium | Optional                          |
| Redis      | Chat across more than one server process       | Optional                          |
| yt-dlp     | Playing music                                  | Optional, installed by a script   |

## Install and run

```bash
git clone --depth 1 https://github.com/55gms/55GMS.git
cd 55GMS
npm install
npm start
```

Open <http://localhost:8080>. Games, apps and the proxy need nothing else. Accounts, chat and the other optional features are off, and their pages send visitors to the home page.

## Run modes

| Command         | What it does                                                             |
| --------------- | ------------------------------------------------------------------------ |
| `npm start`     | Runs the server. Serves the built site if there is one, else `static/`   |
| `npm run dev`   | Runs the server on the source files in `static/`. Use this while editing |
| `npm run build` | Builds a minified, obfuscated copy of `static/` into `dist/`             |
| `npm run serve` | Builds, then runs the server                                             |

After a build, `npm start` keeps serving the built copy, so edits in `static/` do not show until you build again. Use `npm run dev` to see them at once. Restart the server after changing server code.

`npm run dev` needs a Unix shell. In Windows PowerShell, run:

```powershell
$env:STATIC_ROOT="static"; node .
```

## Accounts and chat

Accounts are stored in PostgreSQL, and most other optional features depend on them.

**1. Create a database.** Use your own password in place of `choose-a-password`:

```bash
sudo -u postgres psql \
  -c "CREATE USER gms WITH PASSWORD 'choose-a-password';" \
  -c "CREATE DATABASE gms OWNER gms;"
```

**2. Create the settings file:**

```bash
cp EXAMPLE.env .env
```

**3. Generate a secret.** It signs login sessions, so keep it private:

```bash
openssl rand -hex 32
```

**4. Set these values in `.env`:**

```env
POSTGRES_URL=postgresql://gms:choose-a-password@localhost:5432/gms
ACCOUNT_BACKEND=postgres
ADMIN_TOKEN_SECRET=the-secret-from-step-3
```

**5. Create the tables, then start the server:**

```bash
node setup-db.js
npm start
```

The startup log should now include:

```
👤 Accounts: on
💬 Chat: on
🎵 Music library: on
💾 Cloud saves: per game
```

If you serve a built copy, run `npm run build` again after changing which features are on. The build leaves out links to features that are off.

### The admin page

`/admin` opens only for one account, set as `ADMIN_USERNAME` in [`routes/admin.js`](../routes/admin.js). Change it to your own handle and sign up with that handle before you let other people in: whoever holds it on your copy is the admin.

## Optional features

Each feature turns on when everything it needs is set. There are no separate on/off switches.

| Feature                        | Needs                                                                      | Guide                         |
| ------------------------------ | -------------------------------------------------------------------------- | ----------------------------- |
| Accounts and chat              | `POSTGRES_URL`, `ACCOUNT_BACKEND=postgres`                                 | [Chat](chat-setup.md)         |
| Per-game cloud saves           | Accounts, `ADMIN_TOKEN_SECRET`                                             | [Cloud saves](cloud-saves.md) |
| Music                          | Accounts, `ADMIN_TOKEN_SECRET`, yt-dlp                                     | [Music](music.md)             |
| Premium                        | Accounts, `ADMIN_TOKEN_SECRET`, `STRIPE`, `STRIPE_WEBHOOK_SECRET`          | [Premium billing](billing.md) |
| 1v1.lol and digdig.io accounts | Accounts, `ADMIN_TOKEN_SECRET`, `MP_SHARED_SECRET`, the multiplayer server | [Multiplayer](multiplayer.md) |
| Ads                            | `ADS_SERVER_URL`, `ADS_API_KEY`                                            |                               |

To play music, also install yt-dlp:

```bash
node scripts/setup-yt-dlp.js
```

On platforms the script does not support, such as Windows, install yt-dlp yourself and set `YTDLP_PATH`.

## Settings

Settings are environment variables, read from `.env`. All of them are optional. [`EXAMPLE.env`](../EXAMPLE.env) lists the common ones in the same groups.

### Server

| Variable      | Default   | Purpose                                                                                      |
| ------------- | --------- | -------------------------------------------------------------------------------------------- |
| `PORT`        | `8080`    | Port the server listens on                                                                   |
| `STATIC_ROOT` | automatic | Folder to serve the site from, instead of the built copy or `static/`                        |
| `REDIS_URL`   | unset     | Redis address. Needed for chat when more than one server process runs                        |
| `WISP_SERVER` | built in  | Set to `external` if another [Wisp server](proxy-stack.md#wisp-server) handles proxy traffic |

### Database and accounts

| Variable                    | Default  | Purpose                                                                       |
| --------------------------- | -------- | ----------------------------------------------------------------------------- |
| `POSTGRES_URL`              | unset    | PostgreSQL connection address                                                 |
| `ACCOUNT_BACKEND`           | `worker` | Where accounts live. Use `postgres` for your own copy                         |
| `ADMIN_TOKEN_SECRET`        | unset    | Signs login sessions. Use a long random string                                |
| `workerAUTH`                | unset    | Token for the hosted 55GMS account service. Only used by the `worker` backend |
| `ACCOUNT_WRITES_FROZEN`     | `false`  | Rejects signups and save uploads, for use during a migration                  |
| `HANDLE_MIGRATION_DEADLINE` | unset    | When accounts must have chosen a [handle](handles-rollout.md)                 |

### Cloud save storage

Saves are kept in PostgreSQL. To move large ones to a private BunnyCDN storage zone, set the zone and key.

| Variable                | Default                | Purpose                                             |
| ----------------------- | ---------------------- | --------------------------------------------------- |
| `BUNNY_SAVES_ZONE`      | unset                  | Storage zone name                                   |
| `BUNNY_SAVES_KEY`       | unset                  | Storage zone key                                    |
| `BUNNY_SAVES_HOST`      | `storage.bunnycdn.com` | Storage host                                        |
| `SAVE_INLINE_MAX_BYTES` | `524288`               | Compressed size above which a save goes to the zone |

### Music

| Variable        | Default                        | Purpose                                                                                                |
| --------------- | ------------------------------ | ------------------------------------------------------------------------------------------------------ |
| `YTDLP_PATH`    | `bin/yt-dlp`, then your `PATH` | Where yt-dlp is                                                                                        |
| `YTDLP_COOKIES` | unset                          | YouTube cookie file, used after a [bot check](music.md#bot-checks). Keep it outside the project folder |

The music cache can use up to 200 GB of disk by default. To change its size or location, see [Keeping played music](music.md#keeping-played-music).

### Integrations

| Variable                                             | Purpose                                                               |
| ---------------------------------------------------- | --------------------------------------------------------------------- |
| `STRIPE`, `STRIPE_WEBHOOK_SECRET`                    | [Premium billing](billing.md)                                         |
| `MP_SHARED_SECRET`                                   | Shared with the [multiplayer server](multiplayer.md)                  |
| `ADS_SERVER_URL`, `ADS_API_KEY`                      | Turn on 55GMS Ads                                                     |
| `ADS_EDGE_SECRET`                                    | Signs ad serve IDs. Use the same value on every instance              |
| `ADS_SPOOL_DIR`                                      | Where unsent ad stats are kept (default `.ads-spool`)                 |
| `ADS_SIGNIN_PRIVATE_KEY`, `ADS_ADVERTISER_CALLBACKS` | Let advertisers sign in with a 55GMS account                          |
| `GAME_BOT_URL`, `GAME_BOT_TOKEN`                     | Connect `/admin` to the [game bot](https://github.com/55gms/game-bot) |

## Upgrading a database

`node setup-db.js` creates missing tables but does not add columns to tables you already have. If your database is from an older version, back it up, then run the scripts below. Each is safe to run again.

| Script                               | Adds                 |
| ------------------------------------ | -------------------- |
| `node scripts/add-handle-columns.js` | Account handles      |
| `node scripts/add-avatar-column.js`  | Account avatars      |
| `node scripts/add-billing.js`        | Premium billing      |
| `node scripts/add-game-saves.js`     | Per-game cloud saves |
| `node scripts/add-1v1.js`            | 1v1.lol accounts     |

## Troubleshooting

**The server stops with "Unable to connect to the database".** `POSTGRES_URL` is set but PostgreSQL cannot be reached. Check that it is running and that the address, user and password are right. To run without a database, remove `POSTGRES_URL`.

**A page sends me back to the home page.** Its feature is off. Check the startup log, then compare your `.env` with [Optional features](#optional-features).

**Errors about a missing table or column.** Run `node setup-db.js`, then see [Upgrading a database](#upgrading-a-database).

**My changes in `static/` do not show.** The server is using an earlier build. Run `npm run dev`, or build again.

**The proxy works on localhost but not on my server.** Browsers only allow service workers, which the proxy needs, over HTTPS. Set up [a domain and HTTPS](self-hosting.md#4-add-a-domain-and-https), and make sure your reverse proxy passes WebSockets through.

**Port 8080 is in use.** Set another `PORT` in `.env`.

### First-party movie and TV playback

Use a local directory or an HTTPS CDN for ad-free files you have rights to
serve publicly. TMDB IDs identify files in your library. They do not supply
the video. Configure one source and restart the server.

#### Built-in movie streams

Without a local library or CDN, the server relays these Internet Archive
editions marked public domain. The player requests byte ranges as needed.
The server stores no movie files. Allow outbound HTTPS to archive.org and
its storage mirrors. Configuring a library replaces this list.

| Film | First-party player |
| --- | --- |
| [His Girl Friday](https://archive.org/details/HisGirlFriday) | `/embed/movie/3085` |
| [The General](https://archive.org/details/TheGeneral1926) | `/embed/movie/961` |
| [Nosferatu](https://archive.org/details/Nosferatu1922) | `/embed/movie/653` |
| [The Little Shop of Horrors](https://archive.org/details/TheLittleShopOfHorrors1960) | `/embed/movie/24452` |
| [The Lost World](https://archive.org/details/TheLostWorld1925) | `/embed/movie/2981` |

#### Local library

Set `VIDEO_LIBRARY_DIR` to an existing persistent directory outside the public
static tree. For multiple servers, mount the same library on each. Install
FFmpeg with libx264 and AAC on the import machine. The importer reads the
directory from the environment or `.env` and refuses to overwrite a title.

```bash
node scripts/import-video.js /media/source/movie.mov movie/550
node scripts/import-video.js /media/source/episode.mkv tv/1399/1/2
```

#### CDN library

Set `VIDEO_CDN_BASE` to a dedicated HTTPS directory.
For a base of `https://media.example.com/library/`, use these TMDB paths.

- `movie/550.mp4` for movie 550
- `tv/1399/1/2.mp4` for show 1399, season 1, episode 2

Use browser-compatible H.264/AAC MP4 files with the metadata at the beginning.
The origin must serve files directly, support byte ranges for seeking and return
`video/mp4` or `application/octet-stream`. The server streams bytes through
`/api/video/` and rejects redirects. The browser saves playback position locally.

For a Bunny pull zone with [Advanced Token Authentication](https://bunny.net/docs/cdn/security/token-authentication/advanced),
set `BUNNY_VIDEO_TOKEN_KEY` to that zone's URL Token Authentication Key.
Leave IP binding off. The relay signs the exact file path for five minutes on
each upstream request, including seeks. The browser receives only the video
bytes. Signing protects the CDN URL. The 55GMS relay itself remains public,
so use a dedicated directory containing only titles intended for public viewing.

#### Public embeds and playback sessions

Use `/embed/movie/3085` or `/embed/tv/1399/1/2` as an iframe source. With
a configured library, missing titles show an unavailable message. Without
a library, movie IDs outside the built-in list offer a choice of sandboxed
VidSrc.party and FrameX embeds. Neither loads until selected. These providers
control availability and in-frame ads. TV watch pages still use FrameX, and
standalone TV embeds require a configured library.

The player posts to `/api/video/session/movie/3085` or
`/api/video/session/tv/1399/1/2` for a same-origin `src` and a Unix `expires`
timestamp in seconds. Each URL binds one title to a six-hour expiry. The
player requests a fresh session if playback fails after expiry. Sessions
replace direct unsigned `/api/video/movie/550.mp4` requests. Anyone can request
a public session, so the signature limits link reuse and grants no account
entitlements.

Set `VIDEO_SESSION_SECRET` to the same random secret on every server. Generate
one with `openssl rand -hex 32`. Without this setting each process generates a
temporary key at startup, so a restart invalidates existing playback links.
Keep this secret separate from the optional Bunny pull zone key.
