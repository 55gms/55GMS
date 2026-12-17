# Music

The music player's API is at `/api/music/*` (`routes/music.js`), on YouTube Music. It needs no keys or env. The browser only talks to this server: metadata comes as flat JSON, and audio and cover art are relayed.

The old TIDAL "hifi" community instances that `misc/musicplayer` used are gone (all down as of 2026-12). The path-style pass-through proxy (`/api/music/url=<url>`, `/api/music/<host>/<path>`) still serves the movie pages' TMDB calls; the named routes below win over it.

## Pieces

| File                        | What it does                                                                                  |
| --------------------------- | --------------------------------------------------------------------------------------------- |
| `services/music/ytmusic.js` | Search, tracks, albums, artists, up-next, charts and lyrics through `youtubei.js`, normalised |
| `services/music/streams.js` | Resolves a track's audio with yt-dlp, seals the URL into a token, keeps yt-dlp updated        |
| `services/music/cache.js`   | The per-worker TTL cache both use                                                             |
| `scripts/setup-yt-dlp.js`   | Installs (or updates) the standalone yt-dlp build at `bin/yt-dlp`                             |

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
| `GET alternate/:id`                         | `{id, track, source}`: another upload of the same song (duration within 8 s), or 404 |
| `GET media/:token`                          | the audio, with Range support                                                        |
| `GET artwork?url=`                          | an image from `googleusercontent.com`, `ytimg.com` or `ggpht.com` only               |

A track is `{id, title, artist, artistId, artists: [{id, name}], album, albumId, duration, cover, art, explicit, stream}`. `cover` is 300 px and `art` 544 px, both already `/api/music/artwork` URLs. Albums are `{id, title, artist, artistId, year, type: "album"|"single", cover, art}` and artists `{id, name, cover}`.

Errors are `{error}` with a status: 400 for a bad id or query, 403 from `source` when YouTube will not play the video here (age, region, removed), 404 when there is nothing, 502 when YouTube fails.

## Playing a track

1. `GET source/:id`, then point an `<audio>` at its `url`.
2. If `source` answers 403, ask `alternate/:id` and play its `source`.
3. If the media URL answers 403 (YouTube refused the URL) or 410 (the token outlived it), ask `source/:id?fresh=1` and resume at the same time.

`quality=saver` picks the small streams (format 139 AAC ~48 kbps, or Opus 249/250). Opus comes as `audio/webm`.

## Tokens

The media token is the googlevideo URL, its MIME type, length and expiry, deflated and sealed with AES-256-GCM under a key derived from `MUSIC_SECRET`, else `ADMIN_TOKEN_SECRET`, else a fixed string. Every pm2 worker derives the same key, so any of them can relay any token without resolving again. Even so, `media/` only fetches `https://*.googlevideo.com`, so a token sealed with a guessed key cannot point the relay anywhere else.

A request with no Range header is sent upstream as `bytes=0-` and answered 200: googlevideo throttles un-ranged requests to playback speed (a 5 MB song took 3 minutes) but not open ranges.

## Caching

Metadata is the same for everyone, so these routes replace the `/api` no-store headers with `public, max-age` (30 min for search, 1 h for chart and recommendations, 6 h for tracks, albums and artists, 24 h for lyrics, 7 days for artwork). `source` and `alternate` are `private, no-store`; media is `private, max-age=3600`. Each worker also keeps its own in-memory cache (`TtlCache`).
