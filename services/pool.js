import { readFileSync } from "node:fs";
import { QueryTypes } from "sequelize";
import { sequelize } from "../models/index.js";

// 8 Ball Pool's Lucky Cat league on 55GMS accounts (docs/multiplayer.md):
// coins (a ledger), the rivals beaten, shop items, achievements, the daily
// ticket and the leaderboard. The multiplayer server plays every game an
// account plays and reports only what happened; what a win pays, prices,
// gates and rewards are ours (static/assets/json/pool-shop.json).

// The rivals, in ladder order, and the purse a first win pays. They mirror
// RIVALS and REMATCH_SHARE in league.js (55gms/assets misc/eight-ball-pool/
// and 55gms/multiplayer games/pool/): change them together.
export const RIVALS = [
  { id: "pip", purse: 100 },
  { id: "ash", purse: 200 },
  { id: "tom", purse: 350 },
  { id: "velvet", purse: 600 },
  { id: "udon", purse: 1000 },
  { id: "lucky", purse: 2000 },
];
export const REMATCH_SHARE = 0.25;
const RIVAL_IDS = RIVALS.map((r) => r.id);
const rivalById = (id) => RIVALS.find((r) => r.id === id) || null;

// Pip is always open; beating a rival opens the next.
export const openFor = (beaten) =>
  RIVALS.filter((r, i) => i === 0 || beaten.includes(RIVALS[i - 1].id)).map(
    (r) => r.id,
  );

export const ONLINE_PRIZE = 60;
export const ONLINE_PAID_PER_DAY = 10;
const DAILY_BASE = 50;
const DAILY_STEP = 25;
const DAILY_MAX = 250;
const LEADERBOARD_SIZE = 20;
const LEADERBOARD_TTL_MS = 60 * 1000;

// What finishRules in league.js reports for a game.
const EVENTS = new Set(["combo", "breakEight"]);
const MAX_EVENTS = 64;
const SOURCE_RE = /^[A-Za-z0-9:._-]{1,180}$/;
const HEX_RE = /^#[0-9a-fA-F]{6}$/;

export class PoolError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

// The catalogue, checked once as the server starts: a broken file fails
// loudly rather than selling the wrong thing.
const CATALOGUE = JSON.parse(
  readFileSync(
    new URL("../static/assets/json/pool-shop.json", import.meta.url),
    "utf8",
  ),
);
const SLOTS = CATALOGUE.slots;
// The free item each slot must have; the game draws these for unknown ids.
const EXPECTED_DEFAULTS = {
  cue: "cue-house",
  felt: "felt-green",
  balls: "balls-classic",
  cat: "cat-tabby",
  title: "title-regular",
};
if (
  !Array.isArray(SLOTS) ||
  SLOTS.join() !== Object.keys(EXPECTED_DEFAULTS).join()
) {
  throw new Error("pool-shop.json: slots must be cue, felt, balls, cat, title");
}
const ITEMS = new Map();
for (const item of CATALOGUE.items) {
  if (ITEMS.has(item.id)) throw new Error(`pool-shop.json: two ${item.id}`);
  ITEMS.set(item.id, item);
}
const ACHIEVEMENTS = new Map(CATALOGUE.achievements.map((a) => [a.id, a]));
const DEFAULTS = {};
for (const item of CATALOGUE.items) {
  if (!SLOTS.includes(item.slot) || !item.id.startsWith(`${item.slot}-`)) {
    throw new Error(`pool-shop.json: bad slot for ${item.id}`);
  }
  if (typeof item.description !== "string" || !item.description.trim()) {
    throw new Error(`pool-shop.json: no description for ${item.id}`);
  }
  if (item.rival !== undefined && !RIVAL_IDS.includes(item.rival)) {
    throw new Error(`pool-shop.json: unknown rival for ${item.id}`);
  }
  if (item.slot === "cat") {
    for (const key of ["fur", "highlight", "eyes", "bandana"]) {
      if (typeof item[key] !== "string" || !HEX_RE.test(item[key])) {
        throw new Error(`pool-shop.json: bad ${key} for ${item.id}`);
      }
    }
  }
  if (item.achievement) {
    if (ACHIEVEMENTS.get(item.achievement)?.item !== item.id) {
      throw new Error(`pool-shop.json: ${item.id} is no achievement's`);
    }
    if (item.price !== undefined || item.rival !== undefined) {
      throw new Error(`pool-shop.json: ${item.id} is never sold`);
    }
  } else if (
    !Number.isInteger(item.price) ||
    item.price < 0 ||
    item.price > 25000
  ) {
    throw new Error(`pool-shop.json: bad price for ${item.id}`);
  } else if (item.price === 0) {
    if (DEFAULTS[item.slot] || item.rival !== undefined) {
      throw new Error(`pool-shop.json: bad free ${item.slot} item ${item.id}`);
    }
    DEFAULTS[item.slot] = item.id;
  }
}
for (const slot of SLOTS) {
  if (DEFAULTS[slot] !== EXPECTED_DEFAULTS[slot]) {
    throw new Error(`pool-shop.json: the free ${slot} must be ${EXPECTED_DEFAULTS[slot]}`);
  }
}

