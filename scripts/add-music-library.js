// Adds the Music page's library tables (services/music/librarySchema.js):
// playlists, liked songs, saved albums, followed artists and history. Safe to
// re-run, and safe to run while an older build of the server is live, which
// reads none of them. The server also creates them as it starts.
//
//   node scripts/add-music-library.js
import "dotenv/config";
import { sequelize } from "../models/index.js";
import { MUSIC_LIBRARY_SCHEMA } from "../services/music/librarySchema.js";

try {
  for (const statement of MUSIC_LIBRARY_SCHEMA) {
    await sequelize.query(statement);
    console.log(`ok: ${statement.split("\n")[0].trim()}`);
  }
  await sequelize.close();
} catch (error) {
  console.error("Adding the music library schema failed:", error);
  process.exit(1);
}
