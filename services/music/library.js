// The Music page's library on 55GMS accounts (docs/music.md, "Library"):
// playlists, liked songs, saved albums, followed artists and history, in the
// tables of services/music/librarySchema.js. Raw SQL. Every function takes
// the signed-in account's uuid first and touches only that account's rows.
import crypto from "node:crypto";
import { QueryTypes } from "sequelize";
import { sequelize } from "../../models/index.js";
import * as store from "./store.js";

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
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw fail(404, "not_found");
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
    covers,
    sourceId: row.source_id ?? null,
    updatedAt: row.updated_at,
  };
}

const PLAYLIST_COLUMNS = `p.id, p.name, p.source_id, p.updated_at,
  (SELECT count(*) FROM music_playlist_tracks t WHERE t.playlist_id = p.id) AS count,
  (SELECT json_agg(x.cover ORDER BY x.position) FROM (
     SELECT snapshot->>'cover' AS cover, position FROM music_playlist_tracks t
     WHERE t.playlist_id = p.id AND snapshot->>'cover' <> ''
     ORDER BY position LIMIT 20) x) AS covers`;

export async function summary(uuid) {
  const [playlists, [counts]] = await Promise.all([
    select(
      `SELECT ${PLAYLIST_COLUMNS} FROM music_playlists p
       WHERE p.user_uuid = :uuid ORDER BY p.position, p.created_at DESC`,
      { uuid },
    ),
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
    playlist: playlistRow(row),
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
}

async function touchPlaylist(id, transaction) {
  await run(
    `UPDATE music_playlists SET updated_at = now() WHERE id = :id`,
    { id },
    transaction,
  );
}

// rows: [{track, missing}] already cleaned.
export async function createPlaylist(uuid, name, rows = [], sourceId = null) {
  const clean = playlistName(name);
  if (rows.length > LIMITS.tracksPerPlaylist)
    throw fail(413, "too_many_tracks");
  return sequelize.transaction(async (transaction) => {
    // One account's playlists are counted and added to one at a time.
    await run(
      `SELECT pg_advisory_xact_lock(hashtext('music-playlists:' || :uuid))`,
      { uuid },
      transaction,
    );
    const [{ count, top }] = await select(
      `SELECT count(*) AS count, COALESCE(min(position), 0) AS top
       FROM music_playlists WHERE user_uuid = :uuid`,
      { uuid },
      transaction,
    );
    if (Number(count) >= LIMITS.playlists)
      throw fail(409, "too_many_playlists");
    const id = crypto.randomUUID();
    await run(
      `INSERT INTO music_playlists (id, user_uuid, name, position, source_id)
       VALUES (:id, :uuid, :name, :position, :sourceId)`,
      { id, uuid, name: clean, position: Number(top) - 1, sourceId },
      transaction,
    );
    for (let i = 0; i < rows.length; i += 500) {
      await append(id, rows.slice(i, i + 500), transaction);
    }
    return { id };
  });
}

export async function renamePlaylist(uuid, id, name) {
  const clean = playlistName(name);
  const [, meta] = await run(
    `UPDATE music_playlists SET name = :name, updated_at = now()
     WHERE id = :id AND user_uuid = :uuid`,
    { id: playlistId(id), uuid, name: clean },
  );
  if (!meta?.rowCount) throw fail(404, "not_found");
  return { id, name: clean };
}

export async function deletePlaylist(uuid, id) {
  const [, meta] = await run(
    `DELETE FROM music_playlists WHERE id = :id AND user_uuid = :uuid`,
    { id: playlistId(id), uuid },
  );
  if (!meta?.rowCount) throw fail(404, "not_found");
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

export async function removeTrack(uuid, id, position) {
  const at = Number(position);
  if (!Number.isInteger(at) || at < 0) throw fail(400, "bad_position");
  return sequelize.transaction(async (transaction) => {
    const playlist = await ownPlaylist(uuid, id, transaction, true);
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

export async function moveTrack(uuid, id, from, to) {
  const a = Number(from);
  const b = Number(to);
  if (![a, b].every((n) => Number.isInteger(n) && n >= 0)) {
    throw fail(400, "bad_position");
  }
  return sequelize.transaction(async (transaction) => {
    const playlist = await ownPlaylist(uuid, id, transaction, true);
    const count = Number(playlist.count);
    if (a >= count || b >= count) throw fail(400, "bad_position");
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
  // A liked song stays on this server's disk for good (docs/music.md).
  store.markPermanent("audio", t.id).catch(() => {});
  store.markPermanent("meta", `v2:track:${t.id}`).catch(() => {});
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
