# Multiplayer server

Multiplayer games whose own servers are gone, or blocked, play against the
55GMS multiplayer server instead: [55gms/multiplayer](https://github.com/55gms/multiplayer).
It is a separate Node process on the same box (`gms-multiplayer`, `127.0.0.1:8093`),
and Caddy sends `/api/mp/*` on every hostname to it, the same way `/api/live/*`
goes to epoxy-server. If it is down, only multiplayer breaks.

Each game gets endpoints under `/api/mp/<game>/` that speak the protocol its
client already expects. 55GMS players only play each other.

## 8 Ball Pool

The Lucky Cat title screen offers **Play computer**, **Two players** on the
same device, and **Play online**. Online players can join a public quick match
or use a six-character code for a private table. Both players must accept a
rematch. Leaving closes the table. Computer and same-device matches work offline.

The game connects to `/api/mp/pool/ws` on the page host. For local development,
set `localStorage["gms-mp-base"] = "ws://localhost:8093/api/mp"` on the site.
Aim previews and shots include an optional `spin` object. Its `side` (right
positive) and `top` (follow positive) coordinates describe a point in the unit
disk relative to the cue. Omitted spin defaults to a center hit. The Node
server validates the shot and cue placement, relays the stroke to both players,
and sends the settled table after each shot. Keep `games/pool/table.js` in 55gms/multiplayer identical to
`misc/eight-ball-pool/table.js` in 55gms/assets when changing physics or rules.

### The Lucky Cat league on accounts

The league is six rival cats in ladder order (Pip, Ash, Old Tom, Velvet,
Udon, Lucky), each with its own room and house rule; the rules and rivals are
`league.js`, byte-identical in 55gms/assets `misc/eight-ball-pool/` and
55gms/multiplayer `games/pool/` with `table.js` and `aim.js`. Its rival ids,
purses and `REMATCH_SHARE` are mirrored in `services/pool.js`: change them
together. The design is `docs/superpowers/specs/2026-12-20-pool-league-design.md`.

On with `utils/features.js` `pool`, the same needs as 1v1.lol, digdig.io and
Last Stop Blackjack (the Postgres account backend, `ADMIN_TOKEN_SECRET`,
`MP_SHARED_SECRET`); its tables are created as the server starts, or by hand
with `node scripts/add-pool.js`. Off, `/api/pool/*` returns 503 and the game
plays everyone as a guest. Guests keep coins, rivals beaten, items and the
daily ticket in that browser's localStorage (`pool.guest`), and none of it
ever moves into an account.

An account's coins are a ledger (`pool_ledger`, balance = the sum of `delta`,
every `source` unique, so nothing a retry sends counts twice). Reasons: `win`
(a rival beaten), `online` (an online win, 0 when unpaid), `loss` (always 0;
it marks the result as counted), `daily`, `buy` and `achievement`. Every
write that changes coins holds the account's `pool_profiles` row lock, which
also keeps the rivals beaten, the stats, the daily streak and what is
equipped. Items bought or won are `pool_items`, achievements
`pool_achievements`. The shop and the achievements' names and rewards are
`static/assets/json/pool-shop.json`, which the server reads and checks at
boot and the page fetches from `location.origin` (its `<base>` is jsDelivr).
Slots are `cue`, `felt`, `balls`, `cat` and `title`, each with one free
default (`cue-house`, `felt-green`, `balls-classic`, `cat-tabby`,
`title-regular`); `rival` items need that rival beaten, `achievement` items
are never sold, and `cat` items carry `fur`, `highlight`, `eyes` and
`bandana` colours for the `#cat` symbol. The rules for when an achievement is
earned are in `services/pool.js`.

Coins:

- a rival beaten for the first time pays its purse (100, 200, 350, 600,
  1,000, 2,000), and opens the next rival; a rematch win pays a quarter of it
  (rounded); Pip is always open
- an online win (Winner Stays included) pays 60 when the loser is an account
  too, for at most 10 paid online wins per account per UTC day; online wins
  against guests count as wins but not as online wins
- a loss pays nothing
- the daily ticket pays 50 plus 25 per day of the streak after the first, at
  most 250; a missed UTC day starts the streak again

The page's routes (the session cookie or `X-GMS-Session`):

- `POST /api/pool/token`: a 12-hour game token (scope `pool`) for the
  multiplayer server, `{ token, expires, handle, uuid }`; 401 `sign_in`, 409
  `handle_pending`
- `GET /api/pool/me`: the profile, `{ handle, coins, beaten, open, items,
equipped, achievements, stats: { wins, losses, onlineWins, runOuts,
bestStreak }, daily: { ready, streak } }`
- `POST /api/pool/buy { item }` and `/equip { item }`: the profile; buy
  answers 409 `coins`, `locked` or `owned`, equip 409 `not_owned`
