# 8 Ball Pool: the Lucky Cat league, the shop and Winner Stays

## Why

8 Ball Pool (`static/misc/eight-ball-pool/`, game files in 55gms/assets
`misc/eight-ball-pool/`, tables in 55gms/multiplayer `games/pool/`) already has
the Lucky Cat arcade look, but nothing to work toward. There is one computer
opponent, "Lucky", with no voice, and a win earns nothing. This adds:

- a ladder of six rival cats, each with its own room, voice and house rule
- coins, a cosmetics shop, achievements, a daily ticket and a leaderboard
- a pool-hall "Winner Stays" online table

Decided by the owner, as for Last Stop Blackjack: progress lives on 55GMS
accounts, and the server decides every result that pays, so matches against
the computer run on the multiplayer server for signed-in players. Guests play
offline as now, with progress in localStorage that never moves into an account.

## Shared rules (already written)

`table.js`, `aim.js` and `league.js` are byte-identical in assets and
multiplayer. Change them only in both, together.

- `table.js`: the physics. New: `shot.holes[i]` is the pocket index (into
  `pockets`) for `shot.potted[i]`.
- `aim.js`: `planShot(balls, targets, skill, only, rng)` returns
  `{ angle, power, pocket }`. `skill` comes from the rival, and `only`
  restricts the 8 to one pocket under last-pocket rules
  (`state.lastHole[player]` when the target is the 8).
- `league.js`: `RIVALS` (id, name, room, rules, skill, purse, rule text),
  `REMATCH_SHARE`, `rivalById`, `KITCHEN_X`, `canPlaceRule`, `memo()`,
  `finishRules(balls, groups, player, shot, rules, state, opening)`,
  `clockFoul(player, rules)`.
  - Call `finishRules` instead of `finishShot` everywhere.
  - Set `shot.call` (a pocket index) before the shot under call-pocket rules.
  - `opening` is true on the break.
  - The turn it returns may carry `kitchen: true` (ball in hand behind
    `KITCHEN_X`) and `events` (`combo`, `breakEight`).

Rivals, in order:

| id | name | room | rule |
| --- | --- | --- | --- |
| pip | Pip | The Back Room | none |
| ash | Ash | The Rooftop | 25 s shot clock |
| tom | Old Tom | The Fish Market | call pocket |
| velvet | Velvet | The Jazz Basement | kitchen |
| udon | Udon | The Ramen Bar | last pocket |
| lucky | Lucky | The High Table | call pocket, clock and kitchen |

Simulated against a player of the original computer's skill, each rival wins
13%, 34%, 41%, 52%, 55% and 77% of games.

## The ladder and coins

- Beating a rival opens the next one. Pip is always open.
- A first win against a rival pays its `purse` in coins. A rematch win pays
  `purse × REMATCH_SHARE`. Losses pay nothing.
- Online wins pay 60 coins when the loser is also an account, at most 10 paid
  online wins per account per UTC day. Winner Stays wins count as online wins.
- Daily ticket: 50 + 25 × (streak − 1) coins, capped at 250. The streak resets
  after a missed UTC day.

## Accounts (55GMS)

Copy Last Stop Blackjack's account code (`services/blackjack.js`,
`services/blackjackSchema.js`, `routes/blackjack.js`,
`scripts/add-blackjack.js`, its wiring in `index.js`, `utils/features.js` and
`setup-db.js`) and simplify it. Pool has no bets, so there are no bet or void
routes.

Feature `pool`: `features.pool = features.onev1`. When it is off,
`/api/pool/*` returns 503 and the game plays as a guest.

Tables:

- `pool_ledger` (id, uuid, delta, reason, source UNIQUE, created_at). Reasons:
  win, daily, buy, achievement. Balance = SUM(delta).
- `pool_profiles` (uuid PK, beaten TEXT[], wins, losses, online_wins,
  run_outs, best_streak, daily_day DATE, daily_streak INT, equipped JSONB,
  updated_at)
- `pool_items` (uuid, item_id, acquired_at; PK uuid + item_id)
- `pool_achievements` (uuid, achievement_id, unlocked_at; PK uuid + achievement_id)

Session routes (header `X-GMS-Session` or the session cookie):

- `POST /api/pool/token` returns `{ token, expires, handle, uuid }`. Token
  scope `pool`, 12 h. Errors: 401 `sign_in`, 409 `handle_pending`.
- `GET /api/pool/me` returns the profile.
- `POST /api/pool/buy {item}`, `POST /api/pool/equip {item}` and
  `POST /api/pool/daily` work as in blackjack.
- `GET /api/pool/leaderboard` returns the top 20 by rivals beaten, then online
  wins: `{ top: [{ handle, cat, title, beaten, onlineWins, coins }] }`.

Profile:

