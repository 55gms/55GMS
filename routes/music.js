import axios from "axios";
import http from "http";
import https from "https";
import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import * as ytmusic from "../services/music/ytmusic.js";
import {
  openToken,
  resolveSource,
  keptAudio,
  startSelfUpdate,
} from "../services/music/streams.js";
import * as store from "../services/music/store.js";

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

export default async function musicRoutes(router) {
  startSelfUpdate(router.log);
  store.startUpkeep(router.log);

  // The music player's API, on YouTube Music (docs/music.md). These named
  // routes win over the pass-through proxy below.
  router.get("/search", (req, res) =>
    answer(res, 30 * 60, () => {
      const q = String(req.query.q ?? "")
        .trim()
        .slice(0, 200);
      if (!q) throw badRequest("q is required");
      return ytmusic.search(q, String(req.query.type ?? "songs"));
    }),
  );
  router.get("/chart", (req, res) =>
    answer(res, 60 * 60, () => ytmusic.chart(String(req.query.region ?? "us"))),
  );
  router.get("/tracks/:id", (req, res) =>
    answer(res, 6 * 60 * 60, () => ytmusic.track(videoId(req.params.id))),
  );
  router.get("/albums/:id", (req, res) =>
    answer(res, 6 * 60 * 60, () => ytmusic.album(browseId(req.params.id))),
  );
  router.get("/artists/:id", (req, res) =>
    answer(res, 6 * 60 * 60, () => ytmusic.artist(browseId(req.params.id))),
  );
  router.get("/artists/:id/popular", (req, res) =>
    answer(res, 6 * 60 * 60, async () => ({
      tracks: (await ytmusic.artist(browseId(req.params.id))).popular,
    })),
  );
  router.get("/artists/:id/albums", (req, res) =>
    answer(res, 6 * 60 * 60, async () => ({
      albums: (await ytmusic.artist(browseId(req.params.id))).albums,
    })),
  );
  router.get("/recommendations", (req, res) =>
    answer(res, 60 * 60, () =>
      ytmusic.recommendations(videoId(req.query.seed)),
    ),
  );
  router.get("/lyrics", (req, res) =>
    answer(res, 24 * 60 * 60, () => ytmusic.lyrics(videoId(req.query.id))),
  );
  // Sources expire with their googlevideo URL, so they are never cached.
  router.get("/source/:id", (req, res) =>
    answer(res, 0, () =>
      resolveSource(videoId(req.params.id), {
        quality: req.query.quality === "saver" ? "saver" : "normal",
        fresh: req.query.fresh === "1",
      }),
    ),
  );
  router.get("/alternate/:id", (req, res) =>
    answer(res, 0, async () => {
      const other = await ytmusic.alternate(videoId(req.params.id));
      if (!other)
        throw Object.assign(new Error("no other version found"), {
          status: 404,
        });
      return {
        id: other.id,
        track: other,
        source: await resolveSource(other.id, {
          quality: req.query.quality === "saver" ? "saver" : "normal",
        }),
      };
    }),
  );
  router.get("/media/:token", relayMedia);
  router.get("/audio/:id/:quality", sendKeptAudio);
  router.get("/artwork", relayArtwork);

  router.all("/", streamMusic);
  router.all("/*", streamMusic);
}

// --- the player API --------------------------------------------------------

function badRequest(message) {
  return Object.assign(new Error(message), { status: 400 });
}

function videoId(value) {
  const id = String(value ?? "");
  if (!/^[A-Za-z0-9_-]{11}$/.test(id)) throw badRequest("bad track id");
  return id;
}

function browseId(value) {
  const id = String(value ?? "");
  if (!/^[A-Za-z0-9_-]{2,64}$/.test(id)) throw badRequest("bad id");
  return id;
}

// Music data is the same for every visitor, so it may be cached (the onRequest
// hook marks all of /api no-store).
function cacheFor(res, seconds) {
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
    seconds > 0
      ? `public, max-age=${seconds}, stale-while-revalidate=${seconds}`
      : "private, no-store",
  );
}

async function answer(res, seconds, load) {
  try {
    const body = await load();
    cacheFor(res, seconds);
    return res.send(body);
  } catch (error) {
    const status = error.status ?? 502;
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

async function relayMedia(req, res) {
  const payload = openToken(req.params.token);
  if (!payload) return res.status(404).send({ error: "unknown stream" });
  if (payload.e && payload.e < Date.now()) {
    return res.status(410).send({ error: "stream expired" });
  }

  const controller = new AbortController();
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
    upstream = await fetch(payload.u, { headers, signal: controller.signal });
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
    payload.t || upstream.headers.get("content-type") || "audio/mp4",
  );
  res.header("Accept-Ranges", "bytes");
  cacheFor(res, 0);
  res.header("Cache-Control", "private, max-age=3600");
  return res.send(Readable.fromWeb(upstream.body));
}

const ARTWORK_HOST = /(^|\.)(googleusercontent\.com|ytimg\.com|ggpht\.com)$/;

const YEAR = 365 * 24 * 60 * 60;

// A popular song kept on this server's disk (services/music/store.js). Its URL
// never changes, so it may be cached anywhere. After the cache drops it, it
// answers 404 and the client asks /source again.
async function sendKeptAudio(req, res) {
  let kept = null;
  if (/^[A-Za-z0-9_-]{11}$/.test(req.params.id)) {
    kept = await keptAudio(req.params.id, req.params.quality);
  }
  cacheFor(res, 0);
  if (!kept) return res.status(404).send({ error: "not kept" });
  return store.sendFile(req, res, kept, `public, max-age=${30 * 24 * 60 * 60}`);
}

// Cover art. Images asked for often enough are kept on disk and served from
// there; the rest are relayed.
async function relayArtwork(req, res) {
  let url;
  try {
    url = new URL(String(req.query.url ?? ""));
  } catch {
    return res.status(400).send({ error: "bad url" });
  }
  if (url.protocol !== "https:" || !ARTWORK_HOST.test(url.hostname)) {
    return res.status(403).send({ error: "host not allowed" });
  }
  const name = createHash("sha1").update(url.href).digest("hex");
  const kept = await store.findFile("art", name);
  if (kept) {
    cacheFor(res, YEAR);
    return store.sendFile(req, res, kept, `public, max-age=${YEAR}, immutable`);
  }
  const popular = store.hit(`art:${url.href}`);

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
  const type = upstream.headers.get("content-type") || "";
  if (!upstream.ok || !type.startsWith("image/")) {
    upstream.body?.cancel();
    return res.status(upstream.ok ? 502 : upstream.status).send();
  }
  // Covers are small, so they are read whole and can be kept as they pass.
  const body = Buffer.from(await upstream.arrayBuffer());
  if (body.length && body.length <= 2_000_000 && (await popular)) {
    store.writeFile("art", name, body, { type, url: url.href });
  }
  // A cover URL always shows the same image.
  cacheFor(res, YEAR);
  res.header("Cache-Control", `public, max-age=${YEAR}, immutable`);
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