- `POST /api/pool/daily`: `{ granted, achievements, profile }` (`granted` is
  0 when already claimed today)
- `GET /api/pool/leaderboard`: the top 20 by rivals beaten, then online wins,
  kept for a minute: `{ top: [{ handle, cat, title, beaten, onlineWins,
coins }] }` (`beaten` is a count)

The multiplayer server's routes (`utils/mpInternal.js`):

- `POST /api/pool/internal/verify { token }`: the profile plus `uuid`, or 404
  `unknown_token`
- `POST /api/pool/internal/result { uuid, source, kind, rival, won,
opponentAccount, events, runOut, streak }` once a game ends, for each
  account player. `source` is `pool:<table id>:<game no>:<uuid>` (letters,
  digits and `:._-`, at most 180). `kind` is `rival` (with `rival` an open
  rival id, else 409 `locked`; `opponentAccount` absent or false) or `online`
  (no `rival`; `opponentAccount` a boolean). `won` is a boolean, `events` the
  game's `finishRules` events (`combo`, `breakEight`), `runOut` and `streak`
  (the winner's consecutive wins at the table) only for a win. The server
  reports facts; 55GMS works out the coins, adds the game to the stats and
  the rival to `beaten`, awards achievements, and returns `{ coins, paid,
beaten, open, newRival, achievements, profile }` (`coins` the balance,
  `paid` what this game paid, `newRival` the rival it opened or null). Once
  per source: a retry returns the state with `newRival: null` and no
  achievements. 400s are bad input and, like 409, final.

## Texas Holdem Poker

No-limit Hold'em for up to six, at `static/misc/texas-holdem-poker/`. **Play
online** joins a public table, where bots fill the seats people have not taken.
A private table has a six-character code, and its host turns the bots on or off.
**Play the computer** needs no server. Everyone sits down with 1,000 free chips,
refills are free, and nothing is saved or tied to an account.

The game connects to `/api/mp/poker/ws` on the page host (`gms-mp-base`
overrides it, as for 8 Ball Pool). The server shuffles, deals and runs every
bet, and leaves other players' cards out of what it sends until they are turned
over. Keep `hands.js`, `bots.js` and `table.js` in 55gms/multiplayer's
`games/poker/` identical to those in `misc/texas-holdem-poker/` in 55gms/assets,
which run offline games in the browser.

## Last Stop Blackjack (`static/misc/blackjack/`)

Blackjack on a night train: six stops along the line (Platform Nine, Dining
Car, Mail Car, Sleeper Car, The Ghost Car, Last Stop), each with its own host,
bet limits and twist. A stop opens for good once the bank's peak reaches its
unlock (0, 1,500, 4,000, 10,000, 25,000, 75,000). The rules are `table.js`,
byte-identical in 55gms/assets `misc/blackjack/` (guests' solo hands, dealt in
the browser) and 55gms/multiplayer `games/blackjack/` (every hand an account
plays): change both together, and the six `{ id, unlock }` pairs in
`services/blackjack.js` with them. The design is
`docs/superpowers/specs/2026-12-20-blackjack-line-design.md`.

**Accounts.** On with `utils/features.js` `blackjack`, the same needs as
1v1.lol and digdig.io (the Postgres account backend, `ADMIN_TOKEN_SECRET`,
`MP_SHARED_SECRET`); its tables are created as the server starts, or by hand
with `node scripts/add-blackjack.js`. Off, `/api/blackjack/*` returns 503 and
the game treats everyone as a guest. Guests keep their chips, items and daily
ticket in that browser's localStorage (`rail.guest`), and none of it ever
moves into an account. An account's chips are a ledger (`blackjack_ledger`,
balance = the sum of `delta`; every row's `source` is unique, so nothing a
retry sends counts twice): 500 on first use, bets, payouts, purchases, the
daily ticket, reboarding, race prizes and achievement rewards. Every write
that changes chips holds the account's `blackjack_profiles` row lock, which
also keeps the peak, the stats, the daily streak and what is equipped. Items
bought or won are `blackjack_items`, achievements `blackjack_achievements`.
The shop and the achievements' names and rewards are
`static/assets/json/blackjack-shop.json`, which the server reads at boot and
the page fetches from `location.origin` (its `<base>` is jsDelivr); free
items (`price: 0`) are everyone's, `stop` items need that stop open, and
`achievement` items are never sold. The rules for when an achievement is
earned are in `services/blackjack.js`.

The page's routes (the session cookie or `X-GMS-Session`):

