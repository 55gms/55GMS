// The Music page's library on 55GMS accounts, at /api/music/library
// (docs/music.md, "Library"). Every route needs the signed-in session and is
// private: nothing here may be cached by Bunny or shared between accounts.
import * as access from "../services/music/access.js";
import * as library from "../services/music/library.js";

const limit = access.accountLimit({
  name: "library",
  windowMs: 5 * 60 * 1000,
  max: 600,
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
    if (error.status && error.status < 500) {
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

  r("get", "/", (uuid) => library.summary(uuid));

  r("get", "/playlists/:id", (uuid, p) => library.getPlaylist(uuid, p.id));
  r("post", "/playlists", (uuid, p, body) =>
    library.createPlaylist(
      uuid,
      body.name,
      (Array.isArray(body.tracks) ? body.tracks : [])
        .slice(0, library.LIMITS.addAtOnce)
        .map((t) => ({ track: library.cleanTrack(t) })),
    ),
  );
  r("patch", "/playlists/:id", (uuid, p, body) =>
    library.renamePlaylist(uuid, p.id, body.name),
  );
  r("delete", "/playlists/:id", (uuid, p) =>
    library.deletePlaylist(uuid, p.id),
  );
  r("post", "/playlists/:id/tracks", (uuid, p, body) =>
    library.addTracks(uuid, p.id, body.tracks),
  );
  r("delete", "/playlists/:id/tracks/:position", (uuid, p) =>
    library.removeTrack(uuid, p.id, p.position),
  );
  r("patch", "/playlists/:id/order", (uuid, p, body) =>
    library.moveTrack(uuid, p.id, body.from, body.to),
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
    library.importPlaylist(uuid, body),
  );
  r("post", "/import/recent", (uuid, p, body) =>
    library.importRecent(uuid, body),
  );
  r("get", "/mixes", (uuid) => library.mixes(uuid));

  r("post", "/history", (uuid, p, body) => library.addHistory(uuid, body));
  r("get", "/history", (uuid, p, body, q) => library.history(uuid, q.limit));
}
