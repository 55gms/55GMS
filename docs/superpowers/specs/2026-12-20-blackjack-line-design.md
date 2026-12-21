# Last Stop Blackjack: the line, the shop, and shared tables

## Why

Last Stop Blackjack (`static/misc/blackjack/`, game files in 55gms/assets
`misc/blackjack/`) has nothing to play for: chips buy nothing, there is one
table and one generic dealer, and you cannot play with anyone. This adds
progression (stops along the line, a shop, achievements, a daily ticket, a
leaderboard), dealers with their own voices, and multiplayer.

Decided by the owner: progress lives on 55GMS accounts and the server pays every
hand, so nothing can be faked. Guests can play; their progress stays in that
browser's localStorage and never moves into an account.

My calls: every hand an account plays (solo too) is dealt by the multiplayer
server, as Poker, Pool and digdig.io do; guests' solo hands are dealt in the
browser by the same rules file.

## Three repositories

| Repo              | Path                                                                                                                                                        | What                                                                  |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| 55gms/assets      | `misc/blackjack/`                                                                                                                                           | the game (rail.js, pixels.js, lines.js, sound.js, rail.css, table.js) |
| 55gms/multiplayer | `games/blackjack/`                                                                                                                                          | WebSocket tables at `/api/mp/blackjack/ws`; table.js                  |
| 55GMS             | `routes/blackjack.js`, `services/blackjack.js`, `services/blackjackSchema.js`, `static/assets/json/blackjack-shop.json`, `static/misc/blackjack/index.html` | accounts: chips, stops, items, achievements, daily, leaderboard       |

`table.js` (the rules engine, already written) is byte-identical in assets and
multiplayer. It exports `START_CHIPS` (500), `SEATS` (5), `STOPS`, `stopById`,
`stopsFor(peak)`, `value`, `score`, `total`, `Shoe`, `Round`. Read it: the
Round API (`deal`, `toAct`, `options(bank)`, `act(id, action, bank)` returning
the extra cost or -1, `timeout`, `dealerStep`, `settle`, `view`) is the contract.

## The line (stops)

Six stops in `STOPS`, each with a host (dealer), min/max bet, an unlock
threshold and a twist. A stop opens for good once the bank's **peak** reaches
its `unlock`. Accounts: 55GMS tracks `peak` and computes opened stops with the
same thresholds (copy the six `{id, unlock}` pairs into `services/blackjack.js`;
note there that they mirror table.js). Hosts: ollie (conductor), marguerite
(dining car chef), pell (postmaster), dot (sleepy night porter), ghost (the
ghost conductor), stationmaster.

Out of chips: below 5 chips, "Reboard" sets the bank back to 500.

## Accounts (55GMS)

Feature switch `blackjack` in `utils/features.js`: same needs as `digdig`
(`features.blackjack = features.onev1`). Off: `/api/blackjack/*` returns 503
(add `"blackjack"` to the disabled list in index.js like digdig) and the game
treats everyone as a guest. Tables created at boot under an advisory lock
(copy `services/digdigSchema.js`), by `setup-db.js`, and by
`scripts/add-blackjack.js`.

Tables:

- `blackjack_ledger` (id, uuid, delta, reason, source UNIQUE, created_at) —
  reasons: start (500 on first use), bet, payout, buy, daily, reboard, prize,
  achievement. Balance = SUM(delta). A source never counts twice.
- `blackjack_profiles` (uuid PK, peak BIGINT, hands, wins, blackjacks,
  doubles_won, best_streak, races_won, daily_day DATE, daily_streak INT,
  equipped JSONB, updated_at)
- `blackjack_items` (uuid, item_id, acquired_at, PK uuid+item_id)
- `blackjack_achievements` (uuid, achievement_id, unlocked_at, PK)

Writes that change chips run in a transaction holding the profile row lock
(`SELECT ... FOR UPDATE`), creating the profile and the 500-chip start entry on
first touch.

