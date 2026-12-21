// Adds Last Stop Blackjack's tables (services/blackjackSchema.js): the chip
// ledger, profiles, owned items and achievements. Safe to re-run, and safe to
// run while an older build of the server is live, which reads none of them.
// The server also creates them as it starts with the blackjack feature on.
//
//   node scripts/add-blackjack.js
import "dotenv/config";
import { sequelize } from "../models/index.js";
import { BLACKJACK_SCHEMA } from "../services/blackjackSchema.js";

try {
  for (const statement of BLACKJACK_SCHEMA) {
    await sequelize.query(statement);
    console.log(`ok: ${statement.split("\n")[0].trim()}`);
  }
  await sequelize.close();
} catch (error) {
  console.error("Adding the Last Stop Blackjack schema failed:", error);
  process.exit(1);
}