- `POST /api/blackjack/token`: a 12-hour game token (scope `blackjack`) for
  the multiplayer server, with the handle and uuid; 401 `sign_in`, 409
  `handle_pending`
- `GET /api/blackjack/me`: the profile, `{ handle, chips, peak, stops, items,
equipped, achievements, stats, daily }`
- `POST /api/blackjack/buy { item }` and `/equip { item }`: the profile; buy
  answers 409 `chips`, `locked` or `owned`, equip 409 `not_owned`
- `POST /api/blackjack/daily`: `{ granted, achievements, profile }`, once per
  UTC day, 100 chips plus 50 per day of the streak after the first, at most
  500; a missed day starts the streak again (`granted` is 0 when already
  claimed today)
- `POST /api/blackjack/reboard`: back to 500 chips, only below 5 (409
  `not_broke`)
- `GET /api/blackjack/leaderboard`: the top 20 by peak, kept for a minute

**Tables.** The game connects to `/api/mp/blackjack/ws` on the page host
(`gms-mp-base` overrides it). The first message picks the room: `solo`
(accounts only; guests play solo in the browser), `quick` (the busiest public
table at that stop with a free seat), `host` (a private table with a
six-letter code), `join` (by code) or `race`. Each may carry the game token;
the server checks it with `/api/blackjack/internal/verify`, which returns the
profile and uuid, and refuses a stop the player has not opened (guests: only
the platform). Up to five seats; guests at shared tables sit with a 500-chip
table stack that lasts the visit, and accounts bet real chips. Before the
deal the server takes each account's bet with `/internal/bet { uuid, source,
amount }` (source `bj:<room>:<round>:<uuid>:0`; a double or split is `:1`,
`:2`…; at most 10,000 a source; 409 `chips` sits the player out). A bet whose reply was lost is given back with `/internal/void { uuid, source }` (`{ chips, voided }`, once; 409 `settled` after its round is paid), and voided bets do not count towards `staked`. After the
round, `/internal/settle { uuid, source, paid, staked, stop, events, won,
streak }` (source `bj:<room>:<round>:<uuid>`) pays it once: `staked` may not
exceed the bets taken under that source's `:n` sources, `paid` is at most five
times `staked`, and `events` are `Round.settle()`'s (`blackjack`, `suited`,
`charlie`, `trips`, `doubleWin`, `splitSweep`). It adds the hand to the
stats, raises the peak, awards achievements, and returns `{ chips, peak,
stops, newStops, achievements, profile }`, which the server sends the player
as `{t:"you"}`. Shared tables have a 12-second betting window and a 20-second
turn clock; solo tables have neither.

**Express races.** Two to four players, each with a race stack of 1,000 (not
account chips), play ten hands at platform rules; the biggest stack wins and
ties share. When at least two seated players are accounts, each winning
account gets `/internal/race { uuid, source }` (source `race:<room>:<uuid>`):
250 chips for at most five races a UTC day, and a race won either way. All
internal routes answer only the multiplayer server (`utils/mpInternal.js`).

## 1v1.lol (`static/misc/nowgg/`)

The build's Photon app is archived (`ApplicationArchived`), so it sat on
"Connecting…" everywhere. An inline script at the top of
`static/misc/nowgg/index.html` wraps `WebSocket`: any `*.exitgames.com`,
`*.exitgamescloud.com` or `*.photonengine.io` address becomes
`/api/mp/1v1/ns` on the page's own host and scheme, and the server's own
`/api/mp/…` addresses are kept on that host too. Locally, point it at a
multiplayer server on another port with
`localStorage["gms-mp-base"] = "ws://localhost:8093/api/mp"`.

A 55GMS account stands in for the game's Google login (`docs/1v1-backend.md`):
the page adds the account's game token to each Photon connection, the server
asks 55GMS whose it is, and ranked (`1v1_Competitive`) is for accounts only.
The server decides each `1v1` and ranked 1v1 result from the players' own
messages and posts it to 55GMS at `/api/1v1/internal/match`, which keeps the
ratings, XP and battle pass. Both sides need the same `MP_SHARED_SECRET`.
Friends do not work; parties do. Details, setup and the capture tool are in
that repo's README.

A casual search that finds no room on 55GMS goes straight to another public
1v1.lol server's queue, 1v1.lol Reloaded's (`wss://ws.onecloudcdn.site/ns`).
The multiplayer server passes the player's master connection through and
relays the game server connection at `/api/mp/1v1/remote`, so the page needs
no change. There the player is named `55gms.com`; on their own screen the
players they meet there get random names from a list. The multiplayer server
referees their casual `1v1` matches from the relayed messages, so a signed-in
player still gets XP, stats and battle pass progress; they are never rated.
Ranked and parties stay on 55GMS.

