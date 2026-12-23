// The Music page's library on 55GMS accounts, at /api/music/library
// (docs/music.md, "Library"). Only unlisted share previews allow guests. All responses are
// private: nothing here may be cached by Bunny or shared between accounts.
import { readSession } from "../utils/sessionToken.js";
import * as access from "../services/music/access.js";
import * as library from "../services/music/library.js";
import { readLink } from "../services/music/importLinks.js";

const previewLimit = access.accountLimit({
  name: "share-preview",
  windowMs: 60000,
  max: 180,
});

const limit = access.accountLimit({
  name: "library",
  windowMs: 5 * 60 * 1000,
  max: 600,
});

// Each new imported playlist searches for every one of its songs (up to
// 5,000): a budget of its own, far below the general one.
const importLimit = access.accountLimit({
  name: "import",
  windowMs: 24 * 60 * 60 * 1000,
  max: 40,
});

// Reading another service's playlist link asks that service a few times.
const readLimit = access.accountLimit({
  name: "import-read",
  windowMs: 60 * 60 * 1000,
  max: 60,
});

// Matching imported songs: 25 a call, so 10,000 songs a day.
const matchLimit = access.accountLimit({
  name: "import-match",
  windowMs: 24 * 60 * 60 * 1000,
  max: 400,
});

// Uploaded covers are decoded, resized and stored: few enough that nobody can
// keep the image work or the database busy with them.
const coverLimits = [
  access.accountLimit({
    name: "cover-hour",
    windowMs: 60 * 60 * 1000,
    max: 20,
  }),
  access.accountLimit({
    name: "cover-day",
    windowMs: 24 * 60 * 60 * 1000,
    max: 60,
  }),
];

const limited = () =>
  Object.assign(new Error("rate_limited"), {
    status: 429,
    code: "rate_limited",
  });

async function signedIn(req, res) {
  res.header("Cache-Control", "private, no-store");
  try {
    req.uuid = await access.sessionAccount(req);
  } catch (error) {
    return res
      .status(error.status ?? 503)
      .send({ error: error.code || "unavailable", message: error.message });
  }
  const wait = await limit(req.uuid);
  if (wait) {
    res.header("Retry-After", String(wait));
    return res.status(429).send({ error: "rate_limited" });
  }
}

async function reply(res, work) {
  try {
    return res.send(await work());
  } catch (error) {
    if (
      error.status &&
      (error.status < 500 || [502, 503].includes(error.status))
    ) {
      return res
        .status(error.status)
        .send({ error: error.code ?? "bad_request" });
    }
    res.log.error({ err: error.message }, "music library failed");
    console.error("[music] library failed:", error);
    return res.status(500).send({ error: "library_failed" });
  }
}