const isFree = (item) => !item.achievement && item.price === 0;

// The achievements and when each is earned; names and rewards are the
// catalogue's. p is the profile row after the change, ctx the game just
// reported (result: kind, won, runOut, streak, events), or {}.
const CONDITIONS = {
  first_win: (p) => p.wins >= 1,
  ...Object.fromEntries(
    RIVAL_IDS.map((id) => [id, (p) => p.beaten.includes(id)]),
  ),
  combo: (p, ctx) => ctx.won === true && ctx.events?.includes("combo"),
  break_eight: (p, ctx) => ctx.events?.includes("breakEight"),
  run_out: (p, ctx) => ctx.won === true && ctx.runOut === true,
  streak5: (p, ctx) =>
    ctx.kind === "online" && ctx.won === true && ctx.streak >= 5,
  online10: (p) => p.online_wins >= 10,
  hundred: (p) => p.wins >= 100,
};
for (const id of ACHIEVEMENTS.keys()) {
  if (!CONDITIONS[id]) throw new Error(`pool: no rule for ${id}`);
}
for (const id of Object.keys(CONDITIONS)) {
  const achievement = ACHIEVEMENTS.get(id);
  if (!achievement) throw new Error(`pool-shop.json: no achievement ${id}`);
  if (!Number.isInteger(achievement.reward) || achievement.reward < 0) {
    throw new Error(`pool-shop.json: bad reward for ${id}`);
  }
  if (achievement.item && ITEMS.get(achievement.item)?.achievement !== id) {
    throw new Error(`pool-shop.json: ${id}'s item is not its own`);
  }
}

const utcDay = (offsetDays = 0) =>
  new Date(Date.now() + offsetDays * 86400000).toISOString().slice(0, 10);

function checkSource(source) {
  if (typeof source !== "string" || !SOURCE_RE.test(source)) {
    throw new PoolError("bad source");
  }
  return source;
}

function checkInt(value, name, min, max) {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new PoolError(`bad ${name}`);
  }
  return value;
}

function checkBool(value, name) {
  if (typeof value !== "boolean") throw new PoolError(`bad ${name}`);
  return value;
}

async function coinsOf(uuid, transaction) {
  const [row] = await sequelize.query(
    `SELECT COALESCE(SUM(delta), 0)::bigint AS coins FROM pool_ledger WHERE uuid = :uuid`,
    { replacements: { uuid }, type: QueryTypes.SELECT, transaction },
  );
  return Number(row?.coins) || 0;
}

async function listOf(sql, column, uuid, transaction) {
  const rows = await sequelize.query(sql, {
    replacements: { uuid },
    type: QueryTypes.SELECT,
    transaction,
  });
  return rows.map((r) => r[column]);
}

const itemsOf = (uuid, transaction) =>
  listOf(
    `SELECT item_id FROM pool_items WHERE uuid = :uuid ORDER BY acquired_at, item_id`,
    "item_id",
    uuid,
    transaction,
  );

const achievementsOf = (uuid, transaction) =>
  listOf(
    `SELECT achievement_id FROM pool_achievements WHERE uuid = :uuid ORDER BY unlocked_at, achievement_id`,
    "achievement_id",
    uuid,
    transaction,
  );