## BasketBros, SoccerBros, BaseballBros, FootballBros, HockeyBros, Fight Bros, Wrestle Bros

Blue Wizard's games find their servers from the page's own hostname, so on
55GMS they dialled `wss://EA.55gms.com/0` (and pinged `https://EA.55gms.com/ping`
for the region list), which does not exist; their real servers are on
`*.basketbros.io`, which filters block. `static/assets/js/bros-mp.js`, loaded
before the game on `static/misc/{basketbros-io,soccerbros,baseballbros-io,footballbros,hockey-bros,fight-bros,wrestle-bros}/index.html`
with `data-game` set to the server's name for it, sends both to
`/api/mp/<game>/play` and `/api/mp/<game>/ping` on the page's host. Only the
`EA` ("US Atlanta") ping answers, so the game lists one server. Public games,
private codes and chat work. Wrestle Bros (`wrestlebros`) is one against one
like BasketBros; FootballBros keeps its lobby of up to three a
side, HockeyBros (`hockeybros`) uses the same lobby, and Fight Bros
(`fightbros`) uses it for up to four fighters, who pick their bros and the
host's stage through the lobby chat. The server runs every match itself (it
sends the shared 60 Hz tick); nothing goes to Blue Wizard's servers. Accounts are not
involved: names and records are the game's own. The protocol is in that repo's README. Bump the `?v=` on `bros-mp.js` in these
pages when it changes (game pages are never rebuilt).

## Kart Bros (`static/misc/kart-bros/`)

Kart Bros's servers are hard-coded (`wss://kart{da,ea,eu,mw,we}.kartbros.io/<n>`,
pinged at `https://kart<xx>.kartbros.io/ping`) on a domain filters block; on a
page served from a subdomain the game swaps in the page's parent domain
(`kartda.b-cdn.net` on `kisd.b-cdn.net`), so the script matches `kart<xx>.` on
any domain. An
inline script at the top of its page sends the socket to
`/api/mp/kartbros/play` and the pings to `/api/mp/kartbros/ping` on the page's
host, so it lists one server ("US Dallas"). The multiplayer server is the
game's whole session server: Host makes a lobby there under the code the
game shows (three words), Join and invite links (`?room=<code>`) find it, and
up to six racers and eight spectators share it. As on the original, the host's
game runs the race and the server relays it to the others; nothing goes to
Blue Wizard's servers. Rejoining after a dropped connection is refused, so a
player who drops joins again with the code. Locally, point it at a multiplayer server on another port with
`localStorage["gms-mp-base"] = "ws://localhost:8093/api/mp"`. The protocol is
in that repo's README.

## Fartnership (`static/misc/fartnership/`)

