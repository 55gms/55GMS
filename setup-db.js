import { initDatabase, sequelize } from "./models/index.js";
import { ensureOneV1Schema } from "./services/onev1Schema.js";
import { ensureDigdigSchema } from "./services/digdigSchema.js";
import { ensureBlackjackSchema } from "./services/blackjackSchema.js";
import { ensurePoolSchema } from "./services/poolSchema.js";
import { ensureMusicLibrarySchema } from "./services/music/librarySchema.js";
import { ensureKrillionPartySchema } from "./services/krillionPartySchema.js";
import { ensureRetentionSchedule } from "./services/retentionSchedule.js";

async function setupDatabase() {
  try {
    console.log("🔄 Setting up database...");
    await initDatabase({
      sync: true,
      alter: process.env.DB_SYNC_ALTER === "true",
    });
    // Tables without a model, created in raw SQL.
    await ensureOneV1Schema(sequelize);
    await ensureDigdigSchema(sequelize);
    await ensureBlackjackSchema(sequelize);
    await ensurePoolSchema(sequelize);
    await ensureMusicLibrarySchema(sequelize);
    await ensureKrillionPartySchema(sequelize);
    await ensureRetentionSchedule();
    console.log("✅ Database setup completed successfully!");
    process.exit(0);
  } catch (error) {
    console.error("❌ Database setup failed:", error);
    process.exit(1);
  }
}

setupDatabase();
