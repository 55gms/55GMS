# Sports and 24/7 TV

Open `/sports` with a signed-in 55GMS account. **All events** combines current games and upcoming schedules. **Live now** filters for confirmed live listings. **Upcoming** shows later starts in the viewer's local time. **24/7 TV** has a separate channel directory with search, category and country filters. The match player selects streams automatically. TV also offers a stream selector.

When both team crests are available, the card pairs them in the teams' colors. Other cards use [sport photographs](sports-photos.md). The TV directory uses the provider's country and category filters. A channel can appear in multiple countries and its displayed home country can differ from the filter.

## How Sports works

The browser talks to 55GMS. The website checks the session and account and signs a request to a separately operated Match API. That service finds listings, checks available feeds and relays video. Running a copy of the website gives it a different signing identity when its secrets are unique. It needs its own approval from the API operator.

```mermaid
flowchart LR
  A["Signed-in viewer"] -->|"/api/sports"| B["55GMS"]
  B -->|"Verify user"| C["Account store"]
  B -->|"Signed requests"| D["Separate Match API"]
  D -->|"Listings and video"| E["Authorized feeds"]
```

The website includes the player, filters, authenticated routes and request signer. The operator runs the API independently and controls which site key it trusts. A website deployment does not deploy the API. Allow bandwidth for video through both services. Use feeds authorized for your audience.

## Connect a deployment

1. Set up [55GMS accounts](setup.md) and a private `ADMIN_TOKEN_SECRET`. Keep production credentials out of forks, development servers and preview deployments.
2. Choose the connection in the website's server environment. If the operator runs a separate server, set `SPORTS_API_ORIGIN` to the operator's trusted HTTPS origin. If both processes share a host and network namespace, leave it unset to use `http://127.0.0.1:8787`. The endpoint must support both JSON and media. Do not include credentials, a query string or a fragment.
3. For a signing identity independent of session key rotation, set an optional `SPORTS_SIGNING_SECRET` to a randomly generated value of at least 32 bytes. Use the same value on every production worker and keep it out of all other environments. With no override, the signing key is derived from the existing session secret.
4. Restart the website workers. Verify that the production website returns a public key directly over HTTPS. For example, run `curl -fsS https://55gms.com/api/sports/site-key` for the official site. This public endpoint returns an Ed25519 verification key. It never returns a signing secret.
5. The API operator pairs the production site's HTTPS origin and pins the verified public key. On rotation, confirm the new key independently with the site administrator before updating the pin. Never send the website's secret to the operator.
6. Sign out and check that `/api/sports/v1/matches` returns HTTP 401. Sign back in and open `/sports`. Check the event list, TV search and a permitted feed. The video URL should stay under the site's `/api/sports/v1/media/` path.

Keep API source, provider profiles, pins and deployment archives outside the website checkout and web root. The repository ignores common local package paths as a precaution.

## Connection and trust

The signer derives an Ed25519 key with a Sports-specific HKDF context. It signs the HTTP method, path and query, byte range, timestamp and random nonce. The [implementation](../services/sports/signing.js) sends no browser cookies, user IDs or account credentials to the Match API. A copied site using another key cannot authenticate to the paired service. The key identifies a deployment, so protect its secrets and enforce the site's approved hostnames at its HTTPS ingress.

Keep clocks synchronized. Preserve the request method, path, query, `Range`, `X-Sports-Time`, `X-Sports-Nonce`, `X-Sports-Signature` and media response headers through any reverse proxy. Disable caching and transformations, preserve `X-Match-Playback` and allow at least 60 seconds for playback lookup. Only expose the public website or a signed service endpoint. Never forward public traffic to an unauthenticated listener.

On mirrors where the session cookie is unavailable, the page offers [Sports on 55gms.com](https://55gms.com/sports). The link carries no login information.

## Request flow

The browser uses the site's own origin for listings, playback and media. The [Fastify adapter](../routes/sports.js) checks the signed session cookie and looks up the account directly in the configured account store for each allowed `GET` and `HEAD` under `/api/sports/v1/`. A missing account returns HTTP 401. A failed lookup returns HTTP 503. After a successful check, the usual daily renewal uses that same verified cookie session. Neither a session header alone nor a change in browser storage grants access.

The adapter removes `/api/sports` before signing and forwarding an allowed request. Exclude `/api/sports/*` from CDN caching and transformations. Preserve the adapter's `Cache-Control: private, no-store, no-transform` header.

### `GET /v1/matches`

The catalog syncs the provider's live snapshot every minute, and the visible schedule checks every 25 seconds. Listing a game does not require a working feed. Each provider ID has a stable card, including programs without named opponents. The provider controls which listings are live. After two complete snapshots omit an event, it leaves **Live now**. The API keeps its ID in **Recently listed** for up to one hour from its last sighting. Failed refreshes preserve live data for up to ten minutes. Individual sport tabs share a two-minute cache and the API checks the public catalog directory hourly for new tabs.

Optional filters are `q`, `sport`, `league` and `live=1`. Times are ISO 8601 strings in UTC. The `kind` field is `live`, `recent`, `replay` or `unknown`. Only `live` satisfies `live=1`. Tournaments without a pair of opponents use `null` for both `home` and `away`.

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

### `GET /v1/upcoming`

Returns `{ "matches": [...] }` without playback fields. The **Upcoming** tab shows future UTC starts with `kind: "upcoming"`. **All events** also shows `starting` for up to ten minutes after kickoff while awaiting confirmation and `unconfirmed` for events explicitly listed without a start time. Unconfirmed dates are null. `q`, `sport` and `league` can filter the results. The API follows 100-item pages and refreshes the schedule on demand after two minutes. When the same ID is confirmed live, its playable card takes priority.

### `GET /v1/tv`

Use optional `q`, `genre`, `country` and `offset` filters. The country is a two-letter code. Start at offset zero and follow the response's `nextOffset` in increments of 100 until it is `null`. A page contains `channels`, `genres` and `nextOffset`. The API caches pages for one minute. Reload the channel list after an API restart.

### `GET /v1/tv/<id>/sources` and `GET /v1/tv/<id>/playback`

The sources route returns a `sources` array with an opaque ID and a label for each eligible option. A listed source can still fail its media check. For automatic selection, request playback without a source. To test a specific TV option, send `?source=<16-hex-id>`. That limits playback to the selected option until the viewer switches back to Automatic. TV uses the same playlist, retry and media protocol as matches. Source selection applies only to TV.

### `GET /v1/matches/<id>/playback`

The site prefixes the match's `playback` path with `/api/sports`. The service looks up the selected match, probes compatible HLS candidates and returns one relative playlist URL. If none work, the service sends HTTP 503 with `X-Match-Playback: no-streams`. Only that response becomes `{ "code": "no_streams", "error": "No available streams" }` on the site. The player keeps the match open and retries every 25 seconds. Account and server errors use a separate recovery path.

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

The adapter allows 5 seconds for an account lookup, 53 seconds for playback response headers, 30 seconds for other upstream response headers and a separate 15 seconds to read a complete playlist. A timeout waiting for headers or a playlist returns HTTP 504. Binary streams have no total duration limit. A client disconnect cancels the open transfer.

The player switches automatically after a fatal playback error, a stalled video clock or a sustained still image. A real broadcast with a stationary image can trigger a retry. If all current feeds fail, the match view checks every 25 seconds until the broadcast deadline, sign-out or viewer navigation. Transient service errors use gradually increasing delays.

## Run the tests

```sh
node --test test/sports*.js test/sports-player.test.mjs
```
