# Music API

`/api/v1/music/*` lets code outside the site search for songs and get links that play them. It runs on the same catalogue, cache and audio as the [Music page](music.md), with API keys in place of 55GMS accounts.

## Keys

```bash
node scripts/create-music-api-key.js my-bot
```

This prints the key once, and a `name:hash` entry for `MUSIC_API_KEYS` in the server's `.env`. Separate several with commas, then restart the server (`pm2 reload` in production). Only hashes are stored. Removing an entry and restarting stops that key and every link it made.

Without `MUSIC_API_KEYS` or `ADMIN_TOKEN_SECRET` every route answers 503.

Send the key with each request, from a server and not a web page, where anyone could read it:

```bash
curl -H "Authorization: Bearer $KEY" "https://55gms.com/api/v1/music/link?q=blinding+lights"
```

```json
{
  "url": "https://55gms.com/api/v1/music/play/…",
  "expires": "2026-12-31T21:00:00.000Z",
  "track": { "id": "…", "title": "Blinding Lights", "artist": "The Weeknd" }
}
```

## Routes

| Route                     | Answer                                                                                |
| ------------------------- | ------------------------------------------------------------------------------------- |
| `GET search?q=`           | `{top: {type, item}, tracks, albums, artists}`                                        |
| `GET link?q=`             | `{url, expires, track}` for the best match                                            |
| `GET tracks/<id>`         | a track                                                                               |
| `GET tracks/<id>/link`    | `{url, expires, track}`                                                               |
| `GET tracks/<id>/similar` | `{tracks}`: songs like it                                                             |
| `GET tracks/<id>/lyrics`  | `{synced: [{time, text}] \| null, plain, source}`; all empty when no lyrics are known |
| `GET albums/<id>`         | `{album, tracks}`                                                                     |
| `GET artists/<id>`        | `{artist, popular, albums, similar}`                                                  |
| `GET play/<token>`        | the audio, with Range support. Needs no key                                           |

Ids and fields are those in [Music](music.md#endpoints), with full cover URLs. Covers load from a server or an app, but not in an `<img>` on another website.

The link routes take `quality=saver` for a smaller file (about 48 kbps, sometimes WebM). The default is AAC at about 128 kbps.

## Links

A link plays for an hour for anyone who has it, on any website or app. It is sealed like the player's tickets (`services/music/access.js`) and names the song, the quality and the key. The song is looked up when the link is first played, so one that is not on disk takes a few seconds to start. When an upload cannot be played, another upload of the same song plays instead.

A song already loading when its link expires finishes, but seeking in it may fail.

## Limits and errors

Limits are per key and separate from every account's: 150 API calls per 5 minutes, 30 songs not on disk per 10 minutes and 400 per day, 400 play requests per 10 minutes, and 10 songs playing at once. Plays count against the key that made the link.

Errors are `{error}`: 400 for a bad id or query, 401 for a bad key, 403 for a song that cannot be played, 404 for nothing found or an unknown link, 410 for an expired link, 422 for an upload of 55 minutes or more, 429 over a limit (with `Retry-After`), 502 when a lookup failed, and 503 when the API is off or YouTube is [blocking the server](music.md#when-youtube-blocks-the-server).
