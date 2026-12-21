// The tables behind 8 Ball Pool's Lucky Cat league on 55GMS accounts
// (docs/multiplayer.md). Only services/pool.js reads and writes them, in raw
// SQL. The server creates them as it starts with the pool feature on
// (index.js); setup-db.js and scripts/add-pool.js do the same by hand. Every
// statement is safe to re-run.
export const POOL_SCHEMA = [
  // Every coin change, once: source is unique, so a call the multiplayer
  // server retries cannot count twice. The balance is the sum of delta.
  // reason: win (a rival beaten), online (an online win), loss (0, marks a
  // result as counted), daily, buy, achievement.
  `CREATE TABLE IF NOT EXISTS pool_ledger (
     id BIGSERIAL PRIMARY KEY,
     uuid VARCHAR(255) NOT NULL REFERENCES users(uuid) ON DELETE CASCADE,
     delta INTEGER NOT NULL,
     reason VARCHAR(32) NOT NULL,
     source VARCHAR(255) NOT NULL UNIQUE,
     created_at TIMESTAMPTZ NOT NULL DEFAULT now()
   )`,
  `CREATE INDEX IF NOT EXISTS pool_ledger_uuid ON pool_ledger (uuid)`,
  // One row per account that has played. Every write that changes coins
  // holds this row's lock. beaten is the rivals beaten at least once, which
  // open the ladder.
  `CREATE TABLE IF NOT EXISTS pool_profiles (
     uuid VARCHAR(255) PRIMARY KEY REFERENCES users(uuid) ON DELETE CASCADE,
     beaten TEXT[] NOT NULL DEFAULT '{}',
     wins BIGINT NOT NULL DEFAULT 0,
     losses BIGINT NOT NULL DEFAULT 0,
     online_wins BIGINT NOT NULL DEFAULT 0,
     run_outs BIGINT NOT NULL DEFAULT 0,
     best_streak INTEGER NOT NULL DEFAULT 0,
     daily_day DATE,
     daily_streak INTEGER NOT NULL DEFAULT 0,
     equipped JSONB NOT NULL DEFAULT '{}'::jsonb,
     updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
   )`,
  // Items bought or won (static/assets/json/pool-shop.json ids). Free items
  // are everyone's and are not stored.
  `CREATE TABLE IF NOT EXISTS pool_items (
     uuid VARCHAR(255) NOT NULL REFERENCES users(uuid) ON DELETE CASCADE,
     item_id VARCHAR(64) NOT NULL,
     acquired_at TIMESTAMPTZ NOT NULL DEFAULT now(),
     PRIMARY KEY (uuid, item_id)
   )`,
  // Achievements unlocked; the reward is paid with the row, once.
  `CREATE TABLE IF NOT EXISTS pool_achievements (
     uuid VARCHAR(255) NOT NULL REFERENCES users(uuid) ON DELETE CASCADE,
     achievement_id VARCHAR(32) NOT NULL,
     unlocked_at TIMESTAMPTZ NOT NULL DEFAULT now(),
     PRIMARY KEY (uuid, achievement_id)
   )`,
];

// Any pool number, so the server's cluster workers, which all start at once,
// create the tables one at a time: concurrent CREATE TABLE IF NOT EXISTS can
// fail in Postgres.
const SCHEMA_LOCK = 5524845;

export async function ensurePoolSchema(sequelize) {
  await sequelize.transaction(async (transaction) => {
    await sequelize.query(`SELECT pg_advisory_xact_lock(${SCHEMA_LOCK})`, {
      transaction,
    });
    for (const statement of POOL_SCHEMA) {
      await sequelize.query(statement, { transaction });
    }
  });
}
