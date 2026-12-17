# Music

The music player's API is at `/api/music/*` (`routes/music.js`), on YouTube Music. It needs no keys or env. The browser only talks to this server: metadata comes as flat JSON, and audio and cover art are relayed.

The old TIDAL "hifi" community instances that `misc/musicplayer` used are gone (all down as of 2026-12). The path-style pass-through proxy (`/api/music/url=<url>`, `/api/music/<host>/<path>`) still serves the movie pages' TMDB calls; the named routes below win over it.

## Player

The Music card in Apps opens `/misc/musicplayer/index.html`. The page pins its module entry point and styles to the `55gms/assets` commit. Relative imports follow that pin while hash navigation and API requests stay on the site origin. Update the player under `misc/musicplayer/js` in the assets repo, push it to main and run `node scripts/pin-game-assets.js` here after changes.

The player keeps existing browser playlists. For a saved TIDAL track it searches by title and artist, checks the duration within eight seconds when available, and reports a missing match without changing the saved entry. Older recent album and artist links open a search. Lyrics are plain text.

## Pieces

| File                        | What it does                                                                                     |
| --------------------------- | ------------------------------------------------------------------------------------------------ |
| `services/music/ytmusic.js` | Search, tracks, albums, artists, up-next, charts and lyrics through `youtubei.js`, normalised    |
| `services/music/streams.js` | Resolves a track's audio with yt-dlp, seals the URL into a token, keeps yt-dlp updated           |
| `services/music/cache.js`   | The per-worker TTL cache both use                                                                |
| `services/music/store.js`   | The disk cache: popular songs, covers and data kept on this server (see "Keeping popular music") |
| `scripts/setup-yt-dlp.js`   | Installs (or updates) the standalone yt-dlp build at `bin/yt-dlp`                                |

Why two libraries: `youtubei.js` is fast and in-process for metadata, but the googlevideo URLs its clients get stop after the first 1 MB without a proof-of-origin token. yt-dlp's clients (VISIONOS at the time of writing) get URLs that serve the whole file, and yt-dlp follows YouTube's changes within days. A resolve takes about 2 s and is cached until an hour before the URL expires (~6 h).

yt-dlp is looked up at `YTDLP_PATH`, else `bin/yt-dlp`, else `yt-dlp` on `PATH`. The deploy installs `bin/yt-dlp` when it is missing, and pm2 worker 0 runs `yt-dlp -U` a minute after boot and then daily. Without yt-dlp everything but `source` and `alternate` still works.

## Endpoints

Every id is YouTube's: tracks are 11-character video ids, albums `MPREb_…`, artists `UC…`.

| Route                                       | Answer                                                                               |
| ------------------------------------------- | ------------------------------------------------------------------------------------ |
| `GET search?q=&type=songs\|albums\|artists` | `{tracks}`, `{albums}` or `{artists}`                                                |
| `GET chart?region=us\|global`               | `{tracks}` from YouTube Music's "Top 100 Songs" playlist (US by default)             |
| `GET tracks/:id`                            | a track                                                                              |
| `GET albums/:id`                            | `{album, tracks}`                                                                    |
| `GET artists/:id`                           | `{artist, popular, albums, similar}`; `/popular` and `/albums` give one part         |
| `GET recommendations?seed=<track id>`       | `{tracks}`: YouTube Music's up-next radio for the seed                               |
| `GET lyrics?id=<track id>`                  | `{lyrics, source}` (plain text) or `{lyrics: null}`                                  |
| `GET source/:id[?quality=saver][&fresh=1]`  | `{protocol: "progressive", url: "/api/music/media/<token>", mime, duration}`         |
| `GET alternate/:id[?quality=saver]`         | `{id, track, source}`: another upload of the same song (duration within 8 s), or 404 |
| `GET media/:token`                          | the audio, with Range support                                                        |
| `GET audio/:id/:quality`                    | a kept song from disk, with Range support; 404 once the cache drops it               |
| `GET artwork?url=`                          | an image from `googleusercontent.com`, `ytimg.com` or `ggpht.com` only               |

A track is `{id, title, artist, artistId, artists: [{id, name}], album, albumId, duration, cover, art, explicit, stream}`. `cover` is 300 px and `art` 544 px, both already `/api/music/artwork` URLs. Albums are `{id, title, artist, artistId, year, type: "album"|"single", cover, art}` and artists `{id, name, cover}`.

