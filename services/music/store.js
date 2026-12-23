// The music player's disk cache. Everything the player plays is kept on this
// server's disk: a song's audio, its cover art, and its track, album, artist
// and lyrics data. Kept items are served from disk from then on, so they keep
// playing without YouTube or yt-dlp.
//
// An item not played for 2 weeks is deleted (2 months for items preloaded by
// hand rather than played). An item played on 10 days or by 10 accounts (each
// account counts once a day) becomes permanent and never expires. Over the
// size cap, the least recently played go first, permanent items last.
//
// Plain files, so every pm2 worker shares them: plays are lines appended to a
// per-item log, downloads take an exclusive .part file as their lock, and a
// finished file is renamed into place so nobody reads half of one.
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { isFragmentedMp4, remuxMp4 } from "./mp4fix.js";

const ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);

export const CACHE_DIR =
  process.env.MUSIC_CACHE_DIR || path.join(ROOT, ".music-cache");
const DAY = 24 * 60 * 60 * 1000;
// Kept items expire after this long without a play.
const PLAYED_TTL = (Number(process.env.MUSIC_CACHE_PLAYED_DAYS) || 14) * DAY;
const PRELOADED_TTL =
  (Number(process.env.MUSIC_CACHE_PRELOADED_DAYS) || 60) * DAY;
// Plays (one per account per day) that make an item permanent.
const PERMANENT_PLAYS = Number(process.env.MUSIC_CACHE_PERMANENT_PLAYS) || 10;
export const MAX_AUDIO_BYTES = 64 * 1024 * 1024;
const MAX_DOWNLOADS = 2;
let downloading = 0;
const MAX_BYTES = (Number(process.env.MUSIC_CACHE_MAX_GB) || 200) * 1e9;
// Kept data is refreshed in the background once it is this old.
export const META_REFRESH_AFTER = 7 * 24 * 60 * 60 * 1000;
// A .part file this old belongs to a download that died.
const STALE_PART = 10 * 60 * 1000;
const SWEEP_EVERY = 60 * 60 * 1000;
// A worker that has written this much since the last sweep starts one early,
// so the cache cannot outgrow its cap by much between hourly sweeps.
const SWEEP_AFTER_BYTES = MAX_BYTES * 0.02;
// Nothing new is kept while the disk has less free than this.
const MIN_FREE = (Number(process.env.MUSIC_CACHE_MIN_FREE_GB) || 2) * 1024 ** 3;
const SWEEP_LOCK_STALE = 15 * 60 * 1000;

const DIRS = ["plays", "permanent", "audio", "art", "meta", "tmp"];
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

// --- plays -------------------------------------------------------------------

// The id an item's play log and permanent marker go by: audio by video id
// (both qualities together), art by its file name, data by its key.
export function playId(kind, name) {
  return hash(`${kind}:${kind === "meta" ? hash(name) : name}`);
}

// Per worker: plays already counted today, and items already permanent, so a
// replay costs no disk access.
const counted = new Set();
let countedDay = "";
const permanent = new Set();

// Counts a play of an item. Each account counts once a day; plays with no
// account (data requests) count once a day between them. At PERMANENT_PLAYS
// the item is marked permanent.
export async function play(kind, name, who) {
  const id = playId(kind, name);
  if (permanent.has(id)) return;
  const day = new Date().toISOString().slice(0, 10);
  if (day !== countedDay || counted.size > 100_000) {
    counted.clear();
    countedDay = day;
  }
  const line = `${day} ${who ? String(who).replace(/\s/g, "") : "-"}`;
  if (counted.has(`${id} ${line}`)) return;
  counted.add(`${id} ${line}`);
  try {
    await ensureDirs();
    const marker = file("permanent", id);
    if (await exists(marker)) return remember(id);
    const log = file("plays", id);
    const lines = new Set(
      (await fsp.readFile(log, "utf8").catch(() => ""))
        .split("\n")
        .filter(Boolean),
    );
    if (lines.has(line)) return;
    await fsp.appendFile(log, `${line}\n`);
    if (lines.size + 1 >= PERMANENT_PLAYS) {
      await fsp.writeFile(marker, markerText(kind, name));
      await fsp.rm(log, { force: true });
      remember(id);
    }
  } catch {}
}

