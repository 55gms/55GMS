# Music

The music player's API is at `/api/music/*` (`routes/music.js`), on YouTube Music. It needs a signed-in 55GMS account (see "Access") and so `ADMIN_TOKEN_SECRET`; without it every player route answers 503. The browser only talks to this server: metadata comes as flat JSON, and audio and cover art are relayed under short-lived URLs tied to the account.

The old TIDAL "hifi" community instances that the old player (`misc/musicplayer`) used are gone (all down as of 2026-12), and the player itself now redirects to `/music`. The path-style pass-through proxy (`/api/music/url=<url>`, `/api/music/<host>/<path>`) still serves the movie pages' TMDB calls; the named routes below win over it.

Code outside the site uses the keyed API at `/api/v1/music/*` instead: see [Music API](music-api.md).

## Player

### The Music page

`/music` (`static/music.html`, sent for `/music` and every `/music/*` path; with the `music` feature off they redirect home and the build drops the navbar link) is one document whose views are client-side routes in `assets/js/music-app.js`:

| Path                                                     | View                                                                     |
| -------------------------------------------------------- | ------------------------------------------------------------------------ |
| `/music`                                                 | For you: quick tiles, Recently played, Your mixes, Top 100 · US          |
| `/music/explore[/<params>]`                              | Charts and YouTube Music's moods and genres, then a category's playlists |
| `/music/search?q=`                                       | Top result, songs, albums, artists (`q` stays in the browser)            |
| `/music/collection`, `/liked`                            | Your playlists, saved albums and followed artists; liked songs           |
| `/music/playlist/<id>`                                   | One of your playlists                                                    |
| `/music/s/<token>`                                       | An unlisted playlist, including its full tracklist for guests            |
| `/music/yt/<id>`, `/mix/<id>`                            | A YouTube Music playlist; a mix from `recommendations/<id>`              |
| `/music/album/<id>`, `/artist/<id>`, `/chart/us\|global` | An album, an artist, a chart                                             |

Links inside the page push history entries itself; `GMSSwap.pageKey` is `music` for all of them, so `swap.js` leaves Back and Forward between them to the page and swaps only when leaving or coming back. The views are in `music-views.js`, the look in `assets/css/music.css`, and the full bar is `music-bar.js`. Catalogue answers are kept in memory for 5 minutes per tab. A playlist and the first page of Liked songs are kept for the tab (in memory and sessionStorage, by account; `peekList`/`fetchList` in `music-api.js`): opened again they show at once and are fetched behind, and the view draws again, at the same scroll, only if the copy changed. Resting the pointer on a playlist or Liked songs link starts loading it. Any change to the library through `api()` drops every kept list. Other library answers are fetched each time. Song rows use `content-visibility: auto`, and Liked songs' Show more adds its rows under the ones drawn. Grids show 48 cards and a Show more button, and a cover that fails is tried once more after 20 to 40 s (a page of new covers can meet the server's lookup limit). Editing is `music-edit.js`: the ⋯ menu on a song (also on right-click: Play next, Add to queue, Add to playlist, Go to album or artist, Like, and Remove in your own playlist), ＋ for a new playlist, edit and delete from a playlist's ⋯, drag to reorder your own playlists, Save album, Follow, and Save to your playlists on a YouTube Music playlist. Changes show at once and go back with a toast if the server refuses them. Likes are shared state in `music-api.js`, so a heart on a row, the bar or the floating player changes them all. `music.html` loads `music-app.js` as a module, which runs once per document, so an inline script calls `GMSMusicApp.start()` again on later visits.

### The site-wide player

`static/assets/js/music-player.js` plays music on every page that swaps (`docs/page-swap.md`): `GMSSwap.music()` imports it once per tab, at boot when the tab has a saved session (`sessionStorage["gms-music-session"]`), else when something first asks to play. It puts one `<audio data-gms-keep>` on `<body>`, so swaps never touch it, and sets `window.GMSMusic`:

- `play(tracks, index, context)`, `toggle()`, `pause()`, `resume()`, `next()`, `prev()` (restarts the song past 3 s), `seek(s)`, `setVolume(0..1)`, `setShuffle(bool)`, `setRepeat("off"|"all"|"one")`, `playNext(track)`, `enqueue(tracks)`, `jump(i)`
- `state` (`{track, queue, index, position, duration, playing, buffering, shuffle, repeat, volume, context}`) and `on("state"|"time"|"track"|"queue"|"error", fn)`, which returns its `off()`. `time` comes five times a second while playing.

It follows "Playing a track" below. A minute before a ticket expires it asks `source` again: a song already fully buffered keeps the new ticket for a seek or a replay, and one still loading moves to it at the same time (a gap of about 0.2 s). When the queue ends with repeat off it adds `recommendations/<last id>`. After 30 s of a song it posts `library/history`. Every 5 s and on `pagehide` it saves the queue (up to 500 songs, as snapshots), position, volume, shuffle, repeat and context; after a reload or a page that does not swap, the player comes back paused there. It uses `GMSSwap.native` timers and listeners, so no page owns them. Signed-out visitors (no `localStorage.uuid`) get an `error` of `sign_in` and no player.

