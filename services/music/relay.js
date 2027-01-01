// Sends a song's audio: a copy kept on this server's disk, or the googlevideo
// file relayed. Used by the site's player (routes/music.js) and the music API
// (routes/musicApi.js), which decide who may have it.
import { Readable } from "node:stream";
import { keptAudio } from "./streams.js";
import * as store from "./store.js";

const RELAY_HEADERS = [
  "content-type",
  "content-length",
  "content-range",
  "accept-ranges",
  "last-modified",
];

// Links run out and belong to one account or key, so nothing may keep the
// response for anyone else.
const CACHE_CONTROL = "private, no-store";

// `source` is {i: id, q: quality, t: type, u: googlevideo URL, l: size}, with
// no `u` for a kept song. `retry` is asked for the source to try next each time
// one is gone or refused, until it resolves to null; then, or without it, the
// client is told, and asks for a new one.
export async function sendAudio(req, res, source, controller, retry) {
  if (!source.u) {
    const kept = await keptAudio(source.i, source.q);
    if (kept) return store.sendFile(req, res, kept, CACHE_CONTROL);
    const next = await retry?.();
    if (next) return sendAudio(req, res, next, controller, retry);
    // The cache dropped it: the client asks /source again.
    return res.status(404).send({ error: "not kept" });
  }

  // The background download has often finished by the time a song looked up
  // ahead starts. Only a byte-for-byte copy will do, as the player may hold
  // ranges of the relayed file: a remuxed one has another layout.
  if (source.l) {
    const kept = await keptAudio(source.i, source.q);
    if (kept && !kept.remuxed && kept.size === source.l) {
      return store.sendFile(req, res, kept, CACHE_CONTROL);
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
    upstream = await fetch(source.u, { headers, signal: controller.signal });
  } catch (error) {
    if (controller.signal.aborted) return res.status(499).send();
    return res.status(502).send({ error: "stream unavailable" });
  }
  if (upstream.status === 403 || upstream.status === 410) {
    upstream.body?.cancel();
    const next = await retry?.();
    if (next) return sendAudio(req, res, next, controller, retry);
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
    source.t || upstream.headers.get("content-type") || "audio/mp4",
  );
  res.header("Accept-Ranges", "bytes");
  res.header("Cache-Control", CACHE_CONTROL);
  // Fastify would read the whole song to answer a HEAD.
  if (req.method === "HEAD") {
    upstream.body?.cancel();
    return res.send();
  }
  return res.send(Readable.fromWeb(upstream.body));
}
