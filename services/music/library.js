// The Music page's library on 55GMS accounts (docs/music.md, "Library"):
// playlists, liked songs, saved albums, followed artists and history, in the
// tables of services/music/librarySchema.js. Raw SQL. Every function takes
// the signed-in account's uuid first, except public share reads.
import crypto from "node:crypto";
import { QueryTypes } from "sequelize";
import { sequelize } from "../../models/index.js";
import * as store from "./store.js";
import { orElse } from "./youtubeGuard.js";
import { warmCovers } from "./covers.js";
import {
  customCoverUrl,
  dropCover,
  keepCover,
  readCover,
} from "./customCovers.js";

export const LIMITS = {
  playlists: 200,
  tracksPerPlaylist: 5000,
  likes: 10000,
  history: 200,
  albums: 2000,
  artists: 2000,
  addAtOnce: 500,
};

const fail = (status, error, message = error) =>
  Object.assign(new Error(message), { status, code: error });

const select = (sql, replacements, transaction) =>
  sequelize.query(sql, { replacements, type: QueryTypes.SELECT, transaction });
const run = (sql, replacements, transaction) =>
  sequelize.query(sql, { replacements, transaction });

// --- snapshots -------------------------------------------------------------------

const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;
const BROWSE_ID = /^[A-Za-z0-9_-]{2,64}$/;

const str = (value, max = 300) =>
  typeof value === "string" ? value.slice(0, max) : "";
const coverUrl = (value) =>
  typeof value === "string" &&
  value.startsWith("/api/music/cover/") &&
  !value.includes("..") &&
  value.length <= 200 &&
  /^[\w/.-]+$/.test(value)
    ? value
    : "";

// The fields a saved track keeps, checked. `legacy` allows the id of an
// imported song nothing matched ("legacy:<old id>").
export function cleanTrack(t, { legacy = false } = {}) {
  if (!t || typeof t !== "object") throw fail(400, "bad_track");
  const id = String(t.id ?? "");
  const legacyId = legacy && /^legacy:[\w:.-]{1,100}$/.test(id);
  if (!VIDEO_ID.test(id) && !legacyId) throw fail(400, "bad_track");
  const artists = Array.isArray(t.artists)
    ? t.artists.slice(0, 10).map((a) => ({
        id: BROWSE_ID.test(String(a?.id ?? "")) ? String(a.id) : null,
        name: str(a?.name, 200),
      }))
    : [];
  return {
    id,
    title: str(t.title),
    artist: str(t.artist),
    artistId: BROWSE_ID.test(String(t.artistId ?? "")) ? t.artistId : null,
    artists,
    album: str(t.album),
    albumId: BROWSE_ID.test(String(t.albumId ?? "")) ? t.albumId : null,
    duration:
      Number.isFinite(Number(t.duration)) && Number(t.duration) >= 0
        ? Math.min(Math.round(Number(t.duration)), 24 * 3600)
        : 0,
    cover: coverUrl(t.cover),
    art: coverUrl(t.art),
    explicit: Boolean(t.explicit),
  };
}

function cleanAlbum(a, id) {
  if (!a || typeof a !== "object") throw fail(400, "bad_album");
  return {
    id,
    title: str(a.title),
    artist: str(a.artist),
    artistId: BROWSE_ID.test(String(a.artistId ?? "")) ? a.artistId : null,
    year: str(a.year, 8),
    type: a.type === "single" ? "single" : "album",
    cover: coverUrl(a.cover),
    art: coverUrl(a.art),
  };
}

function cleanArtist(a, id) {
  if (!a || typeof a !== "object") throw fail(400, "bad_artist");
  return { id, name: str(a.name), cover: coverUrl(a.cover) };
}

export function playlistName(value) {
  const name = String(value ?? "")
    .replace(/\s+/g, " ")
    .trim();
  if (!name || name.length > 100) throw fail(400, "bad_name");
  return name;
}

function browseId(value) {
  const id = String(value ?? "");
  if (!BROWSE_ID.test(id)) throw fail(400, "bad_id");
  return id;
}

function playlistId(value) {
  const id = String(value ?? "");
  if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id))
    throw fail(404, "not_found");
  return id.toLowerCase();
}

// --- playlists --------------------------------------------------------------------

function playlistRow(row) {
  const covers = [];
  for (const c of row.covers ?? []) {
    if (c && !covers.includes(c)) covers.push(c);
    if (covers.length === 4) break;
  }
  return {
    id: row.id,
    name: row.name,
    count: Number(row.count),
    covers: row.cover_id ? [customCoverUrl(row.cover_id)] : covers,
    customCover: Boolean(row.cover_id),
    // What shows if the uploaded cover is removed.
    ...(row.cover_id && { songCovers: covers }),
    description: row.description,
    sourceId: row.source_id ?? null,
    updatedAt: row.updated_at,
    shareToken: row.share_token ?? null,
  };
}

const PLAYLIST_COLUMNS = `p.id, p.name, p.description, p.cover_id, p.source_id, p.updated_at,
  (SELECT token FROM music_shares WHERE playlist_id = p.id) AS share_token,
  (SELECT count(*) FROM music_playlist_tracks t WHERE t.playlist_id = p.id) AS count,
  (SELECT json_agg(x.cover ORDER BY x.position) FROM (
     SELECT snapshot->>'cover' AS cover, position FROM music_playlist_tracks t
     WHERE t.playlist_id = p.id AND snapshot->>'cover' <> ''
     ORDER BY position LIMIT 20) x) AS covers`;