Errors use `{error}`. A bad id or query returns 400. An unavailable video returns 403, a missing result returns 404, and an upstream failure returns 502. A YouTube bot check that the server cannot resolve returns 503.

## Playing a track

1. `GET source/:id`, then point an `<audio>` at its `url`.
2. If `source` answers 403, ask `alternate/:id` and play its `source`.
3. If the media URL answers 403, 404 (YouTube refused the URL, or a kept song was dropped) or 410 (the token outlived it), ask `source/:id?fresh=1` and resume at the same time.

`quality=saver` picks the small streams (format 139 AAC ~48 kbps, or Opus 249/250). Opus comes as `audio/webm`.

## Tokens

The media token is the googlevideo URL, its MIME type, length and expiry, deflated and sealed with AES-256-GCM under a key derived from `MUSIC_SECRET`, else `ADMIN_TOKEN_SECRET`, else a fixed string. Every pm2 worker derives the same key, so any of them can relay any token without resolving again. Even so, `media/` only fetches `https://*.googlevideo.com`, so a token sealed with a guessed key cannot point the relay anywhere else.

A request with no Range header is sent upstream as `bytes=0-` and answered 200: googlevideo throttles un-ranged requests to playback speed (a 5 MB song took 3 minutes) but not open ranges.

## Caching

Metadata is the same for everyone, so these routes replace the `/api` no-store headers with `public, max-age` (30 min for search, 1 h for chart and recommendations, 6 h for tracks, albums and artists, 24 h for lyrics, 1 year for artwork). `source` and `alternate` are `private, no-store`; media is `private, max-age=3600`. Each worker also keeps its own in-memory cache (`TtlCache`).

## Keeping popular music

Anything asked for 3 times within 24 hours is kept on the server's disk (`services/music/store.js`), shared by every pm2 worker:

- **Songs**: the 3rd `source` call for a track starts a background download of the whole file. From then on `source` answers `/api/music/audio/<id>/<quality>`, served from disk without yt-dlp or YouTube (`public, max-age` 30 days).
- **Covers**: the 3rd request for an `artwork` URL saves the image; it is served from disk after that.
- **Data**: tracks, albums, artists and lyrics are written to disk on their 3rd request and read from there first, so they survive restarts and YouTube outages. Kept data older than a week is refreshed in the background.

Search, charts and recommendations are never kept: they change.

Hits are lines appended to `hits/<sha1 of key>`; a download holds `<file>.part` (opened exclusively) as its lock and is renamed into place only when complete. Once an hour pm2 worker 0 removes quiet hit logs and dead `.part` files and, when the cache is over its cap, deletes the least recently used files (every serve touches a file's mtime) until it is under 90% of the cap.

| Env                        | Default                          |
| -------------------------- | -------------------------------- |
| `MUSIC_CACHE_DIR`          | `.music-cache/` in the repo      |
| `MUSIC_CACHE_HITS`         | 3                                |
| `MUSIC_CACHE_WINDOW_HOURS` | 24                               |
| `MUSIC_CACHE_MAX_GB`       | 50 (about 10,000 songs at ~5 MB) |

## Bot checks

Each worker starts with anonymous yt-dlp lookups. If YouTube asks it to sign in to confirm it is human, the worker logs `music: YouTube bot check`. With `YTDLP_COOKIES` configured, it retries the lookup once with cookies. A successful retry starts a 30-minute window in which that worker uses cookies first. After the window expires, it tries anonymous lookups again.

A signed-in lookup does not hand out a relayable URL. yt-dlp then uses YouTube's TV client, which needs a JavaScript runtime to solve YouTube's challenges (yt-dlp is given this Node), and its googlevideo URLs answer 403 to any client but yt-dlp itself, even with the same headers and IP. So in that mode yt-dlp downloads the whole song (about 9 s on production) into a working directory under the cache's `tmp/`, and it is kept on disk like a popular song: `source` answers `/api/music/audio/<id>/<quality>`.

Set `YTDLP_COOKIES` to the absolute path of a Netscape-format YouTube cookie export outside the checkout, readable only by the service account. Each lookup uses a private temporary copy because yt-dlp writes back to its cookie file. The server reads the export again for each signed-in lookup, so replacing the file takes effect on the next one.

If the file becomes unreadable or YouTube challenges the signed-in request during the window, the worker switches back to anonymous access and retries once. If the bot check persists or the initial cookie fallback fails, the player receives 503. Unavailable tracks still return 403 for the alternate-upload flow. Songs already on disk play without a lookup.