// Adds a ledger row once. Returns true when it was new.
async function ledger(uuid, delta, reason, source, transaction) {
  const rows = await sequelize.query(
    `INSERT INTO pool_ledger (uuid, delta, reason, source)
     VALUES (:uuid, :delta, :reason, :source)
     ON CONFLICT (source) DO NOTHING RETURNING id`,
    {
      replacements: { uuid, delta, reason, source },
      type: QueryTypes.SELECT,
      transaction,
    },
  );
  return rows.length > 0;
}

const PROFILE_COLUMNS = `uuid, beaten, wins, losses, online_wins, run_outs,
  best_streak, daily_day::text AS daily_day, daily_streak, equipped`;

function numbers(row) {
  for (const key of [
    "wins",
    "losses",
    "online_wins",
    "run_outs",
    "best_streak",
    "daily_streak",
  ]) {
    row[key] = Number(row[key]) || 0;
  }
  // Ladder order, known rivals only.
  const beaten = Array.isArray(row.beaten) ? row.beaten : [];
  row.beaten = RIVAL_IDS.filter((id) => beaten.includes(id));
  return row;
}

// The account's row, or null for one that cannot play (unknown, or still
// choosing its handle).
async function playerOf(uuid, transaction) {
  if (typeof uuid !== "string" || !uuid || uuid.length > 255) return null;
  const [user] = await sequelize.query(
    `SELECT uuid, username, handle_pending FROM users WHERE uuid = :uuid`,
    { replacements: { uuid }, type: QueryTypes.SELECT, transaction },
  );
  return user && !user.handle_pending ? user : null;
}

// Locks the account's profile row for the rest of the transaction, creating
// it on first use. Every write that changes coins goes through here, so two
// cannot spend the same coins. Returns { user, row }, or null for an account
// that cannot play.
async function lockProfile(uuid, transaction) {
  const user = await playerOf(uuid, transaction);
  if (!user) return null;
  await sequelize.query(
    `INSERT INTO pool_profiles (uuid) VALUES (:uuid) ON CONFLICT DO NOTHING`,
    { replacements: { uuid }, transaction },
  );
  const [row] = await sequelize.query(
    `SELECT ${PROFILE_COLUMNS} FROM pool_profiles WHERE uuid = :uuid FOR UPDATE`,
    { replacements: { uuid }, type: QueryTypes.SELECT, transaction },
  );
  return { user, row: numbers(row) };
}

// lockProfile for a write: 409 handle_pending for an account still choosing
// its handle, 404 for an unknown one.
async function mustLock(uuid, transaction) {
  const locked = await lockProfile(uuid, transaction);
  if (locked) return locked;
  const [user] =
    typeof uuid === "string" && uuid && uuid.length <= 255
      ? await sequelize.query(`SELECT 1 FROM users WHERE uuid = :uuid`, {
          replacements: { uuid },
          type: QueryTypes.SELECT,
          transaction,
        })
      : [];
  throw user
    ? new PoolError("handle_pending", 409)
    : new PoolError("unknown_account", 404);
}

async function rowOf(uuid, transaction) {
  const [row] = await sequelize.query(
    `SELECT ${PROFILE_COLUMNS} FROM pool_profiles WHERE uuid = :uuid`,
    { replacements: { uuid }, type: QueryTypes.SELECT, transaction },
  );
  return numbers(row);
}

// What is worn in each slot: what the account equipped, while it still owns
// it, else the slot's free item.
function equippedOf(stored, owned) {
  const equipped = {};
  for (const slot of SLOTS) {
    const id = stored?.[slot];
    const item = ITEMS.get(id);
    equipped[slot] =
      item && item.slot === slot && (isFree(item) || owned.includes(id))
        ? id
        : DEFAULTS[slot];
  }
  return equipped;
}

function dailyOf(row) {
  const today = utcDay();
  const alive = row.daily_day === today || row.daily_day === utcDay(-1);
  return {
    ready: row.daily_day !== today,
    streak: alive ? row.daily_streak : 0,
  };
}