Fartnership's online rooms ran on its developer's server,
`wss://64-225-56-42.sslip.io/ws` (with `/api/presence` for the menu's "N
online" line), a bare-IP host that may disappear. They now run on the
multiplayer server: an inline script before the `<base>` in the game's page
sends any WebSocket to that host to `/api/mp/fartnership/ws` and any `fetch`
to it to `/api/mp/fartnership/…` on the page's host. Locally, point it at
another server with `localStorage["gms-mp-base"] = "ws://localhost:8093/api/mp"`.

The server is authoritative: clients send stick and fart input, the server
steps the game's world at 60 Hz and sends snapshots at 20 Hz. The world is
the game's own code, cut from the client bundle by
`tools/fartnership-sim.mjs` in the multiplayer repo, so snapshots and results
are in the client's format by construction. If the game's files are updated
in 55gms/assets, run that tool on the new bundle. The protocol is in the
multiplayer repo's README.

## Ducklings.io (`static/misc/ducklings-io/`)

Ducklings.io's own server still runs, so this one is a relay, not a server
of ours. The game dials `wss://ducklings.io/ws`, which now redirects to
`wss://multiplayer.ducklings.io/ws` (browsers do not follow WebSocket
redirects); that server refuses any `Origin` but `https://ducklings.io`, and
filters block the domain. An inline script before the `<base>` in the game's
page sends any `ducklings.io` WebSocket to `/api/mp/ducklings/play`, and the
multiplayer server opens the real socket with the origin it accepts and
passes frames through unchanged. It carries matchmaking and WebRTC
signalling only: the match itself runs between the players' browsers over
WebRTC (or the game's TURN server), so a network that blocks WebRTC still
breaks it after a room is found.

## Krillion: Puffer Party and Unlimited (`static/misc/krillion/`)

The Krillion pages are snapshots of krillion.io's Next.js app: the daily
game (`index.html`), Unlimited (`unlimited/index.html`), the Party lobby
(`party/index.html`) and one Party room page for every code
(`party/room.html`, served for `/misc/krillion/party/<code>` by `index.js`;
the snapshot was taken at room `ZZZZ`, and the script heading each page puts
the address's code in Next's payload). The same script maps Next's paths to
these pages, opens the local GMS panels in `static/assets/js/krillion-menu.js`,
and points API calls at this site. The script is
`static/assets/js/krillion-page.js`, loaded before the `<base>` with the
path the page was rendered at in `data-rendered`. The pages' chunks live in the assets
repo with `/api/` changed to `/api/krillion/`, Party's server
(`party.krillion.io`) changed to `/api/mp/krillion` on the page's host, and
Mediavine left out.

Nothing reaches krillion.io from a player. `services/krillion.js` keeps
every daily prompt with its answer table: the tables krillion.io's results
screen shows (tiers, aliases, quips), from the Next.js server action
`renderDailyAnswerRound` (its id is looked up in the site's chunks, as it
changes with each deployment), fetched by the server at the reset and every
two hours, and the answer popularity (how many players gave each answer)
every 15 minutes. If the tables cannot be fetched, the popularity's answers
stand in, with tiers set by each answer's share of players. The day joins the
pool once it is over, and `services/krillionPool.js`
adds the games krillion.io gives away (the first Unlimited game and the
first game of each pack; the rest are paid there and are not fetched). That
pool is what Unlimited deals from (`services/krillionUnlimited.js`: game n is
seven prompts, fixed once dealt in `.krillion-cache/unlimited-games.json`,
least-dealt prompts first) and what the multiplayer server reads for Party's
categories (`/api/krillion/internal/pool`). The pool starts at about 40
prompts and grows by seven a day.

The answers take over a gigabyte in memory, so no pm2 worker holds the whole
pool. One worker builds it into `.krillion-cache/pool/<id>/` in a worker thread
(`services/krillionPoolBuild.js`) when a day joins or the code or data behind
it changes, reusing the previous build's prompts, and the rest read that build.
Each worker keeps the list of prompts and the lookups of the ones played last
(`MAX_LOADED_BYTES`), and reads answers from the files. The folder can be deleted: it is built again,
which takes about a minute, and Unlimited, the library and Party's categories
wait for it.

My Krillion and Friends use the GMS session and the same friendships as chat.
With per-game saves enabled, the server creates `krillion_dives` at startup.
It stores the first finish per account and dive. Friends see today's score
and the Party rating. Daily and Unlimited scores are client-reported and
never affect ratings. The server scores seven answers together for themed
packs (curated prompts) and archive dives (completed days in the local cache).

Puffer Party runs on the multiplayer server (`docs/krillion-party.md`
there). The page's token comes from `/api/krillion/party/token`: a scoped
token for a signed-in account (the page adds the `X-GMS-Session` header),
`"guest"` otherwise. With the 1v1.lol feature's needs met (database,
`ADMIN_TOKEN_SECRET`, `MP_SHARED_SECRET`), accounts play under their handle
and can play rated quick play; `services/krillionParty.js` keeps the ratings
(`krillion_party_ratings`, and `krillion_party_games` for each rated game's
places and changes, applied once per game id). The server creates those
tables as it starts; `node scripts/add-krillion-party.js` does it by hand.

## Smash Karts (`static/misc/smashkarts/`)

Smash Karts' own Photon servers still run, and its build still plays on them. 55GMS hosts the build itself (the page, and `Build/`, `StreamingAssets/`, `scripts/` in the assets repo) and puts the multiplayer server in front of its Photon traffic, so that private games and parties are on 55GMS and PLAY still reaches everyone who plays on the official cloud. An inline script before the `<base>` wraps `WebSocket`: any `*.exitgames.com`, `*.exitgamescloud.com` or `*.photonengine.io` address becomes `/api/mp/smashkarts/ns` on the page's host, and the server's own `/api/mp/…` addresses are kept on that host. Locally, point it at a multiplayer server on another port with `localStorage["gms-mp-base"] = "ws://localhost:8093/api/mp"`.

PLAY looks for a matching room on 55GMS; with none it goes on to the official cloud with the player's own Firebase login (a lone player meets the people who play there, and the game shows no difference). Create and Join (private games, parties) stay on 55GMS: a code the 55GMS server does not know gets "Game does not exist", so a code from a private game on smashkarts.io does not work here. Details are in that repo's README.

The page is the official one with everything that was not the game taken out:

- no ads (`scripts/ads-stub.js` answers the ad calls with nothing and never grants a reward), no house promotions, frame bar or ad-block detection, no analytics (the Firebase Analytics script is not loaded), no `cc.js` (a console warning);
- the build is in `Build/` **uncompressed**, with the wasm and the two data files in 10 MB `.partN` pieces (`scripts/split-game-files.js`) that the page joins with `GameLoader.merge` and gives Unity as blobs. Do not store the official `.br` files: jsDelivr compresses every response with Brotli, so a `.br` file reaches the browser encoded twice and Unity cannot read it. The mobile data file (`9fc7…`) and the desktop one (`e8bf…`) are both there, as the page picks one by ASTC support. Fetch the files with `curl --raw -H "Accept-Encoding: br"`, decompress them (`zlib.brotliDecompressSync`), then split;
- the game's addressable bundles and the catalog stay on its own CDN (`smashkartsgc.b-cdn.net`), as the official page does for hosts it does not know. `StreamingAssets/aa/settings.json` names the catalog for the build; the CDN removes old catalogs when Tall Team publishes a new one, so **the build goes stale on their next release** and must be ripped again (`node scripts/rip-game.js https://smashkarts.io/ --name smashkarts --force --headless --wait 60`, then redo the clean-up above, and fetch, decompress and split the four `Build/` files) before PLAY can load. The client version in the Photon login also has to be current for the cloud to accept it.

## Games whose own servers still run: `game-net.js`

A ripped game whose official servers are still up keeps playing on them.
Its files are served like any other game's; only its network traffic goes
out through the site's Wisp server (`/api/live/`, the proxy's), so no game
code changes and the full proxy is not loaded. `static/assets/js/game-net.js`,
in the page's `<head>` before the `<base>`, replaces `WebSocket`, `fetch` and
`XMLHttpRequest` for the hosts it is given:

