import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { Worker } from "node:worker_threads";
import zlib from "node:zlib";
import { lookupKey, normalize } from "./krillion.js";
import { lookupBytes, readLookup } from "./krillionLookup.js";
import {
  cleanAnswers,
  currentBuild,
  FREE_DIR,
  FREE_GAMES,
  freeFile,
  POOL_DIR,
} from "./krillionPoolBuild.js";

const gzip = promisify(zlib.gzip);
const gunzip = promisify(zlib.gunzip);

// Every Krillion prompt this server has, with its whole answer table:
// - curated prompt packs committed in data/krillion/prompts/*.json
// - the daily prompts services/krillion.js keeps (a new seven each day)
// - the games krillion.io gives away (the first Unlimited game and the first
//   game of each pack), repaired and enriched with data/krillion/patches.json
// Unlimited (krillionUnlimited.js) and Puffer Party (on the multiplayer
// server, through /internal/pool) deal from this pool.
//
// The pool is built on disk once for all pm2 workers (krillionPoolBuild.js).
// A worker keeps the list of prompts and the lookups of the ones played
// lately, and reads answers from the files: all of it takes over a gigabyte.
const UPSTREAM = "https://krillion.io";
const FREE_LOCK = path.join(FREE_DIR, "fetch.lock");
const FREE_REFRESH_MS = 7 * 24 * 60 * 60 * 1000;
const FREE_RETRY_MS = 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 180_000;
const LOCK_STALE_MS = 10 * 60_000;
const RESCAN_MS = 60_000;
const BUILD_LOCK = path.join(POOL_DIR, "build.lock");
const BUILD_WAIT_MS = 5 * 60_000;
// The biggest prompts have a lookup of about 25 MB, most under 1 MB.
const MAX_LOADED_BYTES = 64 * 1024 * 1024;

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

