import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import zlib from "node:zlib";
import {
  buildAnswerIndex,
  KRILLION_CACHE_DIR,
  lookupKey,
  normalize,
} from "./krillion.js";

const gzip = promisify(zlib.gzip);
const gunzip = promisify(zlib.gunzip);

// Every Krillion prompt this server has, with its whole answer table:
// - curated prompt packs committed in data/krillion/prompts/*.json
// - the daily prompts services/krillion.js keeps (a new seven each day)
// - the games krillion.io gives away (the first Unlimited game and the first
//   game of each pack), repaired and enriched with data/krillion/patches.json
// Unlimited (krillionUnlimited.js) and Puffer Party (on the multiplayer
// server, through /internal/pool) deal from this pool.
const UPSTREAM = "https://krillion.io";
const CURATED_DIR = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "data",
  "krillion",
);
const CURATED_PROMPTS_DIR = path.join(CURATED_DIR, "prompts");
const CURATED_PATCHES_FILE = path.join(CURATED_DIR, "patches.json");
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
const TIER_SCORES = {
  plankton: 10,
  tooclever: 15,
  schooler: 30,
  rare: 60,
  deepcut: 85,
  krillion: 100,
};
const TIERS = new Set(Object.keys(TIER_SCORES));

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
    if (!normalize(item.answer)) continue;
    const score =
      Number.isFinite(Number(item.score)) && Number(item.score) > 0
        ? Number(item.score)
        : TIER_SCORES[item.tier];
    const entry = {
      answer: item.answer,
      tier: item.tier,
      score,
    };
    if (typeof item.quip === "string" && item.quip.trim()) {
      entry.quip = item.quip;
    }
    if (Array.isArray(item.aliases)) {
      const aliases = item.aliases.filter(
        (a) => typeof a === "string" && a.trim(),
      );
      if (aliases.length) entry.aliases = aliases;
    }
    out.push(entry);
  }
  return out;
}

function mergeAliases(existing, extra) {
  const out = [];
  const seen = new Set();
  for (const list of [existing, extra]) {
    if (!Array.isArray(list)) continue;
    for (const a of list) {
      if (typeof a !== "string" || !a.trim()) continue;
      const key = normalize(a);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      out.push(a);
    }
  }
  return out;
}

