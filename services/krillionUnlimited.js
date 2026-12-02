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

let games = null; // [[key, ...], ...]
let loadedAt = 0;

async function load() {
  // Another worker may have dealt more; reread now and then.
  if (games && Date.now() - loadedAt < 5000) return games;
  try {
    const data = JSON.parse(await fs.readFile(GAMES_FILE, "utf8"));
    if (Array.isArray(data.games)) games = data.games;
  } catch {
    games ||= [];
  }
  loadedAt = Date.now();
  return games;
}

async function save() {
  await fs.mkdir(KRILLION_CACHE_DIR, { recursive: true });
  const temp = `${GAMES_FILE}.${process.pid}.tmp`;
  await fs.writeFile(temp, JSON.stringify({ games }));
  await fs.rename(temp, GAMES_FILE);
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
  const dealt = await load();
  if (n > dealt.length + AHEAD) return { tooFar: true, lastGame: dealt.length + AHEAD };
  if (n > dealt.length) {
    while (dealt.length < n) dealt.push(deal(dealt.length + 1, pool, dealt));
    await save();
  }
  const keys = dealt[n - 1];
  const rounds = keys
    .map((key, i) => ({ round: `r${i + 1}`, prompt: pool.byKey.get(key) }))
    .filter((r) => r.prompt);
  return {
    game: n,
    version: versionOf(keys),
    lastGame: dealt.length + AHEAD,
    rounds,
  };
}