export default async function musicLibraryRoutes(router) {
  const opts = { preHandler: signedIn, bodyLimit: 4 * 1024 * 1024 };
  const r = (method, path, handler) =>
    router[method](path, opts, (req, res) =>
      reply(res, () =>
        handler(req.uuid, req.params, req.body ?? {}, req.query),
      ),
    );

  // A playlist's create or edit, charged to coverLimits when it uploads one.
  const withCover = (method, path, handler) =>
    router[method](path, opts, async (req, res) => {
      if (req.body?.cover) {
        for (const coverLimit of coverLimits) {
          const wait = await coverLimit(req.uuid);
          if (!wait) continue;
          res.header("Retry-After", String(wait));
          return res.status(429).send({ error: "cover_limit" });
        }
      }
      return reply(res, () => handler(req.uuid, req.params, req.body ?? {}));
    });

  r("get", "/", (uuid) => library.summary(uuid));
  r("put", "/playlists/:id/share", (uuid, p) =>
    library.enableShare(uuid, p.id),
  );
  r("delete", "/playlists/:id/share", (uuid, p) =>
    library.stopSharing(uuid, p.id),
  );
  r("get", "/saved", (uuid) => library.savedPlaylists(uuid));
  r("put", "/shares/:token/save", (uuid, p) =>
    library.saveShare(uuid, p.token, true),
  );
  r("delete", "/shares/:token/save", (uuid, p) =>
    library.saveShare(uuid, p.token, false),
  );
  r("post", "/shares/:token/listen", (uuid, p) =>
    library.readShare(p.token, uuid),
  );
  router.get("/shares/:token", async (req, res) => {
    res.header("Cache-Control", "private, no-store");
    const uuid = readSession(req)?.uuid;
    return reply(res, async () => {
      const wait = await previewLimit(uuid || req.ip);
      if (wait) {
        res.header("Retry-After", String(wait));
        throw limited();
      }
      return library.readShare(req.params.token, uuid, req.query);
    });
  });

  r("get", "/playlists/:id", (uuid, p) => library.getPlaylist(uuid, p.id));
  withCover("post", "/playlists", (uuid, p, body) =>
    library.createPlaylist(
      uuid,
      body.name,
      (Array.isArray(body.tracks) ? body.tracks : [])
        .slice(0, library.LIMITS.addAtOnce)
        .map((t) => ({ track: library.cleanTrack(t) })),
      null,
      {
        description: body.description,
        cover: body.cover,
        shareByLink: body.shareByLink,
      },
    ),
  );
  withCover("patch", "/playlists/:id", (uuid, p, body) =>
    library.editPlaylist(uuid, p.id, body),
  );
  r("delete", "/playlists/:id", (uuid, p) =>
    library.deletePlaylist(uuid, p.id),
  );
  r("post", "/playlists/:id/tracks", (uuid, p, body) =>
    library.addTracks(uuid, p.id, body.tracks),
  );
  r("delete", "/playlists/:id/tracks/:position", (uuid, p, body, q) =>
    library.removeTrack(uuid, p.id, p.position, q.track),
  );
  r("patch", "/playlists/:id/order", (uuid, p, body) =>
    library.moveTrack(uuid, p.id, body.from, body.to, body.track),
  );

  r("get", "/liked", (uuid, p, body, q) =>
    library.liked(uuid, { before: q.before, limit: q.limit }),
  );
  r("get", "/liked/ids", (uuid) => library.likedIds(uuid));
  r("put", "/liked/:trackId", (uuid, p, body) =>
    library.like(uuid, { ...body, id: p.trackId }),
  );
  r("delete", "/liked/:trackId", (uuid, p) => library.unlike(uuid, p.trackId));

  r("get", "/collection", (uuid) => library.collection(uuid));
  r("put", "/albums/:id", (uuid, p, body) =>
    library.saveAlbum(uuid, p.id, body),
  );
  r("delete", "/albums/:id", (uuid, p) => library.unsaveAlbum(uuid, p.id));
  r("put", "/artists/:id", (uuid, p, body) =>
    library.followArtist(uuid, p.id, body),
  );
  r("delete", "/artists/:id", (uuid, p) => library.unfollowArtist(uuid, p.id));

  r("post", "/import/playlist", (uuid, p, body) =>
    library.importPlaylist(uuid, body, {
      charge: async () => {
        if (await importLimit(uuid)) {
          throw Object.assign(new Error("rate_limited"), {
            status: 429,
            code: "rate_limited",
          });
        }
      },
    }),
  );
  // Another service's playlist or album, by its share link
  // (services/music/importLinks.js), then its songs matched 25 at a time and
  // saved as one playlist.
  r("post", "/import/read", async (uuid, p, body) => {
    if (await readLimit(uuid)) throw limited();
    let found;
    try {
      found = await readLink(body.url);
    } catch (error) {
      if (error.status) throw error;
      throw Object.assign(new Error("upstream_failed"), {
        status: 502,
        code: "upstream_failed",
      });
    }
    return {
      ...found,
      existing: await library.importedFrom(uuid, found.sourceId),
    };
  });
  r("post", "/import/match", async (uuid, p, body) => {
    if (await matchLimit(uuid)) throw limited();
    return library.matchImport(body.songs);
  });
  r("post", "/import/save", async (uuid, p, body) => {
    if (await importLimit(uuid)) throw limited();
    return library.saveImport(uuid, body);
  });
  r("post", "/import/recent", (uuid, p, body) =>
    library.importRecent(uuid, body),
  );
  r("get", "/mixes", (uuid) => library.mixes(uuid));

  r("post", "/history", (uuid, p, body) => library.addHistory(uuid, body));
  r("get", "/history", (uuid, p, body, q) => library.history(uuid, q.limit));
}
