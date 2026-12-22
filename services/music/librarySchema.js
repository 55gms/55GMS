// The tables behind the Music page's library on 55GMS accounts: playlists,
// liked songs, saved albums, followed artists and listening history. Only
// services/music/library.js reads and writes them, in raw SQL. The server
// creates them as it starts with the music feature on (index.js);
// setup-db.js and scripts/add-music-library.js do the same by hand. Every
// statement is safe to re-run.
//
// A snapshot is the track, album or artist as the API gave it (id, title,
// artist, artists, album, albumId, duration, cover, explicit), so a list
// renders with no lookup per item.

// The well-formed data URLs in the old cover column, decoded, with their ids.
const OLD_COVERS = `
  SELECT id, data, left(encode(sha256(data), 'hex'), 32) AS cover_id FROM (
    SELECT id, CASE WHEN cover ~ '^data:image/jpeg;base64,([A-Za-z0-9+/]{4})+([A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$'
      THEN decode(split_part(cover, ',', 2), 'base64') END AS data
    FROM music_playlists WHERE cover IS NOT NULL) covers
  WHERE data IS NOT NULL`;

export const MUSIC_LIBRARY_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS music_playlists (
     id UUID PRIMARY KEY,
     user_uuid VARCHAR(255) NOT NULL REFERENCES users(uuid) ON DELETE CASCADE,
     name VARCHAR(100) NOT NULL,
     position INTEGER NOT NULL DEFAULT 0,
     source_id VARCHAR(255),
     created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
     updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
   )`,
  `ALTER TABLE music_playlists
     ADD COLUMN IF NOT EXISTS description VARCHAR(500) NOT NULL DEFAULT '',
     ADD COLUMN IF NOT EXISTS cover TEXT`,
  `CREATE INDEX IF NOT EXISTS music_playlists_user ON music_playlists (user_uuid)`,
  // An imported playlist (the old player's id) is imported once.
  `CREATE UNIQUE INDEX IF NOT EXISTS music_playlists_source
     ON music_playlists (user_uuid, source_id) WHERE source_id IS NOT NULL`,
  // Positions are dense, from 0. missing: an imported song nothing matched.
  `CREATE TABLE IF NOT EXISTS music_playlist_tracks (
     playlist_id UUID NOT NULL REFERENCES music_playlists(id) ON DELETE CASCADE,
     position INTEGER NOT NULL,
     track_id VARCHAR(255) NOT NULL,
     snapshot JSONB NOT NULL,
     added_at TIMESTAMPTZ NOT NULL DEFAULT now(),
     missing BOOLEAN NOT NULL DEFAULT false,
     PRIMARY KEY (playlist_id, position)
   )`,
  `ALTER TABLE music_playlists ADD COLUMN IF NOT EXISTS revision BIGINT NOT NULL DEFAULT 1`,
  `ALTER TABLE music_playlist_tracks ADD COLUMN IF NOT EXISTS entry_id UUID NOT NULL DEFAULT gen_random_uuid()`,
  `CREATE UNIQUE INDEX IF NOT EXISTS music_playlist_entry ON music_playlist_tracks (entry_id)`,
  `CREATE TABLE IF NOT EXISTS music_shares (
     token VARCHAR(32) PRIMARY KEY,
     playlist_id UUID UNIQUE NOT NULL REFERENCES music_playlists(id) ON DELETE CASCADE
   )`,
  `CREATE TABLE IF NOT EXISTS music_share_saves (
     token VARCHAR(32) NOT NULL REFERENCES music_shares(token) ON DELETE CASCADE,
     user_uuid VARCHAR(255) NOT NULL REFERENCES users(uuid) ON DELETE CASCADE,
     saved_at TIMESTAMPTZ NOT NULL DEFAULT now(),
     PRIMARY KEY (token, user_uuid)
   )`,
  `CREATE INDEX IF NOT EXISTS music_share_listener ON music_share_saves (user_uuid, saved_at DESC)`,
  // Uploaded playlist covers, once per distinct picture (customCovers.js).
  // id: the start of the bytes' SHA-256.
  `CREATE TABLE IF NOT EXISTS music_covers (
     id VARCHAR(32) PRIMARY KEY,
     data BYTEA NOT NULL,
     created_at TIMESTAMPTZ NOT NULL DEFAULT now()
   )`,
  `ALTER TABLE music_playlists
     ADD COLUMN IF NOT EXISTS cover_id VARCHAR(32) REFERENCES music_covers(id)`,
  `CREATE INDEX IF NOT EXISTS music_playlists_cover
     ON music_playlists (cover_id) WHERE cover_id IS NOT NULL`,
  // Covers used to be data URLs in music_playlists.cover: move them over. The
  // column is emptied when a cover changes, so one that is still set and does
  // not match cover_id was written by a server from before this, during a
  // deploy or a rollback, and wins. Malformed ones are left alone.
  `WITH old AS MATERIALIZED (${OLD_COVERS})
   INSERT INTO music_covers (id, data)
   SELECT DISTINCT ON (cover_id) cover_id, data FROM old
   ON CONFLICT (id) DO UPDATE SET created_at = now()`,
  `WITH old AS MATERIALIZED (${OLD_COVERS})
   UPDATE music_playlists p SET cover_id = old.cover_id FROM old
   WHERE p.id = old.id AND p.cover_id IS DISTINCT FROM old.cover_id`,
  `CREATE TABLE IF NOT EXISTS music_likes (
     user_uuid VARCHAR(255) NOT NULL REFERENCES users(uuid) ON DELETE CASCADE,
     track_id VARCHAR(255) NOT NULL,
     snapshot JSONB NOT NULL,
     liked_at TIMESTAMPTZ NOT NULL DEFAULT now(),
     PRIMARY KEY (user_uuid, track_id)
   )`,
  `CREATE INDEX IF NOT EXISTS music_likes_recent ON music_likes (user_uuid, liked_at DESC)`,
  `CREATE TABLE IF NOT EXISTS music_saved_albums (
     user_uuid VARCHAR(255) NOT NULL REFERENCES users(uuid) ON DELETE CASCADE,
     album_id VARCHAR(255) NOT NULL,
     snapshot JSONB NOT NULL,
     saved_at TIMESTAMPTZ NOT NULL DEFAULT now(),
     PRIMARY KEY (user_uuid, album_id)
   )`,
  `CREATE TABLE IF NOT EXISTS music_followed_artists (
     user_uuid VARCHAR(255) NOT NULL REFERENCES users(uuid) ON DELETE CASCADE,
     artist_id VARCHAR(255) NOT NULL,
     snapshot JSONB NOT NULL,
     followed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
     PRIMARY KEY (user_uuid, artist_id)
   )`,
  // The last 200 plays per account (trimmed on insert).
  `CREATE TABLE IF NOT EXISTS music_history (
     id BIGSERIAL PRIMARY KEY,
     user_uuid VARCHAR(255) NOT NULL REFERENCES users(uuid) ON DELETE CASCADE,
     track_id VARCHAR(255) NOT NULL,
     snapshot JSONB NOT NULL,
     played_at TIMESTAMPTZ NOT NULL DEFAULT now()
   )`,
  `CREATE INDEX IF NOT EXISTS music_history_recent ON music_history (user_uuid, played_at DESC)`,
];

// Any number of its own, so the server's cluster workers, which all start
// at once, create the tables one at a time: concurrent CREATE TABLE IF NOT
// EXISTS can fail in Postgres.
const SCHEMA_LOCK = 6874252;

export async function ensureMusicLibrarySchema(sequelize) {
  await sequelize.transaction(async (transaction) => {
    await sequelize.query(`SELECT pg_advisory_xact_lock(${SCHEMA_LOCK})`, {
      transaction,
    });
    for (const statement of MUSIC_LIBRARY_SCHEMA) {
      await sequelize.query(statement, { transaction });
    }
  });
}