// Makes an item permanent now, whatever its plays: a liked song.
export async function markPermanent(kind, name) {
  const id = playId(kind, name);
  if (permanent.has(id)) return;
  try {
    await ensureDirs();
    await fsp.writeFile(file("permanent", id), markerText(kind, name));
    await fsp.rm(file("plays", id), { force: true });
    remember(id);
  } catch {}
}

// What a marker holds: the item's name, but for data only its kind, as a
// search's key is what somebody typed.
function markerText(kind, name) {
  return kind === "meta" ? "meta\n" : `${kind} ${name}\n`;
}

function remember(id) {
  if (permanent.size > 200_000) permanent.clear();
  permanent.add(id);
}

// --- the size cap ------------------------------------------------------------

// What the cache held at the last sweep (usage.json, written by whichever
// worker swept), plus what this worker has kept since. Nothing new is kept
// past the cap or when the disk is nearly full; audio a cookie lookup has
// already downloaded is kept anyway, as it is the only copy that plays, and
// starts a sweep.
let usage = { bytes: 0, at: 0 };
let usageRead = 0;
let added = 0;
const free = { bytes: Infinity, at: 0 };

async function readUsage() {
  if (Date.now() - usageRead < 60_000) return;
  usageRead = Date.now();
  try {
    const read = JSON.parse(
      await fsp.readFile(path.join(CACHE_DIR, "usage.json"), "utf8"),
    );
    if (read.at > usage.at) {
      usage = read;
      added = 0;
    }
  } catch {}
}

async function freeBytes() {
  if (Date.now() - free.at > 30_000) {
    free.at = Date.now();
    try {
      const stat = await fsp.statfs(CACHE_DIR);
      free.bytes = stat.bavail * stat.bsize;
    } catch {
      free.bytes = Infinity;
    }
  }
  return free.bytes;
}

// Whether `bytes` more may be kept.
async function room(bytes) {
  await readUsage();
  if ((await freeBytes()) - bytes < MIN_FREE) return false;
  if (usage.bytes + added + bytes > MAX_BYTES) {
    sweepSoon();
    return false;
  }
  return true;
}

function wrote(bytes) {
  added += bytes;
  free.bytes -= bytes;
  if (added > SWEEP_AFTER_BYTES || usage.bytes + added > MAX_BYTES) {
    sweepSoon();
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
    const { savedAt, value, played } = JSON.parse(raw);
    touch(p);
    return {
      value,
      played: Boolean(played),
      age: Date.now() - (savedAt || stat.mtimeMs),
    };
  } catch {
    return null;
  }
}

// `played`: saved because the player asked for it, so it expires after 2
// weeks unplayed rather than the 2 months preloaded data gets.
export async function writeJson(key, value, { played = true } = {}) {
  try {
    await ensureDirs();
    const data = JSON.stringify({ key, savedAt: Date.now(), value, played });
    if (!(await room(data.length))) return false;
    await writeAtomic(file("meta", `${hash(key)}.json`), data);
    wrote(data.length);
    return true;
  } catch {
    return false;
  }
}

async function writeAtomic(p, data) {
  const temp = `${p}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  await fsp.writeFile(temp, data);
  await fsp.rename(temp, p);
}

// --- files (audio, artwork) --------------------------------------------------

function generationName(name) {
  const gen = `${Date.now().toString(36)}-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
  return `${name}.${gen}.blob`;
}

function isGenerationFor(name, blob) {
  return (
    typeof blob === "string" &&
    !blob.includes("/") &&
    !blob.includes("\\") &&
    blob.startsWith(`${name}.`) &&
    blob.endsWith(".blob")
  );
}

function manifestBlobName(logicalName, info) {
  if (!info || typeof info !== "object") return null;
  if (info.blob !== undefined) {
    return isGenerationFor(logicalName, info.blob) ? info.blob : null;
  }
  return logicalName;
}

