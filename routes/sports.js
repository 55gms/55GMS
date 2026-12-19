import { createSiteSigner } from "../services/sports/signing.js";
import {
  SESSION_COOKIE,
  renewVerifiedSessionCookie,
  verifySessionToken,
} from "../utils/sessionToken.js";

// The site talks to one configured match service. The player can select a
// match or an opaque media ID, never a host, an arbitrary path or a credential.
const playback = /^\/v1\/(?:matches|tv)\/[0-9a-f]{16}\/playback$/;
const tvSources = /^\/v1\/tv\/[0-9a-f]{16}\/sources$/;
const media = /^\/v1\/media\/[0-9a-f]{32}\.(m3u8|ts|mp4|m4s|aac|vtt)$/;
const filters = new Set(["q", "sport", "league", "live"]);
const playlistName = /^[0-9a-f]{32}\.m3u8$/;

// The Match API supplies a restricted HLS format. Validate the complete
// playlist before either native HLS or hls.js can follow a child reference.
function validPlaylist(text) {
  const lines = text.split(/\r?\n/);
  if (
    lines[0] !== "#EXTM3U" ||
    /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]|\r(?!\n)/.test(text)
  )
    return false;
  let variant = false;
  for (const line of lines) {
    if (!line) continue;
    if (!line.startsWith("#")) {
      if (variant ? !playlistName.test(line) : !media.test("/v1/media/" + line))
        return false;
      variant = false;
      continue;
    }
    if (!line.startsWith("#EXT")) continue;
    // External steering, variable expansion and interstitial asset lists
    // are outside the opaque relative-filename contract.
    if (
      /^#EXT-X-(?:CONTENT-STEERING|DEFINE):|X-ASSET-(?:URI|LIST)\s*=/i.test(
        line,
      )
    )
      return false;
    if (line.startsWith("#EXT-X-STREAM-INF:")) variant = true;
    const child =
      /^#EXT-X-(?:MEDIA|I-FRAME-STREAM-INF|IMAGE-STREAM-INF|RENDITION-REPORT):/.test(
        line,
      );
    for (const match of line.matchAll(/\bURI\s*=\s*("[^"]*"|[^,]*)/gi)) {
      const name = /^"([^"]+)"$/.exec(match[1])?.[1];
      if (
        !name ||
        (child ? !playlistName.test(name) : !media.test("/v1/media/" + name))
      )
        return false;
    }
  }
  return !variant;
}

async function readPlaylist(body) {
  const chunks = [];
  let size = 0;
  for await (const chunk of body) {
    size += chunk.byteLength;
    if (size > 1024 * 1024) return;
    chunks.push(chunk);
  }
  const bytes = Buffer.concat(chunks, size);
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  if (validPlaylist(text)) return bytes;
}

