import axios from "axios";
import http from "http";
import https from "https";
import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import * as ytmusic from "../services/music/ytmusic.js";
import {
  resolveSource,
  keptAudio,
  startSelfUpdate,
} from "../services/music/streams.js";
import * as store from "../services/music/store.js";
import * as access from "../services/music/access.js";
import { sendCover } from "../services/music/covers.js";
import { isEmptySearch } from "../services/music/cache.js";
import { searchAll, normaliseQuery } from "../services/music/search.js";
import { lyricsFor } from "../services/music/lyrics.js";

const allowedHosts = [
  "wolf.qqdl.site",
  "maus.qqdl.site",
  "vogel.qqdl.site",
  "katze.qqdl.site",
  "hund.qqdl.site",
  "uploads.frogiesarcade.win",
  "triton.squid.wtf",
  "api.themoviedb.org",
  "image.tmdb.org",
];

function isAllowedHost(hostname) {
  if (allowedHosts.includes(hostname)) {
    return true;
  }

  if (hostname === "tidal.com" || hostname.endsWith(".tidal.com")) {
    return true;
  }

  return false;
}

// Connection pool for reusing HTTP connections
const axiosInstance = axios.create({
  timeout: 60000, // Increased timeout for large files
  maxRedirects: 3, // Reduced redirects
  // Enable HTTP keep-alive for connection reuse
  httpAgent: new http.Agent({
    keepAlive: true,
    maxSockets: 50,
    maxFreeSockets: 10,
    timeout: 60000,
    freeSocketTimeout: 30000,
  }),
  httpsAgent: new https.Agent({
    keepAlive: true,
    maxSockets: 50,
    maxFreeSockets: 10,
    timeout: 60000,
    freeSocketTimeout: 30000,
  }),
});

function getRequestHeaders(req) {
  const headers = {
    Accept: "video/mp4,video/*,*/*;q=0.8",
    "Accept-Language": "en-US,en;q=0.9",
    "Cache-Control": "no-cache",
    Pragma: "no-cache",
    "Sec-Ch-Ua":
      '"Google Chrome";v="123", "Chromium";v="123", "Not?A_Brand";v="24"',
    "Sec-Ch-Ua-Mobile": "?0",
    "Sec-Ch-Ua-Platform": '"macOS"',
    "Sec-Fetch-Dest": "video",
    "Sec-Fetch-Mode": "cors",
    "Sec-Fetch-Site": "cross-site",
    "User-Agent":
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/123.0.0.0 Safari/537.36",
    "Accept-Encoding": "identity",
  };

  if (req.headers.range) {
    headers["Range"] = req.headers.range;
  }
  if (req.headers["if-range"]) {
    headers["If-Range"] = req.headers["if-range"];
  }
  if (req.headers["if-none-match"]) {
    headers["If-None-Match"] = req.headers["if-none-match"];
  }

  return headers;
}

function getStreamingHeaders(responseHeaders) {
  const headers = {
    "Content-Type": responseHeaders["content-type"] || "video/mp4",
    "Accept-Ranges": "bytes",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Expose-Headers":
      "Accept-Ranges, Content-Length, Content-Range, Content-Type, ETag, Cache-Control, Last-Modified",
    "X-Content-Type-Options": "nosniff",
  };

  const headersToForward = [
    "content-length",
    "content-range",
    "etag",
    "last-modified",
    "cache-control",
  ];

  headersToForward.forEach((header) => {
    if (responseHeaders[header]) {
      headers[
        header
          .split("-")
          .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
          .join("-")
      ] = responseHeaders[header];
    }
  });

  if (!headers["Cache-Control"]) {
    headers["Cache-Control"] =
      "public, max-age=86400, stale-while-revalidate=3600";
  }

  return headers;
}

// Per-account limits (docs/music.md, "Access"), shared by the pm2 workers
// through Redis when REDIS_URL is set.
const limits = {
  data: access.accountLimit({
    name: "data",
    windowMs: 5 * 60 * 1000,
    max: 300,
  }),
  source: access.accountLimit({
    name: "source",
    windowMs: 10 * 60 * 1000,
    max: 60,
  }),
  sourceDay: access.accountLimit({
    name: "sourceDay",
    windowMs: 24 * 60 * 60 * 1000,
    max: 800,
  }),
  stream: access.accountLimit({
    name: "stream",
    windowMs: 10 * 60 * 1000,
    max: 400,
  }),
  art: access.accountLimit({
    name: "art",
    windowMs: 10 * 60 * 1000,
    max: 1500,
  }),
  key: access.accountLimit({ name: "key", windowMs: 10 * 60 * 1000, max: 30 }),
};

