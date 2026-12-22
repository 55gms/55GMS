// Covers people upload for their playlists (docs/music.md, "Uploaded covers").
// An upload is decoded and written again here, so what is stored is always a
// small square WebP with no metadata, whatever the browser sent. The bytes
// live in Postgres (music_covers), once per distinct picture, named by their
// hash; covers.js serves them by that id, from its disk cache, like any cover.
import crypto from "node:crypto";
import sharp from "sharp";
import { QueryTypes } from "sequelize";
import { sequelize } from "../../models/index.js";
import { coverPaths, setCustomCoverSource } from "./covers.js";

export const COVER_LIMITS = {
  upload: 1_500_000, // characters of data URL
  pixels: 4096 * 4096,
  size: 640, // px, square
  bytes: 150_000, // one stored cover
  account: 10_000_000, // stored covers of one account's playlists
};
// Tried in turn until the picture fits COVER_LIMITS.bytes.
const QUALITIES = [82, 65, 45, 25];
const DATA_URL =
  /^data:image\/(?:jpeg|png|webp);base64,([A-Za-z0-9+/]+={0,2})$/;

const fail = (status, code) => Object.assign(new Error(code), { status, code });

const select = (sql, replacements, transaction) =>
  sequelize.query(sql, { replacements, type: QueryTypes.SELECT, transaction });
const run = (sql, replacements, transaction) =>
  sequelize.query(sql, { replacements, transaction });

export const customCoverUrl = (id) => coverPaths("custom", id).cover;

// A data URL → { id, data }, ready for keepCover. 400 for anything else.
export async function readCover(value) {
  if (typeof value !== "string" || value.length > COVER_LIMITS.upload)
    throw fail(400, "bad_cover");
  const encoded = DATA_URL.exec(value)?.[1];
  if (!encoded) throw fail(400, "bad_cover");
  let data;
  try {
    const { data: pixels, info } = await sharp(Buffer.from(encoded, "base64"), {
      limitInputPixels: COVER_LIMITS.pixels,
    })
      .rotate()
      .resize(COVER_LIMITS.size, COVER_LIMITS.size, {
        fit: "cover",
        withoutEnlargement: true,
      })
      .flatten({ background: "#fff" })
      .raw()
      .toBuffer({ resolveWithObject: true });
    const raw = {
      width: info.width,
      height: info.height,
      channels: info.channels,
    };
    for (const quality of QUALITIES) {
      data = await sharp(pixels, { raw }).webp({ quality }).toBuffer();
      if (data.length <= COVER_LIMITS.bytes) break;
    }
  } catch {
    throw fail(400, "bad_cover");
  }
  if (data.length > COVER_LIMITS.bytes) throw fail(400, "bad_cover");
  const id = crypto
    .createHash("sha256")
    .update(data)
    .digest("hex")
    .slice(0, 32);
  return { id, data };
}

// Stores a cover inside the transaction that puts it on a playlist. The
// caller holds the account's playlist lock, so the total cannot race.
export async function keepCover(uuid, cover, playlistId, transaction) {
  const [{ used }] = await select(
    `SELECT COALESCE(sum(octet_length(c.data)), 0) AS used FROM music_covers c
     WHERE c.id <> :id AND c.id IN (
       SELECT cover_id FROM music_playlists
       WHERE user_uuid = :uuid AND id <> :playlistId AND cover_id IS NOT NULL)`,
    { uuid, id: cover.id, playlistId },
    transaction,
  );
  if (Number(used) + cover.data.length > COVER_LIMITS.account)
    throw fail(409, "cover_storage_full");
  // The update locks a picture that is already stored, so dropCover cannot
  // delete it before this commits.
  await run(
    `INSERT INTO music_covers (id, data) VALUES (:id, decode(:hex, 'hex'))
     ON CONFLICT (id) DO UPDATE SET created_at = now()`,
    { id: cover.id, hex: cover.data.toString("hex") },
    transaction,
  );
}

const UNUSED = `NOT EXISTS (SELECT 1 FROM music_playlists p WHERE p.cover_id = c.id)`;

// Deletes a picture no playlist uses any more. After the commit that stopped
// using it, and never an error: one left behind goes with sweepCovers.
export async function dropCover(id) {
  if (!id) return;
  await run(`DELETE FROM music_covers c WHERE c.id = :id AND ${UNUSED}`, {
    id,
  }).catch(() => {});
}

// Pictures left by deleted accounts, whose playlists went with them.
export async function sweepCovers() {
  await run(`DELETE FROM music_covers c WHERE ${UNUSED}`, {});
}

setCustomCoverSource(async (id) => {
  const [row] = await select(`SELECT data FROM music_covers WHERE id = :id`, {
    id,
  });
  return row?.data ?? null;
});
