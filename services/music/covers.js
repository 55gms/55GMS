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
const KINDS = {
  album: /^MPREb_[\w-]{6,40}$/,
  track: /^[A-Za-z0-9_-]{11}$/,
  artist: /^UC[\w-]{22}$/,
  playlist: /^(PL|RD|OLAK|UU)[\w-]{8,64}$/,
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

// Every size of one cover, written to disk. `null` when nothing has one.
async function build(kind, id, log) {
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
  const sizes = {};
  for (const size of SIZES) {
    sizes[size] = await sharp(image)
      .resize(size, size, { fit: "cover" })
      .jpeg({ quality: 82, mozjpeg: true })
      .toBuffer();
    await store.writeFile("art", fileName(kind, id, size), sizes[size], {
      type: "image/jpeg",
      played: true,
    });
  }
  return { sizes };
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
  if (!validCover(kind, id) || !SIZES.includes(size)) {
    return notFound(res);
  }
  const kept = await store.findFile("art", fileName(kind, id, size));
  if (kept) return store.sendFile(req, res, kept, IMMUTABLE);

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
      // A lookup that failed (not one that found nothing) is retried soon.
      missing.set(key, true, 5 * 60 * 1000);
      res.header("Cache-Control", "private, no-store");
      return res.status(502).send({ error: "cover unavailable" });
    }
    missing.set(key, true, DAY);
    store.writeJson(`cover-none:${key}`, { at: Date.now() }, { played: false });
    return notFound(res);
  }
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
  return res.send(result.sizes[size]);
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