function tooMany(res, wait) {
  cacheFor(res, 0);
  res.header("Retry-After", String(wait));
  return res
    .status(429)
    .send({ error: "rate_limited", message: "Too many requests, slow down" });
}

function refuse(res, error) {
  cacheFor(res, 0);
  const status = error.status ?? 503;
  return res
    .status(status)
    .send({ error: error.code || "unavailable", message: error.message });
}

// A preHandler for the player's JSON routes: a signed-in account under its
// limits. Sets req.uuid.
function player(...names) {
  return async (req, res) => {
    try {
      req.uuid = await access.sessionAccount(req);
    } catch (error) {
      return refuse(res, error);
    }
    for (const name of names) {
      const wait = await limits[name](req.uuid);
      if (wait) {
        if (name !== "data")
          req.log.warn({ uuid: req.uuid, limit: name }, "music limit hit");
        return tooMany(res, wait);
      }
    }
  };
}

export default async function musicRoutes(router) {
  startSelfUpdate(router.log);
  store.startUpkeep(router.log);

  const data = { preHandler: player("data") };
  const sources = { preHandler: player("source", "sourceDay") };

  // The player's API, on YouTube Music (docs/music.md). Every route needs a
  // signed-in 55GMS account. These named routes win over the pass-through
  // proxy below.
  router.get("/key", { preHandler: player("key") }, (req, res) => {
    cacheFor(res, 0);
    return res.send(access.issueKey(req.uuid));
  });
  // Bunny pull zones cache by path alone and ignore the query string, so
  // every input a cacheable answer depends on is in the path: /search/<type>/<q>
  // and friends. The query forms stay for old players on other hostnames.
  router.get("/search", data, (req, res) =>
    searchAnswer(res, req.query.q, req.query.type),
  );
  // The Music page's search: one answer with a top result. The query is in
  // the path, normalised, so every spelling of it shares one cached copy.
  router.get("/search/:q", data, (req, res) => {
    const raw = fromBase64Url(req.params.q);
    const q = normaliseQuery(raw);
    if (!q) {
      cacheFor(res, 0);
      return res.status(400).send({ error: "q is required" });
    }
    if (q !== raw) {
      cacheFor(res, 30 * 60);
      return res.redirect(
        `/api/music/search/${Buffer.from(q).toString("base64url")}`,
        301,
      );
    }
    return answer(res, searchSeconds, () => searchAll(q));
  });
  router.get("/search/:type/:q", data, (req, res) =>
    searchAnswer(res, fromBase64Url(req.params.q), req.params.type),
  );
  router.get("/chart", data, (req, res) =>
    answer(res, 60 * 60, () => ytmusic.chart(String(req.query.region ?? "us"))),
  );
  router.get("/chart/:region", data, (req, res) =>
    answer(res, 60 * 60, () => ytmusic.chart(String(req.params.region))),
  );
  router.get("/explore", data, (req, res) =>
    answer(res, 6 * 60 * 60, () => ytmusic.explore()),
  );
  router.get("/explore/:params", data, (req, res) =>
    answer(res, 6 * 60 * 60, () =>
      ytmusic.exploreCategory(exploreParams(req.params.params)),
    ),
  );
  router.get("/playlists/:id", data, (req, res) =>
    answer(res, 6 * 60 * 60, () => ytmusic.playlist(playlistId(req.params.id))),
  );
  router.get("/tracks/:id", data, (req, res) =>
    answer(res, 6 * 60 * 60, () => ytmusic.track(videoId(req.params.id))),
  );
  router.get("/albums/:id", data, (req, res) =>
    answer(res, 6 * 60 * 60, () => ytmusic.album(browseId(req.params.id))),
  );
  router.get("/artists/:id", data, (req, res) =>
    answer(res, 6 * 60 * 60, () => ytmusic.artist(browseId(req.params.id))),
  );
  router.get("/artists/:id/popular", data, (req, res) =>
    answer(res, 6 * 60 * 60, async () => ({
      tracks: (await ytmusic.artist(browseId(req.params.id))).popular,
    })),
  );
  router.get("/artists/:id/albums", data, (req, res) =>
    answer(res, 6 * 60 * 60, async () => ({
      albums: (await ytmusic.artist(browseId(req.params.id))).albums,
    })),
  );
  router.get("/recommendations", data, (req, res) =>
    answer(res, 60 * 60, () =>
      ytmusic.recommendations(videoId(req.query.seed)),
    ),
  );
  router.get("/recommendations/:seed", data, (req, res) =>
    answer(res, 60 * 60, () =>
      ytmusic.recommendations(videoId(req.params.seed)),
    ),
  );
  router.get("/lyrics", data, (req, res) =>
    answer(res, 24 * 60 * 60, () => lyricsFor(videoId(req.query.id))),
  );
  router.get("/lyrics/:id", data, (req, res) =>
    answer(res, 24 * 60 * 60, () => lyricsFor(videoId(req.params.id))),
  );
  // A source is a ticket for this account that runs out in minutes, so it is
  // never cached.
  router.get("/source/:id", sources, (req, res) => {
    const abort = requestAbort(res);
    return answer(res, 0, async () => {
      try {
        const id = videoId(req.params.id);
        const quality = req.query.quality === "normal" ? "normal" : "saver";
        const source = await resolveSource(id, {
          quality,
          fresh: req.query.fresh === "1",
          ahead: req.query.ahead === "1",
          signal: abort.signal,
          who: req.uuid,
        });
        return access.ticketFor(req.uuid, id, source.quality, source);
      } finally {
        abort.cleanup();
      }
    });
  });
  router.get("/alternate/:id", sources, (req, res) => {
    const abort = requestAbort(res);
    return answer(res, 0, async () => {
      try {
        const other = await ytmusic.alternate(videoId(req.params.id));
        if (!other)
          throw Object.assign(new Error("no other version found"), {
            status: 404,
          });
        const quality = req.query.quality === "normal" ? "normal" : "saver";
        const source = await resolveSource(other.id, {
          quality,
          signal: abort.signal,
          who: req.uuid,
        });
        return {
          id: other.id,
          track: other,
          source: access.ticketFor(req.uuid, other.id, source.quality, source),
        };
      } finally {
        abort.cleanup();
      }
    });
  });
  router.get("/stream/:ticket", streamAudio);
  // Covers by id: public, the same for everyone, no query string.
  router.get("/cover/:kind/:id/:file", (req, res) => {
    const size = /^(96|300|544|1000)\.jpg$/.exec(req.params.file)?.[1];
    return sendCover(req, res, req.params.kind, req.params.id, Number(size));
  });
  router.get("/artwork", (req, res) => relayArtwork(req, res, req.query.url));
  router.get("/artwork/:cover", (req, res) =>
    relayArtwork(req, res, fromBase64Url(req.params.cover)),
  );
  // Old unsigned audio URLs: gone, so a player still holding one asks /source
  // again.
  router.get("/media/:token", gone);
  router.get("/audio/:id/:quality", gone);

  router.all("/", streamMusic);
  router.all("/*", streamMusic);
}