// The profile the page and the multiplayer server see.
async function profileOf(user, row, transaction) {
  const items = await itemsOf(user.uuid, transaction);
  return {
    handle: user.username,
    coins: await coinsOf(user.uuid, transaction),
    beaten: row.beaten,
    open: openFor(row.beaten),
    items,
    equipped: equippedOf(row.equipped, items),
    achievements: await achievementsOf(user.uuid, transaction),
    stats: {
      wins: row.wins,
      losses: row.losses,
      onlineWins: row.online_wins,
      runOuts: row.run_outs,
      bestStreak: row.best_streak,
    },
    daily: dailyOf(row),
  };
}

// Awards every achievement whose rule now holds and pays each once (coins,
// and the item the catalogue gives with it). Returns the new ids.
async function award(uuid, row, ctx, transaction) {
  const have = new Set(await achievementsOf(uuid, transaction));
  const unlocked = [];
  for (const id of ACHIEVEMENTS.keys()) {
    if (have.has(id) || !CONDITIONS[id](row, ctx)) continue;
    const inserted = await sequelize.query(
      `INSERT INTO pool_achievements (uuid, achievement_id) VALUES (:uuid, :id)
       ON CONFLICT DO NOTHING RETURNING achievement_id`,
      { replacements: { uuid, id }, type: QueryTypes.SELECT, transaction },
    );
    if (!inserted.length) continue;
    unlocked.push(id);
    const { reward, item } = ACHIEVEMENTS.get(id);
    if (reward > 0) {
      await ledger(
        uuid,
        reward,
        "achievement",
        `achievement:${uuid}:${id}`,
        transaction,
      );
    }
    if (item) {
      await sequelize.query(
        `INSERT INTO pool_items (uuid, item_id) VALUES (:uuid, :item)
         ON CONFLICT DO NOTHING`,
        { replacements: { uuid, item }, transaction },
      );
    }
  }
  return unlocked;
}

// --- Session routes -------------------------------------------------------

// { uuid, handle } for an account that can play, else null.
export async function accountOf(uuid) {
  const user = await playerOf(uuid);
  return user ? { uuid: user.uuid, handle: user.username } : null;
}

// The profile, creating it on first use; null for an account that cannot
// play.
export async function profile(uuid) {
  return sequelize.transaction(async (transaction) => {
    const locked = await lockProfile(uuid, transaction);
    return locked ? profileOf(locked.user, locked.row, transaction) : null;
  });
}

// Buys an item at the catalogue's price. 409 coins / locked / owned.
export async function buy(uuid, itemId) {
  const item = typeof itemId === "string" ? ITEMS.get(itemId) : null;
  if (!item) throw new PoolError("unknown_item");
  return sequelize.transaction(async (transaction) => {
    const { user, row } = await mustLock(uuid, transaction);
    const owned = await itemsOf(uuid, transaction);
    if (isFree(item) || owned.includes(item.id)) {
      throw new PoolError("owned", 409);
    }
    if (item.achievement) throw new PoolError("locked", 409);
    if (item.rival && !row.beaten.includes(item.rival)) {
      throw new PoolError("locked", 409);
    }
    if ((await coinsOf(uuid, transaction)) < item.price) {
      throw new PoolError("coins", 409);
    }
    await ledger(uuid, -item.price, "buy", `buy:${uuid}:${item.id}`, transaction);
    await sequelize.query(
      `INSERT INTO pool_items (uuid, item_id) VALUES (:uuid, :item)`,
      { replacements: { uuid, item: item.id }, transaction },
    );
    return profileOf(user, row, transaction);
  });
}

// Wears an item the account owns, or a free one, in the item's slot.
export async function equip(uuid, itemId) {
  const item = typeof itemId === "string" ? ITEMS.get(itemId) : null;
  if (!item) throw new PoolError("unknown_item");
  return sequelize.transaction(async (transaction) => {
    const { user } = await mustLock(uuid, transaction);
    const owned = await itemsOf(uuid, transaction);
    if (!isFree(item) && !owned.includes(item.id)) {
      throw new PoolError("not_owned", 409);
    }
    const [row] = await sequelize.query(
      `UPDATE pool_profiles
       SET equipped = equipped || jsonb_build_object(CAST(:slot AS text), CAST(:item AS text)),
           updated_at = now()
       WHERE uuid = :uuid RETURNING ${PROFILE_COLUMNS}`,
      {
        replacements: { uuid, slot: item.slot, item: item.id },
        type: QueryTypes.SELECT,
        transaction,
      },
    );
    return profileOf(user, numbers(row), transaction);
  });
}