export async function summary(uuid) {
  const [playlists, saved, [counts]] = await Promise.all([
    select(
      `SELECT ${PLAYLIST_COLUMNS} FROM music_playlists p
       WHERE p.user_uuid = :uuid ORDER BY p.position, p.created_at DESC`,
      { uuid },
    ),
    savedPlaylists(uuid),
    select(
      `SELECT
         (SELECT count(*) FROM music_likes WHERE user_uuid = :uuid) AS liked,
         (SELECT count(*) FROM music_saved_albums WHERE user_uuid = :uuid) AS albums,
         (SELECT count(*) FROM music_followed_artists WHERE user_uuid = :uuid) AS artists`,
      { uuid },
    ),
  ]);
  return {
    playlists: playlists.map(playlistRow),
    saved,
    liked: { count: Number(counts.liked) },
    albums: Number(counts.albums),
    artists: Number(counts.artists),
  };
}

async function ownPlaylist(uuid, id, transaction, lock = false) {
  const [row] = await select(
    `SELECT ${PLAYLIST_COLUMNS} FROM music_playlists p
     WHERE p.id = :id AND p.user_uuid = :uuid${lock ? " FOR UPDATE" : ""}`,
    { id: playlistId(id), uuid },
    transaction,
  );
  if (!row) throw fail(404, "not_found");
  return row;
}

export async function getPlaylist(uuid, id) {
  const row = await ownPlaylist(uuid, id);
  const tracks = await select(
    `SELECT position, snapshot, added_at, missing FROM music_playlist_tracks
     WHERE playlist_id = :id ORDER BY position`,
    { id: row.id },
  );
  return {
    playlist: { ...playlistRow(row), owned: true },
    tracks: tracks.map((t) => ({
      position: t.position,
      track: t.snapshot,
      addedAt: t.added_at,
      missing: t.missing,
    })),
  };
}

// Inserts rows at the end of a playlist, in one statement.
async function append(playlist, rows, transaction) {
  if (!rows.length) return;
  const [{ next }] = await select(
    `SELECT COALESCE(max(position) + 1, 0) AS next FROM music_playlist_tracks
     WHERE playlist_id = :playlist`,
    { playlist },
    transaction,
  );
  const values = [];
  const replacements = { playlist };
  rows.forEach((row, i) => {
    replacements[`p${i}`] = Number(next) + i;
    replacements[`t${i}`] = row.track.id;
    replacements[`s${i}`] = JSON.stringify(row.track);
    replacements[`m${i}`] = Boolean(row.missing);
    values.push(`(:playlist, :p${i}, :t${i}, CAST(:s${i} AS jsonb), :m${i})`);
  });
  await run(
    `INSERT INTO music_playlist_tracks (playlist_id, position, track_id, snapshot, missing)
     VALUES ${values.join(", ")}`,
    replacements,
    transaction,
  );
  warmCovers(rows.map((row) => row.track));
}

async function touchPlaylist(id, transaction) {
  await run(
    `UPDATE music_playlists SET revision = revision + 1, updated_at = now() WHERE id = :id`,
    { id },
    transaction,
  );
}

const playlistDescription = (value) =>
  String(value ?? "")
    .trim()
    .slice(0, 500);

// One account's playlists are counted, added to and given covers one at a time.
const lockPlaylists = (uuid, transaction) =>
  run(
    `SELECT pg_advisory_xact_lock(hashtext('music-playlists:' || :uuid))`,
    { uuid },
    transaction,
  );

// rows: [{track, missing}] already cleaned.
export async function createPlaylist(
  uuid,
  name,
  rows = [],
  sourceId = null,
  options = {},
) {
  const description = playlistDescription(options.description);
  const clean = playlistName(name);
  if (rows.length > LIMITS.tracksPerPlaylist)
    throw fail(413, "too_many_tracks");
  const cover = options.cover == null ? null : await readCover(options.cover);
  return sequelize.transaction(async (transaction) => {
    await lockPlaylists(uuid, transaction);
    const [{ count, top }] = await select(
      `SELECT count(*) AS count, COALESCE(min(position), 0) AS top
       FROM music_playlists WHERE user_uuid = :uuid`,
      { uuid },
      transaction,
    );
    if (Number(count) >= LIMITS.playlists)
      throw fail(409, "too_many_playlists");
    const id = crypto.randomUUID();
    if (cover) await keepCover(uuid, cover, id, transaction);
    await run(
      `INSERT INTO music_playlists (id, user_uuid, name, position, source_id, description, cover_id)
       VALUES (:id, :uuid, :name, :position, :sourceId, :description, :coverId)`,
      {
        id,
        uuid,
        name: clean,
        position: Number(top) - 1,
        sourceId,
        description,
        coverId: cover?.id ?? null,
      },
      transaction,
    );
    for (let i = 0; i < rows.length; i += 500) {
      await append(id, rows.slice(i, i + 500), transaction);
    }
    const shareToken =
      options.shareByLink === true
        ? await setLink(id, true, transaction)
        : null;
    return {
      id,
      shareToken,
      ...(cover && { covers: [customCoverUrl(cover.id)] }),
    };
  });
}

// options.cover: a data URL sets it, null removes it, undefined keeps it.
export async function editPlaylist(uuid, id, options) {
  const clean = playlistName(options.name);
  const cover = options.cover == null ? null : await readCover(options.cover);
  const changesCover = options.cover !== undefined;
  let before = null;
  const saved = await sequelize.transaction(async (transaction) => {
    if (cover) await lockPlaylists(uuid, transaction);
    const playlist = await ownPlaylist(uuid, id, transaction, true);
    before = playlist.cover_id;
    const coverId = changesCover ? (cover?.id ?? null) : before;
    if (cover) await keepCover(uuid, cover, playlist.id, transaction);
    await run(
      `UPDATE music_playlists SET name = :name,
       description = COALESCE(:description, description),
       cover_id = :coverId,${changesCover ? " cover = NULL," : ""}
       revision = revision + 1, updated_at = now()
     WHERE id = :id AND user_uuid = :uuid`,
      {
        id: playlist.id,
        uuid,
        name: clean,
        coverId,
        description:
          options.description === undefined
            ? null
            : playlistDescription(options.description),
      },
      transaction,
    );
    const shareToken =
      typeof options.shareByLink === "boolean"
        ? await setLink(playlist.id, options.shareByLink, transaction)
        : playlist.share_token;
    const { covers, customCover, songCovers } = playlistRow({
      ...playlist,
      cover_id: coverId,
    });
    return { id, name: clean, shareToken, covers, customCover, songCovers };
  });
  if (changesCover && before !== cover?.id) await dropCover(before);
  return saved;
}