function gone(req, res) {
  cacheFor(res, 0);
  return res.status(410).send({ error: "stream expired" });
}

// --- the player API --------------------------------------------------------

// Browsers and Bunny keep a search for 30 minutes, one that found nothing for 1.
const searchSeconds = (body) => (isEmptySearch(body) ? 60 : 30 * 60);

function searchAnswer(res, query, type) {
  return answer(res, searchSeconds, () => {
    const q = String(query ?? "")
      .trim()
      .slice(0, 200);
    if (!q) throw badRequest("q is required");
    return ytmusic.search(q, String(type ?? "songs"));
  });
}

// Search terms and cover URLs in a path segment: base64url, so no cache or
// proxy rewrites a slash or question mark in them.
function fromBase64Url(value) {
  const text = String(value ?? "");
  if (!/^[A-Za-z0-9_-]{1,2048}$/.test(text)) return "";
  return Buffer.from(text, "base64url").toString("utf8");
}

function badRequest(message) {
  return Object.assign(new Error(message), { status: 400 });
}

function videoId(value) {
  const id = String(value ?? "");
  if (!/^[A-Za-z0-9_-]{11}$/.test(id)) throw badRequest("bad track id");
  return id;
}

// YouTube Music playlist ids (PL…, RDCLAK…, OLAK…), without the VL prefix.
function playlistId(value) {
  const id = String(value ?? "").replace(/^VL/, "");
  if (!/^(PL|RD|OLAK|UU|LM)[A-Za-z0-9_-]{8,64}$/.test(id)) {
    throw badRequest("bad playlist id");
  }
  return id;
}