```html
<script
  src="/assets/js/game-net.js?v=1"
  data-sockets="*"
  data-fetch="slither.io"
  data-origin="http://slither.io"
></script>
```

- `data-sockets`: hosts whose WebSockets are tunnelled. `slither.io` is that
  host, `*.slither.io` adds its subdomains, `*` is every host but the page's
  own (needed when the servers are raw IP addresses).
- `data-fetch`: hosts whose `fetch` and `XMLHttpRequest` calls are tunnelled
  (asynchronous XHR only).
- `data-origin`: the `Origin` header sent with both. Many game servers drop a
  connection from any other origin, and a browser cannot set it itself.
- `data-root`: for a game built to sit at the root of its own site (MK48's
  engine, a history-mode router): that site's origin. A root path the game
  asks for, which lands on this host or on the CDN's root through the
  `<base>`, goes to that site instead, and a server on a subdomain of this
  host (`2.55gms.com`) becomes the same subdomain there (`2.mk48.io`).
- `data-local`: root path prefixes that stay in the game folder
  (`/data/ /translation/`), for `data-root` games.
- `data-block`: hosts whose `<script>`s never load; the script fires `error`.
  For ad and analytics code a game injects by itself (MK48's server-sent
  snippet adds AdinPlay).
- `data-disable`: globals removed before the game starts, such as
  `WebTransport`, which Wisp cannot carry, so the game falls back to a
  WebSocket.

Every game's files stay in the 55gms/assets folder; the tunnel carries only
live traffic (APIs, matchmaking, game sockets). When a rip misses files a
game loads on demand, download them into the folder and point the game at
them; do not tunnel them from the original site.

What the shim also does by itself:

- Images from the page's `<base>` host (jsDelivr, which always allows CORS)
  are requested with CORS, so a game can draw them into WebGL as it could
  from its own origin.