// A kept file: its generation path, manifest path, size and saved details.
export async function findFile(dir, name) {
  const p = file(dir, name);
  const manifestPath = `${p}.json`;
  const info = await fsp
    .readFile(manifestPath, "utf8")
    .then(JSON.parse)
    .catch(() => null);
  const blobName = manifestBlobName(name, info);
  if (!blobName) return null;
  const blobPath = file(dir, blobName);
  const stat = await exists(blobPath);
  if (!stat) return null;
  return { ...info, path: blobPath, manifestPath, size: stat.size };
}

export async function writeFile(dir, name, data, info) {
  let blobPath;
  try {
    await ensureDirs();
    if (!(await room(data.length))) return false;
    const p = file(dir, name);
    const blob = generationName(name);
    blobPath = file(dir, blob);
    await writeAtomic(blobPath, data);
    await writeAtomic(
      `${p}.json`,
      JSON.stringify({ ...info, size: data.length, blob }),
    );
    wrote(data.length);
    return true;
  } catch {
    if (blobPath) await fsp.rm(blobPath, { force: true }).catch(() => {});
    return false;
  }
}

// A private working directory inside the cache, on the same filesystem as the
// kept files. The caller removes it; the sweep removes any left behind.
export async function tempDir() {
  await ensureDirs();
  return fsp.mkdtemp(path.join(CACHE_DIR, "tmp", "w-"));
}

// Remuxes a raw DASH fragmented MP4 into a standard faststart MP4 before
// publishing. Falls back to the original file if ffmpeg is unavailable or fails.
async function maybeRemuxMp4(dir, name, inputPath, info) {
  if (dir !== "audio" || info?.type !== "audio/mp4") {
    return { path: inputPath, remuxed: false };
  }
  if (!(await isFragmentedMp4(inputPath))) {
    return { path: inputPath, remuxed: true };
  }
  const temp = `${file(dir, name)}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.remux.tmp`;
  const result = await remuxMp4(inputPath, temp, MAX_AUDIO_BYTES);
  if (!result.ok) {
    return { path: inputPath, remuxed: false };
  }
  return { path: temp, size: result.size, remuxed: true, temp };
}

// Moves a finished file (from tempDir) into a unique generation blob and
// publishes the pair atomically through its manifest rename.
export async function adopt(dir, name, source, info) {
  await ensureDirs();
  const p = file(dir, name);
  const { size: rawSize } = await fsp.stat(source);
  if (!rawSize || rawSize > MAX_AUDIO_BYTES)
    throw new Error("invalid audio size");
  const prepared = await maybeRemuxMp4(dir, name, source, info);
  const size = prepared.size ?? rawSize;
  const blob = generationName(name);
  const blobPath = file(dir, blob);
  try {
    await fsp.rename(prepared.path, blobPath);
    if (prepared.temp) await fsp.rm(source, { force: true }).catch(() => {});
  } catch (error) {
    if (prepared.temp)
      await fsp.rm(prepared.temp, { force: true }).catch(() => {});
    throw error;
  }
  try {
    const manifest = { ...info, size, blob };
    if (prepared.remuxed) manifest.remuxed = true;
    await writeAtomic(`${p}.json`, JSON.stringify(manifest));
  } catch (error) {
    await fsp.rm(blobPath, { force: true }).catch(() => {});
    throw error;
  }
  wrote(size);
}

// Deduplicates concurrent in-place repairs of an already-cached DASH MP4.
const repairing = new Map();

// Repairs an already-cached audio/mp4 file if it is a raw DASH fragmented MP4,
// publishing a clean faststart MP4 in a new generation blob so in-flight
// readers of the old blob are unaffected.
export function repairAudio(name, kept) {
  if (!kept || kept.type !== "audio/mp4" || kept.remuxed) {
    return Promise.resolve(kept);
  }
  let pending = repairing.get(name);
  if (!pending) {
    pending = repairAudioNow(name, kept).finally(() => repairing.delete(name));
    repairing.set(name, pending);
  }
  return pending;
}

