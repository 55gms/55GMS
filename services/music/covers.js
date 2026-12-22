// Covers by id: /api/music/cover/<album|track|artist>/<id>/<300|544|1000>.jpg.
// Public (no account, no query string), so Bunny keeps one copy for everyone.
// The first request finds the image (the source seen while normalising, then
// the catalogue, then YouTube Music), downloads it once, writes all three
// sizes to the disk cache with sharp, and every later one is served from disk.
import sharp from "sharp";
import * as store from "./store.js";
import { TtlCache } from "./cache.js";
import { albumArtUrl, matchTrack } from "./catalog.js";
import * as ytmusic from "./ytmusic.js";
import { clientKey } from "../../utils/rateLimit.js";
import { crossSite } from "./access.js";

export const SIZES = [300, 544, 1000];
// Song rows draw covers at 40px: a thumbnail a fifth the bytes of 300.jpg.
// Made with the other sizes, or from a kept 300.jpg for covers built before.
export const THUMB = 96;
const ALL_SIZES = [THUMB, ...SIZES];
const KINDS = {
  album: /^MPREb_[\w-]{6,40}$/,
  track: /^[A-Za-z0-9_-]{11}$/,
  artist: /^UC[\w-]{22}$/,
  playlist: /^(PL|RD|OLAK|UU)[\w-]{8,64}$/,
  custom: /^[0-9a-f]{32}$/, // uploaded for a playlist (customCovers.js)
};
const IMAGE_HOST =
  /(^|\.)(googleusercontent\.com|ytimg\.com|ggpht\.com|dzcdn\.net|coverartarchive\.org|archive\.org)$/;
const MAX_BYTES = 8_000_000;
const YEAR = 365 * 24 * 60 * 60;
const DAY = 24 * 60 * 60 * 1000;
const IMMUTABLE = `public, max-age=${YEAR}, immutable`;
const MISSING = "public, max-age=3600";

export function validCover(kind, id) {
  return Boolean(KINDS[kind]?.test(String(id ?? "")));
}

export function coverPaths(kind, id) {
  const base = `/api/music/cover/${kind}/${id}`;
  return {
    cover: `${base}/300.jpg`,
    art: `${base}/544.jpg`,
    big: `${base}/1000.jpg`,
  };
}

// --- sources -------------------------------------------------------------------

const sources = new TtlCache(20_000);

// Notes where a cover's image is, as normalising sees it, so the first cover
// request needs no lookup. Written to disk once per id per worker; `prefer`
// (a catalogue cover) replaces a YouTube one.
export function rememberSource(kind, id, url, { prefer = false } = {}) {
  if (!url || !validCover(kind, id)) return;
  const key = `${kind}:${id}`;
  const known = sources.get(key);
  if (known && (known === url || !prefer)) return;
  sources.set(key, url, DAY);
  store.writeJson(`cover-src:${key}`, { url }, { played: false });
}

async function rememberedSource(kind, id) {
  const key = `${kind}:${id}`;
  const known = sources.get(key);
  if (known) return known;
  const disk = await store.readJson(`cover-src:${key}`);
  return disk?.value?.url || null;
}

async function catalogueSource(kind, id) {
  if (kind === "album") {
    const { album } = await ytmusic.album(id);
    return albumArtUrl({ artist: album.artist, album: album.title });
  }
  if (kind === "track") {
    const t = await ytmusic.track(id);
    const match = await matchTrack({
      title: t.title,
      artist: t.artists.map((a) => a.name),
      duration: t.duration,
    });
    return match?.coverUrl || null;
  }
  return null;
}

// --- building ------------------------------------------------------------------

async function download(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" || !IMAGE_HOST.test(parsed.hostname)) {
    return null;
  }
  const response = await fetch(parsed, {
    headers: { "User-Agent": "55GMS-music/1.0 (+https://55gms.com)" },
    signal: AbortSignal.timeout(15_000),
  });
  const final = new URL(response.url || parsed);
  const type = response.headers.get("content-type") ?? "";
  if (
    !response.ok ||
    !IMAGE_HOST.test(final.hostname) ||
    !/^image\//.test(type) ||
    Number(response.headers.get("content-length")) > MAX_BYTES
  ) {
    await response.body?.cancel();
    return null;
  }
  const body = Buffer.from(await response.arrayBuffer());
  return body.length && body.length <= MAX_BYTES ? body : null;
}

// Where uploaded covers' bytes come from: set by customCovers.js when the
// library is on. id → Buffer, or null.
let customSource = null;
export function setCustomCoverSource(read) {
  customSource = read;
}

