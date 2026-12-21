import { readFileSync } from "node:fs";
import { QueryTypes } from "sequelize";
import { sequelize } from "../models/index.js";

// Last Stop Blackjack on 55GMS accounts (docs/multiplayer.md): chips (a
// ledger), the stops a bank has opened, shop items, achievements, the daily
// ticket and the leaderboard. The multiplayer server deals every hand an
// account plays and tells us what each one staked and was paid; prices,
// gates and rewards are ours (static/assets/json/blackjack-shop.json).

export const START_CHIPS = 500;
// Below this a bank can reboard, back to START_CHIPS.
export const REBOARD_BELOW = 5;

// The stops and the peak bank that opens each. They mirror STOPS in the
// game's rules engine, table.js (55gms/assets misc/blackjack/ and
// 55gms/multiplayer games/blackjack/): change them together.
export const STOPS = [
  { id: "platform", unlock: 0 },
  { id: "dining", unlock: 1500 },
  { id: "mail", unlock: 4000 },
  { id: "sleeper", unlock: 10000 },
  { id: "ghost", unlock: 25000 },
  { id: "terminus", unlock: 75000 },
];
const STOP_IDS = new Set(STOPS.map((s) => s.id));
export const stopsFor = (peak) =>
  STOPS.filter((s) => peak >= s.unlock).map((s) => s.id);
const TERMINUS_UNLOCK = STOPS.at(-1).unlock;

// The most one bet source may take: the terminus's max bet. A split or a
// double is another source.
export const MAX_BET = 10000;
// The most one round may stake: four split hands, each doubled, at MAX_BET.
export const MAX_STAKED = 8 * MAX_BET;
// A round pays at most 3:1 (a 6-7-8 in the Ghost Car) on top of the stake;
// the cap leaves room above that.
const MAX_PAID_FACTOR = 5;
export const RACE_PRIZE = 250;
export const RACES_PAID_PER_DAY = 5;
const DAILY_BASE = 100;
const DAILY_STEP = 50;
const DAILY_MAX = 500;
const LEADERBOARD_SIZE = 20;
const LEADERBOARD_TTL_MS = 60 * 1000;

// What Round.settle() in table.js reports per player.
const EVENTS = new Set([
  "blackjack",
  "suited",
  "charlie",
  "trips",
  "doubleWin",
  "splitSweep",
]);
const MAX_EVENTS = 32;
const SOURCE_RE = /^[A-Za-z0-9:._-]{1,180}$/;

export class BlackjackError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

// The catalogue, checked once as the server starts: a broken file fails
// loudly rather than selling the wrong thing.
const CATALOGUE = JSON.parse(
  readFileSync(
    new URL("../static/assets/json/blackjack-shop.json", import.meta.url),
    "utf8",
  ),
);
const SLOTS = CATALOGUE.slots;
const ITEMS = new Map(CATALOGUE.items.map((item) => [item.id, item]));
const ACHIEVEMENTS = new Map(CATALOGUE.achievements.map((a) => [a.id, a]));
// The free item of each slot, worn until another is equipped.
const DEFAULTS = {};
for (const item of CATALOGUE.items) {
  if (!SLOTS.includes(item.slot) || !item.id.startsWith(`${item.slot}-`)) {
    throw new Error(`blackjack-shop.json: bad slot for ${item.id}`);
  }
  if (item.stop && !STOP_IDS.has(item.stop)) {
    throw new Error(`blackjack-shop.json: unknown stop for ${item.id}`);
  }
  if (item.achievement) {
    if (ACHIEVEMENTS.get(item.achievement)?.item !== item.id) {
      throw new Error(`blackjack-shop.json: ${item.id} is no achievement's`);
    }
  } else if (!Number.isInteger(item.price) || item.price < 0) {
    throw new Error(`blackjack-shop.json: bad price for ${item.id}`);
  } else if (item.price === 0) {
    if (DEFAULTS[item.slot]) {
      throw new Error(`blackjack-shop.json: two free ${item.slot} items`);
    }
    DEFAULTS[item.slot] = item.id;
  }
}
for (const slot of SLOTS) {
  if (!DEFAULTS[slot]) throw new Error(`blackjack-shop.json: no free ${slot}`);
}

