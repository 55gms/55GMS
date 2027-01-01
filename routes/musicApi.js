// The music API for code outside the site (docs/music-api.md): search, ids
// and links that play a song anywhere for an hour. Every route but /play needs
// a key from MUSIC_API_KEYS; /play takes the signed link instead.
import { setTimeout as pause } from "node:timers/promises";
import * as access from "../services/music/access.js";
import { TtlCache } from "../services/music/cache.js";
import { coverPaths } from "../services/music/covers.js";
import {
  configured,
  keyFor,
  openLink,
  signLink,
} from "../services/music/apiKeys.js";
import { lyricsFor } from "../services/music/lyrics.js";
import { sendAudio } from "../services/music/relay.js";
import { normaliseQuery, searchAll } from "../services/music/search.js";
import {
  keptAudio,
  MAX_SECONDS,
  resolveSource,
} from "../services/music/streams.js";
import * as ytmusic from "../services/music/ytmusic.js";

// Per key, apart from every account's. Searches and lookups are what YouTube
// blocks the whole server for, so they are tighter than one listener's.
const MINUTE = 60 * 1000;
const limits = {
  data: access.accountLimit({
    name: "apiData",
    windowMs: 5 * MINUTE,
    max: 150,
  }),
  lookup: access.accountLimit({
    name: "apiLookup",
    windowMs: 10 * MINUTE,
    max: 30,
  }),
  lookupDay: access.accountLimit({
    name: "apiLookupDay",
    windowMs: 24 * 60 * MINUTE,
    max: 400,
  }),
  stream: access.accountLimit({
    name: "apiStream",
    windowMs: 10 * MINUTE,
    max: 400,
  }),
};
const MAX_OPEN_STREAMS = 10;

const fail = (status, message, wait) =>
  Object.assign(new Error(message), { status, wait });

async function spend(req, who, ...names) {
  for (const name of names) {
    const wait = await limits[name](who);
    if (wait) {
      req.log.warn({ who, limit: name }, "music API limit hit");
      throw fail(429, "Too many requests, slow down", wait);
    }
  }
}

function sendError(req, res, error) {
  const status = error.status ?? 502;
  if (error.wait) res.header("Retry-After", String(error.wait));
  if (status === 499) return res.status(499).send();
  if (status >= 500) {
    req.log.warn({ err: error.message }, "music API request failed");
  }
  return res.status(status).send({
    error:
      status === 503
        ? "Music is busy or unavailable right now, try again later"
        : status >= 500
          ? "Looking that up failed, try again"
          : error.message,
  });
}

function ready() {
  if (!access.enabled() || !configured()) {
    throw fail(503, "The music API is off on this server");
  }
}

async function needsKey(req, res) {
  try {
    ready();
    const name = keyFor(req);
    if (!name) {
      res.header("WWW-Authenticate", "Bearer");
      throw fail(401, "Send a valid key as Authorization: Bearer <key>");
    }
    req.apiKey = name;
    await spend(req, `api:${name}`, "data");
  } catch (error) {
    return sendError(req, res, error);
  }
}

// --- answers ---------------------------------------------------------------

// Cloudflare reaches Caddy over http, so X-Forwarded-Proto says http there and
// only CF-Visitor has the scheme the caller used.
function origin(req) {
  const forwarded = String(req.headers["x-forwarded-proto"] ?? "");
  const https =
    (forwarded.split(",")[0].trim() || req.protocol) === "https" ||
    /"scheme":\s*"https"/.test(req.headers["cf-visitor"] ?? "");
  return `${https ? "https" : "http"}://${req.headers.host}`;
}

// A track, album or artist without the site player's own fields and with
// whole cover URLs.
function shape(req, item) {
  if (!item) return item;
  const { stream, ...rest } = item;
  for (const name of ["cover", "art", "big"]) {
    if (rest[name]?.startsWith?.("/")) rest[name] = origin(req) + rest[name];
  }
  return rest;
}

const shapeAll = (req, items) => (items ?? []).map((item) => shape(req, item));

function trackId(value) {
  const id = String(value ?? "");
  if (!/^[A-Za-z0-9_-]{11}$/.test(id)) throw fail(400, "Bad track id");
  return id;
}

function browseId(value) {
  const id = String(value ?? "");
  if (!/^[A-Za-z0-9_-]{2,64}$/.test(id)) throw fail(400, "Bad id");
  return id;
}

function searchQuery(value) {
  const q = normaliseQuery(typeof value === "string" ? value : "");
  if (!q) throw fail(400, "q is required");
  return q;
}

function link(req, track) {
  if (track.duration >= MAX_SECONDS) {
    throw fail(422, "That upload is too long to play");
  }
  const quality = req.query.quality === "saver" ? "saver" : "normal";
  const { token, expires } = signLink(req.apiKey, track.id, quality);
  return {
    url: `${origin(req)}/api/v1/music/play/${token}`,
    expires: new Date(expires).toISOString(),
    track: shape(req, { ...coverPaths("track", track.id), ...track }),
  };
}

// --- playing a link --------------------------------------------------------

// Where a link's audio was found, for its later requests: a player asks for
// one song in several ranges, which must all come from the same file. Shared
// by the workers through Redis, else kept by each.
const found = new TtlCache(5000);

async function readFound(ticket) {
  try {
    const saved = await access.redis(["GET", `music:api:link:${ticket.n}`]);
    if (saved) return JSON.parse(saved);
  } catch {
    // This worker's own copy below.
  }
  return found.get(ticket.n);
}

