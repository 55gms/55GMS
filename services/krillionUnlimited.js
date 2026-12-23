import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { KRILLION_CACHE_DIR } from "./krillion.js";
import { getPool } from "./krillionPool.js";

// Unlimited ("∞ Unlimited" on the Krillion page), played here from the
// prompt pool (krillionPool.js) instead of krillion.io's paid games. Game n
// is seven prompts, fixed once dealt: the dealt games are kept on disk, so
// a game a player is in the middle of never changes under them, and every
// pm2 worker deals the same. Each new game takes the prompts dealt least
// so far, so the whole pool goes round before any prompt comes back.
export const ROUNDS = 7;
const GAMES_FILE = path.join(KRILLION_CACHE_DIR, "unlimited-games.json");
// How far past the last dealt game a player may ask for: the page only ever
// goes one game on.
const AHEAD = 1;

const DEAL_LOCK = path.join(KRILLION_CACHE_DIR, "unlimited-deal.lock");
const LOCK_STALE_MS = 30_000;
const LOCK_WAIT_MS = 10_000;

let games = null; // [[key, ...], ...], as last read or written
let loadedAt = 0;

// The dealt games on disk. A file that cannot be read is an error, never an
// empty list that the next deal would write over it.
async function readGames() {
  let text;
  try {
    text = await fs.readFile(GAMES_FILE, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
  const data = JSON.parse(text);
  if (!Array.isArray(data?.games)) throw new Error("Bad Unlimited games file");
  return data.games;
}

async function load() {
  // Another worker may have dealt more; reread now and then.
  if (games && Date.now() - loadedAt < 5000) return games;
  games = await readGames();
  loadedAt = Date.now();
  return games;
}

async function write(list) {
  await fs.mkdir(KRILLION_CACHE_DIR, { recursive: true });
  const temp = `${GAMES_FILE}.${process.pid}.tmp`;
  await fs.writeFile(temp, JSON.stringify({ games: list }));
  await fs.rename(temp, GAMES_FILE);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// One worker deals at a time, across pm2 workers.
async function withDealLock(run) {
  await fs.mkdir(KRILLION_CACHE_DIR, { recursive: true });
  const until = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      await (await fs.open(DEAL_LOCK, "wx")).close();
      break;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      const { mtimeMs } = await fs
        .stat(DEAL_LOCK)
        .catch(() => ({ mtimeMs: 0 }));
      if (Date.now() - mtimeMs > LOCK_STALE_MS) {
        await fs.rm(DEAL_LOCK, { force: true });
        continue;
      }
      if (Date.now() > until) throw new Error("Timed out waiting to deal");
      await sleep(50);
    }
  }
  try {
    return await run();
  } finally {
    await fs.rm(DEAL_LOCK, { force: true });
  }
}

// Deals games up to n from the list on disk, and keeps them only once they
// are written: a failed write deals them again on the next request.
async function dealUpTo(n, pool) {
  await withDealLock(async () => {
    const fresh = await readGames();
    if (fresh.length < n) {
      const next = fresh.slice();
      while (next.length < n) next.push(deal(next.length + 1, pool, next));
      await write(next);
      games = next;
    } else {
      games = fresh;
    }
    loadedAt = Date.now();
  });
  return games;
}

// A small seeded generator, so a game's tie-breaks are the same everywhere.
function seeded(seed) {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return (s >>> 0) / 4294967296;
  };
}

function deal(n, pool, dealt) {
  const uses = new Map(pool.prompts.map((p) => [p.key, 0]));
  for (const game of dealt) {
    for (const key of game) if (uses.has(key)) uses.set(key, uses.get(key) + 1);
  }
  const random = seeded(n * 2654435761);
  // The previous game's prompts never come straight back.
  const last = new Set(dealt.at(-1) || []);
  const order = pool.prompts
    .map((p) => ({ key: p.key, uses: uses.get(p.key), tie: random() }))
    .sort(
      (a, b) =>
        last.has(a.key) - last.has(b.key) || a.uses - b.uses || a.tie - b.tie,
    );
  return order.slice(0, ROUNDS).map((p) => p.key);
}

const versionOf = (keys) =>
  createHash("sha1").update(keys.join(",")).digest("hex").slice(0, 24);

// { game, version, lastGame, rounds: [{ round, prompt }] } for game n, dealing
// it if it is the next one; null for a game too far ahead or a bad number.
export async function getGame(n) {
  if (!Number.isSafeInteger(n) || n < 1) return null;
  const pool = await getPool();
  if (pool.prompts.length < ROUNDS) throw new Error("The pool is not ready");
  let dealt = await load();
  if (n > dealt.length + AHEAD)
    return { tooFar: true, lastGame: dealt.length + AHEAD };
  if (n > dealt.length) dealt = await dealUpTo(n, pool);
  const keys = dealt[n - 1];
  const roundsFrom = ({ byKey }) =>
    keys.map((key, i) => ({ round: `r${i + 1}`, prompt: byKey.get(key) }));
  let rounds = roundsFrom(pool);
  // Another worker may have dealt it from a build this one has yet to read.
  if (rounds.some((r) => !r.prompt)) {
    rounds = roundsFrom(await getPool({ latest: true }));
  }
  // A game is played whole or not at all.
  if (rounds.some((r) => !r.prompt)) {
    throw new Error(`Unlimited game ${n} has a prompt the pool lost`);
  }
  return {
    game: n,
    version: versionOf(keys),
    lastGame: dealt.length + AHEAD,
    rounds,
  };
}
