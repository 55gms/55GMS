import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import zlib from "node:zlib";
import { KRILLION_CACHE_DIR, lookupKey, normalize } from "./krillion.js";

const gzip = promisify(zlib.gzip);
const gunzip = promisify(zlib.gunzip);

// Every Krillion prompt this server has, with its whole answer table: the
// daily prompts services/krillion.js keeps (a new seven each day), and the
// games krillion.io gives away (the first Unlimited game and the first game
// of each pack). The rest of Unlimited and the packs, and the archive, are
// paid on krillion.io and are not fetched. Unlimited (krillionUnlimited.js)
// and Puffer Party (on the multiplayer server, through /internal/pool) deal
// from this pool.
const UPSTREAM = "https://krillion.io";
const FREE_GAMES = [
  ["unlimited-1", "/api/unlimited/1/reveal"],
  ["geography-1", "/api/packs/geography/1/reveal"],
  ["lexicon-1", "/api/packs/lexicon/1/reveal"],
  ["movies-1", "/api/packs/movies/1/reveal"],
  ["sports-1", "/api/packs/sports/1/reveal"],
];
const FREE_DIR = path.join(KRILLION_CACHE_DIR, "free");
const FREE_LOCK = path.join(FREE_DIR, "fetch.lock");
const FREE_REFRESH_MS = 7 * 24 * 60 * 60 * 1000;
const FREE_RETRY_MS = 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 180_000;
const LOCK_STALE_MS = 10 * 60_000;
const RESCAN_MS = 60_000;
const DAY_FILE = /^(\d{4}-\d{2}-\d{2})\.today\.json$/;
const TIERS = new Set([
  "plankton",
  "tooclever",
  "schooler",
  "rare",
  "deepcut",
  "krillion",
]);

const freeFile = (name) => path.join(FREE_DIR, `${name}.json.gz`);

// The game's own categoryKey (the same hash the Party page sends back for
// categories it has seen).
export function categoryKey(text) {
  const t = text.trim().toLowerCase().replace(/\s+/g, " ");
  let h = 0x811c9dc5;
  for (let i = 0; i < t.length; i++) {
    h ^= t.charCodeAt(i);
    h = Math.imul(h, 0x1000193);
  }
  return (h >>> 0).toString(36);
}

function cleanAnswers(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const item of list) {
    if (!item || typeof item.answer !== "string" || !TIERS.has(item.tier))
      continue;
    const entry = {
      answer: item.answer,
      tier: item.tier,
      score: Number(item.score) || 0,
    };
    if (typeof item.quip === "string") entry.quip = item.quip;
    if (Array.isArray(item.aliases)) {
      entry.aliases = item.aliases.filter((a) => typeof a === "string");
    }
    out.push(entry);
  }
  return out;
}

// --- the free games ---------------------------------------------------------

async function takeLock() {
  await fs.mkdir(FREE_DIR, { recursive: true });
  try {
    await (await fs.open(FREE_LOCK, "wx")).close();
    return true;
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    const { mtimeMs } = await fs.stat(FREE_LOCK).catch(() => ({ mtimeMs: 0 }));
    if (Date.now() - mtimeMs < LOCK_STALE_MS) return false;
    await fs.rm(FREE_LOCK, { force: true });
    return takeLock();
  }
}

async function fetchFreeGames() {
  if (!(await takeLock())) return;
  try {
    for (const [name, url] of FREE_GAMES) {
      const age = await fs
        .stat(freeFile(name))
        .then((s) => Date.now() - s.mtimeMs)
        .catch(() => Infinity);
      if (age < FREE_REFRESH_MS) continue;
      try {
        const response = await fetch(`${UPSTREAM}${url}`, {
          headers: { Accept: "application/json" },
          signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        });
        if (!response.ok) throw new Error(`answered ${response.status}`);
        const body = await response.json();
        const rounds = Array.isArray(body?.rounds) ? body.rounds : [];
        const ok =
          rounds.length > 0 &&
          rounds.every(
            (r) => typeof r?.text === "string" && cleanAnswers(r.answers).length,
          );
        if (!ok) throw new Error("unexpected shape");
        const temp = `${freeFile(name)}.${process.pid}.tmp`;
        await fs.writeFile(
          temp,
          await gzip(JSON.stringify({ rounds }), { level: 9 }),
        );
        await fs.rename(temp, freeFile(name));
      } catch (error) {
        console.error(`[krillion] free game ${name}:`, error.message);
      }
    }
  } finally {
    await fs.rm(FREE_LOCK, { force: true });
  }
}

let freeTimer = null;
function keepFreeGames() {
  fetchFreeGames()
    .catch((error) => console.error("[krillion] free games:", error.message))
    .finally(() => {
      freeTimer = setTimeout(keepFreeGames, FREE_RETRY_MS);
      freeTimer.unref?.();
    });
}

// --- the pool ---------------------------------------------------------------

