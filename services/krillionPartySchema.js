// The tables behind Puffer Party's ratings on 55GMS accounts
// (docs/multiplayer.md). Only services/krillionParty.js reads and writes them,
// in raw SQL. The server creates them as it starts with the feature on
// (index.js); setup-db.js and scripts/add-krillion-party.js do the same by
// hand. Every statement is safe to re-run.
export const KRILLION_PARTY_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS krillion_dives (
    uuid VARCHAR(255) NOT NULL REFERENCES users(uuid) ON DELETE CASCADE,
    dive TEXT NOT NULL,
    score INTEGER NOT NULL CHECK (score BETWEEN 0 AND 700),
    played_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (uuid, dive)
  )`,
  `CREATE TABLE IF NOT EXISTS krillion_party_ratings (
     uuid VARCHAR(255) PRIMARY KEY REFERENCES users(uuid) ON DELETE CASCADE,
     rating DOUBLE PRECISION NOT NULL DEFAULT 1200,
     games INTEGER NOT NULL DEFAULT 0,
     wins INTEGER NOT NULL DEFAULT 0,
     peak DOUBLE PRECISION NOT NULL DEFAULT 1200,
     updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
   )`,
  // One row per player per rated game: applying a game twice is refused by
  // its primary key, and a player's latest rows are the "previous rated
  // game" lines on the Party page.
  `CREATE TABLE IF NOT EXISTS krillion_party_games (
     game_id VARCHAR(128) NOT NULL,
     uuid VARCHAR(255) NOT NULL REFERENCES users(uuid) ON DELETE CASCADE,
     place INTEGER NOT NULL,
     delta INTEGER NOT NULL,
     rating DOUBLE PRECISION NOT NULL,
     played_at TIMESTAMPTZ NOT NULL DEFAULT now(),
     PRIMARY KEY (game_id, uuid)
   )`,
  `CREATE INDEX IF NOT EXISTS krillion_party_games_by_player
     ON krillion_party_games (uuid, played_at DESC)`,
];

// Any number of Puffer Party's own, so the cluster workers, which all start
// at once, create the tables one at a time.
const SCHEMA_LOCK = 5524851;

export async function ensureKrillionPartySchema(sequelize) {
  await sequelize.transaction(async (transaction) => {
    await sequelize.query(`SELECT pg_advisory_xact_lock(${SCHEMA_LOCK})`, {
      transaction,
    });
    for (const statement of KRILLION_PARTY_SCHEMA) {
      await sequelize.query(statement, { transaction });
    }
  });
}
