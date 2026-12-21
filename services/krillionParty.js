import { QueryTypes } from "sequelize";
import { sequelize } from "../models/index.js";
import { verifyScopedToken } from "../utils/sessionToken.js";

// Puffer Party on 55GMS accounts: who a party token belongs to, and the
// ratings of rated games. The multiplayer server runs the games and reports
// each rated game's places (routes/krillion.js, /internal/*); the ratings
// are worked out and kept here.
export const PARTY_TOKEN_SCOPE = "krillion-party";
const START = 1200;
const K = 32;
const RECENT = 10;

export class PartyError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

const query = (sql, replacements, transaction) =>
  sequelize.query(sql, { replacements, type: QueryTypes.SELECT, transaction });

// The account a session belongs to, if it may play: { uuid, handle }.
export async function accountOf(uuid) {
  const [user] = await query(
    `SELECT uuid, username, handle_pending FROM users WHERE uuid = :uuid`,
    { uuid },
  );
  if (!user || user.handle_pending) return null;
  return { uuid: user.uuid, handle: user.username };
}

async function ratingRow(uuid, transaction) {
  const [row] = await query(
    `SELECT rating, games, wins, peak FROM krillion_party_ratings WHERE uuid = :uuid`,
    { uuid },
    transaction,
  );
  return row
    ? {
        rating: Number(row.rating),
        games: row.games,
        wins: row.wins,
        peak: Number(row.peak),
      }
    : { rating: START, games: 0, wins: 0, peak: START };
}

// { uuid, handle, rating } for a party token, or null.
export async function verify(token) {
  const uuid = verifyScopedToken(String(token || ""), PARTY_TOKEN_SCOPE);
  if (!uuid) return null;
  const account = await accountOf(uuid);
  if (!account) return null;
  const { rating } = await ratingRow(uuid);
  return { ...account, rating: Math.round(rating) };
}

// What the Party page shows: { rating, games, wins, peak, recent }.
export async function ratingOf(uuid) {
  const row = await ratingRow(uuid);
  const recent = await query(
    `SELECT game_id, delta FROM krillion_party_games WHERE uuid = :uuid
     ORDER BY played_at DESC LIMIT ${RECENT}`,
    { uuid },
  );
  return {
    rating: Math.round(row.rating),
    games: row.games,
    wins: row.wins,
    peak: Math.round(row.peak),
    recent: recent.map((r) => ({ gameId: r.game_id, delta: r.delta })),
  };
}

function validGame(body) {
  return (
    typeof body?.gameId === "string" &&
    /^party:[A-Z]{4}:\d{1,9}:[0-9a-z]{1,12}$/.test(body.gameId) &&
    Array.isArray(body.players) &&
    body.players.length >= 2 &&
    body.players.length <= 16 &&
    body.players.every(
      (p) =>
        typeof p?.uuid === "string" &&
        p.uuid.length <= 255 &&
        Number.isInteger(p.place) &&
        p.place >= 1 &&
        p.place <= 16,
    ) &&
    new Set(body.players.map((p) => p.uuid)).size === body.players.length
  );
}

// Elo over every pair at the table: finishing above someone is a win
// against them. K is shared out over the opponents, so a big table moves a
// rating about as much as a duel does.
function deltas(players) {
  const n = players.length;
  return players.map((a) => {
    let sum = 0;
    for (const b of players) {
      if (a === b) continue;
      const score = a.place < b.place ? 1 : a.place === b.place ? 0.5 : 0;
      const expected = 1 / (1 + 10 ** ((b.rating - a.rating) / 400));
      sum += score - expected;
    }
    return Math.round((K / (n - 1)) * sum);
  });
}

