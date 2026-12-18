// Fills in the album and length of songs the Music page's library saved
// without them: songs matched from YouTube Music's unfiltered search, which
// lists them bare, before the search took them from its songs search. Each
// song is looked up once on its own YouTube Music page
// (services/music/library.js, completeTrack); only empty fields change.
// Songs with no album (videos, uploads) stay as they are. Safe to re-run.
//
//   node scripts/repair-music-albums.js          # dry run: what would change
//   node scripts/repair-music-albums.js --apply  # write it
import "dotenv/config";
import { QueryTypes } from "sequelize";
import { sequelize } from "../models/index.js";
import { completeTrack } from "../services/music/library.js";

const apply = process.argv.includes("--apply");

const BARE = `(COALESCE(snapshot->>'album', '') = ''
  OR COALESCE(NULLIF(snapshot->>'duration', '')::numeric, 0) = 0)`;

// Each table, and the columns that pick out one of its rows.
const TABLES = [
  {
    name: "music_playlist_tracks",
    key: ["playlist_id", "position"],
    where: "NOT missing",
  },
  { name: "music_likes", key: ["user_uuid", "track_id"] },
  { name: "music_history", key: ["id"] },
];

const rows = [];
for (const table of TABLES) {
  const found = await sequelize.query(
    `SELECT ${table.key.join(", ")}, snapshot FROM ${table.name}
     WHERE ${BARE}${table.where ? ` AND ${table.where}` : ""}`,
    { type: QueryTypes.SELECT },
  );
  for (const row of found) rows.push({ table, row });
}
const ids = [...new Set(rows.map(({ row }) => row.snapshot?.id))].filter(
  Boolean,
);
console.log(`${rows.length} rows, ${ids.length} songs to look up`);

// One lookup per song, a few at a time.
const full = new Map();
let next = 0;
await Promise.all(
  Array.from({ length: 3 }, async () => {
    while (next < ids.length) {
      const id = ids[next++];
      const bare = rows.find(({ row }) => row.snapshot?.id === id).row.snapshot;
      full.set(id, await completeTrack(bare).catch(() => bare));
    }
  }),
);

let changed = 0;
let unchanged = 0;
for (const { table, row } of rows) {
  const before = row.snapshot;
  const found = full.get(before.id);
  const patch = {};
  if (!before.album && found?.album) {
    patch.album = found.album;
    patch.albumId = found.albumId ?? null;
    if (found.cover) patch.cover = found.cover;
    if (found.art) patch.art = found.art;
  }
  if (!(Number(before.duration) > 0) && Number(found?.duration) > 0) {
    patch.duration = found.duration;
  }
  if (!Object.keys(patch).length) {
    unchanged++;
    continue;
  }
  changed++;
  console.log(
    `${apply ? "fix" : "would fix"} ${table.name}: ${before.title} (${before.id}) ->`,
    JSON.stringify({ album: patch.album, duration: patch.duration }),
  );
  if (!apply) continue;
  // The song's id too: a playlist reordered meanwhile moves its positions.
  const replacements = { patch: JSON.stringify(patch), songId: before.id };
  const where = table.key
    .map((column) => {
      replacements[column] = row[column];
      return `${column} = :${column}`;
    })
    .join(" AND ");
  await sequelize.query(
    `UPDATE ${table.name} SET snapshot = snapshot || CAST(:patch AS jsonb) WHERE ${where} AND snapshot->>'id' = :songId`,
    { replacements },
  );
}

console.log(
  `${changed} rows ${apply ? "fixed" : "to fix"}, ${unchanged} have no album or length to add${apply ? "" : " (dry run: --apply to write)"}`,
);
await sequelize.close();
process.exit(0);