function exploreParams(value) {
  const params = decodeURIComponent(String(value ?? ""));
  if (!/^[A-Za-z0-9_%=-]{4,200}$/.test(params)) throw badRequest("bad params");
  return params;
}

function browseId(value) {
  const id = String(value ?? "");
  if (!/^[A-Za-z0-9_-]{2,64}$/.test(id)) throw badRequest("bad id");
  return id;
}

// Metadata and covers are the same for everyone, so Bunny may cache them:
// the account check is there to keep direct, credential-less traffic off this
// server, not to hide what a cache already holds. Errors, keys, sources and
// streams stay no-store (the onRequest hook marks all of /api no-store).
function cacheFor(res, seconds) {
  if (seconds > 0) {
    for (const name of [
      "CDN-Cache-Control",
      "Surrogate-Control",
      "Pragma",
      "Expires",
    ]) {
      res.removeHeader(name);
    }
    res.header(
      "Cache-Control",
      `public, max-age=${seconds}, stale-while-revalidate=${seconds}`,
    );
  } else {
    res.header("Cache-Control", "private, no-store");
  }
}

function requestAbort(res) {
  const controller = new AbortController();
  const onClose = () => {
    if (!res.raw.writableEnded) controller.abort();
  };
  res.raw.on("close", onClose);
  return {
    signal: controller.signal,
    cleanup: () => res.raw.off("close", onClose),
  };
}

async function answer(res, seconds, load) {
  try {
    const body = await load();
    cacheFor(res, typeof seconds === "function" ? seconds(body) : seconds);
    return res.send(body);
  } catch (error) {
    const status = error.status ?? 502;
    if (status === 499) return res.status(499).send();
    if (status === 503) {
      return res
        .status(503)
        .send({ error: "music is busy right now, try again later" });
    }
    if (status >= 500)
      res.log.warn({ err: error.message }, "music upstream failed");
    return res.status(status).send({
      error:
        status >= 500 ? "music is having trouble, try again" : error.message,
    });
  }
}

const RELAY_HEADERS = [
  "content-type",
  "content-length",
  "content-range",
  "accept-ranges",
  "last-modified",
];