async function repairAudioNow(name, kept) {
  try {
    if (!(await isFragmentedMp4(kept.path))) {
      await markRemuxed(name, kept);
      return { ...kept, remuxed: true };
    }
    const p = file("audio", name);
    const temp = `${p}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.remux.tmp`;
    const result = await remuxMp4(kept.path, temp, MAX_AUDIO_BYTES);
    if (!result.ok) return kept;
    const blob = generationName(name);
    const blobPath = file("audio", blob);
    try {
      await fsp.rename(temp, blobPath);
    } catch {
      await fsp.rm(temp, { force: true }).catch(() => {});
      return kept;
    }
    const current = await fsp
      .readFile(kept.manifestPath, "utf8")
      .then(JSON.parse)
      .catch(() => null);
    if (manifestBlobName(name, current) !== path.basename(kept.path)) {
      await fsp.rm(blobPath, { force: true }).catch(() => {});
      return (await findFile("audio", name)) ?? kept;
    }
    const nextManifest = {
      ...current,
      size: result.size,
      blob,
      remuxed: true,
    };
    try {
      await writeAtomic(kept.manifestPath, JSON.stringify(nextManifest));
    } catch {
      await fsp.rm(blobPath, { force: true }).catch(() => {});
      return kept;
    }
    wrote(result.size);
    return {
      ...nextManifest,
      path: blobPath,
      manifestPath: kept.manifestPath,
      size: result.size,
    };
  } catch {
    return kept;
  }
}

async function markRemuxed(name, kept) {
  try {
    const current = await fsp
      .readFile(kept.manifestPath, "utf8")
      .then(JSON.parse)
      .catch(() => null);
    if (
      !current ||
      current.remuxed ||
      manifestBlobName(name, current) !== path.basename(kept.path)
    ) {
      return;
    }
    await writeAtomic(
      kept.manifestPath,
      JSON.stringify({ ...current, remuxed: true }),
    );
  } catch {}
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
  if (await findFile(dir, name)) return false;
  // The size is not known yet: make room for the largest song allowed.
  if (!(await room(MAX_AUDIO_BYTES))) return false;
  const part = `${p}.part`;
  let handle;
  let blobPath;
  let remuxTemp;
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
    const { size: rawSize } = await fsp.stat(part);
    if (!rawSize || (expected && rawSize !== expected)) {
      throw new Error(`short download ${rawSize}/${expected}`);
    }
    const prepared = await maybeRemuxMp4(dir, name, part, info);
    remuxTemp = prepared.temp;
    const size = prepared.size ?? rawSize;
    const blob = generationName(name);
    blobPath = file(dir, blob);
    await fsp.rename(prepared.path, blobPath);
    if (remuxTemp) {
      remuxTemp = undefined;
      await fsp.rm(part, { force: true }).catch(() => {});
    }
    const manifest = { ...info, size, blob };
    if (prepared.remuxed) manifest.remuxed = true;
    await writeAtomic(`${p}.json`, JSON.stringify(manifest));
    wrote(size);
    return true;
  } catch (error) {
    await handle?.close().catch(() => {});
    await fsp.rm(part, { force: true });
    if (remuxTemp) await fsp.rm(remuxTemp, { force: true }).catch(() => {});
    if (blobPath) await fsp.rm(blobPath, { force: true }).catch(() => {});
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
      res.header("Cache-Control", "private, no-store");
      return res.status(416).header("Content-Range", `bytes */${total}`).send();
    }
    res.status(206).header("Content-Range", `bytes ${start}-${end}/${total}`);
  } else {
    res.status(200);
  }
  touch(kept.path);
  if (kept.manifestPath) touch(kept.manifestPath);
  if (cacheControl.startsWith("public")) {
    for (const name of [
      "CDN-Cache-Control",
      "Surrogate-Control",
      "Pragma",
      "Expires",
    ]) {
      res.removeHeader(name);
    }
  }
  res.header("Content-Type", kept.type);
  res.header("Content-Length", String(end - start + 1));
  res.header("Accept-Ranges", "bytes");
  res.header("Cache-Control", cacheControl);
  if (req.method === "HEAD") return res.send();
  return res.send(fs.createReadStream(kept.path, { start, end }));
}

// --- upkeep --------------------------------------------------------------------