// Applies one rated game once. Returns { applied, players: { uuid: { rating,
// delta } } }, the same on a repeat.
export async function applyGame(body) {
  if (!validGame(body)) throw new PartyError("Bad game");
  return sequelize.transaction(async (transaction) => {
    await sequelize.query(`SELECT pg_advisory_xact_lock(hashtext(:id))`, {
      replacements: { id: body.gameId },
      transaction,
    });
    const done = await query(
      `SELECT uuid, delta, rating FROM krillion_party_games WHERE game_id = :id`,
      { id: body.gameId },
      transaction,
    );
    if (done.length) {
      return {
        applied: false,
        players: Object.fromEntries(
          done.map((r) => [
            r.uuid,
            { rating: Math.round(Number(r.rating)), delta: r.delta },
          ]),
        ),
      };
    }
    // The players' rows are locked (in one order, so two games cannot wait
    // on each other) before their ratings are read: two games with a player
    // in common apply one after the other.
    const known = await query(
      `SELECT uuid FROM users WHERE uuid IN (:uuids) ORDER BY uuid FOR UPDATE`,
      { uuids: body.players.map((p) => p.uuid) },
      transaction,
    );
    const ids = new Set(known.map((r) => r.uuid));
    const players = [];
    for (const p of body.players) {
      if (!ids.has(p.uuid)) continue;
      players.push({ ...p, ...(await ratingRow(p.uuid, transaction)) });
    }
    if (players.length < 2) throw new PartyError("Not enough players");
    const changes = deltas(players);
    const out = {};
    for (const [i, p] of players.entries()) {
      const rating = Math.max(100, p.rating + changes[i]);
      const won = p.place === 1 ? 1 : 0;
      await sequelize.query(
        `INSERT INTO krillion_party_ratings (uuid, rating, games, wins, peak, updated_at)
         VALUES (:uuid, :rating, 1, :won, GREATEST(:start, :rating), now())
         ON CONFLICT (uuid) DO UPDATE SET
           rating = :rating,
           games = krillion_party_ratings.games + 1,
           wins = krillion_party_ratings.wins + :won,
           peak = GREATEST(krillion_party_ratings.peak, :rating),
           updated_at = now()`,
        {
          replacements: { uuid: p.uuid, rating, won, start: START },
          transaction,
        },
      );
      await sequelize.query(
        `INSERT INTO krillion_party_games (game_id, uuid, place, delta, rating)
         VALUES (:id, :uuid, :place, :delta, :rating)`,
        {
          replacements: {
            id: body.gameId,
            uuid: p.uuid,
            place: p.place,
            delta: changes[i],
            rating,
          },
          transaction,
        },
      );
      out[p.uuid] = { rating: Math.round(rating), delta: changes[i] };
    }
    return { applied: true, players: out };
  });
}

// A replay leaves the first finish intact, including retries from another tab.
export async function saveDive(uuid, dive, score) {
  await sequelize.query(
    `INSERT INTO krillion_dives (uuid,dive,score)
    VALUES (:uuid,:dive,:score) ON CONFLICT DO NOTHING`,
    { replacements: { uuid, dive, score } },
  );
}

export async function profile(uuid, date) {
  const account = await accountOf(uuid);
  if (!account) return null;
  const [rating, history, board] = await Promise.all([
    ratingOf(uuid),
    query(
      `SELECT dive,score FROM krillion_dives WHERE uuid=:uuid ORDER BY played_at DESC`,
      { uuid },
    ),
    query(
      `SELECT u.uuid, r.rating::integer AS rating,d.score
 FROM users u LEFT JOIN krillion_party_ratings r ON r.uuid=u.uuid
 LEFT JOIN krillion_dives d ON d.uuid=u.uuid AND d.dive=:today
 WHERE u.uuid=:uuid OR u.uuid IN (
 SELECT CASE WHEN "requesterUuid"=:uuid THEN "addresseeUuid" ELSE "requesterUuid" END
 FROM friends WHERE status='accepted' AND (:uuid="requesterUuid" OR :uuid="addresseeUuid"))`,
      { uuid, today: "daily:" + date },
    ),
  ]);
  return { ...account, rating, history, board };
}