// Audio, for a ticket from /source (services/music/access.js): a song kept on
// this server's disk, or relayed from googlevideo.
async function streamAudio(req, res) {
  cacheFor(res, 0);
  if (!access.enabled()) return res.status(503).send({ error: "unavailable" });
  if (access.crossSite(req)) {
    return res.status(403).send({ error: "not allowed" });
  }
  const ticket = access.openTicket(req.params.ticket);
  if (!ticket) return res.status(404).send({ error: "unknown stream" });
  // The client asks /source again and resumes where it was.
  if (ticket.expired) return res.status(410).send({ error: "stream expired" });
  try {
    if (!(await access.accountExists(ticket.a))) {
      return res.status(401).send({ error: "sign_in" });
    }
  } catch {
    return res.status(503).send({ error: "unavailable" });
  }
  const wait = await limits.stream(ticket.a);
  if (wait) {
    req.log.warn({ uuid: ticket.a, limit: "stream" }, "music limit hit");
    return tooMany(res, wait);
  }
  const controller = new AbortController();
  const release = await access.openStream(ticket.a, {
    onLost() {
      controller.abort();
      if (!res.raw.destroyed) res.raw.destroy();
    },
  });
  if (!release) {
    res.header("Retry-After", "5");
    return res.status(429).send({ error: "too many streams" });
  }
  res.raw.on("close", release);
  // The listener may have gone while the lease was taken.
  if (res.raw.destroyed || req.raw.destroyed) {
    release();
    return res.status(499).send();
  }
  // Tickets run out in minutes and are per account, so nothing may keep the
  // response for anyone else.
  const cacheControl = "private, no-store";

  if (!ticket.u) {
    const kept = await keptAudio(ticket.i, ticket.q);
    // The cache dropped it: the client asks /source again.
    if (!kept) return res.status(404).send({ error: "not kept" });
    return store.sendFile(req, res, kept, cacheControl);
  }

  // The background download has often finished by the time a song looked up
  // ahead starts. Only a byte-for-byte copy will do, as the player may hold
  // ranges of the relayed file: a remuxed one has another layout.
  if (ticket.l) {
    const kept = await keptAudio(ticket.i, ticket.q);
    if (kept && !kept.remuxed && kept.size === ticket.l) {
      return store.sendFile(req, res, kept, cacheControl);
    }
  }

  // The response closes when it finishes or the listener goes away.
  res.raw.on("close", () => controller.abort());
  const headers = {
    "User-Agent": "Mozilla/5.0",
    "Accept-Encoding": "identity",
  };
  // googlevideo throttles a request with no Range to playback speed, but not
  // an open one, so a plain GET is asked for as bytes=0- and answered as 200.
  const ranged =
    typeof req.headers.range === "string" &&
    /^bytes=\d*-\d*$/.test(req.headers.range);
  headers.Range = ranged ? req.headers.range : "bytes=0-";

  let upstream;
  try {
    upstream = await fetch(ticket.u, { headers, signal: controller.signal });
  } catch (error) {
    if (controller.signal.aborted) return res.status(499).send();
    return res.status(502).send({ error: "stream unavailable" });
  }
  if (upstream.status === 403 || upstream.status === 410) {
    upstream.body?.cancel();
    // The client asks /source again with fresh=1.
    return res.status(403).send({ error: "stream refused" });
  }
  if (!upstream.ok) {
    upstream.body?.cancel();
    return res
      .status(upstream.status === 416 ? 416 : 502)
      .send({ error: "stream unavailable" });
  }

  res.status(ranged ? upstream.status : 200);
  for (const name of RELAY_HEADERS) {
    if (!ranged && name === "content-range") continue;
    const value = upstream.headers.get(name);
    if (value) res.header(name, value);
  }
  res.header(
    "Content-Type",
    ticket.t || upstream.headers.get("content-type") || "audio/mp4",
  );
  res.header("Accept-Ranges", "bytes");
  res.header("Cache-Control", cacheControl);
  return res.send(Readable.fromWeb(upstream.body));
}

const YEAR = 365 * 24 * 60 * 60;

const ARTWORK_HOST = /(^|\.)(googleusercontent\.com|ytimg\.com|ggpht\.com)$/;

// Cover art, for a signed-in account: ?k= from /key, or the session itself.
// Every image asked for is kept on disk and served from there after that
// (services/music/store.js decides how long).
const MAX_ART_BYTES = 2_000_000;
const RASTER = /^image\/(jpeg|png|webp|gif|avif)$/i;