// Once an hour (or sooner, after a lot was kept) one worker drops items not
// played for long enough, old play logs, dead .part files and working
// directories, superseded generation blobs, and, when the cache is over its
// cap, the least recently played until it is back under 90% of it. Everything in the cache
// counts towards the cap; only kept files are removed for it. The total is
// saved for every worker to read.
let lastSoon = 0;
let upkeepLog = console;

function sweepSoon() {
  if (Date.now() - lastSoon < 2 * 60 * 1000) return;
  lastSoon = Date.now();
  sweep(upkeepLog).catch((e) =>
    upkeepLog.warn?.(`music cache sweep failed: ${e.message}`),
  );
}

async function dirSize(p) {
  let size = 0;
  for (const name of await fsp.readdir(p).catch(() => [])) {
    const stat = await exists(path.join(p, name));
    if (stat?.isFile()) size += stat.size;
  }
  return size;
}

// One sweep at a time across workers: an exclusive lock file.
export async function sweep(log = console) {
  await ensureDirs();
  const lock = path.join(CACHE_DIR, "sweep.lock");
  let handle;
  try {
    handle = await fsp.open(lock, "wx");
  } catch {
    const stat = await exists(lock);
    if (!stat || Date.now() - stat.mtimeMs < SWEEP_LOCK_STALE) return;
    await fsp.rm(lock, { force: true });
    try {
      handle = await fsp.open(lock, "wx");
    } catch {
      return;
    }
  }
  try {
    await sweepLocked(log);
  } finally {
    await handle.close().catch(() => {});
    await fsp.rm(lock, { force: true });
  }
}