export async function deletePlaylist(uuid, id) {
  const [rows] = await run(
    `DELETE FROM music_playlists WHERE id = :id AND user_uuid = :uuid
     RETURNING cover_id`,
    { id: playlistId(id), uuid },
  );
  if (!rows.length) throw fail(404, "not_found");
  await dropCover(rows[0].cover_id);
  return { ok: true };
}

export async function addTracks(uuid, id, tracks) {
  if (!Array.isArray(tracks) || !tracks.length) throw fail(400, "bad_track");
  if (tracks.length > LIMITS.addAtOnce) throw fail(413, "too_many_tracks");
  const rows = tracks.map((t) => ({ track: cleanTrack(t) }));
  return sequelize.transaction(async (transaction) => {
    const playlist = await ownPlaylist(uuid, id, transaction, true);
    if (Number(playlist.count) + rows.length > LIMITS.tracksPerPlaylist) {
      throw fail(409, "playlist_full");
    }
    await append(playlist.id, rows, transaction);
    await touchPlaylist(playlist.id, transaction);
    return { count: Number(playlist.count) + rows.length };
  });
}

// The song a client means at a position, when it says: another edit (a
// second tab, a quick second click) may have moved it since the client last
// read the playlist. 409 then, so the client reloads instead of touching the
// wrong song.
async function expectTrack(playlistId, at, track, transaction) {
  if (track == null || track === "") return;
  const [rows] = await run(
    `SELECT track_id FROM music_playlist_tracks
     WHERE playlist_id = :id AND position = :at`,
    { id: playlistId, at },
    transaction,
  );
  if (!rows.length) throw fail(404, "not_found");
  if (rows[0].track_id !== String(track)) throw fail(409, "playlist_changed");
}

export async function removeTrack(uuid, id, position, track) {
  const at = Number(position);
  if (!Number.isInteger(at) || at < 0) throw fail(400, "bad_position");
  return sequelize.transaction(async (transaction) => {
    const playlist = await ownPlaylist(uuid, id, transaction, true);
    await expectTrack(playlist.id, at, track, transaction);
    const [, meta] = await run(
      `DELETE FROM music_playlist_tracks WHERE playlist_id = :id AND position = :at`,
      { id: playlist.id, at },
      transaction,
    );
    if (!meta?.rowCount) throw fail(404, "not_found");
    // Positions stay dense: everything after moves up one. Shifted through
    // negatives first so the primary key never sees two rows at once.
    await run(
      `UPDATE music_playlist_tracks SET position = -position
       WHERE playlist_id = :id AND position > :at`,
      { id: playlist.id, at },
      transaction,
    );
    await run(
      `UPDATE music_playlist_tracks SET position = -position - 1
       WHERE playlist_id = :id AND position < 0`,
      { id: playlist.id },
      transaction,
    );
    await touchPlaylist(playlist.id, transaction);
    return { count: Number(playlist.count) - 1 };
  });
}

export async function moveTrack(uuid, id, from, to, track) {
  const a = Number(from);
  const b = Number(to);
  if (![a, b].every((n) => Number.isInteger(n) && n >= 0)) {
    throw fail(400, "bad_position");
  }
  return sequelize.transaction(async (transaction) => {
    const playlist = await ownPlaylist(uuid, id, transaction, true);
    const count = Number(playlist.count);
    if (a >= count || b >= count) throw fail(400, "bad_position");
    await expectTrack(playlist.id, a, track, transaction);
    if (a === b) return { ok: true };
    // The moved row parks at -1, the rows between shift by one (through
    // negatives, so no two rows share a position), then it lands at `to`.
    await run(
      `UPDATE music_playlist_tracks SET position = -1
       WHERE playlist_id = :id AND position = :a`,
      { id: playlist.id, a },
      transaction,
    );
    const [lo, hi, step] = a < b ? [a + 1, b, -1] : [b, a - 1, 1];
    await run(
      `UPDATE music_playlist_tracks SET position = -(position + :step) - 2
       WHERE playlist_id = :id AND position BETWEEN :lo AND :hi`,
      { id: playlist.id, lo, hi, step },
      transaction,
    );
    await run(
      `UPDATE music_playlist_tracks SET position = -position - 2
       WHERE playlist_id = :id AND position < -1`,
      { id: playlist.id },
      transaction,
    );
    await run(
      `UPDATE music_playlist_tracks SET position = :b
       WHERE playlist_id = :id AND position = -1`,
      { id: playlist.id, b },
      transaction,
    );
    await touchPlaylist(playlist.id, transaction);
    return { ok: true };
  });
}

// --- likes ---------------------------------------------------------------------------

