import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { isMainThread, parentPort, workerData } from "node:worker_threads";
import zlib from "node:zlib";
import { buildAnswerIndex, KRILLION_CACHE_DIR, normalize } from "./krillion.js";
import { writeLookup } from "./krillionLookup.js";

const gzip = promisify(zlib.gzip);
const gunzip = promisify(zlib.gunzip);

// Builds the Krillion prompt pool (krillionPool.js) on disk. The answers are
// far too big to keep in every pm2 worker, and grow by a day's worth each day,
// so a build is a folder, POOL_DIR/<id>/:
// - index.json: the prompts' texts and keys, and the dives, without answers
// - <n>.json: prompt n's answers
// - <n>.lookup: which of them each spelling means (krillionLookup.js)
// - <n>.party.gz: prompt n as the multiplayer server reads it
// This file is also the worker thread that writes one, so the work does not
// hold up requests and its memory goes when it ends. One source is in memory
// at a time, and prompts an earlier build has are linked from it, so a new day
// costs only that day.
export const POOL_DIR = path.join(KRILLION_CACHE_DIR, "pool");
const CURATED_DIR = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "data",
  "krillion",
);
const CURATED_PROMPTS_DIR = path.join(CURATED_DIR, "prompts");
const CURATED_PATCHES_FILE = path.join(CURATED_DIR, "patches.json");
export const FREE_GAMES = [
  ["unlimited-1", "/api/unlimited/1/reveal"],
  ["geography-1", "/api/packs/geography/1/reveal"],
  ["lexicon-1", "/api/packs/lexicon/1/reveal"],
  ["movies-1", "/api/packs/movies/1/reveal"],
  ["sports-1", "/api/packs/sports/1/reveal"],
];
export const FREE_DIR = path.join(KRILLION_CACHE_DIR, "free");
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
// Builds no worker can still be reading: not among the newest KEEP_BUILDS,
// and old enough that every worker has looked for a newer one since.
const KEEP_BUILDS = 2;
const OLD_BUILD_MS = 60 * 60_000;

export const freeFile = (name) => path.join(FREE_DIR, `${name}.json.gz`);

// The game's own categoryKey (the same hash the Party page sends back for
// categories it has seen).
function categoryKey(text) {
  const t = text.trim().toLowerCase().replace(/\s+/g, " ");
  let h = 0x811c9dc5;
  for (let i = 0; i < t.length; i++) {
    h ^= t.charCodeAt(i);
    h = Math.imul(h, 0x1000193);
  }
  return (h >>> 0).toString(36);
}