// Pass cancellation to the Worker and bound the wait even when the account
// store (e.g. Postgres) cannot cancel a query already in progress.
async function checkAccount(lookupAccount, id, clientSignal, timeoutMs = 5000) {
  const signal = AbortSignal.any([
    clientSignal,
    AbortSignal.timeout(timeoutMs),
  ]);
  signal.throwIfAborted();
  const lookup = lookupAccount(id, signal);
  let abort;
  const cancelled = new Promise((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
  });
  try {
    return await Promise.race([lookup, cancelled]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

function serviceUrl(value) {
  if (!URL.canParse(value)) return;
  const url = new URL(value);
  if (url.username || url.password || url.search || url.hash) return;
  if (
    url.protocol === "https:" ||
    (url.protocol === "http:" &&
      ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname))
  )
    return url;
}

function validQuery(path, query) {
  if (query.length > 2048) return false;
  const seen = new Set();
  for (const [key, value] of new URLSearchParams(query)) {
    if (seen.has(key) || /[\x00-\x1f\x7f]/.test(value)) return false;
    seen.add(key);
    // The global fetch wrapper adds a per-request cache buster.
    if (key === "_" && /^\d+-\d+-\d+$/.test(value)) continue;
    if (path === "/v1/matches" || path === "/v1/upcoming") {
      if (!filters.has(key)) return false;
    } else if (path === "/v1/tv") {
      if (
        !["q", "genre", "country", "offset"].includes(key) ||
        value.length > 100
      )
        return false;
      if (key === "offset" && !/^(?:0|[1-9]\d{0,3}00)$/.test(value))
        return false;
      if (key === "country" && !/^[a-z]{2}$/i.test(value)) return false;
    } else if (
      key === "source" &&
      playback.test(path) &&
      path.startsWith("/v1/tv/")
    ) {
      if (!/^[a-f0-9]{16}$/.test(value)) return false;
    } else if (
      !playback.test(path) ||
      key !== "after" ||
      !/^[a-zA-Z0-9_-]{1,256}$/.test(value)
    ) {
      return false;
    }
  }
  return true;
}

function singleRange(value) {
  const range = /^bytes=(\d{0,15})-(\d{0,15})$/.exec(value);
  if (!range) return false;
  const [, start, end] = range;
  return start ? !end || Number(end) >= Number(start) : Number(end) > 0;
}

function unavailable(reply, status = 502) {
  return reply.code(status).send({ error: "Sports feed unavailable" });
}

export default async function sportsRoutes(app, options) {
  const enabled =
    options.accounts !== false &&
    options.accountExists &&
    process.env.ADMIN_TOKEN_SECRET;
  // An invalid override must never silently select a different signing key.
  const dedicated = process.env.SPORTS_SIGNING_SECRET;
  const signer =
    enabled && (!dedicated || Buffer.byteLength(dedicated.trim()) >= 32)
      ? createSiteSigner(dedicated || process.env.ADMIN_TOKEN_SECRET)
      : null;
  const api = serviceUrl(
    options.baseUrl ?? process.env.SPORTS_API_ORIGIN ?? "http://127.0.0.1:8787",
  );
  const video = options.mediaUrl ? serviceUrl(options.mediaUrl) : api;
  // Per worker. Keep room for simultaneous audio, video and subtitle loads.
  const active = new Map();
  let inFlight = 0;
  // The Postgres pool has ten connections per worker. Leave capacity for
  // other features even when Sports queries outlive their HTTP requests.
  const maxLookups = process.env.ACCOUNT_BACKEND === "postgres" ? 4 : 256;
  let lookups = 0;
  async function lookupAccount(id, signal) {
    lookups++;
    try {
      return Boolean(await options.accountExists(id, { signal }));
    } finally {
      // Only the actual store promise can free this slot. The caller may
      // already have timed out or disconnected.
      lookups--;
    }
  }

  // The operator pins this public verification key from the official site's
  // HTTPS origin. There is no endpoint for registering keys or signing input.
  app.get("/site-key", async (_request, reply) => {
    reply.header("Cache-Control", "no-store");
    if (!signer) return unavailable(reply, 503);
    return signer.publicKey;
  });

  // A stream that fails before the first byte must not expose upstream errors.
  app.setErrorHandler((error, request, reply) => {
    reply.removeHeader("content-length").removeHeader("content-range");
    reply.removeHeader("content-type");
    return unavailable(reply, error.name === "TimeoutError" ? 504 : 502);
  });

  app.route({
    method: ["GET", "HEAD"],
    url: "/v1/*",
    async handler(request, reply) {
      reply.header("Cache-Control", "private, no-store, no-transform");
      reply.header("X-Content-Type-Options", "nosniff");
      // Require the same signed cookie for metadata and native HLS. Neither
      // a UUID nor a stale localStorage header should outlive sign-out.
      const secret = process.env.ADMIN_TOKEN_SECRET;
      if (!signer || !secret) return unavailable(reply, 503);
      const session = verifySessionToken(
        request.cookies?.[SESSION_COOKIE],
        secret,
      );
      if (typeof session?.uuid !== "string" || !session.uuid) {
        return reply.code(401).send({ error: "sign_in" });
      }
      // Match the raw path, even under the site's case-insensitive router.
      const raw = request.raw.url;
      const index = raw.indexOf("?");
      const pathname = index < 0 ? raw : raw.slice(0, index);
      const query = index < 0 ? "" : raw.slice(index + 1);
      const path = pathname.slice(app.prefix.length);
      const isMedia = media.test(path);
      if (
        !pathname.startsWith(app.prefix) ||
        !(
          path === "/v1/matches" ||
          path === "/v1/upcoming" ||
          path === "/v1/tv" ||
          tvSources.test(path) ||
          playback.test(path) ||
          isMedia
        )
      ) {
        return reply.code(404).send({ error: "Unknown sports endpoint" });
      }
      if (!validQuery(path, query)) {
        return reply.code(400).send({ error: "Invalid sports query" });
      }
      const upstreamBase = isMedia ? video : api;
      if (!upstreamBase) return unavailable(reply, 503);
      const target = new URL(upstreamBase);
      target.pathname = upstreamBase.pathname.replace(/\/+$/, "") + path;
      target.search = new URLSearchParams(query).toString();
      target.searchParams.delete("_");
      const headers = { "accept-encoding": "identity" };
      const range = request.headers.range;
      if (range !== undefined) {
        if (!isMedia || !singleRange(range)) return unavailable(reply, 416);
        headers.range = range;
      }
      if (reply.raw.destroyed) return;
      const id = session.uuid;
      const count = active.get(id) || 0;
      if (
        lookups >= maxLookups ||
        count >= (options.maxPerAccount ?? 12) ||
        inFlight >= (options.maxInFlight ?? 256)
      ) {
        reply.header("Retry-After", "2");
        return unavailable(reply, 429);
      }
      active.set(id, count + 1);
      inFlight++;
      // Each slot covers the entire request, including the account lookup.
      const controller = new AbortController();
      function release() {
        reply.raw.off("close", release);
        reply.raw.off("finish", release);
        controller.abort();
        inFlight--;
        const remaining = active.get(id) - 1;
        if (remaining) active.set(id, remaining);
        else active.delete(id);
      }
      reply.raw.once("close", release);
      reply.raw.once("finish", release);
      let account;
      try {
        account = await checkAccount(
          lookupAccount,
          id,
          controller.signal,
          options.accountTimeoutMs,
        );
      } catch {
        if (reply.raw.destroyed) return;
        return unavailable(reply, 503);
      }
      if (reply.raw.destroyed) return;
      if (!account || session.exp <= Date.now())
        return reply.code(401).send({ error: "sign_in" });
      renewVerifiedSessionCookie(request, reply, session);
      Object.assign(headers, signer.headers(request.method, target, range));

      const timeout = setTimeout(
        () => controller.abort(),
        // Allow the TV directory lookup and the subsequent 40s probe budget.
        options.timeoutMs ?? (playback.test(path) ? 53_000 : 30_000),
      );
      let upstream;
      try {
        upstream = await fetch(target, {
          method: request.method,
          headers,
          redirect: "error",
          signal: controller.signal,
        });
      } catch {
        if (reply.raw.destroyed) return;
        return unavailable(reply, controller.signal.aborted ? 504 : 502);
      } finally {
        clearTimeout(timeout);
      }

      const { status, body } = upstream;
      if (!upstream.ok) {
        await body?.cancel();
        // Only the selector's explicit result means all candidates failed.
        // Never forward untrusted error text, provider details or cookies.
        if (
          status === 503 &&
          playback.test(path) &&
          upstream.headers.get("x-match-playback") === "no-streams"
        )
          return reply.code(503).send({
            code: "no_streams",
            error: "No available streams",
          });
        // A provider auth error must not log the viewer out of 55GMS.
        if (status === 401 || status === 403) return unavailable(reply, 502);
        return unavailable(reply, status >= 400 ? status : 502);
      }
      const type = upstream.headers.get("content-type")?.split(";")[0].trim();
      const encoding = upstream.headers.get("content-encoding");
      if (
        (encoding && encoding !== "identity") ||
        (type &&
          !/^(?:application\/(?:json|vnd\.apple\.mpegurl|x-mpegurl|octet-stream|mp4)|video\/(?:mp2t|mp4|iso\.segment)|audio\/(?:mp4|aac|mpeg)|text\/vtt)$/i.test(
            type,
          ))
      ) {
        await body?.cancel();
        return unavailable(reply);
      }
      if (isMedia && path.endsWith(".m3u8") && request.method === "GET") {
        if (status !== 200 || !body || upstream.headers.has("content-range")) {
          await body?.cancel();
          return unavailable(reply);
        }
        // Bound the complete buffered read independently of the header wait.
        // Binary responses below keep streaming without a duration limit.
        const deadline = setTimeout(
          () => controller.abort(),
          options.playlistTimeoutMs ?? 15_000,
        );
        try {
          const bytes = await readPlaylist(body);
          if (!bytes) return unavailable(reply);
          return reply.type("application/vnd.apple.mpegurl").send(bytes);
        } catch {
          if (reply.raw.destroyed) return;
          return unavailable(reply, controller.signal.aborted ? 504 : 502);
        } finally {
          clearTimeout(deadline);
        }
      }
      if (isMedia && !path.endsWith(".m3u8") && /mpegurl$/i.test(type)) {
        await body?.cancel();
        return unavailable(reply);
      }
      if (type) reply.type(type);
      for (const header of [
        "accept-ranges",
        "content-range",
        "content-length",
      ]) {
        const value = upstream.headers.get(header);
        if (value !== null) reply.header(header, value);
      }
      // Fastify streams the Web ReadableStream with backpressure. A HEAD
      // response carries the same allowed headers but has no body.
      return reply.code(status).send(body ?? undefined);
    },
  });
}
