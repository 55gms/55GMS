import {
  GameError,
  accountOf,
  addCoins,
  exec,
  lockProfile,
  query,
} from "./onev1.js";
import { SEASON_446, dailyBonus446 } from "./onev1Config446.js";
import { grantReachedRewards, passRow446 } from "./onev1Game446.js";
import { sequelize } from "../models/index.js";

// 4.46's daily challenges, on our terms: three a day (UTC), fed only by
// results the multiplayer server decided (applyMatch), paid once each under
// the profile lock. The game's own progress reports change nothing.
//
// A challenge is 4.46's ChallengeData: { ID, Type, ConditionType,
// ConditionObject, PointsToComplete, Rewards: [{ RewardType, Amount }],
// IsPremium }. Types we can count are listed in COUNTERS; rewards are pass
// XP (BPExp) or coins (LOLCoins).

const DAY_MS = 24 * 60 * 60 * 1000;

// What a decided match adds to each challenge type, from the referee's
// result: the match itself, its outcome and kills, and the counters the
// referee reports (capped per match). Hits carry no damage, so DealDamage
// is not offered.
export const COUNTER_CAPS = {
  Build: 5000,
  SpendSecondsInMatch: 3600,
};

// One pool per slot (easy, medium, hard); slot i on day d takes
// pool[i][(d + i) % pool[i].length], so no day repeats a type.
const POOLS = [
  [
    { Type: "PlayMatch", PointsToComplete: 2 },
    { Type: "DefeatEnemies", PointsToComplete: 3 },
    { Type: "Build", PointsToComplete: 50 },
    { Type: "SpendSecondsInMatch", PointsToComplete: 300 },
  ],
  [
    { Type: "PlayMatch", PointsToComplete: 5 },
    { Type: "DefeatEnemies", PointsToComplete: 8 },
    { Type: "Build", PointsToComplete: 150 },
    { Type: "WinGame", PointsToComplete: 2 },
  ],
  [
    { Type: "DefeatEnemies", PointsToComplete: 15 },
    { Type: "WinGame", PointsToComplete: 5 },
    { Type: "Build", PointsToComplete: 400 },
    { Type: "SpendSecondsInMatch", PointsToComplete: 900 },
  ],
];
const REWARDS = [
  [{ RewardType: "BPExp", Amount: 100 }],
  [{ RewardType: "BPExp", Amount: 150 }],
  [{ RewardType: "LOLCoins", Amount: 25 }],
];

// The UTC day a moment belongs to, "YYYY-MM-DD".
export function periodOf(now = Date.now()) {
  return new Date(now).toISOString().slice(0, 10);
}

// The day's challenges, keyed by ID. IDs are numeric strings made from the
// day and slot, so a claim can only name a challenge of the day it was
// offered.
export function challengeDefs(now = Date.now()) {
  const period = periodOf(now);
  const day = Math.floor(Date.parse(period) / DAY_MS);
  const out = {};
  POOLS.forEach((pool, slot) => {
    const pick = pool[(day + slot) % pool.length];
    const id = String(day * 10 + slot);
    out[id] = {
      ID: id,
      Type: pick.Type,
      ConditionType: "None",
      ConditionObject: "",
      PointsToComplete: pick.PointsToComplete,
      Rewards: REWARDS[slot],
      IsPremium: false,
    };
  });
  return out;
}

// RemoteChallengesData, asked before login.
export function challengesData(now = Date.now()) {
  return {
    ActiveDate: new Date(Date.parse(periodOf(now))).toISOString(),
    DailyChallenges: challengeDefs(now),
    SeasonalChallenges: {},
    SeasonalDropDays: [],
  };
}

// What one decided match adds per challenge type for one player.
// `result` = { outcome, kills, left, counters }.
export function matchProgress({
  outcome,
  kills = 0,
  left = false,
  counters = {},
}) {
  if (left) return {};
  const out = {
    PlayMatch: 1,
    WinGame: outcome === "win" ? 1 : 0,
    DefeatEnemies: kills,
  };
  for (const [name, cap] of Object.entries(COUNTER_CAPS)) {
    const value = Number(counters?.[name]);
    out[name] = Number.isInteger(value) && value > 0 ? Math.min(value, cap) : 0;
  }
  return out;
}

// Adds one match's progress to the player's challenges of the day. Runs in
// applyMatch's transaction, after the profile is locked.
export async function addChallengeProgress(uuid, progress, now, transaction) {
  const period = periodOf(now);
  for (const def of Object.values(challengeDefs(now))) {
    const add = progress[def.Type] || 0;
    if (!add) continue;
    await exec(
      `INSERT INTO onev1_challenges (uuid, period, challenge_id, progress)
       VALUES (:uuid, :period, :id, LEAST(:add, :max))
       ON CONFLICT (uuid, period, challenge_id) DO UPDATE
         SET progress = LEAST(onev1_challenges.progress + :add, :max)`,
      { uuid, period, id: def.ID, add, max: def.PointsToComplete },
      transaction,
    );
  }
}