export async function like(uuid, track) {
  const t = cleanTrack(track);
  await sequelize.transaction(async (transaction) => {
    const [{ count }] = await select(
      `SELECT count(*) AS count FROM music_likes WHERE user_uuid = :uuid`,
      { uuid },
      transaction,
    );
    if (Number(count) >= LIMITS.likes) throw fail(409, "too_many_likes");
    await run(
      `INSERT INTO music_likes (user_uuid, track_id, snapshot)
       VALUES (:uuid, :id, CAST(:snapshot AS jsonb))
       ON CONFLICT (user_uuid, track_id) DO UPDATE SET snapshot = EXCLUDED.snapshot`,
      { uuid, id: t.id, snapshot: JSON.stringify(t) },
      transaction,
    );
  });
  warmCovers([t]);
  // A liked song stays on this server's disk for good (docs/music.md).
  store.markPermanent("audio", t.id).catch(() => {});
  store.markPermanent("meta", `v2:track:${t.id}`).catch(() => {});
  store.markPermanent("meta", `v3:lyrics:${t.id}`).catch(() => {});
  return { liked: true };
}

export async function unlike(uuid, trackId) {
  await run(
    `DELETE FROM music_likes WHERE user_uuid = :uuid AND track_id = :id`,
    { uuid, id: String(trackId ?? "").slice(0, 255) },
  );
  return { liked: false };
}

export async function liked(uuid, { before, limit = 100 } = {}) {
  const n = Math.min(Math.max(Number(limit) || 100, 1), 500);
  const when = before && !Number.isNaN(Date.parse(before)) ? before : null;
  const rows = await select(
    `SELECT snapshot, liked_at FROM music_likes WHERE user_uuid = :uuid
     ${when ? "AND liked_at < :before" : ""}
     ORDER BY liked_at DESC LIMIT :n`,
    { uuid, before: when, n },
  );
  return {
    tracks: rows.map((r) => ({ track: r.snapshot, likedAt: r.liked_at })),
    next: rows.length === n ? rows.at(-1).liked_at : null,
  };
}

// Just the ids, so pages can mark liked songs.
export async function likedIds(uuid) {
  const rows = await select(
    `SELECT track_id FROM music_likes WHERE user_uuid = :uuid`,
    { uuid },
  );
  return { ids: rows.map((r) => r.track_id) };
}

// --- albums and artists --------------------------------------------------------------

export async function saveAlbum(uuid, id, album) {
  const albumId = browseId(id);
  const snapshot = cleanAlbum(album, albumId);
  await saveCapped(
    "music_saved_albums",
    "album_id",
    LIMITS.albums,
    uuid,
    albumId,
    snapshot,
  );
  return { saved: true };
}

export async function unsaveAlbum(uuid, id) {
  await run(
    `DELETE FROM music_saved_albums WHERE user_uuid = :uuid AND album_id = :id`,
    { uuid, id: String(id ?? "").slice(0, 255) },
  );
  return { saved: false };
}

export async function followArtist(uuid, id, artist) {
  const artistId = browseId(id);
  const snapshot = cleanArtist(artist, artistId);
  await saveCapped(
    "music_followed_artists",
    "artist_id",
    LIMITS.artists,
    uuid,
    artistId,
    snapshot,
  );
  return { following: true };
}

export async function unfollowArtist(uuid, id) {
  await run(
    `DELETE FROM music_followed_artists WHERE user_uuid = :uuid AND artist_id = :id`,
    { uuid, id: String(id ?? "").slice(0, 255) },
  );
  return { following: false };
}

async function saveCapped(table, column, max, uuid, id, snapshot) {
  await sequelize.transaction(async (transaction) => {
    const [{ count }] = await select(
      `SELECT count(*) AS count FROM ${table} WHERE user_uuid = :uuid`,
      { uuid },
      transaction,
    );
    if (Number(count) >= max) throw fail(409, "too_many");
    await run(
      `INSERT INTO ${table} (user_uuid, ${column}, snapshot)
       VALUES (:uuid, :id, CAST(:snapshot AS jsonb))
       ON CONFLICT (user_uuid, ${column}) DO UPDATE SET snapshot = EXCLUDED.snapshot`,
      { uuid, id, snapshot: JSON.stringify(snapshot) },
      transaction,
    );
  });
}

export async function collection(uuid) {
  const [albums, artists] = await Promise.all([
    select(
      `SELECT snapshot FROM music_saved_albums WHERE user_uuid = :uuid
       ORDER BY saved_at DESC LIMIT 2000`,
      { uuid },
    ),
    select(
      `SELECT snapshot FROM music_followed_artists WHERE user_uuid = :uuid
       ORDER BY followed_at DESC LIMIT 2000`,
      { uuid },
    ),
  ]);
  return {
    albums: albums.map((r) => r.snapshot),
    artists: artists.map((r) => r.snapshot),
  };
}

// --- history -------------------------------------------------------------------------

export async function addHistory(uuid, track) {
  const t = cleanTrack(track);
  await sequelize.transaction(async (transaction) => {
    await run(
      `INSERT INTO music_history (user_uuid, track_id, snapshot)
       VALUES (:uuid, :id, CAST(:snapshot AS jsonb))`,
      { uuid, id: t.id, snapshot: JSON.stringify(t) },
      transaction,
    );
    await run(
      `DELETE FROM music_history WHERE user_uuid = :uuid AND id NOT IN (
         SELECT id FROM music_history WHERE user_uuid = :uuid
         ORDER BY played_at DESC, id DESC LIMIT :keep)`,
      { uuid, keep: LIMITS.history },
      transaction,
    );
  });
  return { ok: true };
}

// The most recent plays, one row per song.
export async function history(uuid, limit = 50) {
  const n = Math.min(Math.max(Number(limit) || 50, 1), LIMITS.history);
  const rows = await select(
    `SELECT snapshot, played_at FROM (
       SELECT DISTINCT ON (track_id) snapshot, played_at, track_id
       FROM music_history WHERE user_uuid = :uuid
       ORDER BY track_id, played_at DESC) x
     ORDER BY played_at DESC LIMIT :n`,
    { uuid, n },
  );
  return {
    tracks: rows.map((r) => ({ track: r.snapshot, playedAt: r.played_at })),
  };
}