// The daily ticket: once per UTC day, 50 + 25 per day of the streak after the
// first, at most 250. A missed day starts the streak again.
export async function claimDaily(uuid) {
  return sequelize.transaction(async (transaction) => {
    const { user, row } = await mustLock(uuid, transaction);
    const today = utcDay();
    if (row.daily_day === today) {
      return {
        granted: 0,
        achievements: [],
        profile: await profileOf(user, row, transaction),
      };
    }
    const streak = row.daily_day === utcDay(-1) ? row.daily_streak + 1 : 1;
    const granted = Math.min(DAILY_MAX, DAILY_BASE + DAILY_STEP * (streak - 1));
    await ledger(uuid, granted, "daily", `daily:${uuid}:${today}`, transaction);
    await sequelize.query(
      `UPDATE pool_profiles SET daily_day = CAST(:today AS date),
         daily_streak = :streak, updated_at = now() WHERE uuid = :uuid`,
      { replacements: { uuid, today, streak }, transaction },
    );
    const after = await rowOf(uuid, transaction);
    const achievements = await award(uuid, after, {}, transaction);
    return {
      granted,
      achievements,
      profile: await profileOf(user, after, transaction),
    };
  });
}

let board = null;

// The top 20 by rivals beaten, then online wins, kept for a minute.
export async function leaderboard() {
  if (board && board.at > Date.now() - LEADERBOARD_TTL_MS) return board.value;
  const rows = await sequelize.query(
    `SELECT u.username AS handle, p.beaten, p.online_wins, p.equipped,
       (SELECT COALESCE(SUM(l.delta), 0) FROM pool_ledger l WHERE l.uuid = p.uuid)::bigint AS coins
     FROM pool_profiles p JOIN users u ON u.uuid = p.uuid
     WHERE u.handle_pending IS NOT TRUE
       AND (cardinality(p.beaten) > 0 OR p.online_wins > 0)
     ORDER BY cardinality(p.beaten) DESC, p.online_wins DESC, p.updated_at ASC
     LIMIT ${LEADERBOARD_SIZE}`,
    { type: QueryTypes.SELECT },
  );
  const value = {
    top: rows.map((r) => {
      // Equip checked ownership; an id the catalogue no longer has shows as
      // the default.
      const pick = (slot) =>
        ITEMS.get(r.equipped?.[slot])?.slot === slot
          ? r.equipped[slot]
          : DEFAULTS[slot];
      const beaten = Array.isArray(r.beaten) ? r.beaten : [];
      return {
        handle: r.handle,
        cat: pick("cat"),
        title: pick("title"),
        beaten: RIVAL_IDS.filter((id) => beaten.includes(id)).length,
        onlineWins: Number(r.online_wins) || 0,
        coins: Number(r.coins) || 0,
      };
    }),
  };
  board = { at: Date.now(), value };
  return value;
}

// --- Multiplayer server ---------------------------------------------------

// The profile and uuid for a game token's account.
export async function verify(uuid) {
  const result = await profile(uuid);
  return result ? { uuid, ...result } : null;
}

