# Sports

The `/sports` page requires a separate Match API service running on Node.js 22 or later. Install the service package supplied directly to the fork owner and configure only feeds you have permission to distribute.

## Connect the site

- **Same host** — Run the Match API on its default private address, `http://127.0.0.1:8787`. Leave `SPORTS_API_URL` unset on the site. Check `GET /health` on that address for `{"ok":true}`.
- **Remote service** — Set `SPORTS_API_URL` on the 55GMS server to the service's HTTPS base URL, without `/v1`. Set the same secret in `SPORTS_API_TOKEN` on both servers. Keep it out of the repository and browser code. The site sends the token as a bearer credential.

Restart the servers after configuration changes. Open `/api/sports/v1/matches` on the site to verify the connection. An empty `matches` array means no playable events currently match the request.

For a JSON-only tunnel, set `SPORTS_API_URL` to the public API origin and `SPORTS_MEDIA_URL` to the private media listener of that same process. If they share a host, use `http://127.0.0.1:8787` for media. Otherwise provide a private route or a video-capable origin. Check [Cloudflare's video policy](https://developers.cloudflare.com/fundamentals/reference/policies-compliances/delivering-videos-with-cloudflare/) before carrying video through a public hostname, including the website itself.

## Request flow

The browser uses the site's own origin for listings, playback and media. [The Fastify adapter](../routes/sports.js) accepts `GET` and `HEAD` under `/api/sports` and removes that prefix before forwarding requests. Exclude `/api/sports/*` from CDN caching and transformations. Preserve the adapter's `Cache-Control: private, no-store, no-transform` header.

### `GET /v1/matches`

Optional filters are `q`, `sport`, `league` and `live=1`. Times are ISO 8601 strings in UTC. The `kind` field is `live`, `replay` or `unknown` when live status is unconfirmed. Tournaments without a pair of opponents use `null` for both `home` and `away`.

```json
{
  "matches": [
    {
      "id": "0123456789abcdef",
      "title": "North vs South",
      "sport": "basketball",
      "league": "City League",
      "leagueId": "cityleague",
      "kind": "live",
      "home": {
        "name": "North",
        "code": "NOR",
        "logo": null,
        "color": "#224488"
      },
      "away": { "name": "South", "code": "SOU", "logo": null, "color": null },
      "start": "2026-12-18T18:00:00Z",
      "end": "2026-12-18T20:00:00Z",
      "playback": "/v1/matches/0123456789abcdef/playback"
    }
  ]
}
```

### `GET /v1/matches/<id>/playback`

The site prefixes the match's `playback` path with `/api/sports`. The service selects one working feed and returns a relative playlist URL.

```json
{
  "url": "../../media/0123456789abcdef0123456789abcdef.m3u8",
  "ticket": "example_retry_ticket",
  "endsAt": "2026-12-18T20:00:00Z"
}
```

Resolve `url` against the playback response URL. The player uses native HLS when available and the local hls.js library otherwise. On a playback error or sustained stall, it automatically requests the same endpoint with `?after=<ticket>` to try another feed. Playback stops at `endsAt`.

### `GET /v1/media/<id>.<ext>`

Match IDs use 16 lowercase hexadecimal characters and media IDs use 32. Playlists reference child playlists and segments by relative filename. The adapter allows `m3u8`, `ts`, `mp4`, `m4s`, `aac` and `vtt` and supports a single byte range per media request.

The player switches automatically after a fatal playback error, a stalled video clock or a sustained still image. A real broadcast with a stationary image can trigger a retry. If all current feeds fail, the match view stays open and checks again with increasing delays. Only the schedule end and viewer navigation close it.

## Run the tests

```sh
node --test test/sports.test.js test/sports-player.test.mjs test/sports-motion.test.js
```