const isFree = (item) => !item.achievement && item.price === 0;

// The achievements and when each is earned; names and rewards are the
// catalogue's. p is the profile row after the change, ctx what just happened
// (settle: paid, staked, streak, events).
const CONDITIONS = {
  first_win: (p) => p.wins >= 1,
  natural: (p) => p.blackjacks >= 1,
  express: (p) => p.best_streak >= 5,
  charlie: (p, ctx) => ctx.events?.includes("charlie"),
  suited: (p, ctx) => ctx.events?.includes("suited"),
  ghost_train: (p, ctx) => ctx.events?.includes("trips"),
  double_trouble: (p) => p.doubles_won >= 10,
  two_tickets: (p, ctx) => ctx.events?.includes("splitSweep"),
  regular: (p) => p.hands >= 100,
  commuter: (p) => p.hands >= 1000,
  high_roller: (p, ctx) =>
    Number.isInteger(ctx.paid) && ctx.paid - ctx.staked >= 1000,
  end_of_line: (p) => p.peak >= TERMINUS_UNLOCK,
  photo_finish: (p) => p.races_won >= 1,
};
for (const id of ACHIEVEMENTS.keys()) {
  if (!CONDITIONS[id]) throw new Error(`blackjack: no rule for ${id}`);
}
for (const id of Object.keys(CONDITIONS)) {
  const reward = ACHIEVEMENTS.get(id)?.reward;
  if (!Number.isInteger(reward) || reward < 0) {
    throw new Error(`blackjack-shop.json: bad reward for ${id}`);
  }
}

const utcDay = (offsetDays = 0) =>
  new Date(Date.now() + offsetDays * 86400000).toISOString().slice(0, 10);

function checkSource(source) {
  if (typeof source !== "string" || !SOURCE_RE.test(source)) {
    throw new BlackjackError("bad source");
  }
  return source;
}

function checkInt(value, name, min, max) {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new BlackjackError(`bad ${name}`);
  }
  return value;
}

async function chipsOf(uuid, transaction) {
  const [row] = await sequelize.query(
    `SELECT COALESCE(SUM(delta), 0)::bigint AS chips FROM blackjack_ledger WHERE uuid = :uuid`,
    { replacements: { uuid }, type: QueryTypes.SELECT, transaction },
  );
  return Number(row?.chips) || 0;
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
    `SELECT item_id FROM blackjack_items WHERE uuid = :uuid ORDER BY acquired_at, item_id`,
    "item_id",
    uuid,
    transaction,
  );

const achievementsOf = (uuid, transaction) =>
  listOf(
    `SELECT achievement_id FROM blackjack_achievements WHERE uuid = :uuid ORDER BY unlocked_at, achievement_id`,
    "achievement_id",
    uuid,
    transaction,
  );