Session routes (header `X-GMS-Session` or cookie, `readSession`):

- `POST /api/blackjack/token` → `{ token, expires, handle, uuid }` (scope
  `blackjack`, 12 h), 401 `sign_in`, 409 `handle_pending`
- `GET /api/blackjack/me` → profile (below)
- `POST /api/blackjack/buy {item}` → profile; 409 `chips` / `locked` / `owned`
- `POST /api/blackjack/equip {item}` → profile (item must be owned or free,
  else 409 `not_owned`; slot comes from the catalogue)
- `POST /api/blackjack/daily` → `{ granted, achievements, profile }` (`granted`
  is the chips paid, 0 when already claimed today); once per UTC day;
  pays 100 + 50 × (streak − 1), capped at 500; streak resets after a missed day
- `POST /api/blackjack/reboard` → profile; only when chips < 5 (else 409
  `not_broke`); sets to 500
- `GET /api/blackjack/leaderboard` → `{ top: [{ handle, avatar, title, peak, chips, stop }] }`
  top 20 by peak (cache 60 s in memory)

Profile shape (also what `/internal/verify` returns, plus uuid):

```json
{
  "handle": "jay",
  "chips": 1240,
  "peak": 1600,
  "stops": ["platform", "dining"],
  "items": ["back-rail"],
  "equipped": {
    "back": "back-star",
    "felt": "felt-green",
    "chips": "chips-classic",
    "avatar": "avatar-commuter",
    "title": "title-passenger"
  },
  "achievements": ["first_win"],
  "stats": {
    "hands": 40,
    "wins": 19,
    "blackjacks": 2,
    "doublesWon": 3,
    "bestStreak": 4,
    "racesWon": 0
  },
  "daily": { "ready": true, "streak": 2 }
}
```

Internal routes (multiplayer server only, `requireMultiplayerServer`):

- `POST /api/blackjack/internal/verify {token}` → profile + uuid, 404
- `POST /api/blackjack/internal/bet {uuid, source, amount}` → `{ chips }`;
  409 `chips` when the balance is short. Idempotent by source.
- `POST /api/blackjack/internal/void {uuid, source}` → `{ chips, voided }`: gives
  back a bet whose reply was lost (once; 409 `settled` once its round is paid;
  a later bet with that source gets 409 `void`); settle does not count it.
- `POST /api/blackjack/internal/settle {uuid, source, paid, staked, stop, events, won, streak}`
  → `{ chips, peak, stops, newStops, achievements: [new ids], profile }`.
  Credits `paid` (≤ 5 × staked) once per source; `staked` may not exceed the
  bets taken under `<source>:0`, `<source>:1`… (409 `staked`); adds 1 hand,
  `won` (bool) to wins; events count (`blackjack`, `doubleWin`, …); updates
  best_streak with `streak`; raises peak; then awards achievements.
- `POST /api/blackjack/internal/race {uuid, source}` → `{ chips, prize, achievements }`:
  the race prize, 250 chips, at most 5 per account per UTC day (count ledger
  rows with reason prize today); also races_won + 1.

Achievements (55GMS decides, after settle and race; pays once):

| id             | name              | when                        | reward                     |
| -------------- | ----------------- | --------------------------- | -------------------------- |
| first_win      | First Fare        | first won hand              | 50                         |
| natural        | Natural           | first blackjack             | 100                        |
| express        | Express Line      | streak ≥ 5                  | 250                        |
| charlie        | Five-Card Charlie | event charlie               | 250                        |
| suited         | Special Delivery  | event suited                | 250                        |
| ghost_train    | Ghost Train       | event trips                 | 500                        |
| double_trouble | Double Trouble    | 10 doubles won              | 200                        |
| two_tickets    | Two Tickets       | event splitSweep            | 150                        |
| regular        | Regular           | 100 hands                   | 300                        |
| commuter       | Commuter          | 1,000 hands                 | 1500 + item title-commuter |
| high_roller    | High Roller       | one settle with net ≥ 1,000 | 500                        |
| end_of_line    | End of the Line   | the terminus opens          | item avatar-stationmaster  |
| photo_finish   | Photo Finish      | first race won              | 300                        |