| File              | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `music-api.js`    | `api(path, opts)` (throws `{status, error}`), `searchPath(q)` with the server's query rule, liked songs (`likedIds`, `setLiked`, `onLiked`), and shared lyrics cache (`lyricsFor`, `cachedLyrics`, `prefetchLyrics`)                                                                                                                                                                                                                                                                                                                                              |
| `music-player.js` | The player above                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `music-mini.js`   | The floating card (`#gms-mini`), bottom left; hidden on `/music`, while anything is fullscreen and when signed out. It folds to its cover (`localStorage["gms-mini-collapsed"]`) and moves above a partner's outstream video in the same corner                                                                                                                                                                                                                                                                                                                   |
| `music-lyrics.js` | The lyrics view (`#gms-lyrics`), laid out after TIDAL's: the cover (tilts toward the pointer) left, Up next, Similar (`recommendations`) and Lyrics right, a full-screen button. Synced lines are followed and clickable, scrolling by hand holds them for 3.5 s, and an intro of 3 s or more or an empty line shows three dots that fill as the pause runs out. Its colours are the `--ly-*` variables on `#gms-lyrics` in `music-player.css`: neutral charcoal and white on Legacy, the theme's own background, text and accent on the others. Escape closes it |
| `music-bar.js`    | `mountBar(el, music, opts)`, the full player bar, in the lyrics view and on the Music page; its cover (and the floating card's) shows an expand mark on hover and opens the lyrics view                                                                                                                                                                                                                                                                                                                                                                           |
| `music-icons.js`  | Lucide icons, `time()`, `escapeHtml()`, and `ensureStyles()` for `assets/css/music-player.css`                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |

All colours come from the theme: `music-player.css` defines `--music-panel`, `--music-side`, `--music-raise`, `--music-raise-2` and `--music-dim` on `:root` from the `--site-*` values, with a 1px edge on the black themes.

The modules import each other with a literal `?v=N`, which the build replaces with its own version. The URLs inside strings are not replaced: `swap.js`'s `import()` of `music-player.js` and `music-mini.js`, and the stylesheet in `ensureStyles()`. Bump those by hand when the file changes.

### The old player

The old player (`misc/musicplayer`, files in the `55gms/assets` repo) is retired: `static/misc/musicplayer/index.html` now sends visitors to `/music`, and the Music card in Apps opens `/music`. Its playlists stay in that browser's `localStorage["monochrome-playlists"]` (`[{id, name, createdAt, updatedAt, tracks}]`) and its recent albums and artists in `monochrome-recent-activity` (`{albums, artists}`). The first time a signed-in visitor opens `/music` in that browser, `music-app.js` posts each playlist to `library/import/playlist` (its `id` is the `sourceId`, so a repeat is harmless), then the recent albums and artists to `library/import/recent`, with progress in the sidebar. It then sets `localStorage["gms-music-imported"]` to the date; an import cut short by an error is left unset and runs again on the next visit. The old keys are never changed or removed.

## Pieces

| File                             | What it does                                                                                   |
| -------------------------------- | ---------------------------------------------------------------------------------------------- |
| `services/music/ytmusic.js`      | Search, tracks, albums, artists, up-next, charts and lyrics through `youtubei.js`, normalised  |
| `services/music/streams.js`      | Resolves a track's audio with yt-dlp, seals the URL into a token, keeps yt-dlp updated         |
| `services/music/access.js`       | Accounts, audio tickets, cover art keys and per-account limits (see "Access")                  |
| `services/music/catalog.js`      | The catalogue check: real titles, albums, years and covers from Deezer, then MusicBrainz       |
| `services/music/covers.js`       | Covers by album, track or artist id: found once, saved in four sizes, served publicly          |
| `services/music/search.js`       | The Music page's search: YouTube Music and Deezer merged and ranked, with a top result         |
| `services/music/lyrics.js`       | Synced lyrics from LRCLIB, plain text from LRCLIB or YouTube Music as the fallback             |
| `services/music/youtubeGuard.js` | Stops every worker's YouTube Music requests for a while after a block                          |
| `services/music/cache.js`        | The per-worker TTL cache both use, and `cachedOnDisk` for searches kept across restarts        |
| `services/music/store.js`        | The disk cache: played songs, covers and data kept on this server (see "Keeping played music") |
| `scripts/setup-yt-dlp.js`        | Installs (or updates) the standalone yt-dlp build at `bin/yt-dlp`                              |

Why two libraries: `youtubei.js` is fast and in-process for metadata, but the googlevideo URLs its clients get stop after the first 1 MB without a proof-of-origin token. yt-dlp's clients (VISIONOS at the time of writing) get URLs that serve the whole file, and yt-dlp follows YouTube's changes within days. A resolve takes about 2 s and is cached until an hour before the URL expires (~6 h).

yt-dlp is looked up at `YTDLP_PATH`, else `bin/yt-dlp`, else `yt-dlp` on `PATH`. The deploy installs `bin/yt-dlp` when it is missing, and pm2 worker 0 runs `yt-dlp -U` a minute after boot and then daily. Without yt-dlp everything but `source` and `alternate` still works.

## Endpoints

Every id is YouTube's: tracks are 11-character video ids, albums `MPREb_…`, artists `UC…`.

| Route                                                             | Answer                                                                                  |
| ----------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| `GET search/<base64url q>`                                        | `{top: {type, item}, tracks, albums, artists}`, see "Search"                            |
| `GET search/<type>/<base64url q>` (`type` songs\|albums\|artists) | `{tracks}`, `{albums}` or `{artists}`                                                   |
| `GET chart[/<region>]` (us\|global)                               | `{tracks}` from YouTube Music's "Top 100 Songs" playlist (US by default)                |
| `GET explore`                                                     | `{categories: [{title, group, params, color}]}`: YouTube Music's moods and genres       |
| `GET explore/<params>`                                            | `{title, playlists: [{id, title, subtitle, cover, art}]}`: one category's playlists     |
| `GET playlists/<id>`                                              | `{playlist: {id, title, subtitle, description, cover, art}, tracks}` (PL…, RD…, OLAK…)  |
| `GET tracks/:id`                                                  | a track                                                                                 |
| `GET albums/:id`                                                  | `{album, tracks}`                                                                       |
| `GET artists/:id`                                                 | `{artist, popular, albums, similar}`; `/popular` and `/albums` give one part            |
| `GET recommendations/<track id>`                                  | `{tracks}`: YouTube Music's up-next radio for the seed                                  |
| `GET lyrics/<track id>`                                           | `{synced: [{time, text}] \| null, plain, source: "lrclib"\|"youtube"\|null, lyrics}`    |
| `GET key`                                                         | `{key, expires}`: the cover art key for this account (1 hour)                           |
| `GET source/:id[?quality=normal][&fresh=1][&ahead=1]`             | `{protocol: "progressive", url: "/api/music/stream/<ticket>", mime, duration, expires}` |
| `GET alternate/:id[?quality=normal]`                              | `{id, track, source}`: another upload of the same song (duration within 8 s), or 404    |
| `GET stream/:ticket`                                              | the audio, from disk or relayed, with Range support                                     |
| `GET artwork/<base64url cover URL>?k=<key>`                       | an image from `googleusercontent.com`, `ytimg.com` or `ggpht.com` only                  |
| `GET cover/<album\|track\|artist>/<id>/<96\|300\|544\|1000>.jpg`  | the cover, public (no account), see "Covers"                                            |

A track is `{id, title, artist, artistId, artists: [{id, name}], album, albumId, duration, cover, art, explicit, videoType, stream}`, plus `year` and `isrc` from `tracks/:id` when the catalogue knows the song. `cover` is 300 px and `art` 544 px, both `/api/music/cover/…` URLs (see "Covers"): a song's is its album's, a track with no album has its own. The old player still adds `?k=` to them, which they ignore. Older saved playlists hold `/api/music/artwork/<base64url>` URLs, which still answer. Albums are `{id, title, artist, artistId, year, type: "album"|"single", cover, art}` and artists `{id, name, cover}`.

Errors use `{error}`. No session (or a deleted account) returns 401 `{error: "sign_in"}`, and a limit 429 with `Retry-After`. A bad id or query returns 400. An unavailable video returns 403, a missing result returns 404, and an upstream failure returns 502. A YouTube bot check that the server cannot resolve returns 503, and so does a `source` or `alternate` call when this worker's yt-dlp queue is full or has kept it waiting 15 seconds. Lyrics come from LRCLIB (trying the cached track or the hint saved when normalising search/album/playlist/chart results first, running `/api/get` and `/api/search` together when album and duration are known, and falling back to the full catalogue-checked track only when synced lines are not found), else YouTube Music's plain text; the result is kept on disk under `v3:lyrics:<id>` (permanent for liked songs). The player preloads the active song's lyrics as soon as it loads, preloads the next queued song once playback starts, and warms on hover/focus of the Lyrics button or cover. `synced` lines have `time` in seconds, sorted, with blank lines kept as `""`; `lyrics` repeats the text for the old player. All three empty means no source has lyrics for the song; a failed lookup is a 502 and is not cached.

## Catalogue

YouTube Music finds a song's audio, but its titles, albums and thumbnails are often an uploader's. Two fixes run on every track:

- **Song version first.** A track that comes back as a video (`videoType: "video"`: a music video, a fan upload) is swapped for its song upload (YouTube's ATV type, `videoType: "song"`) in search, the charts, recommendations and an artist's popular songs. The song is YouTube Music's own counterpart when it offers one, else the first song in a songs search with the same title and a shared artist (durations are not compared: videos run longer). Each lookup is kept on disk for 30 days (`counterpart:<id>`), misses too.
- **Catalogue check** (`services/music/catalog.js`). `tracks/:id` looks the song up on Deezer's public API (`artist:"…" track:"…"`) and takes the entry with the same ISRC, else the same title, a shared artist and a duration within 3 s, else asks MusicBrainz. From the match come the title, album, year, explicit flag and ISRC. The YouTube id and artist links stay. Search, charts and lists are not checked one by one.

Requests to Deezer (at most 40 per 5 s per worker), MusicBrainz and the Cover Art Archive (1 per second) send `User-Agent: 55GMS-music/1.0 (+https://55gms.com)` and nothing about the account. Answers are kept in memory and on disk as unplayed data: Deezer searches for a day, matches and album covers for 30 days.

## Search

`GET search/<q>` is the Music page's search. `<q>` is the base64url of the normalised query: accents dropped, lowercased, spaces collapsed, at most 200 characters (`normaliseQuery`), so "São Paulo" and "SAO PAULO" share one cached copy; a query that is not normalised answers 301 to the one that is. The old `search/<type>/<q>` and `search?q=&type=` forms stay for the old player.

Search answers, the Music page's and the old player's typed searches alike, are kept in memory and on this server's disk (`cachedOnDisk` in `services/music/cache.js`), so a restart or deploy does not send them all back upstream and every pm2 worker shares them. They are permanent (`store.markPermanent`): a saved search is always answered from disk, and one over 3 days old is also refreshed in the background, so new releases appear. An answer with no results is only good for 30 minutes and never replaces a real one. They count towards the disk cache's size cap like the rest.

It runs three searches together: YouTube Music unfiltered (its top result card and every song, video, album and artist), YouTube Music songs only, and Deezer. If either YouTube search fails, so does the whole search (or the last good answer is given): Deezer alone finds nothing playable, and saving that would show "no results". Videos become their song upload when it is among the results or was found before; at most two others are looked up, one request each. Deezer's two best hits that YouTube did not return are looked up as songs (by title and artist, the best one also by title and album), else as an upload titled "<artist> - <title>"; one found that way shows the song's real title and artists. Other people's remixes, slowed, sped-up, live, karaoke, cover, reprise and "type beat" uploads are dropped unless the query names them, and so is an upload of a title Deezer knows only by other artists. One of each song is kept (the song upload over its video).

So a new search costs YouTube 2 requests, and at most 7. The page searches 600 ms after typing stops, or at once on Enter.

### When YouTube blocks the server

Google answers a server that asks too much with a 403 "automated queries" page (or 429), slowly, and lifts it some hours after the traffic drops. Every YouTube Music request goes through `services/music/youtubeGuard.js`: at the first such answer it logs `music: YouTube blocked this server`, and every worker (through Redis) stops asking for 2 minutes, then 5, 15, 30 and 60 for each block within 6 hours of the last. Meanwhile what is on disk still answers, other lookups fail at once with 503, and an import stops instead of saving its songs as missing. yt-dlp's audio lookups are separate (`YTDLP_COOKIES`).

Tracks are ranked by: the query naming both the title and an artist; being a song upload; the query naming the title; Deezer's popularity; YouTube's order. The top result is an artist whose name is the query (when YouTube Music's top card is that artist, or no song has that title), else an album named by the query with its artist, else the first track.

## Library

Create and edit accept an optional description (500 characters), cover (see "Uploaded covers"), and `shareByLink` switch. This switch uses the same revocable link as the Share dialog. Omitting it preserves existing access.

The Music page's library lives on the 55GMS account (tables in `services/music/librarySchema.js`, storage in `services/music/library.js`, routes in `routes/musicLibrary.js` under `/api/music/library`). It needs the `music` feature (the Postgres account backend and `ADMIN_TOKEN_SECRET`); without it every library route answers 503. All library responses use `private, no-store`. Except for shared playlist previews, routes require a session and allow 600 requests per 5 minutes per account. Errors are `{error}`: 401 `sign_in`, 400 for a bad body, 404 `not_found`, 409 at a limit.

| Route                                                 | Does                                                                                                                                                                                                                 |
| ----------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /`                                               | `{playlists: [{id, name, count, covers (up to 4), sourceId, updatedAt, shareToken}], saved, liked: {count}, albums, artists}`                                                                                        |
| `GET /playlists/:id`                                  | `{playlist, tracks: [{position, track, addedAt, missing}]}`                                                                                                                                                          |
| `POST /playlists` `{name, tracks?}`                   | `{id}`; a new playlist goes to the top                                                                                                                                                                               |
| `PATCH /playlists/:id` `{name}`                       | updates playlist details                                                                                                                                                                                             |
| `DELETE /playlists/:id`                               | deletes it and its songs                                                                                                                                                                                             |
| `POST /playlists/:id/tracks` `{tracks}`               | appends up to 500 songs, `{count}`                                                                                                                                                                                   |
| `DELETE /playlists/:id/tracks/:position?track=`       | removes one; the positions after it move up. With `track`, 409 `playlist_changed` unless that song is at that position                                                                                               |
| `PATCH /playlists/:id/order` `{from, to, track}`      | moves one song; with `track`, 409 `playlist_changed` unless that song is at `from`                                                                                                                                   |
| `GET /liked[?before=&limit=]`                         | `{tracks: [{track, likedAt}], next}`, newest first, 100 a page                                                                                                                                                       |
| `GET /liked/ids`                                      | `{ids}`, to mark liked songs                                                                                                                                                                                         |
| `PUT /liked/:trackId` (body: the track)               | likes it, and makes its audio and data permanent on disk (`store.markPermanent`)                                                                                                                                     |
| `DELETE /liked/:trackId`                              | unlikes it                                                                                                                                                                                                           |
| `GET /collection`                                     | `{albums, artists}` saved and followed                                                                                                                                                                               |
| `PUT\|DELETE /albums/:id`                             | saves (body: the album) or unsaves an album                                                                                                                                                                          |
| `PUT\|DELETE /artists/:id`                            | follows (body: the artist) or unfollows an artist                                                                                                                                                                    |
| `POST /history` (body: the track)                     | records a play (the player posts after 30 s); the last 200 are kept                                                                                                                                                  |
| `GET /history[?limit=]`                               | the most recent plays, one per song                                                                                                                                                                                  |
| `GET /mixes`                                          | up to 5 `{id (seed track), title: "<Artist> Mix", artists, cover}` from the most played artists in the last 200 plays; open one with `recommendations/<id>`                                                          |
| `POST /import/playlist` `{sourceId, name, tracks}`    | imports one old player playlist (up to 5,000 songs), `{id, matched, missing}`; the same `sourceId` again returns the playlist already imported. A new one counts against 40 per account per day, one at a time (429) |
| `POST /import/recent` `{albums, artists}`             | saves and follows the old player's recent albums and artists found on YouTube Music (up to 50 each), `{albums, artists}`                                                                                             |
| `POST /import/read` `{url}`                           | reads a shared playlist or album link from another service (below): `{provider, providerName, kind, sourceId, name, owner, image, songs, existing}`; 60 per account per hour                                         |
| `POST /import/match` `{songs}`                        | finds up to 25 of those songs on YouTube Music: `{rows}`, each `{track}` or `{missing: true, track}`; 400 calls per account per day                                                                                  |
| `POST /import/save` `{sourceId, name, rows, replace}` | saves the matched rows as a playlist, `{id, matched, missing}`; a `sourceId` already imported returns `{id, name, existed}`, or with `replace` fills that playlist again. 40 per account per day                     |

### Sharing playlists

Playlists start private. **Share**, in the menu behind a playlist’s ⋯ or a right-click on it, opens a dialog (`music-share-dialog.js`) that lists friends and groups, latest conversations first, above a Copy link button. Copying a link or sending a card calls `PUT /playlists/:id/share` to get a stable, random token. The link uses the current origin and `/music/s/<token>`. Music search and chat parse links locally and discard the origin. Only a standalone link becomes a chat card. An explicit attachment stores the token in `messages.playlistToken` and the optional note in `content`. The chat server delivers it to the usual rooms after the membership and blocking checks.

- `GET /shares/:token` returns the creator’s handle, playlist metadata and tracklist. Use `?preview=1` for the first three playable rows. Both forms allow 180 requests per minute per account or guest IP. A matching `revision` returns only the revision, handle and viewer flags. Unknown and revoked links return the same 404.
- `POST /shares/:token/listen` requires a session and resolves the current list for playback or queueing. Guests sign in with the local link as `next`. The existing audio ticket checks still apply.
- `PUT` and `DELETE /shares/:token/save` change the listener’s private save. `GET /saved` lists those saves, which also appear under `saved` in the library summary. Each points to the current playlist.
- Only the owner can call `DELETE /playlists/:id/share`. Deleting a share or its playlist removes the saves by cascade. Sharing again creates a new token. A revoked chat card loses its metadata and leaves the note visible.

The player, active playlist and visible chat cards check for changes every 15 seconds, on focus and on reconnect. The player also checks before advancing. Stable entry UUIDs distinguish duplicate songs as positions change. An edit replaces the upcoming playlist entries while preserving the current song, completed entries, surviving shuffle order and manual queue choices.

Run `node --test test/playlist-sharing*.test.js` with `MUSIC_TEST_DATABASE_URL` set to a disposable PostgreSQL database to include the database and chat route checks.

### Imports

**Import.** The old player kept playlists in `localStorage["monochrome-playlists"]`. A YouTube-era song (an 11-character id) is kept as it is. A TIDAL-era song is searched by title and artist (the Music page's search) and matched when its title is the same and its length is within 8 s; at most 4 are looked up at once per request. A song nothing matches is kept greyed out, `missing: true`, under the id `legacy:<old id>`, with the old title, artist, album and length.

**Importing from other services.** `/music/import` (`assets/js/music-import.js`) takes a share link to a playlist or album, or a pasted list. `services/music/importLinks.js` reads the link with each service's own public web endpoints, with no account and nothing about the visitor, and fetches only its fixed list of hosts (a short link is followed hop by hop while it stays on them):

- **Spotify** (playlists, albums, `spotify:` URIs): the embed page gives the name, cover, first 100 songs and an anonymous token; longer playlists are paged with the web player's `fetchPlaylist` query (`SPOTIFY_PLAYLIST_QUERY`, a persisted-query hash Spotify may change; if it fails, the first 100 are imported).
- **Apple Music** (playlists, including shared `pl.u-` ones, and albums): `amp-api.music.apple.com` with the public token in the web player's script bundle, kept 12 hours.
- **YouTube and YouTube Music** (playlists and `MPREb_` albums): youtubei.js (`ytmusic.playlistAll`), videos swapped for their song versions. Their songs are already on YouTube and are kept as they are. Mixes (`RD…`) are refused.
- **Deezer** (playlists, albums): its public API.
- **TIDAL** (playlists, albums): `api.tidal.com/v1` with the token TIDAL's web embeds use.
- **SoundCloud** (sets): `api-v2.soundcloud.com/resolve` with the `client_id` from soundcloud.com's scripts, kept 12 hours and refreshed on a 401. Titles lose upload noise, and "A - B" is tried both ways round.
- **Amazon Music** has no public playlist pages: the page asks for a text or CSV export instead.

A pasted list is parsed in the browser: a CSV with a title column (Exportify, TuneMyMusic, Soundiiz and the like; artist, album, duration and ISRC columns are used when present), else one song a line as "Artist - Title", "Title by Artist" or tab-separated. Its `sourceId` is `text:list:<hash of its songs>`. A link's is `<provider>:<kind>:<id>`, so importing it again offers the playlist already made, or to update it.

The page matches songs 25 a call, two calls at once, showing each row as it is found. `library.matchSong` searches YouTube Music's songs for "title first-artist", then the full search; it takes a song with the same title and a shared artist within 20 s, else the same title within 8 s, else a title that contains the other with a shared artist within 8 s (for SoundCloud uploads with no artist, the same title within 15 s). Songs not found are saved greyed out under `legacy:imp-<hash>`, like the old player's.

Rows hold a snapshot of the track, album or artist (id, title, artist, artists, album, albumId, duration, cover, art, explicit), so lists render with no lookups. Snapshots are checked: a track id must be a video id, strings are cut at 300 characters, and covers must be `/api/music/cover/…` paths. Limits: 200 playlists, 5,000 songs in each, 10,000 likes, 2,000 saved albums and followed artists, names 1 to 100 characters. Positions in a playlist are dense from 0, and removing or moving renumbers them in one transaction.

## Covers

`GET cover/<kind>/<id>/<size>.jpg` serves a cover by id: `album` (`MPREb_…`), `track` (a video id, for a song with no album), `artist` (`UC…`) or `playlist` (a YouTube Music playlist id), at 96, 300, 544 or 1000 px (song rows and the sidebar use 96, through `thumb()` in `music-api.js`). It needs no account and has no query string, so it is `public, max-age=31536000, immutable` and Bunny keeps one copy for everyone; the session hook leaves it alone so no renewed cookie makes it private. It still refuses `Sec-Fetch-Site: cross-site` (403).

The first request for a cover finds its image: the one seen while normalising that item (`cover-src:<kind>:<id>`, kept on disk), else the catalogue's (Deezer or the Cover Art Archive), else a fresh YouTube Music lookup. It downloads it once (Google, YouTube, Deezer and the Cover Art Archive only), writes all four sizes as JPEG with `sharp` into the cache's `art/` (`cover-<kind>-<id>-<size>.jpg`, kept like played items), and serves the rest from disk. Concurrent requests for one cover share one lookup. An id that nothing knows gets 404 (`public, max-age=3600`) and a marker (`cover-none:…`) that answers the next requests for a day without a lookup; a lookup that failed upstream gets 502 and is retried after 5 minutes. Covers not on disk count against 300 lookups per minute per address and 1,200 per minute in all, per worker (429); the per-address cap is that high because visitors through a Bunny pull zone share the edge's address. A 96 px request for a cover kept from before that size existed is resized from its 300 px file, with no lookup. Songs added to a playlist (including imports) or liked have their covers built in the background (`warmCovers`, two at a time per worker, and only while under half of the overall lookup budget), so the list finds them on disk when it opens. Set `MUSIC_LOG_COVERS=1` to print each lookup.

### Uploaded covers

A playlist can have its own cover, uploaded in the Create and Edit dialog. Creating or editing takes `cover`: a JPEG, PNG or WebP data URL up to 1,500,000 characters sets it, `null` removes it (the playlist goes back to its songs' covers), and leaving it out keeps it. The browser crops to a 640 px square first; `services/music/customCovers.js` decodes whatever arrives and writes it again as WebP of at most 640 px and 150 KB, so no metadata or other bytes are kept.

- **Storage**: the bytes are in Postgres (`music_covers`), once per distinct picture, named by the start of their SHA-256; `music_playlists.cover_id` points at them. A picture is deleted when the last playlist using it changes cover or is deleted, and pictures left by deleted accounts are cleared when the server starts. The covers of one account's playlists may take 10 MB (409 `cover_storage_full`).
- **Limits**: 20 uploads an hour and 60 a day per account (429 `cover_limit` with `Retry-After`). Edits that do not upload are not counted.
- **Serving**: `GET cover/custom/<id>/<size>.jpg`, like every other cover, so the sidebar, shared playlists and chat cards use it and Bunny caches it. The disk cache holds the sizes and can be cleared at any time. The address is public but cannot be guessed; a cover someone already loaded can stay in caches after it is removed.
- `music_playlists.cover` held covers as data URLs before this. The server moves them to `music_covers` as it starts and no longer reads the column.

Kept data written before covers by id (`track:`, `album:`, `artist:` keys) is no longer read: those keys are now `v2:…`.

## Playing a track

1. `GET source/:id`, then point an `<audio>` at its `url`.
   An upload of 55 minutes or more (an hour-long mix) answers 422, and the player says "Sorry, this isn't supported": YouTube sends those too slowly to keep on disk. The player checks the length it knows first (`tooLong` in `music-api.js`, the same limit as `MAX_SECONDS` in `streams.js`): picking one leaves the current song playing, one met in a queue is skipped, and recommendations leave them out.
2. If `source` answers 403, ask `alternate/:id` and play its `source`.
3. If the stream fails after its `expires`, ask `source/:id` again for a new ticket and resume at the same time.
4. Otherwise, if it answers 403 or 404 (YouTube refused the URL, or a kept song was dropped), ask `source/:id?fresh=1` and resume.

Songs play at saver quality by default: the small streams (format 139 AAC ~48 kbps, or Opus 249/250, which comes as `audio/webm`). `quality=normal` asks for format 140 (AAC ~128 kbps). A song already kept on disk at normal quality, such as the preloaded ones, is served as it is for a saver request instead of being downloaded again.

## Access

Music is for 55GMS accounts only, and its audio and covers are served under URLs that expire, belong to one account and are counted against it (`services/music/access.js`).

- **JSON routes** (`key`, `search`, `chart`, `tracks`, `albums`, `artists`, `recommendations`, `lyrics`, `source`, `alternate`) need the session: the cookie, or the `X-GMS-Session` header the player sends from `localStorage["gms-session"]` (Bunny strips cookies). The account must still exist (checked at most every 5 minutes per worker).
- **Audio** is `stream/<ticket>`. `source` seals a ticket per account and per call with AES-256-GCM under a key derived from `MUSIC_SECRET`, else `ADMIN_TOKEN_SECRET`: the account, the song, its quality, the googlevideo URL (never shown to the browser) and an expiry 20 minutes out (sooner if the URL dies first). The ticket is checked when each request starts, so a song that is already loading finishes; a seek after expiry gets 410 and the player renews the ticket and resumes. Even a ticket sealed with a leaked key only reaches `https://*.googlevideo.com`.
- **Cover art** takes `k=`, a scoped token (`music-art`) for the account that lasts an hour. The player fetches one from `key` on load, renews it when 20 minutes are left, and retries an image that failed with an old key. The session cookie is accepted too.
- **Hotlinking**: `stream` and `artwork` refuse requests the browser marks `Sec-Fetch-Site: cross-site`.
- **Limits**, per account across every pm2 worker: 300 JSON requests per 5 minutes; 60 `source`/`alternate` per 10 minutes and 800 per day; 400 stream requests per 10 minutes and 3 open at once; 1,500 covers per 10 minutes; 30 keys per 10 minutes. A limit hit by anything but the JSON routes is logged with the account (`music limit hit`). The counters live in Redis (`REDIS_URL`, keys `music:limit:<name>:<uuid>`), and open streams are a sorted set per account (`music:streams:<uuid>`) whose members are leases of 2 minutes that an open stream renews, so a crashed worker frees its streams within 2 minutes. Without Redis, or after a request to it fails or takes over 250 ms, the worker counts on its own for the next 30 seconds and logs `music: limits fall back to per worker`.

The old unsigned `media/<token>` and `audio/<id>/<quality>` URLs answer 410.

A request with no Range header is sent upstream as `bytes=0-` and answered 200: googlevideo throttles un-ranged requests to playback speed (a 5 MB song took 3 minutes) but not open ranges.

## Caching

The account check keeps direct traffic without credentials off this server; it does not hide what a cache already holds. Metadata and covers are the same for everyone, so these routes replace the `/api` no-store headers with `public, max-age`, and Bunny may cache them (30 min for search, 1 h for chart and recommendations, 6 h for explore, playlists, tracks, albums and artists, 24 h for lyrics, 1 year for artwork). Bunny pull zones cache by path and ignore the query string, so everything a cacheable answer depends on is in the path (`search/<type>/<q>`, `lyrics/<id>`, `artwork/<cover>`): with it in the query, every search or cover on a Bunny hostname got the first one cached. The query forms (`search?q=`, `lyrics?id=`, `recommendations?seed=`, `chart?region=`, `artwork?url=`) still answer, for old players on hostnames without such a cache. The `?k=` on a cover is not part of Bunny's cache key, so a cover Bunny holds is served without checking it. Errors, `key`, `source`, `alternate` and `stream` are `private, no-store` and keep `CDN-Cache-Control: no-store`: tickets belong to one account. Each worker also keeps its own in-memory cache (`TtlCache`), shared by all accounts.

## Keeping played music

Everything the player plays is kept on the server's disk (`services/music/store.js`), shared by every pm2 worker:

- **Songs**: every `source` call for a song not yet on disk starts a background download of the whole file. From then on its tickets are served from disk without yt-dlp or YouTube. googlevideo refuses some requests at random (403), so a refused download is tried again with the same URL after 2 s, then once with a fresh lookup when one of the worker's yt-dlp slots is free. A ticket made before the download finished is served from disk too once it has, while the file is still byte for byte YouTube's (same size, not remuxed).
- **The next song** is looked up when the current one has 10 seconds left (`lookAhead` in `music-player.js`, `source/:id?ahead=1`), as a first lookup takes about 3 to 5 s. When the queue is about to run out, the player fetches recommendations then as well. With `ahead=1` the server also checks the URL and does one fresh lookup if googlevideo refuses it, since a refused URL mostly stays refused.
- **Covers**: every `artwork` image is saved and served from disk after that. Covers are kept by host and path, so a different query string is the same cover.
- **Data**: tracks, albums, artists and lyrics are written to disk on their first request and read from there first, so they survive restarts and YouTube outages. Kept data older than a week is refreshed in the background.

Search, charts and recommendations are never kept: they change.

How long an item stays:

- **Played items** are deleted after 2 weeks without a play.
- **Preloaded items** (anything saved without the `played` flag, such as the songs preloaded by hand on production) are deleted after 2 months without a play.
- **Permanent items** never expire. An item becomes permanent at 10 plays. Each account counts once a day per item, so one account playing a song on 10 days makes it permanent; data requests carry no account and count once a day. A song's plays are counted across both qualities. Plays are lines in `plays/<id>`; a permanent item has a marker in `permanent/<id>`, and its play log is dropped.

"Without a play" is measured by the file's mtime, which every serve from disk updates.

A download holds `<file>.part` (opened exclusively) as its lock and is renamed into place only when complete. Once an hour pm2 worker 0 sweeps the cache: it deletes expired items, play logs idle for 2 months, dead `.part` files and working directories and, when the cache is over its cap, the least recently played items until it is under 90% of the cap, permanent ones only when nothing else is left. Everything under the cache directory counts towards the cap. The sweep holds `sweep.lock` and saves the total to `usage.json`. Each worker adds what it keeps to that total and keeps nothing new past the cap or with less than `MUSIC_CACHE_MIN_FREE_GB` free on the disk. A worker that has kept 2% of the cap since the last sweep, or reached the cap, starts a sweep early. Audio a cookie lookup has downloaded is always kept, as it is the only copy that plays.

| Env                           | Default                             |
| ----------------------------- | ----------------------------------- |
| `MUSIC_CACHE_DIR`             | `.music-cache/` in the repo         |
| `MUSIC_CACHE_MAX_GB`          | 200 (about 55,000 songs at ~3.5 MB) |
| `MUSIC_CACHE_MIN_FREE_GB`     | 2                                   |
| `MUSIC_CACHE_PLAYED_DAYS`     | 14                                  |
| `MUSIC_CACHE_PRELOADED_DAYS`  | 60                                  |
| `MUSIC_CACHE_PERMANENT_PLAYS` | 10                                  |

## Bot checks

Each worker starts with anonymous yt-dlp lookups. If YouTube asks it to sign in to confirm it is human, the worker logs `music: YouTube bot check`. With `YTDLP_COOKIES` configured, it retries the lookup once with cookies. A successful retry starts a 30-minute window in which that worker uses cookies first. After the window expires, it tries anonymous lookups again.

A signed-in lookup does not hand out a relayable URL. yt-dlp then uses YouTube's TV client, which needs a JavaScript runtime to solve YouTube's challenges (yt-dlp is given this Node), and its googlevideo URLs answer 403 to any client but yt-dlp itself, even with the same headers and IP. So in that mode yt-dlp downloads the whole song (about 9 s on production) into a working directory under the cache's `tmp/`, and it is kept on disk like any played song.

Set `YTDLP_COOKIES` to the absolute path of a Netscape-format YouTube cookie export outside the checkout, readable only by the service account. Each lookup uses a private temporary copy because yt-dlp writes back to its cookie file. The server reads the export again for each signed-in lookup, so replacing the file takes effect on the next one.

If the file becomes unreadable or YouTube challenges the signed-in request during the window, the worker switches back to anonymous access and retries once. If the bot check persists or the initial cookie fallback fails, the player receives 503. Unavailable tracks still return 403 for the alternate-upload flow. Songs already on disk play without a lookup.