export function cleanAnswers(list) {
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

// --- the sources ------------------------------------------------------------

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

async function patchesSignature() {
  const stat = await fs.stat(CURATED_PATCHES_FILE).catch(() => null);
  return stat ? `patches:${stat.size}:${stat.mtimeMs}` : "";
}

async function loadPatches() {
  const byId = new Map();
  const text = await fs
    .readFile(CURATED_PATCHES_FILE, "utf8")
    .catch((error) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
  if (text === null) return byId;
  const data = JSON.parse(text);
  for (const patch of Array.isArray(data?.patches) ? data.patches : []) {
    if (typeof patch?.text !== "string") continue;
    const id = normalize(patch.text);
    if (id) byId.set(id, patch);
  }
  return byId;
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

// --- a build ----------------------------------------------------------------

// The code that shapes a build is part of its id, so a deploy that changes it
// builds again.
let codeHash = null;
function hashCode() {
  codeHash ||= Promise.all(
    ["./krillionPoolBuild.js", "./krillionLookup.js", "./krillion.js"].map(
      (file) => fs.readFile(new URL(file, import.meta.url)),
    ),
  ).then((files) => {
    const hash = createHash("sha1");
    for (const file of files) hash.update(file);
    return hash.digest("hex");
  });
  return codeHash;
}

const sha1 = (text) => createHash("sha1").update(text).digest("hex");

// What is on disk now, and the id of the build it makes.
export async function currentBuild() {
  const [sources, patches, code] = await Promise.all([
    listSources(),
    patchesSignature(),
    hashCode(),
  ]);
  const sig = [
    patches,
    ...sources.map((s) => `${s.id}:${s.stat.size}:${s.stat.mtimeMs}`),
  ]
    .filter(Boolean)
    .join("|");
  return {
    sources,
    // What shapes a prompt's files, other than its source.
    shape: `${code}|${patches}`,
    version: sha1(sig).slice(0, 16),
    id: sha1(`${code}|${sig}`).slice(0, 16),
  };
}

const PROMPT_FILES = ["json", "lookup", "party.gz"];

// Writes a prompt's answers and lookup, and returns what index.json keeps.
async function writePrompt(dir, n, answers) {
  const offsets = [];
  let json = "[";
  let at = 1;
  for (const { aliases, ...answer } of answers) {
    const text = JSON.stringify(answer);
    offsets.push(at);
    json += `${text},`;
    at += Buffer.byteLength(text) + 1;
  }
  offsets.push(at);
  await fs.writeFile(path.join(dir, `${n}.json`), `${json.slice(0, -1)}]`);
  const counts = await writeLookup(
    path.join(dir, `${n}.lookup`),
    buildAnswerIndex(answers),
    offsets,
  );
  const best = answers.reduce((a, b) => (a.score > b.score ? a : b)).answer;
  return { best, counts };
}

async function writePartyPrompt(dir, n, text, answers) {
  const data = JSON.stringify({
    text,
    answers: answers.map(({ answer, tier, aliases }) => {
      const expanded = partyAliases(answer, aliases);
      return expanded ? { answer, tier, aliases: expanded } : { answer, tier };
    }),
  });
  await fs.writeFile(path.join(dir, `${n}.party.gz`), await gzip(data));
}

// The files of every prompt in the builds on disk, by what made them.
async function builtPrompts() {
  const built = new Map(); // from -> { file (no extension), best, counts }
  for (const name of await fs.readdir(POOL_DIR)) {
    const dir = path.join(POOL_DIR, name);
    const text = await fs
      .readFile(path.join(dir, "index.json"), "utf8")
      .catch(() => null);
    if (!text) continue;
    JSON.parse(text).prompts.forEach(({ from, best, counts }, n) =>
      built.set(from, { file: path.join(dir, String(n)), best, counts }),
    );
  }
  return built;
}

// Links a prompt an earlier build has, or returns null.
async function linkPrompt(dir, n, prompt) {
  if (!prompt) return null;
  try {
    for (const type of PROMPT_FILES) {
      await fs.link(`${prompt.file}.${type}`, path.join(dir, `${n}.${type}`));
    }
    return { best: prompt.best, counts: prompt.counts };
  } catch {
    // Written from its source instead.
    for (const type of PROMPT_FILES) {
      await fs.rm(path.join(dir, `${n}.${type}`), { force: true });
    }
    return null;
  }
}

async function build() {
  const [{ sources, shape, version, id }, patches] = await Promise.all([
    currentBuild(),
    loadPatches(),
  ]);
  const temp = path.join(POOL_DIR, `${id}.${process.pid}.tmp`);
  await fs.rm(temp, { recursive: true, force: true });
  await fs.mkdir(temp, { recursive: true });
  try {
    const built = await builtPrompts();
    const dives = {};
    const seen = new Map(); // normalized text -> prompt number
    const prompts = [];
    const byKey = {};
    for (const source of sources) {
      // A source that cannot be read fails the build, and the pool stays as
      // it was: one without it would drop prompts Unlimited games were dealt.
      const list = await readSource(source);
      const group = [];
      for (const [at, raw] of list.entries()) {
        if (typeof raw?.text !== "string") continue;
        const textId = normalize(raw.text);
        if (!textId) continue;
        const key = categoryKey(raw.text);
        const existing = seen.get(textId);
        if (existing !== undefined) {
          group.push(existing);
          // Keep alternate categoryKeys pointing to the winning prompt so
          // previously dealt Unlimited games stay playable if punctuation
          // differs.
          byKey[key] ??= existing;
          continue;
        }
        const n = prompts.length;
        const { size, mtimeMs } = source.stat;
        const from = sha1([shape, source.id, size, mtimeMs, at].join("|"));
        let made = await linkPrompt(temp, n, built.get(from));
        if (!made) {
          let answers = cleanAnswers(raw.answers);
          if (source.kind !== "curated") {
            answers = applyPatch(answers, patches.get(textId));
          } else {
            answers.sort(
              (a, b) => b.score - a.score || a.answer.localeCompare(b.answer),
            );
          }
          if (answers.length < 5) continue;
          made = await writePrompt(temp, n, answers);
          await writePartyPrompt(temp, n, raw.text, answers);
        }
        seen.set(textId, n);
        prompts.push({ key, text: raw.text, from, ...made });
        group.push(n);
        byKey[key] = n;
      }
      if (source.kind === "free") continue;
      const archive = source.kind === "day";
      const name = archive ? source.date : path.basename(source.file, ".json");
      for (let start = 0; start + 7 <= group.length; start += 7) {
        const number = start / 7 + 1;
        const dive = archive ? `archive:${name}` : `pack:${name}:${number}`;
        dives[dive] = group.slice(start, start + 7);
      }
    }
    await fs.writeFile(
      path.join(temp, "index.json"),
      JSON.stringify({ version, prompts, byKey, dives }),
    );
    // Another worker may have put the same build there first.
    await fs.rename(temp, path.join(POOL_DIR, id)).catch((error) => {
      if (error.code !== "ENOTEMPTY" && error.code !== "EEXIST") throw error;
    });
  } finally {
    await fs.rm(temp, { recursive: true, force: true });
  }
  await prune(id);
  return id;
}

async function prune(id) {
  try {
    const builds = [];
    for (const name of await fs.readdir(POOL_DIR)) {
      if (name === id || name.endsWith(".lock")) continue;
      const file = path.join(POOL_DIR, name);
      builds.push({ file, mtimeMs: (await fs.stat(file)).mtimeMs });
    }
    builds.sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const { file, mtimeMs } of builds.slice(KEEP_BUILDS - 1)) {
      if (Date.now() - mtimeMs < OLD_BUILD_MS) continue;
      await fs.rm(file, { recursive: true, force: true });
    }
  } catch {
    // Old builds are only clutter.
  }
}

if (!isMainThread && workerData?.krillionPoolBuild) {
  parentPort.postMessage(await build());
}
