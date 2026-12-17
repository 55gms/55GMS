// The music player's disk cache. Anything asked for often enough (by default
// 3 times in 24 hours) is kept on this server's disk: a song's audio, cover
// art, and its track, album, artist and lyrics data. Kept items are served from
// disk from then on, so they keep playing without YouTube or yt-dlp, until the
// cache outgrows its cap and the least recently used go first.
//
// Plain files, so every pm2 worker shares them: hits are lines appended to a
// per-key log, downloads take an exclusive .part file as their lock, and a
// finished file is renamed into place so nobody reads half of one.
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);

export const CACHE_DIR =
  process.env.MUSIC_CACHE_DIR || path.join(ROOT, ".music-cache");
const HITS_TO_KEEP = Number(process.env.MUSIC_CACHE_HITS) || 3;
const HIT_WINDOW =
  (Number(process.env.MUSIC_CACHE_WINDOW_HOURS) || 24) * 60 * 60 * 1000;
export const MAX_AUDIO_BYTES = 64 * 1024 * 1024;
const MAX_DOWNLOADS = 2;
let downloading = 0;
const MAX_BYTES = (Number(process.env.MUSIC_CACHE_MAX_GB) || 50) * 1e9;
// Kept data is refreshed in the background once it is this old.
export const META_REFRESH_AFTER = 7 * 24 * 60 * 60 * 1000;
// A .part file this old belongs to a download that died.
const STALE_PART = 10 * 60 * 1000;
const SWEEP_EVERY = 60 * 60 * 1000;

const DIRS = ["hits", "audio", "art", "meta", "tmp"];
let ready = null;

function ensureDirs() {
  ready ??= Promise.all(
    DIRS.map((d) => fsp.mkdir(path.join(CACHE_DIR, d), { recursive: true })),
  ).catch((error) => {
    ready = null;
    throw error;
  });
  return ready;
}

const hash = (key) => crypto.createHash("sha1").update(key).digest("hex");

export function file(dir, name) {
  return path.join(CACHE_DIR, dir, name);
}

async function exists(p) {
  try {
    return await fsp.stat(p);
  } catch {
    return null;
  }
}

// Marks a kept file as just used, for the least-recently-used sweep.
export function touch(p) {
  const now = new Date();
  fsp.utimes(p, now, now).catch(() => {});
}

// Counts one request for `key` and answers whether it has now been asked for
// often enough to keep.
export async function hit(key) {
  try {
    await ensureDirs();
    const log = file("hits", hash(key));
    const now = Date.now();
    await fsp.appendFile(log, `${now}\n`);
    const since = now - HIT_WINDOW;
    const times = (await fsp.readFile(log, "utf8"))
      .split("\n")
      .map(Number)
      .filter((t) => t > since);
    // Keep the log short; a lost line from a race only undercounts by one.
    if (times.length > HITS_TO_KEEP * 4) {
      await fsp.writeFile(log, times.slice(-HITS_TO_KEEP).join("\n") + "\n");
    }
    return times.length >= HITS_TO_KEEP;
  } catch {
    return false;
  }
}

// --- JSON (track, album, artist, lyrics) -----------------------------------

export async function readJson(key) {
  const p = file("meta", `${hash(key)}.json`);
  try {
    const [raw, stat] = await Promise.all([
      fsp.readFile(p, "utf8"),
      fsp.stat(p),
    ]);
    const { savedAt, value } = JSON.parse(raw);
    touch(p);
    return { value, age: Date.now() - (savedAt || stat.mtimeMs) };
  } catch {
    return null;
  }
}

export async function writeJson(key, value) {
  try {
    await ensureDirs();
    await writeAtomic(
      file("meta", `${hash(key)}.json`),
      JSON.stringify({ key, savedAt: Date.now(), value }),
    );
  } catch {}
}