async function readGz(file) {
  return JSON.parse(await gunzip(await fs.readFile(file)));
}

// The sources on disk, oldest first, with what identifies their contents.
// A day joins once it is over: until then it is the daily game, and its
// answers are still being added to.
async function listSources() {
  const sources = [];
  const days = await fs.readdir(KRILLION_CACHE_DIR).catch(() => []);
  for (const name of days.sort()) {
    const date = name.match(DAY_FILE)?.[1];
    if (!date) continue;
    const over = await fs
      .readFile(path.join(KRILLION_CACHE_DIR, name), "utf8")
      .then((text) => Date.parse(JSON.parse(text).resetsAt) <= Date.now())
      .catch(() => false);
    if (!over) continue;
    const reveal = path.join(KRILLION_CACHE_DIR, `${date}.reveal.json.gz`);
    const stat = await fs.stat(reveal).catch(() => null);
    if (stat) sources.push({ id: `day:${date}`, kind: "day", date, stat });
  }
  for (const [name] of FREE_GAMES) {
    const stat = await fs.stat(freeFile(name)).catch(() => null);
    if (stat) sources.push({ id: `free:${name}`, kind: "free", name, stat });
  }
  return sources;
}

async function readSource(source) {
  if (source.kind === "day") {
    const today = JSON.parse(
      await fs.readFile(
        path.join(KRILLION_CACHE_DIR, `${source.date}.today.json`),
        "utf8",
      ),
    );
    const reveal = await readGz(
      path.join(KRILLION_CACHE_DIR, `${source.date}.reveal.json.gz`),
    );
    const texts = new Map(today.prompts.map((p) => [p.id, p.text]));
    return reveal.prompts.map((p) => ({
      text: texts.get(p.id),
      answers: p.answers,
    }));
  }
  const { rounds } = await readGz(freeFile(source.name));
  return rounds.map((r) => ({ text: r.text, answers: r.answers }));
}

let pool = { version: "", prompts: [], byKey: new Map(), json: null };
let signature = "";
let scannedAt = 0;
let building = null;

async function build() {
  const sources = await listSources();
  const sig = sources
    .map((s) => `${s.id}:${s.stat.size}:${s.stat.mtimeMs}`)
    .join("|");
  if (sig === signature) return pool;
  const seen = new Set();
  const prompts = [];
  for (const source of sources) {
    // A source that cannot be read now keeps the pool as it was: a pool
    // without it would drop prompts Unlimited games were dealt. The next
    // scan tries again.
    const list = await readSource(source);
    for (const raw of list) {
      if (typeof raw?.text !== "string") continue;
      const id = normalize(raw.text);
      const answers = cleanAnswers(raw.answers);
      if (!id || seen.has(id) || answers.length < 5) continue;
      seen.add(id);
      prompts.push({ key: categoryKey(raw.text), text: raw.text, answers });
    }
  }
  const version = createHash("sha1").update(sig).digest("hex").slice(0, 16);
  pool = {
    version,
    prompts,
    byKey: new Map(prompts.map((p) => [p.key, p])),
    json: null,
  };
  signature = sig;
  return pool;
}

// The pool, rebuilt when a day is added or a free game is fetched again.
export async function getPool() {
  if (Date.now() - scannedAt < RESCAN_MS && pool.prompts.length) return pool;
  building ||= build()
    .catch((error) => {
      console.error("[krillion] pool:", error.message);
      return pool;
    })
    .finally(() => {
      scannedAt = Date.now();
      building = null;
    });
  return building;
}

// The whole pool as the multiplayer server reads it, gzipped once per version.
export async function poolForParty() {
  const p = await getPool();
  if (!p.json) {
    p.json = await gzip(
      JSON.stringify({
        version: p.version,
        prompts: p.prompts.map(({ text, answers }) => ({
          text,
          answers: answers.map(({ answer, tier, aliases }) =>
            aliases ? { answer, tier, aliases } : { answer, tier },
          ),
        })),
      }),
    );
  }
  return p;
}

// The answer for what a player typed to one prompt, or null.
export function findInPrompt(prompt, text) {
  if (!prompt.keys) {
    prompt.keys = new Map();
    prompt.answers.forEach((item, at) => {
      for (const name of [item.answer, ...(item.aliases || [])]) {
        const key = normalize(name);
        if (!key) continue;
        const known = prompt.keys.get(key);
        if (
          known === undefined ||
          prompt.answers[known].score < item.score
        ) {
          prompt.keys.set(key, at);
        }
      }
    });
  }
  const key = normalize(text);
  if (!key) return null;
  const at = lookupKey(prompt.keys, key);
  return at === undefined ? null : prompt.answers[at];
}

// Fetch the free games at boot (and again each week) and read the pool once.
export function warmKrillionPool() {
  if (!freeTimer) keepFreeGames();
  getPool().catch(() => {});
}
