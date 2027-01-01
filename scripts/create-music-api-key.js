// Makes a key for the music API (docs/music-api.md):
//
//   node scripts/create-music-api-key.js <name>
//
// Prints the key, shown only this once, and the entry to add to
// MUSIC_API_KEYS in the server's .env. Changes nothing itself.
import crypto from "node:crypto";

const name = process.argv[2] ?? "";
// The same rule as KEY_NAME in services/music/apiKeys.js, which needs the
// server's settings to load.
if (!/^[a-z0-9-]{1,32}$/.test(name)) {
  console.error(
    "Usage: node scripts/create-music-api-key.js <name>\n" +
      "The name is up to 32 lowercase letters, numbers and dashes.",
  );
  process.exit(1);
}

const key = `gms_${crypto.randomBytes(32).toString("base64url")}`;
const hash = crypto.createHash("sha256").update(key).digest("hex");

console.log(`Key (keep it, it is not shown again):\n  ${key}\n`);
console.log("Add to .env, after a comma if MUSIC_API_KEYS has keys already:");
console.log(`  MUSIC_API_KEYS=${name}:${hash}\n`);
console.log("Then restart the server.");