// Applies a patch entry from data/krillion/patches.json to an upstream prompt:
// removes bad answers, fixes tiers/quips, attaches aliases, and adds missing
// answers (for example, the ones krillion.io's pack reveals truncate at 60).
function applyPatch(answers, patch) {
  if (!patch) return answers;
  const removed = new Set(
    Array.isArray(patch.remove)
      ? patch.remove.map(normalize).filter(Boolean)
      : [],
  );
  const aliasMap = new Map();
  if (patch.aliases && typeof patch.aliases === "object") {
    for (const [name, list] of Object.entries(patch.aliases)) {
      const key = normalize(name);
      if (key && Array.isArray(list)) aliasMap.set(key, list);
    }
  }
  const quipMap = new Map();
  if (patch.quips && typeof patch.quips === "object") {
    for (const [name, quip] of Object.entries(patch.quips)) {
      const key = normalize(name);
      if (key && typeof quip === "string" && quip.trim())
        quipMap.set(key, quip);
    }
  }
  const tierMap = new Map();
  if (patch.tiers && typeof patch.tiers === "object") {
    for (const [name, tier] of Object.entries(patch.tiers)) {
      const key = normalize(name);
      if (key && TIERS.has(tier)) tierMap.set(key, tier);
    }
  }

  const present = new Set();
  const out = [];
  for (const item of answers) {
    const key = normalize(item.answer);
    if (!key || removed.has(key) || present.has(key)) continue;
    present.add(key);
    const entry = { ...item };
    const newTier = tierMap.get(key);
    if (newTier) {
      entry.tier = newTier;
      entry.score = TIER_SCORES[newTier];
    }
    const newQuip = quipMap.get(key);
    if (newQuip) entry.quip = newQuip;
    const extraAliases = aliasMap.get(key);
    if (extraAliases) {
      const merged = mergeAliases(entry.aliases, extraAliases);
      if (merged.length) entry.aliases = merged;
    }
    out.push(entry);
  }

  for (const item of cleanAnswers(patch.add)) {
    const key = normalize(item.answer);
    if (!key || removed.has(key) || present.has(key)) continue;
    present.add(key);
    const entry = { ...item };
    const newTier = tierMap.get(key);
    if (newTier) {
      entry.tier = newTier;
      entry.score = TIER_SCORES[newTier];
    }
    const newQuip = quipMap.get(key);
    if (newQuip) entry.quip = newQuip;
    const extraAliases = aliasMap.get(key);
    if (extraAliases) {
      const merged = mergeAliases(entry.aliases, extraAliases);
      if (merged.length) entry.aliases = merged;
    }
    out.push(entry);
  }

  out.sort((a, b) => b.score - a.score || a.answer.localeCompare(b.answer));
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
            (r) =>
              typeof r?.text === "string" && cleanAnswers(r.answers).length,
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

// The sources on disk, curated first, then past daily games and free games.
// A day joins once it is over: until then it is the daily game, and its
// answers are still being added to.
async function listSources() {
  const sources = [];
  const curatedFiles = (await fs.readdir(CURATED_PROMPTS_DIR).catch(() => []))
    .filter((name) => name.endsWith(".json"))
    .sort();
  for (const name of curatedFiles) {
    const file = path.join(CURATED_PROMPTS_DIR, name);
    const stat = await fs.stat(file).catch(() => null);
    if (stat)
      sources.push({ id: `curated:${name}`, kind: "curated", file, stat });
  }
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

async function loadPatches() {
  const stat = await fs.stat(CURATED_PATCHES_FILE).catch(() => null);
  if (!stat) return { sig: "", byId: new Map() };
  const data = JSON.parse(await fs.readFile(CURATED_PATCHES_FILE, "utf8"));
  const byId = new Map();
  for (const patch of Array.isArray(data?.patches) ? data.patches : []) {
    if (typeof patch?.text !== "string") continue;
    const id = normalize(patch.text);
    if (id) byId.set(id, patch);
  }
  return { sig: `patches:${stat.size}:${stat.mtimeMs}`, byId };
}

async function readSource(source) {
  if (source.kind === "curated") {
    const data = JSON.parse(await fs.readFile(source.file, "utf8"));
    const list = Array.isArray(data?.prompts) ? data.prompts : [];
    return list.map((p) => ({ text: p.text, answers: p.answers }));
  }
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

let pool = {
  dives: new Map(),
  version: "",
  prompts: [],
  byKey: new Map(),
  json: null,
};
let signature = "";
let scannedAt = 0;
let building = null;

async function build() {
  const [sources, patches] = await Promise.all([listSources(), loadPatches()]);
  const sig = [
    patches.sig,
    ...sources.map((s) => `${s.id}:${s.stat.size}:${s.stat.mtimeMs}`),
  ]
    .filter(Boolean)
    .join("|");
  if (sig === signature) return pool;
  const dives = new Map();
  const seen = new Map();
  const prompts = [];
  const byKey = new Map();
  for (const source of sources) {
    // A source that cannot be read now keeps the pool as it was: a pool
    // without it would drop prompts Unlimited games were dealt. The next
    // scan tries again.
    const list = await readSource(source);
    const group = [];
    for (const raw of list) {
      if (typeof raw?.text !== "string") continue;
      const id = normalize(raw.text);
      if (!id) continue;
      const key = categoryKey(raw.text);
      const existing = seen.get(id);
      if (existing) {
        group.push(existing);
        // Keep alternate categoryKeys pointing to the winning prompt so
        // previously dealt Unlimited games stay playable if punctuation differs.
        if (!byKey.has(key)) byKey.set(key, existing);
        continue;
      }
      let answers = cleanAnswers(raw.answers);
      if (source.kind !== "curated") {
        answers = applyPatch(answers, patches.byId.get(id));
      } else {
        answers.sort(
          (a, b) => b.score - a.score || a.answer.localeCompare(b.answer),
        );
      }
      if (answers.length < 5) continue;
      const prompt = { key, text: raw.text, answers };
      seen.set(id, prompt);
      prompts.push(prompt);
      group.push(prompt);
      byKey.set(key, prompt);
    }
    if (source.kind === "free") continue;
    const archive = source.kind === "day";
    const name = archive ? source.date : path.basename(source.file, ".json");
    for (let start = 0; start + 7 <= group.length; start += 7) {
      const number = start / 7 + 1;
      const id = archive ? "archive:" + name : "pack:" + name + ":" + number;
      dives.set(id, group.slice(start, start + 7));
    }
  }
  const version = createHash("sha1").update(sig).digest("hex").slice(0, 16);
  pool = {
    dives,
    version,
    prompts,
    byKey,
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

// Extra alias forms for Puffer Party (whose server strips apostrophes/hyphens
// to spaces instead of removing them, and only strips a leading "the").
function partyAliases(answer, aliases) {
  const seen = new Set();
  const out = [];
  const rawAnswer = answer.toLowerCase().trim();
  const push = (str) => {
    if (typeof str !== "string") return;
    const trimmed = str.trim();
    const low = trimmed.toLowerCase();
    if (!trimmed || low === rawAnswer || seen.has(low)) return;
    seen.add(low);
    out.push(trimmed);
  };
  for (const name of aliases || []) push(name);
  for (const name of [answer, ...(aliases || [])]) {
    if (typeof name !== "string") continue;
    let cleaned = name;
    if (/['’‘`]/.test(cleaned)) {
      cleaned = cleaned.replace(/['’‘`]/g, "");
      push(cleaned);
    }
    if (/-/.test(cleaned)) {
      push(cleaned.replace(/-/g, ""));
    }
    if (/\b(?:[A-Za-z]\.){2,}/.test(cleaned)) {
      cleaned = cleaned.replace(/\b(?:[A-Za-z]\.){2,}/g, (m) =>
        m.replace(/\./g, ""),
      );
      push(cleaned);
    }
    if (/^(?:a|an)\s+/i.test(cleaned)) {
      const bare = cleaned.replace(/^(?:a|an)\s+/i, "");
      push(bare);
      if (/-/.test(bare)) push(bare.replace(/-/g, ""));
    }
  }
  return out.length ? out : undefined;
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
          answers: answers.map(({ answer, tier, aliases }) => {
            const expanded = partyAliases(answer, aliases);
            return expanded
              ? { answer, tier, aliases: expanded }
              : { answer, tier };
          }),
        })),
      }),
    );
  }
  return p;
}

// The answer for what a player typed to one prompt, or null.
export function findInPrompt(prompt, text) {
  if (!prompt.keys) {
    const indexed = buildAnswerIndex(prompt.answers);
    prompt.keys = indexed.keys;
    prompt.compactKeys = indexed.compactKeys;
  }
  const key = normalize(text);
  if (!key) return null;
  const at = lookupKey(prompt.keys, key, prompt.compactKeys);
  return at === undefined ? null : prompt.answers[at];
}

// Fetch the free games at boot (and again each week) and read the pool once.
export function warmKrillionPool() {
  if (!freeTimer) keepFreeGames();
  getPool().catch(() => {});
}