// Every size of one cover, written to disk. `null` when nothing has one.
async function build(kind, id, log) {
  if (kind === "custom") {
    const image = await customSource?.(id);
    return image ? { sizes: await writeSizes(kind, id, image) } : {};
  }
  const candidates = [];
  const remembered = await rememberedSource(kind, id);
  if (remembered) candidates.push(() => remembered);
  candidates.push(() => catalogueSource(kind, id));
  candidates.push(() => ytmusic.coverSource(kind, id));
  log.info({ kind, id }, "cover lookup");
  if (process.env.MUSIC_LOG_COVERS) console.log("cover lookup", kind, id);
  let image = null;
  let failed = false;
  for (const next of candidates) {
    try {
      const url = await next();
      if (!url) continue;
      image = await download(url);
      if (image) break;
    } catch (error) {
      if (transient(error)) failed = true;
    }
  }
  if (!image) return { failed };
  return { sizes: await writeSizes(kind, id, image) };
}

async function writeSizes(kind, id, image) {
  const sizes = {};
  for (const size of ALL_SIZES) {
    sizes[size] = await sharp(image)
      .resize(size, size, { fit: "cover" })
      .jpeg({ quality: 82, mozjpeg: true })
      .toBuffer();
    await store.writeFile("art", fileName(kind, id, size), sizes[size], {
      type: "image/jpeg",
      played: true,
    });
  }
  return sizes;
}

// A lookup that may work if tried again, unlike YouTube saying the id does
// not exist (400, 403, 404, or no contents).
function transient(error) {
  const message = String(error?.message ?? "");
  return (
    error?.name === "TimeoutError" ||
    error?.name === "AbortError" ||
    /fetch failed|ECONN|ETIMEDOUT|ENETUNREACH|EAI_AGAIN|status code (429|5\d\d)|catalogue 5\d\d/.test(
      message,
    )
  );
}

const fileName = (kind, id, size) => `cover-${kind}-${id}-${size}.jpg`;

// --- serving -------------------------------------------------------------------

const building = new Map();
const missing = new TtlCache(20_000);
// Lookups (covers on no disk) per minute, per worker. Through a Bunny pull
// zone every visitor on an edge shares one address, so the per-address cap
// leaves room for a few cold pages at once (one Explore page is up to ~225
// covers), and an overall cap bounds what all addresses together can ask
// upstream for.
const lookups = new TtlCache(20_000);
const LOOKUPS_PER_MINUTE = 300;
const ALL_LOOKUPS_PER_MINUTE = 1200;
const all = { count: 0, resetAt: 0 };

function overLimit(req) {
  const now = Date.now();
  if (all.resetAt <= now)
    Object.assign(all, { count: 0, resetAt: now + 60_000 });
  if (all.count >= ALL_LOOKUPS_PER_MINUTE) return true;
  const key = clientKey(req);
  const entry = lookups.get(key) ?? { count: 0 };
  entry.count++;
  if (entry.count === 1) lookups.set(key, entry, 60_000);
  if (entry.count > LOOKUPS_PER_MINUTE) return true;
  all.count++;
  return false;
}

export async function sendCover(req, res, kind, id, size) {
  res.header("X-Content-Type-Options", "nosniff");
  if (crossSite(req)) {
    res.header("Cache-Control", "private, no-store");
    return res.status(403).send({ error: "not allowed" });
  }
  if (!validCover(kind, id) || !ALL_SIZES.includes(size)) {
    return notFound(res);
  }
  const kept = await store.findFile("art", fileName(kind, id, size));
  if (kept) return store.sendFile(req, res, kept, IMMUTABLE);
  if (size === THUMB) {
    const thumb = await thumbFromKept(kind, id);
    if (thumb) return sendImage(res, thumb);
  }

  const key = `${kind}:${id}`;
  if (missing.get(key)) return notFound(res);
  const none = await store.readJson(`cover-none:${key}`);
  if (none && none.age < DAY) {
    missing.set(key, true, DAY - none.age);
    return notFound(res);
  }

  let job = building.get(key);
  if (!job) {
    if (overLimit(req)) {
      res.header("Cache-Control", "private, no-store");
      res.header("Retry-After", "60");
      return res.status(429).send({ error: "rate_limited" });
    }
    job = build(kind, id, req.log).finally(() => building.delete(key));
    building.set(key, job);
  }
  let result;
  try {
    result = await job;
  } catch {
    result = { failed: true };
  }
  if (!result.sizes) {
    if (result.failed) {
      // A lookup that failed (not one that found nothing) is retried soon; a
      // failed read of an uploaded cover, at the next request.
      if (kind !== "custom") missing.set(key, true, 5 * 60 * 1000);
      res.header("Cache-Control", "private, no-store");
      return res.status(502).send({ error: "cover unavailable" });
    }
    // An upload can appear at any moment, and asking again is one cheap read.
    if (kind === "custom") {
      res.header("Cache-Control", "private, no-store");
      return res.status(404).send({ error: "no cover" });
    }
    noteNone(key);
    return notFound(res);
  }
  return sendImage(res, result.sizes[size]);
}