async function relayArtwork(req, res, coverUrl) {
  res.header("X-Content-Type-Options", "nosniff");
  cacheFor(res, 0);
  if (access.crossSite(req)) {
    return res.status(403).send({ error: "not allowed" });
  }
  let uuid = access.checkKey(req.query.k);
  // A key outlives its account by up to an hour; the session path checks.
  if (uuid) {
    let exists;
    try {
      exists = await access.accountExists(uuid);
    } catch {
      return res.status(503).send({ error: "music is unavailable" });
    }
    if (!exists) return res.status(401).send({ error: "sign in again" });
  }
  if (!uuid) {
    try {
      uuid = await access.sessionAccount(req);
    } catch (error) {
      return refuse(res, error);
    }
  }
  const wait = await limits.art(uuid);
  if (wait) {
    req.log.warn({ uuid, limit: "art" }, "music limit hit");
    return tooMany(res, wait);
  }
  // A cover URL always shows the same image.
  const cacheControl = `public, max-age=${YEAR}, immutable`;
  let url;
  try {
    url = new URL(String(coverUrl ?? ""));
  } catch {
    return res.status(400).send({ error: "bad url" });
  }
  if (url.protocol !== "https:" || !ARTWORK_HOST.test(url.hostname)) {
    return res.status(403).send({ error: "host not allowed" });
  }
  // Kept and counted by host and path, so a varied query string cannot make
  // one cover into many kept files. Covers are told apart by their path.
  const canonical = `${url.origin}${url.pathname}`;
  const name = createHash("sha1").update(canonical).digest("hex");
  store.play("art", name, uuid);
  const kept = await store.findFile("art", name);
  if (kept && kept.size <= MAX_ART_BYTES && RASTER.test(kept.type)) {
    return store.sendFile(req, res, kept, cacheControl);
  }

  let upstream;
  try {
    upstream = await fetch(url, {
      headers: { "User-Agent": "Mozilla/5.0" },
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    return res.status(502).send();
  }
  const type = upstream.headers.get("content-type")?.split(";")[0].trim();
  if (
    !upstream.ok ||
    !RASTER.test(type) ||
    Number(upstream.headers.get("content-length")) > MAX_ART_BYTES
  ) {
    upstream.body?.cancel();
    return res.status(upstream.ok ? 502 : upstream.status).send();
  }
  const chunks = [];
  let size = 0;
  try {
    for await (const chunk of upstream.body) {
      size += chunk.length;
      if (size > MAX_ART_BYTES) return res.status(502).send();
      chunks.push(chunk);
    }
  } catch {
    return res.status(502).send();
  }
  if (!size) return res.status(502).send();
  const body = Buffer.concat(chunks, size);
  store.writeFile("art", name, body, { type, url: canonical, played: true });
  cacheFor(res, YEAR);
  res.header("Cache-Control", cacheControl);
  res.header("Content-Type", type);
  return res.send(body);
}

async function streamMusic(req, res) {
  // Set CORS headers immediately
  res.header("Access-Control-Allow-Origin", "*");
  res.header("Access-Control-Allow-Methods", "GET, OPTIONS, HEAD");
  res.header(
    "Access-Control-Allow-Headers",
    "Origin, X-Requested-With, Content-Type, Accept, Referer, User-Agent, Range",
  );
  res.header(
    "Access-Control-Expose-Headers",
    "Accept-Ranges, Content-Length, Content-Range, Content-Type, ETag, Cache-Control",
  );

  // Handle preflight OPTIONS request
  if (req.method === "OPTIONS") {
    return res.status(200).send();
  }

  let targetUrl = req.params["*"];
  if (req.query.url) {
    targetUrl = req.query.url;
  } else if (targetUrl && targetUrl.startsWith("url=")) {
    targetUrl = targetUrl.substring(4);
  }

  if (typeof targetUrl !== "string" || !targetUrl) {
    return res.status(400).send("Target URL is required.");
  }

  if (!targetUrl.startsWith("http://") && !targetUrl.startsWith("https://")) {
    targetUrl = "https://" + targetUrl;
  }

  if (targetUrl.endsWith("/track")) {
    targetUrl += "/";
  }

  let url;
  try {
    url = new URL(targetUrl);
  } catch (error) {
    return res.status(400).send("Invalid URL format.");
  }

  if (!isAllowedHost(url.hostname)) {
    return res.status(403).send("Host is not allowed.");
  }

  // Handle HEAD requests for metadata
  if (req.method === "HEAD") {
    try {
      const headResponse = await axiosInstance.head(targetUrl, {
        headers: getRequestHeaders(req),
        timeout: 10000, // Shorter timeout for HEAD requests
      });

      const headers = getStreamingHeaders(headResponse.headers);
      res.status(headResponse.status).headers(headers).send();
    } catch (error) {
      res.status(error.response?.status || 500).send();
    }
    return;
  }

  try {
    const requestHeaders = getRequestHeaders(req);

    const response = await axiosInstance.get(targetUrl, {
      responseType: "stream",
      headers: requestHeaders,
      validateStatus: function (status) {
        return status < 400;
      },
      maxContentLength: Infinity,
      maxBodyLength: Infinity,
      decompress: false,
    });

    const streamingHeaders = getStreamingHeaders(response.headers);

    res.status(response.status);
    // Media is the same for everyone, so it may be cached, unlike the rest
    // of /api (see NO_STORE_HEADERS).
    for (const name of [
      "CDN-Cache-Control",
      "Surrogate-Control",
      "Pragma",
      "Expires",
    ]) {
      res.removeHeader(name);
    }
    res.headers(streamingHeaders);

    return res.send(response.data);
  } catch (error) {
    return res.status(error.response?.status || 500).send({
      error: error.message,
      status: error.response?.status || "unknown",
      code: error.code,
    });
  }
}