```json
{ "handle": "jay", "coins": 820, "beaten": ["pip", "ash"], "open": ["pip", "ash", "tom"],
  "items": ["cue-bamboo"], "equipped": { "cue": "cue-house", "felt": "felt-green", "balls": "balls-classic", "cat": "cat-tabby", "title": "title-regular" },
  "achievements": ["first_win"],
  "stats": { "wins": 3, "losses": 2, "onlineWins": 1, "runOuts": 0, "bestStreak": 2 },
  "daily": { "ready": true, "streak": 1 } }
```

Internal routes, for the multiplayer server only (`requireMultiplayerServer`):

- `POST /api/pool/internal/verify {token}` returns the profile plus `uuid`, or 404.
- `POST /api/pool/internal/result {uuid, source, kind, rival?, won, opponentAccount, events, runOut, streak}`:
  - `kind` is `rival` or `online`. For `rival`, `rival` is a rival id, and it
    must be open to the account (409 `locked` otherwise).
  - 55GMS computes the coins itself; the multiplayer server reports facts
    only. Once per source.
  - Adds to wins or losses, `online_wins`, `run_outs` and `best_streak`, and
    adds the rival to `beaten`.
  - Returns `{ coins, paid, beaten, open, newRival: id|null, achievements: [new ids], profile }`.

Achievements (55GMS awards them; each pays once):

| id | name | when | reward |
| --- | --- | --- | --- |
| first_win | First Rack | win any game | 50 |
| pip … lucky | Beat each rival (6) | first win against it | item or 100 |
| combo | Two in One | event combo in a won game | 100 |
| break_eight | Lucky Break | event breakEight | 300 |
| run_out | Run Out | runOut | 400 + item cue-gold |
| streak5 | Table Boss | streak ≥ 5 in Winner Stays | 300 + title-tableboss |
| online10 | Regular | 10 online wins | 200 |
| hundred | Hall Fixture | 100 games won | 1000 + title-fixture |

Beating Lucky gives the item `cat-black-red` (her look: a black cat with a red
bandana) as well as its coins.

### Catalogue: `static/assets/json/pool-shop.json`

This file is the one source for items and achievement names. The server reads
it from disk. The page fetches `location.origin + "/assets/json/pool-shop.json"`
(the page's `<base>` points at jsDelivr).

- Slots: `cue`, `felt`, `balls`, `cat` (your portrait: fur, eyes and
  bandana), `title`.
- Ids are `<slot>-<name>`, with exactly one free default per slot:
  `cue-house`, `felt-green`, `balls-classic`, `cat-tabby`, `title-regular`.
- About 8 cues, 6 felts, 5 ball sets, 10 cats and 8 titles.
- Prices run from 150 to 25,000. Some items need a rival beaten
  (`"rival": "tom"`); achievement items are never sold.
- Cats are palette sets (`fur`, `highlight`, `eyes`, `bandana`) for the
  existing SVG `#cat` symbol, which already reads the CSS variables
  `--fur`, `--highlight` and `--eyes`. The bandana colour needs a new
  variable.
- Every item has a one-line `description`.

## Multiplayer server: `/api/mp/pool/ws`

Extend `games/pool/index.js`, which already runs authoritative two-player
tables with `quick`, `host` and `join`. Keep those working for old clients.
New first messages:

- `{t:"rival", rival, token}`: a one-player table against that rival, for
  accounts only. The server plays the rival with `planShot(…, rival.skill)`:
  - 1.1–1.6 s of thinking
  - an `aim` preview message or two
  - then `shot` with the same `{angle, power, spin}` and `call`
  - for ball in hand, it places the cue with `canPlaceRule` near the plan's
    best spot, or keeps the spot `finishRules` chose

  Rules come from the rival. Rival matches never expire while the player is
  connected; they close 3 minutes after the player disconnects.
- `{t:"quick"|"host"|"join", token?}`: as today. An optional token makes the
  player an account.
- `{t:"stays", token?, code?}`: Winner Stays.
  - Up to 6 players: two at the table, the rest in a queue.
  - The winner stays. The loser joins the back of the queue; a third loss in a
    row moves them to the back too.
  - With fewer than two players, wait.
  - Without `code`, join the busiest public stays room. With `code`, join that
    private one. `{t:"stays", host:true}` creates a private one with a 6-letter
    code.

Every table uses `finishRules` with that table's rules: none online, the
rival's otherwise. The shot message carries `call` when the rules need it.
Under clock rules the server stamps `deadline` (epoch ms) on each aim or place
turn, and on expiry applies `clockFoul`. Online tables have no clock except
Winner Stays: 45 s per shot, so nobody holds up the queue.

`state` keeps today's fields (`seat`, `seq`, `balls`, `groups`, `player`,
`phase`, `reason`) and adds:

- `rules`
- `deadline` (or null)
- `kitchen`
- `names: [a, b]`
- `looks: [{cue, felt, balls, cat, title} | null, …]`, from verify for
  accounts, null for guests
- `rival` (the id, or null)
- `queue: [{name, cat}]` for Winner Stays
- `you`: your seat index, or -1 when you are watching from the queue

Watchers in the queue get `state`, `aim` and `shot` like players.

When a game ends, for each account player, call `/internal/result` (source
`pool:<table id>:<game no>:<uuid>`). `runOut` is true when the winner never
gave up the table after their first visit started (count visits per player).
`streak` is the winner's consecutive wins at this table. Send the reply to that
player as `{t:"you", coins, paid, open, newRival, achievements}`. Retry on
failure (1, 3, 10, 30, 60 s); a 409 is final; log either way.

Other messages, client → server:

- the existing `aim`, `shoot` (now with `call`), `place` and `rematch`
- `{t:"emote", e}` with `e` one of: nice, ouch, lucky, gg, wow, hiss (at most
  one every 2 s)
- `{t:"leave"}`

Server → client: the existing ones, plus `{t:"emote", seat, e}` (seat -1 for
the queue) and `{t:"you", …}`.

Register nothing new: it is still the `pool` game. Update its README or docs.

## The game (assets)

Keep the Lucky Cat look: the hall art, the pixel SVG cat, the fonts and the
neon. Read `pool.js`, `draw.js`, `online.js`, `pool.css` and `sound.js` first.

- **Home:**
  - "Play computer" becomes **The League**: a ladder of the six rooms, each a
    card with the rival's cat portrait, name, room, house rule, purse and a
    lock. Locked cards show "Beat <previous> to open".
  - "Two players" stays as it is.
  - "Play online" gains **Winner Stays** next to quick and private.
  - Add **Shop**, **Trophies** (achievements and leaderboard) and the daily ticket.
  - Signed in: show the handle and coins. Signed out: show "Sign in to keep
    your coins", which sets `window.top.location` to `/login`.
- **Rivals:**
  - Each is the `#cat` symbol with its own palette and one feature drawn as
    an overlay (separate SVG symbols): Pip a too-big bow tie, Ash a chimney
    sweep cap and soot, Old Tom a fishmonger's apron and a torn ear, Velvet
    a beret and half-closed eyes, Udon a headband and a ladle, Lucky the red
    bandana (she is the hall's cat in `hall.webp`).
  - The rival's portrait sits in the right score panel.
- **Voices: `lines.js`.** Per rival and per moment, 4–6 lines each:
  - Moments: greet, your break, your pot, your combo, your miss, your scratch,
    your foul, its pot, its miss, its scratch, the called pocket missed, the
    shot clock running low, your turn on the 8, its turn on the 8, you win,
    you lose, rematch, idle 20 s.
  - Shown as a speech bubble by its portrait for 2.5 s, at most one line per
    shot.
  - Voices:
    - Pip: an overeager kitten who narrates and overcommits.
    - Ash: laconic, a rooftop cat who talks about wind and height.
    - Old Tom: haggles, prices everything like fish.
    - Velvet: speaks in jazz, slow and cool.
    - Udon: a ramen chef, impatient, about timing and broth.
    - Lucky: few words, amused, never loses her temper.
  - No line repeats until its pool is used.
  - Keys must match the code. Print one line per rival per moment to check.
- **Rules in play:**
  - Call pocket: after aiming, the player taps a pocket, which glows. The
    computer's call is shown before it shoots.
  - Kitchen: draw the head string and limit placement.
  - Last pocket: mark that pocket.
  - Clock: a draining bar on the table rim.
  - The house rule shows on the table's front rail.
- **Results:** the winner reveal shows coins paid, a new rival opened and
  achievements as stamps.
- **Cosmetics:** cues, felts and ball sets draw in `draw.js` by id; the cat
  palette applies to the portraits. Opponents' looks come from `state.looks`.
  Unknown ids draw the slot default.
- **Guests:**
  - localStorage `pool.guest` holds `{ coins, beaten, items, equipped, daily }`.
  - Rival games run locally with `league.js` and `aim.js` (the same rules).
  - The shop works with guest coins.
  - Trophies show "Sign in".
- **Accounts:**
  - On load, `POST /api/pool/token` then `GET /me` on `location.origin` with
    `X-GMS-Session`. Any failure means guest.
  - Rival games use `{t:"rival"}` over the WebSocket.
- **Keep:** keyboard, touch, spin, sound, reduced motion and portrait layout.
  Sounds for a purchase, a new rival opening and an emote go in `sound.js`.

## 55GMS page

`static/misc/eight-ball-pool/index.html`:

- Add any markup the new UI needs, or let the scripts build it.
- Re-pin `<base>` to the merged assets commit.
- The catalogue entry stays.