// Adds a ledger row once. Returns true when it was new.
async function ledger(uuid, delta, reason, source, transaction) {
  const rows = await sequelize.query(
    `INSERT INTO blackjack_ledger (uuid, delta, reason, source)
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

async function hasSource(source, transaction) {
  const rows = await sequelize.query(
    `SELECT 1 FROM blackjack_ledger WHERE source = :source`,
    { replacements: { source }, type: QueryTypes.SELECT, transaction },
  );
  return rows.length > 0;
}

const PROFILE_COLUMNS = `uuid, peak, hands, wins, blackjacks, doubles_won,
  best_streak, races_won, daily_day::text AS daily_day, daily_streak, equipped`;

function numbers(row) {
  for (const key of [
    "peak",
    "hands",
    "wins",
    "blackjacks",
    "doubles_won",
    "best_streak",
    "races_won",
    "daily_streak",
  ]) {
    row[key] = Number(row[key]) || 0;
  }
  return row;
}

// The account's handle, or null for one that cannot play (unknown, or still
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
// it and the start grant on first use. Every write that changes chips goes
// through here, so two cannot spend the same chips. Returns { user, row }, or
// null for an account that cannot play.
async function lockProfile(uuid, transaction) {
  const user = await playerOf(uuid, transaction);
  if (!user) return null;
  const created = await sequelize.query(
    `INSERT INTO blackjack_profiles (uuid, peak) VALUES (:uuid, :start)
     ON CONFLICT DO NOTHING RETURNING uuid`,
    {
      replacements: { uuid, start: START_CHIPS },
      type: QueryTypes.SELECT,
      transaction,
    },
  );
  if (created.length) {
    await ledger(uuid, START_CHIPS, "start", `start:${uuid}`, transaction);
  }
  const [row] = await sequelize.query(
    `SELECT ${PROFILE_COLUMNS} FROM blackjack_profiles WHERE uuid = :uuid FOR UPDATE`,
    { replacements: { uuid }, type: QueryTypes.SELECT, transaction },
  );
  return { user, row: numbers(row) };
}

// lockProfile for a write: 409 handle_pending for an account still choosing
// its handle, 404 for an unknown one.
async function mustLock(uuid, transaction) {
  const locked = await lockProfile(uuid, transaction);
  if (locked) return locked;
  const [user] = await sequelize.query(
    `SELECT 1 FROM users WHERE uuid = :uuid`,
    { replacements: { uuid }, type: QueryTypes.SELECT, transaction },
  );
  throw user
    ? new BlackjackError("handle_pending", 409)
    : new BlackjackError("unknown_account", 404);
}

// Raises peak to the bank when the bank is higher. Returns the row after.
async function raisePeak(uuid, transaction) {
  const chips = await chipsOf(uuid, transaction);
  const [row] = await sequelize.query(
    `UPDATE blackjack_profiles SET peak = GREATEST(peak, :chips), updated_at = now()
     WHERE uuid = :uuid RETURNING ${PROFILE_COLUMNS}`,
    { replacements: { uuid, chips }, type: QueryTypes.SELECT, transaction },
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
    chips: await chipsOf(user.uuid, transaction),
    peak: row.peak,
    stops: stopsFor(row.peak),
    items,
    equipped: equippedOf(row.equipped, items),
    achievements: await achievementsOf(user.uuid, transaction),
    stats: {
      hands: row.hands,
      wins: row.wins,
      blackjacks: row.blackjacks,
      doublesWon: row.doubles_won,
      bestStreak: row.best_streak,
      racesWon: row.races_won,
    },
    daily: dailyOf(row),
  };
}

// Awards every achievement whose rule now holds and pays each once (chips,
// and the item the catalogue gives with it). A reward can raise the peak
// enough to open the terminus, so it looks again until nothing is new.
// Returns { row, unlocked: [ids] }.
async function award(uuid, row, ctx, transaction) {
  const unlocked = [];
  for (let pass = 0; pass < 3; pass++) {
    const have = new Set(await achievementsOf(uuid, transaction));
    const due = [...ACHIEVEMENTS.keys()].filter(
      (id) => !have.has(id) && CONDITIONS[id](row, ctx),
    );
    if (!due.length) break;
    for (const id of due) {
      const inserted = await sequelize.query(
        `INSERT INTO blackjack_achievements (uuid, achievement_id) VALUES (:uuid, :id)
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
          `INSERT INTO blackjack_items (uuid, item_id) VALUES (:uuid, :item)
           ON CONFLICT DO NOTHING`,
          { replacements: { uuid, item }, transaction },
        );
      }
    }
    row = await raisePeak(uuid, transaction);
  }
  return { row, unlocked };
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