// A finished game, as the multiplayer server saw it. We decide the coins:
// - kind "rival": the rival's purse for a first win, REMATCH_SHARE of it
//   after; the rival must be open to the account (409 locked)
// - kind "online": ONLINE_PRIZE when the loser is an account too, for at most
//   ONLINE_PAID_PER_DAY wins a UTC day
// - a loss pays nothing
// Once per source: the result's ledger row (a 0 row for a loss or an unpaid
// win) marks it counted, and a retry returns the state with nothing new.
// Returns { coins, paid, beaten, open, newRival, achievements, profile }.
export async function result(uuid, body) {
  const source = checkSource(body.source);
  const kind = body.kind;
  if (kind !== "rival" && kind !== "online") throw new PoolError("bad kind");
  const won = checkBool(body.won, "won");
  let rival = null;
  let opponentAccount = false;
  if (kind === "rival") {
    rival = typeof body.rival === "string" ? rivalById(body.rival) : null;
    if (!rival) throw new PoolError("bad rival");
    if (body.opponentAccount !== undefined && body.opponentAccount !== false) {
      throw new PoolError("bad opponentAccount");
    }
  } else {
    if (body.rival !== undefined && body.rival !== null) {
      throw new PoolError("bad rival");
    }
    opponentAccount = checkBool(body.opponentAccount, "opponentAccount");
  }
  const runOut = checkBool(body.runOut ?? false, "runOut");
  const streak = checkInt(body.streak ?? 0, "streak", 0, 100000);
  const events = body.events ?? [];
  if (
    !Array.isArray(events) ||
    events.length > MAX_EVENTS ||
    !events.every((e) => EVENTS.has(e))
  ) {
    throw new PoolError("bad events");
  }
  if (!won && (runOut || streak > 0)) throw new PoolError("bad result");

  return sequelize.transaction(async (transaction) => {
    const { user, row: before } = await mustLock(uuid, transaction);
    const key = `result:${uuid}:${source}`;
    const [done] = await sequelize.query(
      `SELECT delta FROM pool_ledger WHERE source = :key`,
      { replacements: { key }, type: QueryTypes.SELECT, transaction },
    );
    if (done) {
      return {
        coins: await coinsOf(uuid, transaction),
        paid: Number(done.delta) || 0,
        beaten: before.beaten,
        open: openFor(before.beaten),
        newRival: null,
        achievements: [],
        profile: await profileOf(user, before, transaction),
      };
    }
    if (rival && !openFor(before.beaten).includes(rival.id)) {
      throw new PoolError("locked", 409);
    }

    let paid = 0;
    let reason = "loss";
    if (won && rival) {
      reason = "win";
      paid = before.beaten.includes(rival.id)
        ? Math.round(rival.purse * REMATCH_SHARE)
        : rival.purse;
    } else if (won) {
      reason = "online";
      if (opponentAccount) {
        const [{ n }] = await sequelize.query(
          `SELECT COUNT(*)::int AS n FROM pool_ledger
           WHERE uuid = :uuid AND reason = 'online' AND delta > 0
             AND created_at >= date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'`,
          { replacements: { uuid }, type: QueryTypes.SELECT, transaction },
        );
        if (n < ONLINE_PAID_PER_DAY) paid = ONLINE_PRIZE;
      }
    }
    await ledger(uuid, paid, reason, key, transaction);

    const firstBeat = Boolean(won && rival && !before.beaten.includes(rival.id));
    // Online wins against guests are not counted: a second browser tab
    // could farm them.
    const onlineWin = won && kind === "online" && opponentAccount;
    await sequelize.query(
      `UPDATE pool_profiles SET
         wins = wins + :wins,
         losses = losses + :losses,
         online_wins = online_wins + :online,
         run_outs = run_outs + :runOut,
         best_streak = GREATEST(best_streak, :streak),
         beaten = CASE WHEN :firstBeat THEN array_append(beaten, CAST(:rival AS text)) ELSE beaten END,
         updated_at = now()
       WHERE uuid = :uuid`,
      {
        replacements: {
          uuid,
          wins: won ? 1 : 0,
          losses: won ? 0 : 1,
          online: onlineWin ? 1 : 0,
          runOut: won && runOut ? 1 : 0,
          streak: won ? streak : 0,
          firstBeat,
          rival: rival?.id ?? "",
        },
        transaction,
      },
    );
    const row = await rowOf(uuid, transaction);
    const achievements = await award(
      uuid,
      row,
      { kind, won, runOut, streak, events },
      transaction,
    );
    const open = openFor(row.beaten);
    const had = openFor(before.beaten);
    return {
      coins: await coinsOf(uuid, transaction),
      paid,
      beaten: row.beaten,
      open,
      newRival: open.find((id) => !had.includes(id)) ?? null,
      achievements,
      profile: await profileOf(user, row, transaction),
    };
  });
}
