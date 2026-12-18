# Sports

Sports requires a signed-in 55GMS account. The site uses its existing account configuration and session secret. There is no additional Sports secret, deployment setting, or database migration. With accounts or signing disabled, the service returns HTTP 503.

On `*.b-cdn.net` mirrors, Bunny strips the session cookie that native video playback needs. If sign-in fails, the page offers a link to [Sports on 55gms.com](https://55gms.com/sports). The link carries no session information. Viewers may need to sign in again there.

## How the site connects

The site server sends match queries, playback requests and media requests to `https://sports-api.roosterpanic.com`. This is a separate service operated outside 55GMS. The operator can see filters, match and media IDs, retry tickets and byte ranges. The adapter does not send viewer cookies, account IDs, browser authorization headers or the site secret. Only use feeds authorized for the site's audience.

Each worker derives the same Sports Ed25519 signing key using HKDF with a dedicated context and the existing `ADMIN_TOKEN_SECRET`. The [signer](../services/sports/signing.js) signs the method, path with query, byte range, timestamp and a random nonce. The public endpoint `/api/sports/site-key` publishes only the verification key as a JWK.

## Match API operator

1. Serve JSON and video on the same HTTPS origin. Use the combined listener on `127.0.0.1:8787`. Port 8788 serves only JSON. Check the [video delivery policy](https://developers.cloudflare.com/fundamentals/reference/policies-compliances/delivering-videos-with-cloudflare/) for Cloudflare routes on either side.
2. Disable caching and preserve the request target, method, `Range`, `X-Sports-Time`, `X-Sports-Nonce` and `X-Sports-Signature`. Keep the server clock synchronized.
3. Enable site signature verification on the Match API. The first signed request prompts it to fetch and pin the public key from `https://55gms.com/api/sports/site-key` over HTTPS. The official site must deploy this change before pairing can succeed. After a confirmed session secret rotation, the API operator must replace the pin.
4. Confirm that signed-out listing and media requests return HTTP 401. Sign in on the official site, open `/sports` and test an available match. A successful health check alone does not verify playback.

## Request flow

The browser uses the site's own origin for listings, playback and media. The [Fastify adapter](../routes/sports.js) checks the signed session cookie and looks up the account directly in the configured account store for each allowed `GET` and `HEAD` under `/api/sports/v1/`. A missing account returns HTTP 401. A failed lookup returns HTTP 503. After a successful check, the usual daily renewal uses that same verified cookie session. Neither a session header alone nor a change in browser storage grants access.

The adapter removes `/api/sports` before signing and forwarding an allowed request. Exclude `/api/sports/*` from CDN caching and transformations. Preserve the adapter's `Cache-Control: private, no-store, no-transform` header.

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

The Sports page resolves `url` against the playback response URL. Return a playlist with no query string, named with a 32-character lowercase hexadecimal ID and a `.m3u8` extension directly under `/api/sports/v1/media/` on the site's own origin. Each retry `ticket` must contain 1–256 ASCII letters, digits, underscores or hyphens. The player and adapter both enforce that format.

The player uses native HLS when available and the local hls.js library otherwise. On a playback error or sustained stall, it automatically requests the same endpoint with `?after=<ticket>` to try another feed. The earliest scheduled deadline or deadline from an accepted source applies across source changes and reconnects. A rejected URL or ticket cannot shorten it.

### `GET /v1/media/<id>.<ext>`

Match IDs use 16 lowercase hexadecimal characters and media IDs use 32. The adapter accepts `m3u8`, `ts`, `mp4`, `m4s`, `aac` and `vtt`. Serve complete UTF-8 playlists of at most 1 MiB with HTTP 200. Before sending a playlist to either player, the adapter checks URI lines and quoted URI attributes for relative media filenames. Variant playlists must use `.m3u8`. External steering, variable definitions, interstitial asset lists and partial playlists are unsupported. Binary media streams directly and can use a single byte range.

Each worker admits up to 12 concurrent Sports requests per account and 256 overall. The count includes pending account checks, connections and open responses. Requests over either limit receive HTTP 429 with `Retry-After: 2`. Each worker limits unfinished account lookups to four on the shared ten-connection Postgres pool and 256 on the Worker backend. A lookup continues to count until the store operation settles, even if the client disconnects or the request times out.

The adapter allows 5 seconds for an account lookup, 30 seconds for upstream response headers and a separate 15 seconds to read a complete playlist. A timeout waiting for headers or a playlist returns HTTP 504. Binary streams have no total duration limit. A client disconnect cancels the open transfer.

The player switches automatically after a fatal playback error, a stalled video clock or a sustained still image. A real broadcast with a stationary image can trigger a retry. If all current feeds fail, the match view checks again with increasing delays until the broadcast deadline, sign-out or viewer navigation.

## Run the tests

```sh
node --test test/sports*.js test/sports-player.test.mjs
```
