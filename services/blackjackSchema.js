// The tables behind Last Stop Blackjack on 55GMS accounts
// (docs/multiplayer.md). Only services/blackjack.js reads and writes them, in
// raw SQL. The server creates them as it starts with the blackjack feature on
// (index.js); setup-db.js and scripts/add-blackjack.js do the same by hand.
// Every statement is safe to re-run.
export const BLACKJACK_SCHEMA = [
  // Every chip change, once: source is unique, so a call the multiplayer
  // server retries cannot count twice. The balance is the sum of delta.
  // reason: start (500 on first use), bet, payout, buy, daily, reboard,
  // prize (a race won), achievement.
  `CREATE TABLE IF NOT EXISTS blackjack_ledger (
     id BIGSERIAL PRIMARY KEY,
     uuid VARCHAR(255) NOT NULL REFERENCES users(uuid) ON DELETE CASCADE,
     delta INTEGER NOT NULL,
     reason VARCHAR(32) NOT NULL,
     source VARCHAR(255) NOT NULL UNIQUE,
     created_at TIMESTAMPTZ NOT NULL DEFAULT now()
   )`,
  `CREATE INDEX IF NOT EXISTS blackjack_ledger_uuid ON blackjack_ledger (uuid)`,
  // One row per account that has played. Every write that changes chips
  // holds this row's lock. peak is the highest bank, which opens stops.
  `CREATE TABLE IF NOT EXISTS blackjack_profiles (
     uuid VARCHAR(255) PRIMARY KEY REFERENCES users(uuid) ON DELETE CASCADE,
     peak BIGINT NOT NULL DEFAULT 0,
     hands BIGINT NOT NULL DEFAULT 0,
     wins BIGINT NOT NULL DEFAULT 0,
     blackjacks BIGINT NOT NULL DEFAULT 0,
     doubles_won BIGINT NOT NULL DEFAULT 0,
     best_streak INTEGER NOT NULL DEFAULT 0,
     races_won INTEGER NOT NULL DEFAULT 0,
     daily_day DATE,
     daily_streak INTEGER NOT NULL DEFAULT 0,
     equipped JSONB NOT NULL DEFAULT '{}'::jsonb,
     updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
   )`,
  `CREATE INDEX IF NOT EXISTS blackjack_profiles_peak ON blackjack_profiles (peak DESC)`,
  // Items bought or won (static/assets/json/blackjack-shop.json ids). Free
  // items are everyone's and are not stored.
  `CREATE TABLE IF NOT EXISTS blackjack_items (
     uuid VARCHAR(255) NOT NULL REFERENCES users(uuid) ON DELETE CASCADE,
     item_id VARCHAR(64) NOT NULL,
     acquired_at TIMESTAMPTZ NOT NULL DEFAULT now(),
     PRIMARY KEY (uuid, item_id)
   )`,
  // Achievements unlocked; the reward is paid with the row, once.
  `CREATE TABLE IF NOT EXISTS blackjack_achievements (
     uuid VARCHAR(255) NOT NULL REFERENCES users(uuid) ON DELETE CASCADE,
     achievement_id VARCHAR(32) NOT NULL,
     unlocked_at TIMESTAMPTZ NOT NULL DEFAULT now(),
     PRIMARY KEY (uuid, achievement_id)
   )`,
];

// Any blackjack number, so the server's cluster workers, which all start at
// once, create the tables one at a time: concurrent CREATE TABLE IF NOT
// EXISTS can fail in Postgres.
const SCHEMA_LOCK = 5524844;

export async function ensureBlackjackSchema(sequelize) {
  await sequelize.transaction(async (transaction) => {
    await sequelize.query(`SELECT pg_advisory_xact_lock(${SCHEMA_LOCK})`, {
      transaction,
    });
    for (const statement of BLACKJACK_SCHEMA) {
      await sequelize.query(statement, { transaction });
    }
  });
}