// --- import from the old player ------------------------------------------------------

function legacyArtist(t) {
  if (typeof t?.artist === "string") return t.artist;
  return (
    t?.artist?.name ??
    (Array.isArray(t?.artists)
      ? t.artists.map((a) => a?.name ?? a).join(", ")
      : "") ??
    ""
  );
}

// The old player kept each playlist song as { id, addedAt, track }, with the
// song itself under track. Older entries may be the bare song.
function legacyEntry(t) {
  if (t && typeof t === "object" && t.track && typeof t.track === "object") {
    return { ...t.track, id: t.track.id ?? t.id };
  }
  return t;
}

function legacyAlbum(t) {
  return typeof t?.album === "string" ? t.album : (t?.album?.title ?? "");
}

// A song from the old player's playlists as a track on YouTube: YouTube-era
// entries are used as they are; TIDAL-era ones are searched by title and
// artist, and taken when the title matches and the length is within 8 s.
export async function matchLegacy(t) {
  if (!t || typeof t !== "object") return null;
  if (VIDEO_ID.test(String(t.id ?? ""))) {
    try {
      return cleanTrack({
        ...t,
        artist: legacyArtist(t),
        album: legacyAlbum(t),
      });
    } catch {
      return null;
    }
  }
  const title = str(t.title);
  if (!title) return null;
  const { searchAll } = await import("./search.js");
  const { loose } = await import("./catalog.js");
  const found = await searchAll(`${title} ${legacyArtist(t)}`.trim()).catch(
    orElse(null),
  );
  const duration = Number(t.duration) || 0;
  const near = (s) =>
    !duration || !s.duration || Math.abs(s.duration - duration) <= 8;
  // A result that came without its length is checked again once filled in.
  for (const s of found?.tracks ?? []) {
    if (loose(s.title) !== loose(title) || !near(s)) continue;
    const full = await completeTrack(s);
    if (near(full)) return cleanTrack(full);
  }
  return null;
}

// A track with no album or length, filled in from YouTube Music: the same
// song in a songs search for its title and artist, else its own page
// (ytmusic.youtubeTrack). YouTube's album, not the catalogue's, so the name
// goes with the album id. Only the missing fields change; with the album
// come its id and cover. A song that has no album, or a lookup that fails,
// is given back as it was.
export async function completeTrack(t) {
  if (!t || (str(t.album) && Number(t.duration) > 0)) return t;
  if (!VIDEO_ID.test(String(t.id ?? ""))) return t;
  const ytmusic = await import("./ytmusic.js");
  const query = `${str(t.title)} ${str(t.artist)}`.trim();
  const songs = query
    ? await ytmusic
        .search(query, "songs")
        .then((r) => r.tracks)
        .catch(() => [])
    : [];
  const full =
    songs.find((s) => s.id === t.id && (s.album || s.duration)) ??
    (await ytmusic.youtubeTrack(t.id).catch(() => null));
  if (!full) return t;
  const out = { ...t };
  if (!str(out.album) && str(full.album)) {
    out.album = full.album;
    out.albumId = full.albumId ?? out.albumId ?? null;
    if (full.cover) out.cover = full.cover;
    if (full.art) out.art = full.art;
  }
  if (!(Number(out.duration) > 0) && Number(full.duration) > 0) {
    out.duration = full.duration;
  }
  return out;
}

// A song or lookup that fails is null, but while YouTube is paused the whole
// import stops rather than save every song as missing (orElse).
async function mapLimited(list, n, fn) {
  const out = new Array(list.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(n, list.length) }, async () => {
      while (next < list.length) {
        const i = next++;
        out[i] = await fn(list[i]).catch(orElse(null));
      }
    }),
  );
  return out;
}

// One old playlist into the account, once: running it again with the same
// sourceId returns the playlist already imported.
// Accounts whose import is matching songs right now (this worker): one at a
// time, so a client that gave up and retried does not search twice.
const importing = new Set();

