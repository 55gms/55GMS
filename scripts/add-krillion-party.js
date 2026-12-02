// Adds Puffer Party's rating tables (services/krillionPartySchema.js). Safe to
// re-run, and safe to run while an older build of the server is live, which
// reads neither. The server also creates them as it starts.
//
//   node scripts/add-krillion-party.js
import "dotenv/config";
import { sequelize } from "../models/index.js";
import { KRILLION_PARTY_SCHEMA } from "../services/krillionPartySchema.js";

try {
  for (const statement of KRILLION_PARTY_SCHEMA) {
    await sequelize.query(statement);
    console.log(`ok: ${statement.split("\n")[0].trim()}`);
  }
  await sequelize.close();
} catch (error) {
  console.error("Adding the Puffer Party schema failed:", error);
  process.exit(1);
}