function noteNone(key) {
  missing.set(key, true, DAY);
  store.writeJson(`cover-none:${key}`, { at: Date.now() }, { played: false });
}

function sendImage(res, body) {
  for (const name of [
    "CDN-Cache-Control",
    "Surrogate-Control",
    "Pragma",
    "Expires",
  ]) {
    res.removeHeader(name);
  }
  res.header("Cache-Control", IMMUTABLE);
  res.header("Content-Type", "image/jpeg");
  return res.send(body);
}

// The thumbnail of a cover kept from before thumbnails existed: resized from
// its 300.jpg (no lookup) and kept. Null when there is no 300.jpg.
function thumbFromKept(kind, id) {
  const key = `thumb:${kind}:${id}`;
  let job = building.get(key);
  if (!job) {
    job = (async () => {
      const kept = await store.findFile("art", fileName(kind, id, 300));
      if (!kept) return null;
      const body = await sharp(kept.path)
        .resize(THUMB, THUMB, { fit: "cover" })
        .jpeg({ quality: 82, mozjpeg: true })
        .toBuffer();
      await store.writeFile("art", fileName(kind, id, THUMB), body, {
        type: "image/jpeg",
        played: true,
      });
      return body;
    })()
      .catch(() => null)
      .finally(() => building.delete(key));
    building.set(key, job);
  }
  return job;
}

// --- warming -------------------------------------------------------------------

// Songs added to a playlist or liked have their covers built in the
// background, so opening the list later finds them on disk instead of
// waiting on a lookup per row. Per worker, a few at a time, inside the same
// overall lookup budget as visitors (which go first: warming waits for the
// next minute once the budget is half spent). Lost on restart, which is fine:
// a cover nobody warmed is still built when a row asks for it.
const WARM_QUEUE_MAX = 10_000;
const WARM_WORKERS = 2;
const warmQueue = new Set();
let warmRunning = 0;
const quietLog = { info() {}, warn() {}, error() {} };
const COVER_PATH = /^\/api\/music\/cover\/(\w+)\/([\w-]+)\/\d+\.jpg$/;

export function warmCovers(tracks) {
  for (const t of tracks ?? []) {
    const m = COVER_PATH.exec(String(t?.cover ?? ""));
    // Uploaded covers need no lookup, and a miss must not be remembered.
    if (!m || m[1] === "custom" || !validCover(m[1], m[2])) continue;
    if (warmQueue.size >= WARM_QUEUE_MAX) break;
    warmQueue.add(`${m[1]}:${m[2]}`);
  }
  while (warmRunning < WARM_WORKERS && warmQueue.size) {
    warmRunning++;
    warmNext().finally(() => warmRunning--);
  }
}

async function warmNext() {
  for (const key of warmQueue) {
    warmQueue.delete(key);
    const [kind, id] = key.split(":");
    try {
      if (missing.get(key)) continue;
      if (await store.findFile("art", fileName(kind, id, 300))) {
        await thumbFromKept(kind, id);
        continue;
      }
      const none = await store.readJson(`cover-none:${key}`);
      if (none && none.age < DAY) continue;
      let job = building.get(key);
      if (!job) {
        const now = Date.now();
        if (all.resetAt > now && all.count >= ALL_LOOKUPS_PER_MINUTE / 2) {
          await new Promise((r) => setTimeout(r, all.resetAt - now));
        }
        if (all.resetAt <= Date.now())
          Object.assign(all, { count: 0, resetAt: Date.now() + 60_000 });
        all.count++;
        job = build(kind, id, quietLog).finally(() => building.delete(key));
        building.set(key, job);
      }
      const result = await job;
      if (!result.sizes) {
        if (result.failed) missing.set(key, true, 5 * 60 * 1000);
        else noteNone(key);
      }
    } catch {}
  }
}

function notFound(res) {
  for (const name of [
    "CDN-Cache-Control",
    "Surrogate-Control",
    "Pragma",
    "Expires",
  ]) {
    res.removeHeader(name);
  }
  res.header("Cache-Control", MISSING);
  return res.status(404).send({ error: "no cover" });
}