// `charge` is called before a new matching pass (not for one already
// imported) and throws when the account has used its import budget.
export async function importPlaylist(
  uuid,
  { sourceId, name, tracks },
  { charge } = {},
) {
  const source = String(sourceId ?? "").slice(0, 255);
  if (!source) throw fail(400, "bad_source");
  const list = Array.isArray(tracks)
    ? tracks.slice(0, LIMITS.tracksPerPlaylist).map(legacyEntry)
    : [];
  const [existing] = await select(
    `SELECT p.id,
       (SELECT count(*) FROM music_playlist_tracks t WHERE t.playlist_id = p.id AND NOT t.missing) AS matched,
       (SELECT count(*) FROM music_playlist_tracks t WHERE t.playlist_id = p.id AND t.missing) AS missing,
       (SELECT count(*) FROM music_playlist_tracks t WHERE t.playlist_id = p.id
          AND COALESCE(t.snapshot->>'title', '') <> '') AS titled
     FROM music_playlists p WHERE p.user_uuid = :uuid AND p.source_id = :source`,
    { uuid, source },
  );
  // An earlier import that read the old player's entries wrongly saved every
  // song without a title. Such a playlist is filled again from this import;
  // any other imported playlist is left as the account has it now.
  const broken =
    existing &&
    Number(existing.titled) === 0 &&
    Number(existing.matched) + Number(existing.missing) > 0 &&
    list.some((t) => str(t?.title));
  if (existing && !broken) {
    return {
      id: existing.id,
      matched: Number(existing.matched),
      missing: Number(existing.missing),
      existed: true,
    };
  }
  if (importing.has(uuid)) throw fail(429, "import_busy");
  await charge?.();
  importing.add(uuid);
  let matches;
  try {
    matches = await mapLimited(list, 4, matchLegacy);
  } finally {
    importing.delete(uuid);
  }
  const rows = list.map((t, i) => {
    if (matches[i]) return { track: matches[i] };
    return {
      missing: true,
      track: cleanTrack(
        {
          id: `legacy:${String(t?.id ?? i).slice(0, 90)}`,
          title: t?.title,
          artist: legacyArtist(t),
          album: legacyAlbum(t),
          duration: t?.duration,
        },
        { legacy: true },
      ),
    };
  });
  if (broken) {
    await sequelize.transaction(async (transaction) => {
      await ownPlaylist(uuid, existing.id, transaction, true);
      await run(
        `DELETE FROM music_playlist_tracks WHERE playlist_id = :id`,
        { id: existing.id },
        transaction,
      );
      for (let i = 0; i < rows.length; i += 500) {
        await append(existing.id, rows.slice(i, i + 500), transaction);
      }
      await touchPlaylist(existing.id, transaction);
    });
    const matched = rows.filter((r) => !r.missing).length;
    return {
      id: existing.id,
      matched,
      missing: rows.length - matched,
      repaired: true,
    };
  }
  let name_ = String(name ?? "").trim() || "Imported playlist";
  if (name_.length > 100) name_ = name_.slice(0, 100);
  try {
    const { id } = await createPlaylist(uuid, name_, rows, source);
    const matched = rows.filter((r) => !r.missing).length;
    return { id, matched, missing: rows.length - matched };
  } catch (error) {
    // Two imports of one playlist at once: the second finds the first's.
    if (/unique/i.test(String(error?.message))) {
      return importPlaylist(uuid, { sourceId, name, tracks: [] });
    }
    throw error;
  }
}

// The old player's recent albums and artists, saved and followed when they
// are found on YouTube Music.
export async function importRecent(uuid, { albums, artists }) {
  const ytmusic = await import("./ytmusic.js");
  const { loose } = await import("./catalog.js");
  const albumList = Array.isArray(albums) ? albums.slice(0, 50) : [];
  const artistList = Array.isArray(artists) ? artists.slice(0, 50) : [];
  let savedAlbums = 0;
  let followed = 0;
  // Every lookup comes before the first save: the player runs a stopped import
  // again, which must not bring back what was removed in between.
  const albumHits = await mapLimited(albumList, 4, async (a) => {
    const title = str(a?.title);
    if (!title) return null;
    const artist = legacyArtist(a);
    const { albums: found } = await ytmusic.search(
      `${title} ${artist}`.trim(),
      "albums",
    );
    return found.find((x) => loose(x.title) === loose(title));
  });
  const artistHits = await mapLimited(artistList, 4, async (a) => {
    const name = str(a?.name ?? a?.title);
    if (!name) return null;
    const { artists: found } = await ytmusic.search(name, "artists");
    return found.find((x) => loose(x.name) === loose(name));
  });
  await mapLimited(albumHits.filter(Boolean), 4, async (hit) => {
    await saveAlbum(uuid, hit.id, hit);
    savedAlbums++;
  });
  await mapLimited(artistHits.filter(Boolean), 4, async (hit) => {
    await followArtist(uuid, hit.id, hit);
    followed++;
  });
  return { albums: savedAlbums, artists: followed };
}

// --- import from other services ------------------------------------------------------

function artistNames(value) {
  return (Array.isArray(value) ? value : [value])
    .flatMap((n) =>
      String(n ?? "").split(/,|&| x | and | with |\bfeat\.?\b|\bft\.?\b/i),
    )
    .map((n) => n.trim().toLowerCase())
    .filter(Boolean);
}

// How well a YouTube Music song stands for a song from another service: 0 when
// it does not. The title must be the same (or one contain the other, with a
// shared artist), and the length close.
function score(candidate, wanted, loose) {
  const a = loose(candidate.title);
  const b = loose(wanted.title);
  if (!a || !b) return 0;
  const sameTitle = a === b;
  const nearTitle =
    !sameTitle &&
    Math.min(a.length, b.length) >= 3 &&
    (` ${a} `.includes(` ${b} `) || ` ${b} `.includes(` ${a} `));
  const theirs = new Set(
    artistNames(
      candidate.artists?.length
        ? candidate.artists.map((x) => x.name)
        : candidate.artist,
    ).map(loose),
  );
  const sharedArtist = artistNames(
    wanted.artists?.length ? wanted.artists : wanted.artist,
  )
    .map(loose)
    .some((n) => n && theirs.has(n));
  const diff =
    wanted.duration && candidate.duration
      ? Math.abs(candidate.duration - wanted.duration)
      : null;
  const closeLength = diff === null || diff <= 8;
  if (sameTitle && sharedArtist && (diff === null || diff <= 20)) {
    return 10 + (closeLength ? 3 : 0) - (diff ?? 0) / 10;
  }
  if (sameTitle && closeLength && diff !== null) return 6 - diff / 10;
  // SoundCloud uploads with no artist of their own: the same title is enough
  // when the length is within 15 s.
  if (wanted.loose && sameTitle && diff !== null && diff <= 15)
    return 4 - diff / 10;
  if (nearTitle && sharedArtist && closeLength) return 5 - (diff ?? 4) / 10;
  return 0;
}

function best(list, wanted, loose) {
  let top = null;
  let topScore = 0;
  for (const c of list ?? []) {
    if (!VIDEO_ID.test(String(c?.id ?? ""))) continue;
    const s = score(c, wanted, loose);
    if (s > topScore) {
      top = c;
      topScore = s;
    }
  }
  return top;
}

