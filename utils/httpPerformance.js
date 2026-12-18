import { readFileSync, statSync } from "fs";
import path from "path";
import compression from "compression";

const ONE_DAY = 24 * 60 * 60;
const ONE_WEEK = 7 * ONE_DAY;

// Files whose contents change without a URL change must always revalidate.
const REVALIDATE_EXTENSIONS = new Set([".html", ".json", ".txt", ".xml"]);
const REVALIDATE_FILES = new Set(["sw.js"]);

export const LONG_CACHE_CONTROL = `public, max-age=${ONE_DAY}, stale-while-revalidate=${ONE_WEEK}`;
export const REVALIDATE_CACHE_CONTROL = "no-cache";

export function getStaticCacheControl(filePath) {
  const base = path.basename(filePath).toLowerCase();
  if (REVALIDATE_FILES.has(base)) return REVALIDATE_CACHE_CONTROL;
  if (REVALIDATE_EXTENSIONS.has(path.extname(base))) {
    return REVALIDATE_CACHE_CONTROL;
  }
  return LONG_CACHE_CONTROL;
}

export function setStaticCacheHeaders(res, filePath) {
  res.header("Cache-Control", getStaticCacheControl(filePath));
}

export const staticOptions = { setHeaders: setStaticCacheHeaders };

const ONE_YEAR = 365 * ONE_DAY;
export const IMMUTABLE_CACHE_CONTROL = `public, max-age=${ONE_YEAR}, immutable`;
const VERSIONED_ASSET =
  /^\/(?:assets|misc\/media)\/v\/([\w.-]+)\/[^?]+\.(?:js|css)$/;

// The asset token of the build on disk now. Read from the manifest beside the
// served tree and re-read when that file changes, so a worker that booted
// before a deploy swapped dist/current never vouches for the new files under
// the old build's token.
function currentAssetVersion(manifestPath, cache) {
  let stat;
  try {
    stat = statSync(manifestPath);
  } catch {
    return null;
  }
  if (cache.ino !== stat.ino || cache.mtimeMs !== stat.mtimeMs) {
    cache.ino = stat.ino;
    cache.mtimeMs = stat.mtimeMs;
    try {
      cache.version = JSON.parse(
        readFileSync(manifestPath, "utf8"),
      ).assetVersion;
    } catch {
      cache.version = null;
    }
  }
  return cache.version || null;
}

// A built tree rewrites every /assets/*.js|css reference to
// /assets/v/<assetVersion>/*.js|css, and the movie pages' files the same way
// under /misc/media/v/ (scripts/build/asset-version.js), and each
// build has its own path token, so a request carrying the current build's token
// can be cached for good even on query-stripping CDNs (*.b-cdn.net). A stale
// path token must revalidate so new bytes are never pinned under an old token.
// Un-versioned /assets/ requests (game pages under misc/, or unbuilt static/)
// keep the normal caching.
export function createStaticOptions(manifestPath) {
  const cache = {};
  return {
    setHeaders(res, filePath) {
      const req = res.request;
      const pathname = req?.url?.split("?", 1)[0] || "";
      const match = VERSIONED_ASSET.exec(pathname);
      if (match) {
        res.header(
          "Cache-Control",
          match[1] === currentAssetVersion(manifestPath, cache)
            ? IMMUTABLE_CACHE_CONTROL
            : REVALIDATE_CACHE_CONTROL,
        );
        return;
      }
      setStaticCacheHeaders(res, filePath);
    },
  };
}

// For answers that depend on who is asking (accounts, saves, chat, billing).
// Browsers read Cache-Control; CDNs read CDN-Cache-Control or
// Surrogate-Control first where they support them; old proxies read Pragma
// and Expires. A Bunny pull zone with a cache-time override ignores all of
// these, which is why api-fetch in script.js also gives each GET its own URL.
export const NO_STORE_HEADERS = {
  "Cache-Control": "private, no-store, no-cache, max-age=0, must-revalidate",
  "CDN-Cache-Control": "no-store",
  "Surrogate-Control": "no-store",
  Pragma: "no-cache",
  Expires: "0",
};

// The music routes that relay bytes (audio streams, cover art, and the
// pass-through proxy, including range responses) must not be re-encoded. The
// player's JSON routes are compressed like the rest of /api.
const MUSIC_JSON =
  /^\/api\/music\/(?:key|search|chart|tracks|albums|artists|recommendations|lyrics|source|alternate)(?:[/?]|$)/i;

export function shouldCompress(req, res) {
  let pathname = req.url ?? req.path;
  // Fastify decodes path characters before matching the music route.
  if (pathname.includes("%")) {
    try {
      pathname = decodeURI(pathname.split("?", 1)[0]);
    } catch {
      return false;
    }
  }
  if (/^\/api\/music(?:[/?]|$)/i.test(pathname) && !MUSIC_JSON.test(pathname))
    return false;
  return compression.filter(req, res);
}

export function createCompression() {
  return compression({ filter: shouldCompress });
}
