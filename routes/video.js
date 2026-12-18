import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import path from "node:path";
import { titlePath } from "../utils/videoTitle.js";
import { archiveTitles, fetchArchiveMovie } from "../services/archiveMovies.js";
import { Readable } from "node:stream";

// Bunny Advanced Token Authentication, exact file, no IP binding or
// additional parameters. Sign each upstream request, including range seeks.
function playbackUrl(base, file, key) {
  const url = new URL(file, base);
  if (!key) return url;

  const expires = String(Math.floor(Date.now() / 1000) + 300);
  const signature = createHmac("sha256", key)
    .update(url.pathname + expires)
    .digest("base64url");
  url.searchParams.set("token", "HS256-" + signature);
  url.searchParams.set("expires", expires);
  return url;
}

export function registerVideoEmbeds(app, staticRoot) {
  function embed(req, reply) {
    const { id, season, episode } = req.params;
    const title = season ? `tv/${id}/${season}/${episode}` : `movie/${id}`;
    if (!titlePath.test(title)) return reply.code(404).send();
    return reply.sendFile("misc/media/embed/player.html", staticRoot);
  }
  app.get("/embed/movie/:id", embed);
  app.get("/embed/tv/:id/:season/:episode", embed);
}

// Only the operator selects the origin. Browser requests identify a title,
// never an upstream URL, and redirects cannot escape the configured directory.
export default async function videoRoutes(app) {
  const origin = process.env.VIDEO_CDN_BASE;
  const signingKey = process.env.BUNNY_VIDEO_TOKEN_KEY;
  const base = origin && new URL(origin);
  if (base) {
    if (
      base.protocol !== "https:" ||
      base.username ||
      base.password ||
      base.search ||
      base.hash
    ) {
      throw new Error("VIDEO_CDN_BASE must be an HTTPS directory URL");
    }
    if (!base.pathname.endsWith("/")) base.pathname += "/";
  }

  const directory = process.env.VIDEO_LIBRARY_DIR;
  if (directory && base)
    throw new Error("Choose VIDEO_LIBRARY_DIR or VIDEO_CDN_BASE");
  const root = directory && (await realpath(directory));
  if (root && !(await stat(root)).isDirectory())
    throw new Error("Invalid VIDEO_LIBRARY_DIR");
  const enabled = Boolean(root || base);
  const available = (title) => enabled || archiveTitles.includes(title);
  const secret = process.env.VIDEO_SESSION_SECRET || randomBytes(32);
  function sign(title, expires) {
    return createHmac("sha256", secret)
      .update(`${title}\n${expires}`)
      .digest("base64url");
  }

  app.get("/config", async () => ({
    files: enabled,
    titles: enabled ? [] : archiveTitles,
  }));

  // A public embed can mint a link for one title. This limits reuse of a
  // copied media URL, not who can request a new public playback session.
  app.post("/session/*", async (req, reply) => {
    const title = req.params["*"];
    if (!available(title) || !titlePath.test(title))
      return reply.code(404).send();
    const expires = Math.floor(Date.now() / 1000) + 6 * 3600;
    const token = sign(title, expires);
    return {
      src: `/api/video/stream/${expires}/${token}/${title}.mp4`,
      expires,
    };
  });

  app.get("/stream/:expires/:token/*", async (req, reply) => {
    const { expires, token } = req.params;
    const file = req.params["*"];
    const title = file.slice(0, -4);
    if (!available(title) || !file.endsWith(".mp4") || !titlePath.test(title)) {
      return reply.code(404).send();
    }
    if (
      !/^\d{10}$/.test(expires) ||
      Number(expires) <= Date.now() / 1000 ||
      !/^[A-Za-z0-9_-]{43}$/.test(token) ||
      !timingSafeEqual(Buffer.from(token), Buffer.from(sign(title, expires)))
    ) {
      return reply.code(403).send();
    }
    reply.header("X-Content-Type-Options", "nosniff");
    reply.header("Cross-Origin-Resource-Policy", "same-origin");
    if (root) {
      const full = path.join(root, file);
      const resolved = await realpath(full).catch(() => null);
      if (resolved !== full || !(await stat(full)).isFile())
        return reply.code(404).send();
      return reply.sendFile(file, root, { cacheControl: false });
    }

    const headers = { "accept-encoding": "identity" };
    const range = req.headers.range;
    if (range) {
      if (!/^bytes=(?:\d+-\d*|-\d+)$/.test(range))
        return reply.code(416).send();
      headers.range = range;
      if (req.headers["if-range"])
        headers["if-range"] = req.headers["if-range"];
    }

    const controller = new AbortController();
    reply.raw.once("close", () => controller.abort());
    const timer = setTimeout(() => controller.abort(), 15000);
    let upstream;
    try {
      const options = {
        method: req.method,
        redirect: "error",
        headers,
        signal: controller.signal,
      };
      upstream = base
        ? await fetch(playbackUrl(base, file, signingKey), options)
        : await fetchArchiveMovie(title, options);
    } catch {
      return reply.code(502).send();
    } finally {
      clearTimeout(timer);
    }

    const type = upstream.headers.get("content-type")?.split(";")[0];
    if (
      ![200, 206].includes(upstream.status) ||
      !["video/mp4", "application/octet-stream"].includes(type) ||
      ![null, "identity"].includes(upstream.headers.get("content-encoding"))
    ) {
      await upstream.body?.cancel();
      if (upstream.status === 416) {
        const size = upstream.headers.get("content-range");
        if (size) reply.header("content-range", size);
      }
      return reply
        .code([404, 416].includes(upstream.status) ? upstream.status : 502)
        .send();
    }

    for (const key of [
      "accept-ranges",
      "content-range",
      "content-length",
      "etag",
      "last-modified",
    ]) {
      const value = upstream.headers.get(key);
      if (value) reply.header(key, value);
    }
    reply.code(upstream.status).type("video/mp4");
    return reply.send(
      upstream.body ? Readable.fromWeb(upstream.body) : undefined,
    );
  });
}