// One song from another service, found on YouTube Music: the songs search
// first (the real releases), then the full search, which also knows videos.
export async function matchSong(wanted) {
  if (wanted?.track) {
    try {
      return cleanTrack(wanted.track);
    } catch {}
  }
  if (!str(wanted?.title)) return null;
  const ytmusic = await import("./ytmusic.js");
  const { loose } = await import("./catalog.js");
  const { searchAll } = await import("./search.js");
  const tries = [wanted];
  if (wanted.alt && typeof wanted.alt === "object")
    tries.push({ ...wanted.alt, loose: wanted.loose });
  for (const want of tries) {
    const title = str(want.title);
    if (!title) continue;
    const firstArtist =
      artistNames(want.artists?.length ? want.artists : want.artist)[0] ?? "";
    const query = `${title} ${firstArtist}`.trim().slice(0, 200);
    const songs = await ytmusic
      .search(query.toLowerCase(), "songs")
      .then((r) => r.tracks)
      .catch(orElse([]));
    let hit = best(songs, want, loose);
    if (!hit) {
      const all = await searchAll(query).catch(orElse(null));
      hit = best(all?.tracks, want, loose);
    }
    if (hit) return cleanTrack(hit);
  }
  return null;
}

function importedRow(wanted, track) {
  if (track) return { track };
  const title = str(wanted?.title);
  const artist = Array.isArray(wanted?.artists)
    ? wanted.artists.map((a) => str(a, 200)).join(", ")
    : str(wanted?.artist);
  const key = crypto
    .createHash("sha1")
    .update(`${title}|${artist}`)
    .digest("hex")
    .slice(0, 16);
  return {
    missing: true,
    track: cleanTrack(
      {
        id: `legacy:imp-${key}`,
        title,
        artist,
        album: wanted?.album,
        duration: wanted?.duration,
      },
      { legacy: true },
    ),
  };
}

// Up to 25 songs at a time, so the page can show progress: each comes back as
// a row, found ({track}) or not ({missing: true, track}).
export async function matchImport(songs) {
  const list = Array.isArray(songs) ? songs.slice(0, 25) : [];
  const found = await mapLimited(list, 3, matchSong);
  return { rows: list.map((s, i) => importedRow(s, found[i])) };
}

// The playlist an account already imported from this source, if any.
export async function importedFrom(uuid, sourceId) {
  const source = String(sourceId ?? "").slice(0, 255);
  if (!source) return null;
  const [row] = await select(
    `SELECT id, name FROM music_playlists WHERE user_uuid = :uuid AND source_id = :source`,
    { uuid, source },
  );
  return row ? { id: row.id, name: row.name } : null;
}

// The matched rows saved as a new playlist. A source already imported returns
// that playlist instead; `replace` fills it again with these rows.
export async function saveImport(uuid, { sourceId, name, rows, replace }) {
  const source = String(sourceId ?? "").slice(0, 255);
  if (!/^[a-z]+:[a-z]+:[\w./:-]{1,200}$/.test(source))
    throw fail(400, "bad_source");
  if (!Array.isArray(rows) || !rows.length) throw fail(400, "no_tracks");
  if (rows.length > LIMITS.tracksPerPlaylist)
    throw fail(413, "too_many_tracks");
  const clean = rows.map((r) =>
    r?.missing
      ? { missing: true, track: cleanTrack(r.track, { legacy: true }) }
      : { track: cleanTrack(r?.track) },
  );
  const matched = clean.filter((r) => !r.missing).length;
  const existing = await importedFrom(uuid, source);
  if (existing && !replace) return { ...existing, existed: true };
  if (existing) {
    await sequelize.transaction(async (transaction) => {
      await ownPlaylist(uuid, existing.id, transaction, true);
      await run(
        `DELETE FROM music_playlist_tracks WHERE playlist_id = :id`,
        { id: existing.id },
        transaction,
      );
      for (let i = 0; i < clean.length; i += 500)
        await append(existing.id, clean.slice(i, i + 500), transaction);
      await touchPlaylist(existing.id, transaction);
    });
    return {
      id: existing.id,
      matched,
      missing: clean.length - matched,
      replaced: true,
    };
  }
  let title =
    String(name ?? "")
      .replace(/\s+/g, " ")
      .trim() || "Imported playlist";
  if (title.length > 100) title = title.slice(0, 100);
  try {
    const { id } = await createPlaylist(uuid, title, clean, source);
    return { id, matched, missing: clean.length - matched };
  } catch (error) {
    if (/unique/i.test(String(error?.message))) {
      const again = await importedFrom(uuid, source);
      if (again) return { ...again, existed: true };
    }
    throw error;
  }
}

// --- mixes ---------------------------------------------------------------------------

// Up to 5 mixes from the artists played most in the last 200 plays, each
// seeded with that artist's most played song. Opening one plays
// recommendations/<seed>.
export async function mixes(uuid) {
  const rows = await select(
    `SELECT track_id, snapshot FROM music_history WHERE user_uuid = :uuid
     ORDER BY played_at DESC LIMIT 200`,
    { uuid },
  );
  const artists = new Map();
  for (const { track_id: id, snapshot: t } of rows) {
    const name = t?.artists?.[0]?.name || t?.artist?.split(",")[0]?.trim();
    if (!name || !VIDEO_ID.test(id)) continue;
    const entry = artists.get(name) ?? {
      plays: 0,
      tracks: new Map(),
      others: new Set(),
    };
    entry.plays++;
    const seen = entry.tracks.get(id) ?? { count: 0, track: t };
    seen.count++;
    entry.tracks.set(id, seen);
    for (const a of t.artists ?? [])
      if (a?.name && a.name !== name) entry.others.add(a.name);
    artists.set(name, entry);
  }
  return {
    mixes: [...artists.entries()]
      .sort((a, b) => b[1].plays - a[1].plays)
      .slice(0, 5)
      .map(([name, entry]) => {
        const seed = [...entry.tracks.values()].sort(
          (a, b) => b.count - a.count,
        )[0];
        return {
          id: seed.track.id,
          title: `${name} Mix`,
          artists: [name, ...entry.others].slice(0, 3),
          cover: seed.track.art || seed.track.cover || "",
        };
      }),
  };
}