let pool = {
  id: "",
  version: "",
  prompts: [], // { key, text, best, counts, file (no extension) }
  byKey: new Map(),
  dives: new Map(),
};
let scannedAt = 0;
let building = null;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// The build with this id, or null if it is not on disk.
async function readBuild(id) {
  const dir = path.join(POOL_DIR, id);
  let text;
  try {
    text = await fs.readFile(path.join(dir, "index.json"), "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
  const data = JSON.parse(text);
  const prompts = data.prompts.map(({ key, text, best, counts }, n) => ({
    key,
    text,
    best, // the answer worth most
    counts,
    file: path.join(dir, String(n)),
  }));
  return {
    id,
    version: data.version,
    prompts,
    byKey: new Map(Object.entries(data.byKey).map(([k, n]) => [k, prompts[n]])),
    dives: new Map(
      Object.entries(data.dives).map(([dive, list]) => [
        dive,
        list.map((n) => prompts[n]),
      ]),
    ),
  };
}

// One worker builds at a time. The lock names its process, so one left by a
// worker that was killed does not hold up the next.
async function takeBuildLock() {
  await fs.mkdir(POOL_DIR, { recursive: true });
  try {
    await fs.writeFile(BUILD_LOCK, String(process.pid), { flag: "wx" });
    return true;
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
  }
  const [owner, stat] = await Promise.all([
    fs.readFile(BUILD_LOCK, "utf8").catch(() => ""),
    fs.stat(BUILD_LOCK).catch(() => null),
  ]);
  if (!stat) return false;
  const age = Date.now() - stat.mtimeMs;
  let alive = true;
  try {
    if (Number(owner) > 0) process.kill(Number(owner), 0);
    else alive = age < 5000; // just created, its pid not written yet
  } catch (error) {
    alive = error.code !== "ESRCH";
  }
  if (!alive || age > LOCK_STALE_MS) await fs.rm(BUILD_LOCK, { force: true });
  return false;
}

function runBuild() {
  return new Promise((resolve, reject) => {
    const worker = new Worker(
      new URL("./krillionPoolBuild.js", import.meta.url),
      {
        workerData: { krillionPoolBuild: true },
      },
    );
    worker.once("message", resolve);
    worker.once("error", reject);
    worker.once("exit", (code) =>
      reject(new Error(`the build stopped with code ${code}`)),
    );
  });
}

async function refresh() {
  const until = Date.now() + BUILD_WAIT_MS;
  for (;;) {
    const { id } = await currentBuild();
    if (id === pool.id) return pool;
    let found = await readBuild(id);
    if (!found && (await takeBuildLock())) {
      try {
        // It may have been finished just before the lock was free.
        found = (await readBuild(id)) || (await readBuild(await runBuild()));
      } finally {
        await fs.rm(BUILD_LOCK, { force: true });
      }
    }
    if (found) return (pool = found);
    if (Date.now() > until) throw new Error("Timed out waiting for the build");
    await sleep(500);
  }
}

// The pool, built again when a day is added or a free game is fetched again.
// While that runs the pool as it was is returned, unless `latest` is set.
export async function getPool({ latest = false } = {}) {
  const ready = pool.prompts.length > 0;
  if (!building) {
    if (Date.now() - scannedAt < RESCAN_MS && ready) return pool;
    building = refresh()
      .catch((error) => {
        console.error("[krillion] pool:", error.message);
        return pool;
      })
      .finally(() => {
        scannedAt = Date.now();
        building = null;
      });
  }
  return ready && !latest ? pool : building;
}

// The whole pool as the multiplayer server reads it, gzipped: the prompts'
// own gzip files joined, which is one gzip file.
export async function poolForParty({ version, prompts }) {
  const [head, comma, tail] = await Promise.all(
    [`{"version":${JSON.stringify(version)},"prompts":[`, ",", "]}"].map((s) =>
      gzip(s),
    ),
  );
  const parts = [head];
  for (const [n, { file }] of prompts.entries()) {
    if (n) parts.push(comma);
    parts.push(await fs.readFile(`${file}.party.gz`));
  }
  return Buffer.concat([...parts, tail]);
}

// Prompts' lookups, the ones used last at the end.
const loaded = new Map(); // file -> { size, lookup }
let loadedBytes = 0;

function forget(file) {
  loadedBytes -= loaded.get(file).size;
  loaded.delete(file);
}

function loadLookup({ file, counts }) {
  let entry = loaded.get(file);
  if (entry) {
    loaded.delete(file);
    loaded.set(file, entry);
    return entry.lookup;
  }
  entry = {
    size: lookupBytes(counts),
    lookup: readLookup(`${file}.lookup`, counts),
  };
  loaded.set(file, entry);
  loadedBytes += entry.size;
  for (const oldest of loaded.keys()) {
    if (loadedBytes <= MAX_LOADED_BYTES || oldest === file) break;
    forget(oldest);
  }
  // A failed read is tried again next time.
  entry.lookup.catch(() => {
    if (loaded.get(file) === entry) forget(file);
  });
  return entry.lookup;
}

// A prompt's answers as JSON text, best first:
// [{ answer, tier, score, quip? }, ...].
export function answersJson({ file }) {
  return fs.readFile(`${file}.json`, "utf8");
}

async function readAnswer(file, start, end) {
  const handle = await fs.open(`${file}.json`);
  try {
    const { buffer, bytesRead } = await handle.read({
      buffer: Buffer.alloc(end - start),
      position: start,
    });
    return JSON.parse(buffer.toString("utf8", 0, bytesRead));
  } finally {
    await handle.close();
  }
}

// The answer for what a player typed to one prompt, or null.
export async function findInPrompt(prompt, text) {
  const key = normalize(text);
  if (!key) return null;
  const { keys, compactKeys, offsets } = await loadLookup(prompt);
  const at = lookupKey(keys, key, compactKeys);
  if (at === undefined) return null;
  // Up to the comma before the next answer, or the closing bracket.
  return readAnswer(prompt.file, offsets[at], offsets[at + 1] - 1);
}

// Fetch the free games at boot (and again each week) and find the pool, or
// build it, before the first player needs it.
export function warmKrillionPool() {
  if (!freeTimer) keepFreeGames();
  getPool().catch(() => {});
}
