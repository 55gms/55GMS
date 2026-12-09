// Moves owned 1v1.lol 3.800 items to their 4.46 ids, once, before the page
// switches to 4.46. The map (utils/1v1-446-item-map.json) was built from
// every 3.800 config in git history: `items` maps each 3.800 id to its 4.46
// id (null when 4.46 has none) and `refunds` holds the coin price of each
// unmatched one. Every 3.800 id exists in 4.46 under the same id, so today
// this inserts nothing and refunds nothing; it is the safety net for ids the
// map does not cover, which are listed and left alone.
//
// Mapped items are inserted with source "migrate" (ON CONFLICT DO NOTHING);
// unmatched items with a price are refunded through the coin ledger under
// "migrate-446:<uuid>:<item>", so a second run pays nothing.
//
//   node scripts/migrate-1v1-446.js --dry-run   # counts, no writes
//   node scripts/migrate-1v1-446.js             # migrate
import "dotenv/config";
import { readFileSync } from "node:fs";
import { sequelize } from "../models/index.js";
import { addCoins, grantItem, query } from "../services/onev1.js";

const dryRun = process.argv.includes("--dry-run");
const { items: map, refunds } = JSON.parse(
  readFileSync(new URL("../utils/1v1-446-item-map.json", import.meta.url)),
);

const counts = {
  owned: 0,
  same: 0,
  inserted: 0,
  refunded: 0,
  coins: 0,
  unknown: 0,
};
const unknown = new Set();

try {
  const owned = await query(
    `SELECT uuid, item_id FROM onev1_items ORDER BY uuid, item_id`,
  );
  counts.owned = owned.length;
  for (const { uuid, item_id: item } of owned) {
    if (!Object.hasOwn(map, item)) {
      // Already a 4.46 id, or one the map does not know: left alone.
      counts.unknown += 1;
      unknown.add(item);
      continue;
    }
    const to = map[item];
    if (to === item) {
      counts.same += 1;
      continue;
    }
    await sequelize.transaction(async (transaction) => {
      if (to) {
        const [row] = await query(
          `SELECT 1 AS ok FROM onev1_items WHERE uuid = :uuid AND item_id = :to`,
          { uuid, to },
          transaction,
        );
        if (row) return;
        counts.inserted += 1;
        if (!dryRun) await grantItem(uuid, to, "migrate", transaction);
        return;
      }
      const price = refunds[item] || 0;
      if (price <= 0) return;
      const source = `migrate-446:${uuid}:${item}`;
      const [paid] = await query(
        `SELECT 1 AS ok FROM onev1_coin_ledger WHERE source = :source`,
        { source },
        transaction,
      );
      if (paid) return;
      counts.refunded += 1;
      counts.coins += price;
      if (!dryRun) await addCoins(uuid, price, "migrate", source, transaction);
    });
  }
  console.log(`${dryRun ? "[dry run] " : ""}${JSON.stringify(counts)}`);
  if (unknown.size)
    console.log(
      `Not in the map (left alone): ${[...unknown].sort().join(", ")}`,
    );
  await sequelize.close();
} catch (error) {
  console.error("Migrating 1v1.lol items failed:", error);
  process.exit(1);
}
