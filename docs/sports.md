# Sports

All visitors, including guests, can watch through one server-side connection. Only use feeds authorized for public distribution. No 55GMS login, database migration or account settings are required. The Match API runs separately.

## Configure the production deployment

An administrator of the repository that deploys the site opens **Settings → Environments → production** and sets the following [GitHub Actions secret](https://docs.github.com/en/actions/how-tos/write-workflows/choose-what-workflows-do/use-secrets) and [variables](https://docs.github.com/en/actions/how-tos/write-workflows/choose-what-workflows-do/use-variables).

| Name               | Type                 | Value                                                                                                         |
| ------------------ | -------------------- | ------------------------------------------------------------------------------------------------------------- |
| `SPORTS_API_TOKEN` | Environment secret   | The 64 hexadecimal characters from the Match API's private `.env`. Never put this in a PR, issue or variable. |
| `SPORTS_API_URL`   | Environment variable | The API origin, for example `https://sports-api.example.com`, without `/v1`.                                  |
| `SPORTS_MEDIA_URL` | Environment variable | The video endpoint of the same service. Omit only if the API URL serves both JSON and video.                  |

The service and media addresses must use HTTPS or loopback HTTP. A JSON-only tunnel requires a separate media connection. When both services run on the same machine, use `http://127.0.0.1:8787` for media. On different hosts, use a private forward on the website server or a video-capable HTTPS origin. Loopback refers to the website host. Check [Cloudflare's video policy](https://developers.cloudflare.com/fundamentals/reference/policies-compliances/delivering-videos-with-cloudflare/) for both the tunnel and the public site.

1. Set the values before merging to the official `main` branch. The production workflow runs there after checks pass. A fork's environment settings do not transfer upstream.
2. To update settings later, run **Actions → Deploy → Run workflow → main → deploy**. No new commit is necessary. Removing the secret and running Deploy disables the shared connection. Rotate compromised credentials at the Match API too.
3. Check `/api/sports/v1/matches` in a signed-out browser, then play a match on `/sports`. An empty list can be normal. If the list loads but playback fails, check the private media route from the site server.

Only the production deploy step receives the secret. The existing SSH command sends a configuration record over standard input. After health checks, the server atomically saves it outside the checkout at `~/.config/55gms/sports.json`, readable by the deploy user only. Run the workers as the same user. They refresh settings within five seconds. Invalid records leave the last saved settings intact. A rollback changes code and preserves the current settings. Never share the file, log its contents or commit it.

### Local development and self-hosting

Outside the production workflow, use those same three names in a private server environment or the git-ignored root `.env`. Restart the site after edits. A managed settings file takes precedence over the environment. Without a managed file or a configured URL, the development default is `http://127.0.0.1:8787`. Server-only environments can use that loopback address for both roles. The browser cannot set the credential or change the upstream destinations.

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
node --test test/sports*.js test/sports-player.test.mjs
```