// --- unlisted playlists -----------------------------------------------------------

function shareToken(token) {
  if (!/^[\w-]{32}$/.test(token)) throw fail(404, "unavailable");
  return token;
}

// Caller holds the playlist row lock or just inserted the playlist.
async function setLink(id, enabled, transaction) {
  if (!enabled) {
    await run(
      "DELETE FROM music_shares WHERE playlist_id=:id",
      { id },
      transaction,
    );
    return null;
  }
  const [row] = await select(
    `INSERT INTO music_shares (playlist_id,token) VALUES (:id,:token)
 ON CONFLICT (playlist_id) DO UPDATE SET playlist_id=EXCLUDED.playlist_id
 RETURNING token`,
    { id, token: crypto.randomBytes(24).toString("base64url") },
    transaction,
  );
  return row.token;
}
export async function enableShare(uuid, id) {
  return sequelize.transaction(async (transaction) => {
    const playlist = await ownPlaylist(uuid, id, transaction, true);
    return { token: await setLink(playlist.id, true, transaction) };
  });
}
export async function stopSharing(uuid, id) {
  return sequelize.transaction(async (transaction) => {
    const playlist = await ownPlaylist(uuid, id, transaction, true);
    await setLink(playlist.id, false, transaction);
    return { ok: true };
  });
}

export async function saveShare(uuid, token, saved) {
  const params = { uuid, token: shareToken(token) };
  return sequelize.transaction(async (transaction) => {
    // Pin the share until the save commits. A concurrent DELETE either wins
    // first (unavailable), or cascades to the newly committed save.
    const [row] = await select(
      `SELECT p.user_uuid=:uuid AS owner FROM music_shares s
       JOIN music_playlists p ON p.id=s.playlist_id
       WHERE s.token=:token FOR KEY SHARE OF s`,
      params,
      transaction,
    );
    if (!row) throw fail(404, "unavailable");
    if (row.owner) throw fail(409, "own_playlist");
    await run(
      saved
        ? "INSERT INTO music_share_saves (token,user_uuid) VALUES (:token,:uuid) ON CONFLICT DO NOTHING"
        : "DELETE FROM music_share_saves WHERE token=:token AND user_uuid=:uuid",
      params,
      transaction,
    );
    return { saved };
  });
}

export async function savedPlaylists(uuid) {
  const rows = await select(
    `SELECT ${PLAYLIST_COLUMNS}, u.username, p.revision FROM music_share_saves v
     JOIN music_shares s ON s.token=v.token
     JOIN music_playlists p ON p.id=s.playlist_id
     JOIN users u ON u.uuid=p.user_uuid
     WHERE v.user_uuid=:uuid ORDER BY v.saved_at DESC`,
    { uuid },
  );
  return rows.map((row) => {
    const { name, count, covers, shareToken } = playlistRow(row);
    return {
      name,
      count,
      covers,
      token: shareToken,
      handle: row.username,
      revision: row.revision,
    };
  });
}

// One snapshot for access, revision and rows. Never expose owner UUIDs,
// source ids, import metadata or other listeners' saves.
export async function readShare(
  token,
  uuid = null,
  { preview, revision } = {},
) {
  const params = { token: shareToken(token), uuid };
  return sequelize.transaction(
    { isolationLevel: "REPEATABLE READ" },
    async (transaction) => {
      const [row] = await select(
        `SELECT p.id,p.name,p.revision,p.cover_id,u.username,
       COALESCE(p.user_uuid=:uuid,false) AS owner,
       EXISTS (SELECT 1 FROM music_share_saves v WHERE v.token=s.token AND v.user_uuid=:uuid) AS saved
       FROM music_shares s JOIN music_playlists p ON p.id=s.playlist_id
       JOIN users u ON u.uuid=p.user_uuid WHERE s.token=:token`,
        params,
        transaction,
      );
      if (!row) throw fail(404, "unavailable");
      const status = {
        revision: row.revision,
        handle: row.username,
        owner: row.owner,
        saved: row.saved,
      };
      if (revision === row.revision) return status;
      const [stats] = await select(
        `SELECT count(*) AS count, sum((snapshot->>'duration')::int) AS duration,
       array_agg(snapshot->>'cover' ORDER BY position) AS covers
       FROM music_playlist_tracks WHERE playlist_id=:id`,
        { id: row.id },
        transaction,
      );
      const tracks = await select(
        `SELECT entry_id, snapshot, missing FROM music_playlist_tracks
       WHERE playlist_id=:id ${preview === "1" ? "AND NOT missing" : ""}
       ORDER BY position ${preview === "1" ? "LIMIT 3" : ""}`,
        { id: row.id },
        transaction,
      );
      return {
        ...status,
        name: row.name,
        count: Number(stats.count),
        duration: Number(stats.duration),
        covers: playlistRow({ ...stats, cover_id: row.cover_id })
          .covers.map(coverUrl)
          .filter(Boolean),
        tracks: tracks.map(({ entry_id, snapshot, missing }) => {
          const track = cleanTrack(snapshot, { legacy: missing });
          const { title, artist, album, duration, cover } = track;
          return {
            entryId: entry_id,
            missing,
            track:
              preview === "1" || !uuid
                ? { title, artist, album, duration, cover }
                : track,
          };
        }),
      };
    },
  );
}