- TLS through Wisp trusts Let's Encrypt's intermediates as well as the usual
  roots (`static/assets/json/tls-intermediates.json`): browsers fetch a
  server's missing intermediate, rustls does not, and some game servers
  (M28's) send only their own certificate.
- Cookies set on tunnelled responses are kept in a jar per game folder
  (`localStorage["gms-net-cookies:/misc/<folder>"]`) and sent back on later
  tunnelled requests and socket handshakes, so cookie logins can work.

This gets past what breaks such games on 55GMS: `ws://` servers on an
`https://` page (mixed content), origin checks, and filters that block the
game's domains (the browser only talks to 55GMS). epoxy-server still refuses
loopback and private addresses, so `*` cannot reach this machine.

WebSockets are spoken by `game-net.js` itself over a raw TCP (`ws:`) or TLS
(`wss:`) Wisp stream, not through Epoxy's WebSocket: Epoxy splits its socket
and fastwebsockets' write half never flushes, so each frame sat in the Wisp
stream until the next was sent, and a game that sends one message and waits
for the answer (slither.io's handshake) hung. HTTP goes through Epoxy's
`request`, which flushes. The Epoxy bundle (`/assets/lib/vendor-net.js`,
about 1.7 MB) starts loading with the page. Bump the `?v=` on `game-net.js`
in the pages that load it when it changes (game pages are never rebuilt).

It does not help a game whose servers are gone (use the multiplayer server
above), one that plays over WebRTC, or one whose sign-in is bound to its own
domain (Google sign-in, a Turnstile or hCaptcha site key).

Games often refuse to run off their own site. Patches used so far: a host
check sending the page to the original (Zorr's `wi()`), the obfuscator's
domain lock that blanks the page (Ships 3D), a hostname handed to WASM
(digdig's), and an arena or route read from the page's path (MK48 and SPA
routers: the page sets its path to `/` with `history.replaceState`).

### Slither.io (`static/misc/slither-io/`)

The client is the official one, ripped. It loads its server list from
`https://slither.io/i80124.txt` (tunnelled; the rip rewrites it back from a
local copy) and plays on `ws://<ip>:<port>/slither`, pinging `ws://<ip>:80/ptc`
to pick a server. The servers only answer `Origin: http://slither.io`. The
Twitter/Facebook box and analytics were removed; images the game loads on
demand (cosmetics, code pad, team buttons) are in the files under `s/`.

### Zorr.pro, MK48.io, Territorial.io, Skribbl.io, Ships 3D and Poki games

- Zorr.pro (`zorr-pro`): sockets to `*.zorr.pro`. Its start function sends
  other hosts to zorr.pro; that check is off. The default fonts are local; a
  font picked in its settings still loads from Google Fonts.
- MK48.io (`mk48`): Softbear's engine, `data-root="https://mk48.io"` with
  `/data/` and `/translation/` local, `WebTransport` disabled, its ad snippet
  blocked. `system.json` (servers, snippets) is live. The WASM's one CSS
  sprite path was patched to a relative one of the same length.
- Territorial.io (`territorial-io`): the 640 KB inline script is `game.js`
  in the folder, and its maps (`maps/<id>-<version>[p].bin`) are local.
  Turnstile only runs on its own hosts, so players get the game's own
  captcha once before joining.
- Skribbl.io (`skribbl-io`): `POST https://skribbl.io/api/play` names the
  socket.io server; images, sounds and fonts are local.
- Ships 3D (`ships`): API and game sockets on `yp3d.com`; every webpack asset
  the bundles name is in the folder (`<hash>.png|glb`).
- Speedway Racing (`speedway-racing`): Poki's Netlib. Its signaling
  (`netlib.poki.io`) and the remote config (`live.rabbitmountain.com`) go
  through Wisp with Poki's Origin; the races themselves are WebRTC between the
  players, which Wisp cannot carry.
- Slime Keyboard Escape (`slime-keyboard-escape`): Colyseus on
  `ske-{eu,na,as}-blue.pangolinworks.dev`. Its HTTP routes (`/auth/anonymous`,
  matchmaking) answer CORS only for Poki's origins; HTTP and sockets go
  through Wisp with `data-origin="https://games.poki.com"`.
- Rainbow Obby (`rainbow-obby`): Colyseus on `rainbowobby{1,2}.emolingo.games`;
  HTTP and sockets go through Wisp with Poki's Origin.

## nitro.car (`static/misc/nitro-car-game/`)

nitro.car's page loads `cdn-compat.js`, `game-net.js` (`data-sockets="*"`,
`data-fetch="api.nitro.car"`, `data-origin="https://nitro.car"`), and
`static/assets/js/nitro-mp.js` ahead of the `<base>`. By default, `nitro-mp.js`
sends `api.nitro.car` HTTP and WebSocket calls to `/api/mp/nitro/` on the
page's own host (`localStorage["gms-mp-base"]` overrides it for local work), so
55GMS players match each other directly on the multiplayer server and can host
private parties (`#code`) and party-vs-bots matches locally.

When a public matchmaking ticket stays in the 55GMS local queue for more than
10 seconds with no local match, the multiplayer server marks it
`fallback: "official"` and removes it from the local queue. `nitro-mp.js` then
hands the search off transparently to official `api.nitro.car` through Wisp
(`/api/live/`), translates the returned match assignment back to the player's
local ID, and routes that official match socket and its post-match result/leave
calls through Wisp with the official credential. On-demand chunks and car-body
assets (`C6462qav.js`, `rHZxNOhV.js`, `B7JpRe0B.js`, `BlZhR6DU.js`,
`CwwCU11Z.js`, `5ZzLvcXp.wasm`, fonts, and `.bin` packs) live in `55gms/assets`.

Tried and left on the proxy for now: digdig.io (M28's game servers turn
away the tunnelled client after its hello, for a reason not found), Deeeep.io
(menus work, but playing needs an account and its Google sign-in is bound to
deeeep.io), Venge.io (matchmaking works; its game server refused the
connection when tested, and its skins come from a live CDN catalogue),
Pokemon Showdown, deadshot.io (device attestation), and the Unity games
(Kour.io, Snowball.io, buildnow.gg, Stumble Guys).

Design and plan for accounts: `docs/superpowers/specs/2026-11-16-1v1-accounts-competitive-design.md`,
`docs/superpowers/plans/2026-11-16-1v1-accounts-competitive.md`.

Design and plan: `docs/superpowers/specs/2026-11-16-multiplayer-server-design.md`,
`docs/superpowers/plans/2026-11-16-multiplayer-server.md`.

## digdig.io (`static/misc/digdig-io/`)

M28 still runs digdig.io's servers, but this is a server of our own, not a relay: `games/digdig` in the multiplayer repo speaks the client's protocol (worked out from the client; the record is that folder's `README.md`) and runs the game itself: the same map as the official one (the client draws it from a seed), digging, ores, combat, fog of war and a leaderboard. Every lobby keeps bots playing (12 diggers, at least 4 bots) that farm ore, hunt smaller diggers, players and bots alike, and run from bigger ones. An inline script before the `<base>` sends the client's server list request (`api.n.m28.io`) to `/api/mp/digdig/servers` and its game socket (`*.s.m28n.net`) to `/api/mp/digdig/play` on the page's host; `localStorage["gms-mp-base"]` points it elsewhere for testing. The `client.js` in the assets repo reports `digdig.io` as the page's hostname to the game, which refuses to start on any other. Each mode button has its own lobbies: FFA, TDM (three coloured teams that cannot hurt each other), Tag (5-minute rounds; seekers turn hiders into seekers), Battle Royale (rounds in a shrinking arena) and Maze (the same maze walls the client draws from the seed). Squads work in FFA, TDM and Maze: up to four players share a lobby and their vision, cannot hurt each other and play on one team in TDM; codes look like `ffa-abc123`, and a code of another mode moves the player to that mode's server.

**Accounts.** A 55GMS account stands in for the game's Discord/Apple login (on with `utils/features.js` `digdig`, the same needs as 1v1.lol: the Postgres account backend, `ADMIN_TOKEN_SECRET`, `MP_SHARED_SECRET`; its tables are created as the server starts, or by hand with `node scripts/add-digdig.js`). Before the game starts, the page gets a game token from `POST /api/digdig/token` and saves it as the game's own login, so the game shows the handle and sends the token to the multiplayer server, which checks it with `/api/digdig/internal/verify`. Signed out, the login buttons (relabelled "Sign in/up with 55GMS" in the assets repo's `client.wasm`; `client.js` sends their navigation through `window.gmsNavigate`) open `/login` and `/signup`. The account keeps gold (a ledger, `digdig_gold_ledger`) and skins (`digdig_items`): the multiplayer server grants the gold each life collected when it ends (`/internal/gold`, once per source) and buys skins through `/internal/buy`, which charges our prices (`utils/digdig-skins.json`) under the account's row lock. Equipped skins are worn only if owned. Achievements are the game's own 35 (the multiplayer server decides who earns one, and the game shows its "Achievement unlocked" card and the Achievements panel's progress): `/internal/achievement` records one (`digdig_achievements`) and pays its reward once (gold from `ACHIEVEMENT_REWARDS` in `services/digdig.js`, or the `spider` face for Master Seeker), and `/internal/stats` adds each life's kills, dirt, gold, tags, Battle Royale wins and ores to the lifetime totals the long ones count (`digdig_stats`, once per source). Guests see 0 gold and keep nothing; their achievements last the visit. The routes are `routes/digdig.js`; the internal ones answer only the multiplayer server (`utils/mpInternal.js`, shared with 1v1.lol).

**Squad joins.** The client joins a squad only once the code's server part matches the server it is on, which it keeps in memory and no server message sets; the page writes the current server id (the mode) there (offset 24 of the object at memory 331776 + 544 in this build) and answers the client's server lookup (`api.n.m28.io/server/<id>`) with `/api/mp/digdig/server`.

**Tag display.** The game shows "You are a seeker/hider" only while a byte of its game object is set, which nothing the server sends sets; in Tag games the page catches the game's wasm memory as it is created and sets that byte (memory 331786 in this build: check it after updating `client.wasm`).