Put the names, rules and rewards in the catalogue JSON (below) so the page can
list them; the code in services/blackjack.js owns the conditions.

### Catalogue: `static/assets/json/blackjack-shop.json`

The one source for items and achievement names; the server reads it from
disk, the page fetches it from `location.origin + "/assets/json/blackjack-shop.json"`
(the page's `<base>` points at jsDelivr, so a bare `/assets/...` would miss).

```json
{
  "slots": ["back", "felt", "chips", "avatar", "title"],
  "items": [
    { "id": "back-star", "slot": "back", "name": "Night Star", "price": 0 },
    {
      "id": "back-dining",
      "slot": "back",
      "name": "Silverware",
      "price": 2000,
      "stop": "dining"
    },
    {
      "id": "title-commuter",
      "slot": "title",
      "name": "Commuter",
      "achievement": "commuter"
    }
  ],
  "achievements": [
    {
      "id": "first_win",
      "name": "First Fare",
      "text": "Win a hand.",
      "reward": 50
    }
  ]
}
```

`price: 0` items are free and owned by everyone. `stop` items need that stop
open to buy. `achievement` items are never sold. About 8 card backs, 6 felts,
5 chip sets, 10 avatars, 8 titles; prices from 300 to 50,000 so the shop is a
long grind. Ids, slots and the drawing of each (in pixels.js / rail.css) must
agree: the page draws unknown ids as the slot's default.

## Multiplayer server: `/api/mp/blackjack/ws`

Shape like `games/poker/index.js` (limits, per-IP cap, ping, 1 KB payloads,
JSON messages with `t`). Accounts through `src/gms.js` `callGms`.

First message picks the room; each may carry `token` (from
`/api/blackjack/token`) and `name` (guests, filtered like poker's typedName):

- `{t:"solo", stop, token}` — a private one-seat table; accounts only (guests
  play solo in the browser)
- `{t:"quick", stop, token?}` — busiest public table at that stop with a free
  seat, else a new one
- `{t:"host", stop, token?, race?}` — a private table with a 6-letter code
- `{t:"join", code, token?}`
- `{t:"race", token?}` — quick race: waits for 2–4 players, starts 10 s after
  the second joins (or at 4)

A stop the player has not opened (accounts: `stops` from verify; guests: only
platform) is refused. Guests at shared tables sit with a 500-chip table stack
that lasts the visit. Accounts bet real chips: before the deal, `/internal/bet`
per account (source `bj:<room>:<round>:<uuid>:0`); a refused bet sits the player
out that round. Doubling or splitting calls `/internal/bet` again (`:1`, `:2`…)
before act() is applied. After settle, `/internal/settle` (source
`bj:<room>:<round>:<uuid>`) per account; its reply is sent to that player as
`{t:"you", chips, peak, stops, newStops, achievements}`. Retry failed settles a
few times; log failures.

Shared table flow: betting window opens when a round ends; it closes 12 s after
the first bet or as soon as every seated player has bet; players with no bet sit
out. Cards go out one per 350 ms (state sent after each). Turn clock 20 s, then
`timeout()`; two missed turns in a row leave the seat. Dealer cards 450 ms
apart. Results shown 3 s, then the next betting window. Solo tables: no betting
clock, no turn clock (the player is alone).

Race (Express): 2–4 players, everyone starts a race stack of 1,000 (not account
chips), 10 hands at platform rules with min 10 max 500; between hands a 12 s
betting window (no bet = min bet). After hand 10 the biggest stack wins; ties
share. If at least two seated players are accounts, each winning account gets
`/internal/race` (source `race:<room>:<uuid>`). Players who leave forfeit.

Client → server, once seated:

- `{t:"bet", amount}` (an integer within the stop's min..max and the stack)
- `{t:"act", a, serial}` (a in hit stand double split surrender; ignored unless
  serial matches the round's)
- `{t:"emote", e}` (e one of: nice, ouch, allaboard, wow, gg, zzz) — rate-limit 1/2 s
- `{t:"leave"}`

Server → client:

- `{t:"state", code, mode: "solo"|"table"|"race", stop, phase: "betting"|"deal"|"play"|"dealer"|"done"|"waiting", deadline, you (seat index),
seats: [{ name, account (bool), avatar, back, title, stack, bet, out (sitting out) }], round: Round.view() or null, options (for you, when it is your turn),
race: { hand, of: 10, stacks } | null }`
- `{t:"you", ...}` account updates (above)
- `{t:"emote", seat, e}`
- `{t:"end", message}`

Cosmetics shown to others come from verify (accounts; `equipped`) or are the
defaults (guests).

Register in `games/index.js` as `blackjack`. Add a README in the folder
describing it. Notes in `docs/multiplayer.md` of 55GMS (55GMS agent).

## The game (assets)

Keep the look: pixel art, VT323, the train. What changes:

- **Hosts with voices** — `lines.js`: per host, per moment (greet, bet small,
  bet big, player hits on 17+, stands low, doubles, splits, busts, dealer busts,
  player blackjack, dealer blackjack, push, win, loss, win streak 3, losing
  streak 3, broke, new stop opened, idle 20 s, shared-table join). Each host
  4–6 lines per moment, in a distinct voice. No repeats until the pool is
  used. Ollie: chipper, train puns, a little smug. Marguerite: talks about the
  table like a kitchen. Pell: a pedant about forms, stamps and regulations.
  Dot: barely awake, whispers, loses track. Ghost: lowercase, cryptic, cold.
  Stationmaster: grand, few words, treats you as an equal at the end. Short
  lines; dry jokes; no emoji; never "As an AI", never cheesy exclamation spam.
- **Host sprites** — `conductor()` becomes `host(id)`: same rig with palette,
  hat and one feature per host (chef toque, postmaster's cap and moustache,
  nightcap with drooping eyes, translucent ghost with hollow eyes, the
  stationmaster's gold-braided cap and grey beard).
- **Station menu** — Play solo (choose a stop on a line map; locked stops show
  their unlock), Shared table (quick / host / join code, stop picker), Express
  race (quick / host / join), Shop, Achievements & leaderboard, How to play.
  Signed in: handle, chips, daily ticket button when ready. Signed out: a
  "Sign in to keep your chips" link to `/login` (top-level navigation:
  `window.top.location`).
- **Arriving at a stop** — a ticket card: stop name, host, min/max, twist.
- **Shop** — tabs per slot, items drawn as previews, price, Buy / Equip;
  locked by stop or achievement shown as such.
- **Shared tables** — up to 5 seats along the bench with each player's avatar,
  name, title, stack and bet; your seat in the middle; turn highlight and
  clock; emote buttons that pop a speech bubble over the seat.
- **Guests** — localStorage `rail.guest` `{ chips, peak, items, equipped,
daily }`; solo dealt locally with table.js using the same flow; shop works
  with guest chips; achievements and leaderboard say "Sign in". The old
  `rail.bank` becomes guest chips once.

Account mode: page calls `POST /api/blackjack/token` on load (same origin;
send `X-GMS-Session` from localStorage `gms-session` when present), then
`GET /me`. Any failure or 401/503 → guest. WebSocket base: `localStorage["gms-mp-base"]`
or `wss://<host>/api/mp/blackjack/ws`.

Bump nothing in table.js independently: change it in both repos together.

## 55GMS page

`static/misc/blackjack/index.html`: add markup the new UI needs (or let rail.js
build it), re-pin the `<base>` to the new assets commit. Catalogue entry stays.
