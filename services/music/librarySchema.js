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
