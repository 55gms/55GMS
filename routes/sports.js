import { registerSportsAccounts } from "../services/sports/account.js";

// The site talks to one configured match service. The player can select a
// match or an opaque media ID, never a host, an arbitrary path or a credential.
const playback = /^\/v1\/matches\/[0-9a-f]{16}\/playback$/;
const media = /^\/v1\/media\/[0-9a-f]{32}\.(m3u8|ts|mp4|m4s|aac|vtt)$/;
const filters = new Set(["q", "sport", "league", "live"]);

function serviceUrl(value) {
  try {
    const url = new URL(value);
    if (
      ["https:", "http:"].includes(url.protocol) &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash
    ) {
      return url;
    }
  } catch {
    // A bad sports configuration must not take the other site routes down.
  }
}

function validQuery(path, query) {
  if (query.length > 2048) return false;
  const seen = new Set();
  for (const [key, value] of new URLSearchParams(query)) {
    if (seen.has(key) || /[\x00-\x1f\x7f]/.test(value)) return false;
    seen.add(key);
    // The global fetch wrapper adds a per-request cache buster.
    if (key === "_" && /^\d+-\d+-\d+$/.test(value)) continue;
    if (path === "/v1/matches") {
      if (!filters.has(key)) return false;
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
  const base = serviceUrl(
    options.baseUrl ?? (process.env.SPORTS_API_URL || "http://127.0.0.1:8787"),
  );
  // A JSON-only tunnel and a private media connection can terminate at
  // separate listeners on the same service process.
  const mediaUrl = options.mediaUrl ?? process.env.SPORTS_MEDIA_URL;
  const videoBase = mediaUrl ? serviceUrl(mediaUrl) : base;
  const sharedToken = options.token ?? process.env.SPORTS_API_TOKEN;
  const access = options.access ?? process.env.SPORTS_ACCESS ?? "shared";
  const accounts = await registerSportsAccounts(app, {
    access,
    base,
    videoBase,
    db: options.db,
    store: options.store,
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
      // Match the raw path, even under the site's case-insensitive router.
      const raw = request.raw.url;
      const index = raw.indexOf("?");
      const pathname = index < 0 ? raw : raw.slice(0, index);
      const query = index < 0 ? "" : raw.slice(index + 1);
      const path = pathname.slice(app.prefix.length);
      const isMedia = media.test(path);
      if (
        !pathname.startsWith(app.prefix) ||
        !(path === "/v1/matches" || playback.test(path) || isMedia)
      ) {
        return reply.code(404).send({ error: "Unknown sports endpoint" });
      }
      if (!validQuery(path, query)) {
        return reply.code(400).send({ error: "Invalid sports query" });
      }
      const upstreamBase = isMedia ? videoBase : base;
      if (!upstreamBase) return unavailable(reply, 503);
      const token = accounts
        ? await accounts.authorize(request, reply)
        : sharedToken;
      if (accounts && !token) return reply;
      const target = new URL(upstreamBase);
      target.pathname = upstreamBase.pathname.replace(/\/+$/, "") + path;
      target.search = new URLSearchParams(query).toString();
      target.searchParams.delete("_");
      const headers = { "accept-encoding": "identity" };
      if (token) headers.authorization = "Bearer " + token;
      const range = request.headers.range;
      if (range !== undefined) {
        if (!isMedia || !singleRange(range)) return unavailable(reply, 416);
        headers.range = range;
      }

      // Keep cancellation active after the headers arrive. HLS players often
      // abandon in-flight segments when switching matches or quality.
      const client = new AbortController();
      const timeout = AbortSignal.timeout(options.timeoutMs ?? 30_000);
      reply.raw.once("close", () => client.abort());
      let upstream;
      try {
        upstream = await fetch(target, {
          method: request.method,
          headers,
          redirect: "error",
          signal: AbortSignal.any([client.signal, timeout]),
        });
      } catch {
        if (reply.raw.destroyed) return;
        return unavailable(reply, timeout.aborted ? 504 : 502);
      }

      const { status, body } = upstream;
      if (!upstream.ok) {
        await body?.cancel();
        if (accounts && (status === 401 || status === 403))
          reply.header("X-Sports-Access", "rejected");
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
