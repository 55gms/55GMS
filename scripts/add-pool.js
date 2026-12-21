// Adds 8 Ball Pool's league tables (services/poolSchema.js): the coin ledger,
// profiles, owned items and achievements. Safe to re-run, and safe to run
// while an older build of the server is live, which reads none of them. The
// server also creates them as it starts with the pool feature on.
//
//   node scripts/add-pool.js
import "dotenv/config";
import { sequelize } from "../models/index.js";
import { POOL_SCHEMA } from "../services/poolSchema.js";

try {
  for (const statement of POOL_SCHEMA) {
    await sequelize.query(statement);
    console.log(`ok: ${statement.split("\n")[0].trim()}`);
  }
  await sequelize.close();
} catch (error) {
  console.error("Adding the 8 Ball Pool league schema failed:", error);
  process.exit(1);
}
