# Sports

The `/sports` page requires a separate Match API service running on Node.js 22 or later. Install the service package supplied directly to the fork owner and configure only feeds you have permission to distribute.

## Connect the site

The site operator sets the Match API and media addresses in the host's private environment or the ignored root `.env`. Never commit credentials to Git, including `EXAMPLE.env`. Nothing in the browser may choose the upstream address. Deploying a fork affects only servers that run that fork.

- **Same host** — Run the Match API on its default private address, `http://127.0.0.1:8787`. Leave `SPORTS_API_URL` unset on the site. Check `GET /health` on that address for `{"ok":true}`.
- **Remote service** — Set `SPORTS_API_URL` on the 55GMS server to the service's HTTPS base URL, without `/v1`.

Restart the servers after configuration changes. Open `/api/sports/v1/matches` on the site to verify the connection. An empty `matches` array means no playable events currently match the request.

For a JSON-only tunnel, set `SPORTS_API_URL` to the public API origin and `SPORTS_MEDIA_URL` to the private media listener of that same process. If they share a host, use `http://127.0.0.1:8787` for media. Otherwise provide a private route or a video-capable origin. Check [Cloudflare's video policy](https://developers.cloudflare.com/fundamentals/reference/policies-compliances/delivering-videos-with-cloudflare/) before carrying video through a public hostname, including the website itself.

### Personal access

Use this mode for a private connection. Only an account with a verified token can load listings, playback or media. The signed session cookie is required on every request including native video requests. Keep the original Host, HTTPS scheme and cookies intact through any reverse proxy. A site that strips cookies cannot use this mode.

1. Configure the site's existing PostgreSQL accounts with `ACCOUNT_BACKEND=postgres`, `POSTGRES_URL` and `ADMIN_TOKEN_SECRET`. Keep existing secrets unchanged. Use HTTPS outside localhost.
2. Set `SPORTS_ACCESS=account` and leave `SPORTS_API_TOKEN` **unset on 55GMS**. The Match API still needs its own token. Set the addresses above. Account mode allows HTTPS or loopback HTTP for both services.
3. Run `openssl rand -hex 32` once. Save the result as `SPORTS_TOKEN_KEY` in the site's private environment across all workers. Keep this encryption key separate from the Match API bearer token and the tunnel token. Rebuild and restart 55GMS. The server creates the `sports_tokens` table at startup. Missing prerequisites disable account access without falling back to shared access.
4. Sign in. Go to **Profile → Account & security → Connect Sports** or use **Connect Sports** on `/sports`. Enter just the 64-character value of `SPORTS_API_TOKEN` from the Match API's private `.env`. Only do this on a deployment you trust with the token. The site operator controls the running code, database and decryption key.
5. The server verifies the token on both configured listeners before saving it. **Manage Sports** lets the owner replace or remove it. A rejected replacement leaves the old connection intact. Removing a token clears the stored copy. To revoke a compromised token, rotate it on the Match API as well.

The credential form at `/api/sports/account` runs without scripts and sends the token in a same-origin POST body. Disable request body logging on this route. AES-256-GCM binds the encrypted value to the account and both service addresses. Changing the encryption key or addresses requires users to reconnect. The service never returns saved tokens to clients. Deleting an account removes its stored token.

### Shared access

By default, the site uses a single operator-supplied `SPORTS_API_TOKEN` matching the Match API server. This grants **every visitor** access through the site. Only use this mode when all visitors are allowed to watch the feeds. The profile setting is hidden.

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