// Buys an item at the catalogue's price. 409 chips / locked / owned.
export async function buy(uuid, itemId) {
  const item = typeof itemId === "string" ? ITEMS.get(itemId) : null;
  if (!item) throw new BlackjackError("unknown_item");
  return sequelize.transaction(async (transaction) => {
    const { user, row } = await mustLock(uuid, transaction);
    const owned = await itemsOf(uuid, transaction);
    if (isFree(item) || owned.includes(item.id)) {
      throw new BlackjackError("owned", 409);
    }
    if (item.achievement) throw new BlackjackError("locked", 409);
    if (item.stop && !stopsFor(row.peak).includes(item.stop)) {
      throw new BlackjackError("locked", 409);
    }
    if ((await chipsOf(uuid, transaction)) < item.price) {
      throw new BlackjackError("chips", 409);
    }
    await ledger(
      uuid,
      -item.price,
      "buy",
      `buy:${uuid}:${item.id}`,
      transaction,
    );
    await sequelize.query(
      `INSERT INTO blackjack_items (uuid, item_id) VALUES (:uuid, :item)`,
      { replacements: { uuid, item: item.id }, transaction },
    );
    return profileOf(user, row, transaction);
  });
}

// Wears an item the account owns, or a free one, in the item's slot.
export async function equip(uuid, itemId) {
  const item = typeof itemId === "string" ? ITEMS.get(itemId) : null;
  if (!item) throw new BlackjackError("unknown_item");
  return sequelize.transaction(async (transaction) => {
    const { user } = await mustLock(uuid, transaction);
    const owned = await itemsOf(uuid, transaction);
    if (!isFree(item) && !owned.includes(item.id)) {
      throw new BlackjackError("not_owned", 409);
    }
    const [row] = await sequelize.query(
      `UPDATE blackjack_profiles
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

// The daily ticket: once per UTC day, 100 + 50 per day of the streak after
// the first, at most 500. A missed day starts the streak again.
export async function claimDaily(uuid) {
  return sequelize.transaction(async (transaction) => {
    const { user, row } = await mustLock(uuid, transaction);
    const today = utcDay();
    if (row.daily_day === today) {
      return { granted: 0, profile: await profileOf(user, row, transaction) };
    }
    const streak = row.daily_day === utcDay(-1) ? row.daily_streak + 1 : 1;
    const granted = Math.min(DAILY_MAX, DAILY_BASE + DAILY_STEP * (streak - 1));
    await ledger(uuid, granted, "daily", `daily:${uuid}:${today}`, transaction);
    await sequelize.query(
      `UPDATE blackjack_profiles SET daily_day = CAST(:today AS date),
         daily_streak = :streak, updated_at = now() WHERE uuid = :uuid`,
      { replacements: { uuid, today, streak }, transaction },
    );
    const after = await award(
      uuid,
      await raisePeak(uuid, transaction),
      {},
      transaction,
    );
    return {
      granted,
      achievements: after.unlocked,
      profile: await profileOf(user, after.row, transaction),
    };
  });
}

// Back to START_CHIPS, only for a bank below REBOARD_BELOW.
export async function reboard(uuid) {
  return sequelize.transaction(async (transaction) => {
    const { user, row } = await mustLock(uuid, transaction);
    const chips = await chipsOf(uuid, transaction);
    if (chips >= REBOARD_BELOW) throw new BlackjackError("not_broke", 409);
    const [{ n }] = await sequelize.query(
      `SELECT COUNT(*)::int AS n FROM blackjack_ledger WHERE uuid = :uuid AND reason = 'reboard'`,
      { replacements: { uuid }, type: QueryTypes.SELECT, transaction },
    );
    await ledger(
      uuid,
      START_CHIPS - chips,
      "reboard",
      `reboard:${uuid}:${n + 1}`,
      transaction,
    );
    return profileOf(user, row, transaction);
  });
}

let board = null;

// The top banks by peak, kept for a minute.
export async function leaderboard() {
  if (board && board.at > Date.now() - LEADERBOARD_TTL_MS) return board.value;
  const rows = await sequelize.query(
    `SELECT u.username AS handle, p.peak, p.equipped,
       (SELECT COALESCE(SUM(l.delta), 0) FROM blackjack_ledger l WHERE l.uuid = p.uuid)::bigint AS chips
     FROM blackjack_profiles p JOIN users u ON u.uuid = p.uuid
     WHERE u.handle_pending IS NOT TRUE
     ORDER BY p.peak DESC, p.updated_at ASC
     LIMIT ${LEADERBOARD_SIZE}`,
    { type: QueryTypes.SELECT },
  );
  const value = {
    top: rows.map((r) => {
      const peak = Number(r.peak) || 0;
      // Equip checked ownership; an id the catalogue no longer has shows
      // as the default.
      const pick = (slot) =>
        ITEMS.get(r.equipped?.[slot])?.slot === slot
          ? r.equipped[slot]
          : DEFAULTS[slot];
      return {
        handle: r.handle,
        avatar: pick("avatar"),
        title: pick("title"),
        peak,
        chips: Number(r.chips) || 0,
        stop: stopsFor(peak).at(-1),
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

// Takes a bet before the deal, or a double or split's extra stake. Once per
// source: a retry returns the balance. 409 chips when the bank is short.
export async function bet(uuid, source, amount) {
  checkSource(source);
  checkInt(amount, "amount", 1, MAX_BET);
  return sequelize.transaction(async (transaction) => {
    await mustLock(uuid, transaction);
    const key = `bet:${uuid}:${source}`;
    if (!(await hasSource(key, transaction))) {
      // A bet the multiplayer server already gave up on (voidBet) stays off.
      if (await hasSource(`void:${uuid}:${source}`, transaction)) {
        throw new BlackjackError("void", 409);
      }
      if ((await chipsOf(uuid, transaction)) < amount) {
        throw new BlackjackError("chips", 409);
      }
      await ledger(uuid, -amount, "bet", key, transaction);
    }
    return { chips: await chipsOf(uuid, transaction) };
  });
}

// Gives back a bet whose reply the multiplayer server lost: it sat the
// player out, so the chips must not stay taken. Once per source, under the
// row lock; refused (409 settled) once the bet's round (the source without
// its trailing :<n>) has been paid. A void with no bet still writes a 0 row,
// so a bet that arrives late with that source is refused. Returns
// { chips, voided } (the chips given back, 0 when nothing was).
export async function voidBet(uuid, source) {
  checkSource(source);
  return sequelize.transaction(async (transaction) => {
    await mustLock(uuid, transaction);
    const voidKey = `void:${uuid}:${source}`;
    if (await hasSource(voidKey, transaction)) {
      return { chips: await chipsOf(uuid, transaction), voided: 0 };
    }
    const round = source.match(/^(.+):\d+$/)?.[1];
    if (round && (await hasSource(`payout:${uuid}:${round}`, transaction))) {
      throw new BlackjackError("settled", 409);
    }
    const [taken] = await sequelize.query(
      `SELECT delta FROM blackjack_ledger WHERE source = :key AND uuid = :uuid`,
      {
        replacements: { key: `bet:${uuid}:${source}`, uuid },
        type: QueryTypes.SELECT,
        transaction,
      },
    );
    const voided = taken ? -Number(taken.delta) : 0;
    await ledger(uuid, voided, "void", voidKey, transaction);
    return { chips: await chipsOf(uuid, transaction), voided };
  });
}

// Pays a settled round and adds it to the account's stats, once per source.
// staked may not exceed the bets taken for the round (their sources are this
// source followed by :0, :1 ...), and paid at most MAX_PAID_FACTOR times
// staked. A retry returns the state with nothing new.
export async function settle(uuid, body) {
  const source = checkSource(body.source);
  const staked = checkInt(body.staked, "staked", 1, MAX_STAKED);
  const paid = checkInt(body.paid, "paid", 0, staked * MAX_PAID_FACTOR);
  const streak = checkInt(body.streak ?? 0, "streak", 0, 100000);
  if (typeof body.stop !== "string" || !STOP_IDS.has(body.stop)) {
    throw new BlackjackError("bad stop");
  }
  if (typeof body.won !== "boolean") throw new BlackjackError("bad won");
  const events = body.events ?? [];
  if (
    !Array.isArray(events) ||
    events.length > MAX_EVENTS ||
    !events.every((e) => EVENTS.has(e))
  ) {
    throw new BlackjackError("bad events");
  }
  const count = (name) => events.filter((e) => e === name).length;

  return sequelize.transaction(async (transaction) => {
    const { user, row: before } = await mustLock(uuid, transaction);
    const key = `payout:${uuid}:${source}`;
    if (await hasSource(key, transaction)) {
      return {
        chips: await chipsOf(uuid, transaction),
        peak: before.peak,
        stops: stopsFor(before.peak),
        newStops: [],
        achievements: [],
        profile: await profileOf(user, before, transaction),
      };
    }
    const prefix = `bet:${uuid}:${source}:`;
    const [{ bets }] = await sequelize.query(
      `SELECT COALESCE(-SUM(delta), 0)::bigint AS bets FROM blackjack_ledger
       WHERE uuid = :uuid AND reason = 'bet' AND left(source, :len) = :prefix
         AND NOT EXISTS (SELECT 1 FROM blackjack_ledger v
           WHERE v.source = 'void:' || substring(blackjack_ledger.source from 5))`,
      {
        replacements: { uuid, prefix, len: prefix.length },
        type: QueryTypes.SELECT,
        transaction,
      },
    );
    if (staked > Number(bets)) throw new BlackjackError("staked", 409);

    await ledger(uuid, paid, "payout", key, transaction);
    await sequelize.query(
      `UPDATE blackjack_profiles SET
         hands = hands + 1,
         wins = wins + :won,
         blackjacks = blackjacks + :blackjacks,
         doubles_won = doubles_won + :doubles,
         best_streak = GREATEST(best_streak, :streak),
         updated_at = now()
       WHERE uuid = :uuid`,
      {
        replacements: {
          uuid,
          won: body.won ? 1 : 0,
          blackjacks: count("blackjack"),
          doubles: count("doubleWin"),
          streak,
        },
        transaction,
      },
    );
    const { row, unlocked } = await award(
      uuid,
      await raisePeak(uuid, transaction),
      { paid, staked, streak, events },
      transaction,
    );
    const stops = stopsFor(row.peak);
    const had = stopsFor(before.peak);
    return {
      chips: await chipsOf(uuid, transaction),
      peak: row.peak,
      stops,
      newStops: stops.filter((s) => !had.includes(s)),
      achievements: unlocked,
      profile: await profileOf(user, row, transaction),
    };
  });
}

// An Express race won: RACE_PRIZE chips, paid for at most RACES_PAID_PER_DAY
// races a UTC day (the rest count as wins without the prize). Once per
// source.
export async function raceWon(uuid, source) {
  checkSource(source);
  return sequelize.transaction(async (transaction) => {
    await mustLock(uuid, transaction);
    const key = `prize:${uuid}:${source}`;
    const [done] = await sequelize.query(
      `SELECT delta FROM blackjack_ledger WHERE source = :key`,
      { replacements: { key }, type: QueryTypes.SELECT, transaction },
    );
    if (done) {
      return {
        chips: await chipsOf(uuid, transaction),
        prize: Number(done.delta) || 0,
        achievements: [],
      };
    }
    const [{ n }] = await sequelize.query(
      `SELECT COUNT(*)::int AS n FROM blackjack_ledger
       WHERE uuid = :uuid AND reason = 'prize' AND delta > 0
         AND created_at >= date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'`,
      { replacements: { uuid }, type: QueryTypes.SELECT, transaction },
    );
    const prize = n < RACES_PAID_PER_DAY ? RACE_PRIZE : 0;
    // A zero row still marks the source as counted.
    await ledger(uuid, prize, "prize", key, transaction);
    await sequelize.query(
      `UPDATE blackjack_profiles SET races_won = races_won + 1, updated_at = now()
       WHERE uuid = :uuid`,
      { replacements: { uuid }, transaction },
    );
    const { unlocked } = await award(
      uuid,
      await raisePeak(uuid, transaction),
      {},
      transaction,
    );
    return {
      chips: await chipsOf(uuid, transaction),
      prize,
      achievements: unlocked,
    };
  });
}
