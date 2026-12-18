# Texas Holdem Poker

Replaces the catalogue's "Poker" entry, which opened 247freepoker.com through
the proxy, with our own game that 55GMS players can play together.

## What it does

- Public tables of up to six; bots fill five seats and leave between hands as
  people arrive. Private tables by code, bots optional. Offline against bots.
- No-limit rules: blinds 5/10, side pots, split pots, the full-raise rule, a
  20-second turn that checks or folds, and the seat given up after two misses.
- 1,000 fresh chips per table and free refills. No accounts, nothing stored,
  nothing to buy.
- The server deals and never sends a player another's hidden cards.
- Strangers get made-up names; typed names are only for private tables.

## Approaches

- **Our own game on our multiplayer server (chosen).** Same shape as 8 Ball
  Pool. One set of rules files runs on the server and in the browser.
- Ripping an existing game: quicker, but its multiplayer depends on a server
  we do not run.
- Heads-up only: simpler, but a full table is more fun.
- Chips saved to accounts with a leaderboard: left for later. It needs tables
  in Postgres, and rules for going broke and for chip farming.

## Where it lives

Rules and server: `games/poker/` in 55gms/multiplayer. Game files:
`misc/texas-holdem-poker/` in 55gms/assets. Page and catalogue: this repo.
