// The music catalogue check: Deezer's public API (no key), with MusicBrainz
// and the Cover Art Archive filling what Deezer lacks. YouTube Music finds a
// song's audio; this finds its real title, album, year, explicit flag and
// album cover. Requests carry a generic User-Agent and nothing about the
// account (docs/music.md, "Catalogue").
import { TtlCache } from "./cache.js";
import * as store from "./store.js";

const USER_AGENT = "55GMS-music/1.0 (+https://55gms.com)";
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

// --- request queues ------------------------------------------------------------

// At most `max` requests started in any `windowMs`, per worker.
function queue(max, windowMs) {
  const started = [];
  let chain = Promise.resolve();
  return (task) => {
    const run = chain.then(async () => {
      const now = Date.now();
      while (started.length && started[0] <= now - windowMs) started.shift();
      if (started.length >= max) {
        await new Promise((r) => setTimeout(r, started[0] + windowMs - now));
        started.shift();
      }
      started.push(Date.now());
    });
    chain = run.catch(() => {});
    return run.then(task);
  };
}

const deezerQueue = queue(40, 5000);
const brainzQueue = queue(1, 1100);

async function getJson(url, enqueue) {
  return enqueue(async () => {
    const response = await fetch(url, {
      headers: { "User-Agent": USER_AGENT, Accept: "application/json" },
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) {
      throw Object.assign(new Error(`catalogue ${response.status}`), {
        status: 502,
      });
    }
    return response.json();
  });
}

// --- caching -------------------------------------------------------------------

const memory = new TtlCache(5000);

// In memory, then on disk (unplayed, so it expires after two months unread),
// then the loader. Failures are not cached; `null` answers are.
async function remembered(key, ttl, load) {
  const hit = memory.get(key);
  if (hit) return hit;
  const value = (async () => {
    const disk = await store.readJson(key);
    if (disk && disk.age < ttl) return disk.value;
    const fresh = await load();
    store.writeJson(key, fresh, { played: false });
    return fresh;
  })();
  memory.set(key, value, ttl);
  value.catch(() => memory.delete(key));
  return value;
}

// --- comparing ------------------------------------------------------------------

export function loose(value) {
  return String(value ?? "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/\(.*?\)|\[.*?\]/g, " ")
    .replace(/\s-\s(?:.*\b(?:remaster|version|edit|mix|live|from)\b.*)$/i, " ")
    .replace(/\bf(?:ea)?t\..*$/, " ")
    .replace(/[^\p{L}\p{N} ]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function names(value) {
  const list = Array.isArray(value) ? value : [value];
  return list
    .flatMap((n) => String(n ?? "").split(/,|&| x | and | with /i))
    .map(loose)
    .filter(Boolean);
}

function shareArtist(a, b) {
  const set = new Set(names(a));
  return names(b).some((n) => set.has(n));
}

const quote = (s) => `"${String(s).replace(/"/g, " ").trim()}"`;

// --- Deezer ----------------------------------------------------------------------

function fromDeezer(item) {
  return {
    title: item.title || "",
    artists: item.contributors?.length
      ? item.contributors.map((c) => c.name)
      : [item.artist?.name].filter(Boolean),
    album: item.album?.title || "",
    year: (item.release_date || item.album?.release_date || "").slice(0, 4),
    explicit: Boolean(item.explicit_lyrics),
    isrc: item.isrc || null,
    duration: item.duration || 0,
    coverUrl: item.album?.cover_xl || null,
    deezerId: item.id,
    rank: item.rank || 0,
  };
}

// Deezer's track search, popularity-weighted. `query` may use its advanced
// form (artist:"…" track:"…").
export function deezerSearch(query, limit = 10) {
  const q = String(query).trim().slice(0, 300);
  return remembered(`deezer:${limit}:${q}`, DAY, async () => {
    const url = `https://api.deezer.com/search?limit=${limit}&q=${encodeURIComponent(q)}`;
    const body = await getJson(url, deezerQueue);
    if (body.error) throw new Error(`deezer ${body.error.type}`);
    return (body.data ?? []).map(fromDeezer);
  });
}

async function deezerTrack(id) {
  const body = await getJson(`https://api.deezer.com/track/${id}`, deezerQueue);
  if (body.error) return null;
  return fromDeezer(body);
}

function closeEnough(a, b, seconds) {
  return !a || !b || Math.abs(a - b) <= seconds;
}

// --- MusicBrainz ---------------------------------------------------------------

async function brainzMatch({ title, artist, duration }) {
  const query = `recording:${quote(loose(title) || title)} AND artist:${quote(artist)}`;
  const url = `https://musicbrainz.org/ws/2/recording?fmt=json&limit=10&query=${encodeURIComponent(query)}`;
  const body = await getJson(url, brainzQueue);
  for (const rec of body.recordings ?? []) {
    if (loose(rec.title) !== loose(title)) continue;
    const credited = (rec["artist-credit"] ?? []).map((c) => c.name);
    if (!shareArtist(credited, artist)) continue;
    if (!closeEnough(rec.length / 1000, duration, 3)) continue;
    const release =
      (rec.releases ?? []).find(
        (r) => r["release-group"]?.["primary-type"] === "Album",
      ) ?? rec.releases?.[0];
    const group = release?.["release-group"]?.id;
    return {
      title: rec.title,
      artists: credited,
      album: release?.title || "",
      year: (rec["first-release-date"] || release?.date || "").slice(0, 4),
      explicit: false,
      isrc: rec.isrcs?.[0] || null,
      duration: Math.round((rec.length || 0) / 1000),
      coverUrl: group
        ? `https://coverartarchive.org/release-group/${group}/front-1200`
        : null,
      deezerId: null,
      rank: 0,
    };
  }
  return null;
}

// --- matching ----------------------------------------------------------------------

// The catalogue's entry for a song from YouTube: the same ISRC, else the same
// title with a shared artist and a duration within 3 seconds. Deezer first,
// then MusicBrainz. `null` when neither knows it.
export function matchTrack({ title, artist, duration, isrc }) {
  const firstArtist = names(artist)[0] || "";
  const key = `match:${loose(title)}|${firstArtist}|${Math.round(duration || 0)}|${isrc || ""}`;
  if (!loose(title)) return Promise.resolve(null);
  return remembered(key, 30 * DAY, async () => {
    const query = firstArtist
      ? `artist:${quote(firstArtist)} track:${quote(loose(title))}`
      : loose(title);
    const found = await deezerSearch(query, 10).catch(() => []);
    let hit = isrc ? found.find((t) => t.isrc === isrc) : null;
    hit ??= found.find(
      (t) =>
        loose(t.title) === loose(title) &&
        shareArtist(t.artists, artist) &&
        closeEnough(t.duration, duration, 3),
    );
    if (hit) {
      // The search answer has no year or featured artists.
      const full = await deezerTrack(hit.deezerId).catch(() => null);
      return full ? { ...full, rank: hit.rank } : hit;
    }
    if (!firstArtist) return null;
    return brainzMatch({ title, artist: firstArtist, duration }).catch(
      () => null,
    );
  });
}

// The album's cover, 1000 px or larger: Deezer, else the Cover Art Archive.
export function albumArtUrl({ artist, album }) {
  const firstArtist = names(artist)[0] || "";
  if (!loose(album)) return Promise.resolve(null);
  return remembered(
    `albumart:${loose(album)}|${firstArtist}`,
    30 * DAY,
    async () => {
      // Deezer's album search takes no advanced form.
      const q = `${loose(album)} ${firstArtist}`.trim();
      const body = await getJson(
        `https://api.deezer.com/search/album?limit=10&q=${encodeURIComponent(q)}`,
        deezerQueue,
      ).catch(() => null);
      const hit = (body?.data ?? []).find(
        (a) =>
          loose(a.title) === loose(album) &&
          (!firstArtist || shareArtist(a.artist?.name, firstArtist)),
      );
      if (hit?.cover_xl) return hit.cover_xl;
      if (!firstArtist) return null;
      const mb = await getJson(
        `https://musicbrainz.org/ws/2/release-group?fmt=json&limit=5&query=${encodeURIComponent(
          `releasegroup:${quote(loose(album))} AND artist:${quote(firstArtist)}`,
        )}`,
        brainzQueue,
      ).catch(() => null);
      const group = (mb?.["release-groups"] ?? []).find(
        (g) => loose(g.title) === loose(album),
      );
      return group
        ? `https://coverartarchive.org/release-group/${group.id}/front-1200`
        : null;
    },
  );
}