async function saveFound(ticket, source, expires) {
  const ttl = Math.min(ticket.x, expires ?? Infinity) - Date.now();
  if (ttl <= 0) return;
  found.set(ticket.n, source, ttl);
  await access
    .redis([
      "SET",
      `music:api:link:${ticket.n}`,
      JSON.stringify(source),
      "PX",
      String(Math.ceil(ttl)),
    ])
    .catch(() => {});
}

async function find(req, ticket, signal, fresh = false) {
  if (!(await keptAudio(ticket.i, ticket.q))) {
    await spend(req, ticket.a, "lookup", "lookupDay");
  }
  const options = { quality: ticket.q, signal, who: ticket.a };
  let id = ticket.i;
  let source;
  try {
    source = await resolveSource(id, { ...options, fresh });
  } catch (error) {
    if (error.status !== 403) throw error;
    // This upload cannot be played: use another one of the same song.
    const other = await ytmusic.alternate(id);
    if (!other) throw error;
    id = other.id;
    source = await resolveSource(id, options);
  }
  const answer = { i: id, q: source.quality, t: source.mime };
  if (!source.kept) {
    answer.u = source.url;
    answer.l = source.size;
  }
  await saveFound(ticket, answer, source.kept ? undefined : source.expires);
  return answer;
}

// What to play after `source` was refused or dropped, or null to give up.
// googlevideo refuses some requests at random and most clients of a link never
// ask twice, so each URL gets a second try, and a fresh lookup comes between.
const RETRY_PAUSE_MS = 1500;
function retries(req, ticket, signal, source) {
  let count = 0;
  return async () => {
    count++;
    if (count > 3 || signal.aborted) return null;
    if (count === 2 || !source.u) {
      source = await find(req, ticket, signal, true);
    } else {
      await pause(RETRY_PAUSE_MS);
    }
    return source;
  };
}

async function play(req, res) {
  try {
    ready();
    const ticket = openLink(req.params.token);
    if (!ticket) throw fail(404, "Unknown link");
    if (ticket.expired) throw fail(410, "This link has expired");
    await spend(req, ticket.a, "stream");

    const controller = new AbortController();
    const release = await access.openStream(ticket.a, {
      max: MAX_OPEN_STREAMS,
      onLost() {
        controller.abort();
        if (!res.raw.destroyed) res.raw.destroy();
      },
    });
    if (!release) throw fail(429, "Too many songs playing at once", 5);
    res.raw.on("close", () => {
      release();
      controller.abort();
    });
    // The listener may have gone while the lease was taken.
    if (res.raw.destroyed || req.raw.destroyed) {
      release();
      return res.status(499).send();
    }

    const { signal } = controller;
    const source =
      (await readFound(ticket)) ?? (await find(req, ticket, signal));
    return await sendAudio(
      req,
      res,
      source,
      controller,
      retries(req, ticket, signal, source),
    );
  } catch (error) {
    return sendError(req, res, error);
  }
}

// --- routes ----------------------------------------------------------------

export default async function musicApiRoutes(router) {
  const get = (path, load) =>
    router.get(path, { preHandler: needsKey }, async (req, res) => {
      try {
        return res.send(await load(req));
      } catch (error) {
        return sendError(req, res, error);
      }
    });

  get("/search", async (req) => {
    const { top, tracks, albums, artists } = await searchAll(
      searchQuery(req.query.q),
    );
    return {
      top: top && { type: top.type, item: shape(req, top.item) },
      tracks: shapeAll(req, tracks),
      albums: shapeAll(req, albums),
      artists: shapeAll(req, artists),
    };
  });
  // Search and link in one call: the best match for q.
  get("/link", async (req) => {
    const { tracks } = await searchAll(searchQuery(req.query.q));
    if (!tracks?.length) throw fail(404, "No song found");
    return link(req, tracks[0]);
  });
  get("/tracks/:id", async (req) => {
    const track = await ytmusic.track(trackId(req.params.id));
    if (!track) throw fail(404, "No such song");
    return shape(req, track);
  });
  get("/tracks/:id/link", async (req) => {
    const { track } = await ytmusic.peekTrack(trackId(req.params.id));
    if (!track) throw fail(404, "No such song");
    return link(req, track);
  });
  // YouTube Music's radio for a song, without the song itself.
  get("/tracks/:id/similar", async (req) => {
    const id = trackId(req.params.id);
    const { tracks } = await ytmusic.recommendations(id);
    return {
      tracks: shapeAll(
        req,
        tracks.filter((track) => track.id !== id),
      ),
    };
  });
  get("/tracks/:id/lyrics", async (req) => {
    const { synced, plain, source } = await lyricsFor(trackId(req.params.id));
    return { synced, plain, source };
  });
  get("/albums/:id", async (req) => {
    const { album, tracks } = await ytmusic.album(browseId(req.params.id));
    return { album: shape(req, album), tracks: shapeAll(req, tracks) };
  });
  get("/artists/:id", async (req) => {
    const { artist, popular, albums, similar } = await ytmusic.artist(
      browseId(req.params.id),
    );
    return {
      artist: shape(req, artist),
      popular: shapeAll(req, popular),
      albums: shapeAll(req, albums),
      similar: shapeAll(req, similar),
    };
  });

  // HEAD is named because the one Fastify adds to a GET answers an empty body
  // with Content-Length: 0, and players read the song's size from it.
  router.route({ method: ["GET", "HEAD"], url: "/play/:token", handler: play });
  router.all("/*", (req, res) => res.status(404).send({ error: "Not found" }));
}
