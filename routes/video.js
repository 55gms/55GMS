import { createHmac } from "node:crypto";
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

  app.get("/config", async () => ({ files: Boolean(base) }));

  app.get("/*", async (req, reply) => {
    const file = req.params["*"];
    if (
      !base ||
      !/^(?:movie\/[1-9]\d{0,9}|tv\/[1-9]\d{0,9}\/[1-9]\d{0,5}\/[1-9]\d{0,5})\.mp4$/.test(
        file,
      )
    ) {
      return reply.code(404).send();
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
      upstream = await fetch(playbackUrl(base, file, signingKey), {
        method: req.method,
        redirect: "error",
        headers,
        signal: controller.signal,
      });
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
    reply.header("X-Content-Type-Options", "nosniff");
    reply.header("Cross-Origin-Resource-Policy", "same-origin");
    return reply.send(
      upstream.body ? Readable.fromWeb(upstream.body) : undefined,
    );
  });
}