async function sweepLocked(log) {
  const now = Date.now();
  const entries = [];
  // Bytes that count towards the cap but are never evicted for it.
  let other = 0;
  // The hit logs of the old 3-plays rule.
  await fsp.rm(path.join(CACHE_DIR, "hits"), { recursive: true, force: true });
  const marked = new Set(
    await fsp.readdir(path.join(CACHE_DIR, "permanent")).catch(() => []),
  );
  for (const dir of DIRS) {
    const base = path.join(CACHE_DIR, dir);
    const names = await fsp.readdir(base);
    if (dir === "audio" || dir === "art") {
      const manifests = [];
      const dataFiles = [];
      for (const name of names) {
        const p = path.join(base, name);
        const stat = await exists(p);
        if (!stat) continue;
        if (name.endsWith(".part") || name.endsWith(".tmp")) {
          if (now - stat.mtimeMs > STALE_PART) await fsp.rm(p, { force: true });
          else other += stat.size;
          continue;
        }
        if (name.endsWith(".json")) {
          other += stat.size;
          manifests.push({ name, p, stat });
        } else {
          dataFiles.push({ name, p, stat });
        }
      }
      const referenced = new Set();
      for (const m of manifests) {
        const logicalName = m.name.slice(0, -5);
        const info = await fsp
          .readFile(m.p, "utf8")
          .then(JSON.parse)
          .catch(() => null);
        const blobName = manifestBlobName(logicalName, info);
        if (!blobName) {
          if (now - m.stat.mtimeMs > STALE_PART) {
            await fsp.rm(m.p, { force: true });
          }
          continue;
        }
        const blobPath = path.join(base, blobName);
        const blobStat = await exists(blobPath);
        if (!blobStat) {
          if (now - m.stat.mtimeMs > STALE_PART) {
            await fsp.rm(m.p, { force: true });
          }
          continue;
        }
        referenced.add(blobName);
        // audio/<video id>.<quality>; art/<sha1 of the cover URL>.
        const id =
          dir === "audio"
            ? playId("audio", logicalName.replace(/\.[^.]+$/, ""))
            : playId("art", logicalName);
        entries.push({
          p: blobPath,
          logicalName,
          blobName,
          manifestPath: m.p,
          size: blobStat.size,
          used: Math.max(blobStat.mtimeMs, m.stat.mtimeMs),
          dir,
          permanent: marked.has(id),
          played: Boolean(info.played),
        });
      }
      for (const f of dataFiles) {
        if (referenced.has(f.name)) continue;
        if (now - f.stat.mtimeMs > STALE_PART) {
          await fsp.rm(f.p, { force: true });
        } else {
          other += f.stat.size;
        }
      }
      continue;
    }

    for (const name of names) {
      const p = path.join(base, name);
      const stat = await exists(p);
      if (!stat) continue;
      if (dir === "tmp") {
        // Working directories left by a lookup that died.
        if (now - stat.mtimeMs > STALE_PART) {
          await fsp.rm(p, { recursive: true, force: true });
        } else {
          other += stat.isDirectory() ? await dirSize(p) : stat.size;
        }
        continue;
      }
      if (dir === "plays") {
        // Its item has expired too by now, unless it is still being played.
        if (now - stat.mtimeMs > PRELOADED_TTL) {
          await fsp.rm(p, { force: true });
        } else {
          other += stat.size;
        }
        continue;
      }
      if (dir === "permanent") {
        other += stat.size;
        continue;
      }
      if (name.endsWith(".part") || name.endsWith(".tmp")) {
        if (now - stat.mtimeMs > STALE_PART) await fsp.rm(p, { force: true });
        else other += stat.size;
        continue;
      }
      // meta/<sha1 of the key>.json; whether it was played is read only if
      // it is old enough to matter.
      entries.push({
        p,
        size: stat.size,
        used: stat.mtimeMs,
        dir,
        permanent: marked.has(hash(`meta:${name.slice(0, -5)}`)),
      });
    }
  }
  let total = other + entries.reduce((sum, e) => sum + e.size, 0);

  // Items not played for long enough.
  let expired = 0;
  const kept = [];
  for (const e of entries) {
    const idle = now - e.used;
    if (e.permanent || idle <= PLAYED_TTL) {
      kept.push(e);
      continue;
    }
    if (e.dir === "meta") {
      e.played = await fsp
        .readFile(e.p, "utf8")
        .then((raw) => Boolean(JSON.parse(raw).played))
        .catch(() => false);
    }
    if (idle <= (e.played ? PLAYED_TTL : PRELOADED_TTL)) {
      kept.push(e);
      continue;
    }
    if (await remove(e)) {
      total -= e.size;
      expired++;
    }
  }
  if (expired) log.info?.(`music cache: removed ${expired} unplayed items`);

  if (total > MAX_BYTES) total = await evict(kept, total, log);
  const record = { bytes: total, at: Date.now() };
  await writeAtomic(path.join(CACHE_DIR, "usage.json"), JSON.stringify(record));
  usage = record;
  usageRead = record.at;
  added = 0;
}

// Deletes a kept item, unless a newer copy has replaced it since the sweep
// read it.
async function remove(e) {
  if (e.dir === "meta") {
    await fsp.rm(e.p, { force: true });
    return true;
  }
  const current = await fsp
    .readFile(e.manifestPath, "utf8")
    .then(JSON.parse)
    .catch(() => null);
  if (manifestBlobName(e.logicalName, current) !== e.blobName) return false;
  await fsp.rm(e.manifestPath, { force: true });
  await fsp.rm(e.p, { force: true });
  return true;
}

// Over the cap: removes the least recently played until the cache is under
// 90% of it, permanent items only once nothing else is left, and answers the
// new total.
async function evict(entries, total, log) {
  entries.sort((a, b) => a.permanent - b.permanent || a.used - b.used);
  let removed = 0;
  for (const e of entries) {
    if (total <= MAX_BYTES * 0.9) break;
    if (!(await remove(e))) continue;
    total -= e.size;
    removed++;
  }
  log.info?.(`music cache: over the cap, removed ${removed} least played`);
  return total;
}

export function startUpkeep(log = console) {
  upkeepLog = log;
  const instance = process.env.NODE_APP_INSTANCE;
  if (instance && instance !== "0") return;
  const run = () =>
    sweep(log).catch((e) =>
      log.warn?.(`music cache sweep failed: ${e.message}`),
    );
  setTimeout(run, 2 * 60 * 1000).unref();
  setInterval(run, SWEEP_EVERY).unref();
}