async function writeAtomic(p, data) {
  const temp = `${p}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  await fsp.writeFile(temp, data);
  await fsp.rename(temp, p);
}

// --- files (audio, artwork) --------------------------------------------------

// A kept file: its path, size and the details saved beside it.
export async function findFile(dir, name) {
  const p = file(dir, name);
  const [stat, info] = await Promise.all([
    exists(p),
    fsp
      .readFile(`${p}.json`, "utf8")
      .then(JSON.parse)
      .catch(() => null),
  ]);
  if (!stat || !info) return null;
  return { ...info, path: p, size: stat.size };
}

export async function writeFile(dir, name, data, info) {
  try {
    await ensureDirs();
    const p = file(dir, name);
    await writeAtomic(p, data);
    await writeAtomic(`${p}.json`, JSON.stringify(info));
  } catch {}
}

// A private working directory inside the cache, on the same filesystem as the
// kept files. The caller removes it; the sweep removes any left behind.
export async function tempDir() {
  await ensureDirs();
  return fsp.mkdtemp(path.join(CACHE_DIR, "tmp", "w-"));
}

// Moves a finished file (from tempDir) into dir/name with its details.
export async function adopt(dir, name, source, info) {
  await ensureDirs();
  const p = file(dir, name);
  const { size } = await fsp.stat(source);
  if (!size || size > MAX_AUDIO_BYTES) throw new Error("invalid audio size");
  await writeAtomic(`${p}.json`, JSON.stringify({ ...info, size }));
  await fsp.rename(source, p);
}

// Downloads `url` to dir/name unless another worker already is. The response
// must be whole: a short read leaves nothing behind.
export async function download(dir, name, url, headers, info) {
  // Skip background work when busy. A later play can try again.
  if (downloading >= MAX_DOWNLOADS) return false;
  downloading++;
  try {
    return await downloadFile(dir, name, url, headers, info);
  } finally {
    downloading--;
  }
}

async function downloadFile(dir, name, url, headers, info) {
  await ensureDirs();
  const p = file(dir, name);
  if (await exists(p)) return false;
  const part = `${p}.part`;
  let handle;
  try {
    handle = await fsp.open(part, "wx");
  } catch {
    const stat = await exists(part);
    if (!stat || Date.now() - stat.mtimeMs < STALE_PART) return false;
    await fsp.rm(part, { force: true });
    try {
      handle = await fsp.open(part, "wx");
    } catch {
      return false;
    }
  }
  try {
    const response = await fetch(url, {
      headers,
      signal: AbortSignal.timeout(5 * 60 * 1000),
    });
    if (!response.ok) throw new Error(`upstream ${response.status}`);
    const expected = Number(
      response.headers.get("content-range")?.split("/")[1] ??
        response.headers.get("content-length"),
    );
    if (expected > MAX_AUDIO_BYTES) {
      await response.body?.cancel();
      throw new Error("audio too large");
    }
    await pipeline(
      response.body,
      async function* limitBytes(source) {
        let bytes = 0;
        for await (const chunk of source) {
          bytes += chunk.length;
          if (bytes > MAX_AUDIO_BYTES) throw new Error("audio too large");
          yield chunk;
        }
      },
      handle.createWriteStream(),
    );
    const { size } = await fsp.stat(part);
    if (!size || (expected && size !== expected)) {
      throw new Error(`short download ${size}/${expected}`);
    }
    await writeAtomic(`${p}.json`, JSON.stringify({ ...info, size }));
    await fsp.rename(part, p);
    return true;
  } catch (error) {
    await handle?.close().catch(() => {});
    await fsp.rm(part, { force: true });
    throw error;
  }
}

// Serves a kept file with Range support.
export function sendFile(req, res, kept, cacheControl) {
  const total = kept.size;
  const match = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? "");
  let start = 0;
  let end = total - 1;
  if (match && (match[1] || match[2])) {
    if (match[1]) {
      start = Number(match[1]);
      if (match[2]) end = Math.min(Number(match[2]), total - 1);
    } else {
      start = Math.max(0, total - Number(match[2]));
    }
    if (start > end || start >= total) {
      return res.status(416).header("Content-Range", `bytes */${total}`).send();
    }
    res.status(206).header("Content-Range", `bytes ${start}-${end}/${total}`);
  } else {
    res.status(200);
  }
  touch(kept.path);
  res.header("Content-Type", kept.type);
  res.header("Content-Length", String(end - start + 1));
  res.header("Accept-Ranges", "bytes");
  res.header("Cache-Control", cacheControl);
  if (req.method === "HEAD") return res.send();
  return res.send(fs.createReadStream(kept.path, { start, end }));
}

// --- upkeep --------------------------------------------------------------------

// Once an hour one worker drops hit logs that have gone quiet, dead .part
// files, and, when the cache is over its cap, the least recently used kept
// files until it is back under 90% of it.
export async function sweep(log = console) {
  await ensureDirs();
  const now = Date.now();
  const entries = [];
  for (const dir of DIRS) {
    const base = path.join(CACHE_DIR, dir);
    for (const name of await fsp.readdir(base)) {
      const p = path.join(base, name);
      const stat = await exists(p);
      if (!stat) continue;
      if (dir === "tmp") {
        // Working directories left by a lookup that died.
        if (now - stat.mtimeMs > STALE_PART) {
          await fsp.rm(p, { recursive: true, force: true });
        }
        continue;
      }
      if (dir === "hits") {
        if (now - stat.mtimeMs > HIT_WINDOW) await fsp.rm(p, { force: true });
        continue;
      }
      if (name.endsWith(".part") || name.endsWith(".tmp")) {
        if (now - stat.mtimeMs > STALE_PART) await fsp.rm(p, { force: true });
        continue;
      }
      // A sidecar goes with its file.
      if (dir !== "meta" && name.endsWith(".json")) continue;
      entries.push({ p, size: stat.size, used: stat.mtimeMs, dir });
    }
  }
  let total = entries.reduce((sum, e) => sum + e.size, 0);
  if (total <= MAX_BYTES) return;
  entries.sort((a, b) => a.used - b.used);
  let removed = 0;
  for (const e of entries) {
    if (total <= MAX_BYTES * 0.9) break;
    await fsp.rm(e.p, { force: true });
    if (e.dir !== "meta") await fsp.rm(`${e.p}.json`, { force: true });
    total -= e.size;
    removed++;
  }
  log.info?.(`music cache: removed ${removed} least used files`);
}

export function startUpkeep(log = console) {
  const instance = process.env.NODE_APP_INSTANCE;
  if (instance && instance !== "0") return;
  const run = () =>
    sweep(log).catch((e) =>
      log.warn?.(`music cache sweep failed: ${e.message}`),
    );
  setTimeout(run, 2 * 60 * 1000).unref();
  setInterval(run, SWEEP_EVERY).unref();
}