async function progressRows(uuid, period, transaction, lock = false) {
  return query(
    `SELECT challenge_id, progress, claimed_at FROM onev1_challenges
      WHERE uuid = :uuid AND period = :period ${lock ? "FOR UPDATE" : ""}`,
    { uuid, period },
    transaction,
  );
}

const BONUS = "bonus";

// UserChallenges for the day. The daily bonus is kept as a row of its own.
export async function challengesReply(uuid, now = Date.now(), transaction) {
  const rows = new Map(
    (await progressRows(uuid, periodOf(now), transaction)).map((row) => [
      row.challenge_id,
      row,
    ]),
  );
  const daily = {};
  for (const id of Object.keys(challengeDefs(now))) {
    const row = rows.get(id);
    daily[id] = {
      Points: row?.progress || 0,
      DidClaim: Boolean(row?.claimed_at),
      IsNew: false,
    };
  }
  const bonus = rows.get(BONUS)?.claimed_at;
  return {
    CurrentFetchTime: now,
    LastFetchTime: now,
    LastDailyBonusClaimTime: bonus ? new Date(bonus).getTime() : 0,
    CurrentStreak: 0,
    DidClaimStreakBonus: false,
    DidClaimDailyBonus: Boolean(bonus),
    DailyChallengesData: daily,
    SeasonalChallengesData: {},
    ClaimReceipts: [],
  };
}

function parseIds(value) {
  try {
    const list = Array.isArray(value)
      ? value
      : JSON.parse(String(value || "[]"));
    return Array.isArray(list) ? list.map(String).slice(0, 10) : [];
  } catch {
    return [];
  }
}

// Pays one claimed reward list: coins through the ledger under `source`,
// pass XP added up for the caller.
async function pay(uuid, rewards, source, transaction) {
  let passXp = 0;
  for (const reward of rewards) {
    if (reward.RewardType === "LOLCoins") {
      const paid = await addCoins(
        uuid,
        reward.Amount,
        "challenge",
        source,
        transaction,
      );
      if (!paid) throw new GameError("Already claimed");
    } else if (reward.RewardType === "BPExp") {
      passXp += reward.Amount;
    }
  }
  return passXp;
}

// challenges/claimChallenges: dailyChallengesClaimed (JSON array of IDs) and
// dailyBonusClaimed. Pays each completed, unclaimed challenge of the day
// once, and the daily bonus once all of them are claimed: claimed_at is set
// under the row lock, and the coin ledger's source is unique besides.
// Seasonal challenges and the streak bonus are off.
export async function claimChallenges(uuid, params, now = Date.now()) {
  const wanted = parseIds(params.dailyChallengesClaimed);
  const wantsBonus = String(params.dailyBonusClaimed).toLowerCase() === "true";
  const defs = challengeDefs(now);
  const period = periodOf(now);
  await sequelize.transaction(async (transaction) => {
    const account = await accountOf(uuid, transaction);
    await lockProfile(uuid, transaction);
    const rows = new Map(
      (await progressRows(uuid, period, transaction, true)).map((row) => [
        row.challenge_id,
        row,
      ]),
    );
    const claimed = new Set(
      [...rows.values()]
        .filter((row) => row.claimed_at)
        .map((row) => row.challenge_id),
    );
    let passXp = 0;
    for (const id of new Set(wanted)) {
      const def = defs[id];
      const row = rows.get(id);
      if (
        !def ||
        !row ||
        claimed.has(id) ||
        row.progress < def.PointsToComplete
      )
        continue;
      await exec(
        `UPDATE onev1_challenges SET claimed_at = now()
          WHERE uuid = :uuid AND period = :period AND challenge_id = :id`,
        { uuid, period, id },
        transaction,
      );
      claimed.add(id);
      passXp += await pay(
        uuid,
        def.Rewards,
        `challenge:${uuid}:${id}:${period}`,
        transaction,
      );
    }
    if (
      wantsBonus &&
      !claimed.has(BONUS) &&
      Object.keys(defs).every((id) => claimed.has(id))
    ) {
      await exec(
        `INSERT INTO onev1_challenges (uuid, period, challenge_id, progress, claimed_at)
         VALUES (:uuid, :period, :id, 0, now())`,
        { uuid, period, id: BONUS },
        transaction,
      );
      passXp += await pay(
        uuid,
        dailyBonus446(),
        `challenge:${uuid}:${BONUS}:${period}`,
        transaction,
      );
    }
    if (passXp) {
      await passRow446(uuid, transaction, true);
      await exec(
        `UPDATE onev1_battle_pass SET xp = xp + :xp WHERE uuid = :uuid AND season = :season`,
        { uuid, xp: passXp, season: SEASON_446 },
        transaction,
      );
      await grantReachedRewards(uuid, Boolean(account.premium), transaction);
    }
  });
}
