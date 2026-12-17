import {
  GameError,
  accountOf,
  addCoins,
  coinBalance,
  exec,
  grantItem,
  lockProfile,
  ownedItems,
  query,
  ratingOf,
} from "./onev1.js";
import { sequelize } from "../models/index.js";
import {
  SEASON_446,
  coinPack446,
  coinPrice446,
  emoteSlots446,
  isEmote446,
  passTiers446,
  tierUpPrice446,
} from "./onev1Config446.js";
import { serverUser446 } from "./onev1User446.js";
import {
  challengesData,
  challengesReply,
  claimChallenges,
} from "./onev1Challenges.js";
import {
  acceptFriend,
  addFriend,
  addFriendWithLink,
  friendData,
  friendList,
  rejectFriend,
  removeFriend,
  updateRecentPlayers,
} from "./onev1Friends.js";

// The calls of build 4.46 (docs/1v1-backend.md), which it names
// v446_<group>/<call>; routes/onev1.js strips the prefix and mounts these on
// their own router, so 3.800's calls (services/onev1.js) stay as they were.
// The same rules hold: prices are ours, spending holds the account's row
// lock, coins move only through the ledger, and nothing the game reports
// changes a number.

const SEASON_3800 = 1;
const COMPETITIVE_1V1 = "1v1_Competitive";
const COMPETITIVE_2V2 = "Teams_2v2_Competitive";

// --- battle pass -------------------------------------------------------------

// The 4.46 pass row, created on first use with the XP the player had in
// 3.800's season (pass XP carries over; claims are per season).
export async function passRow446(uuid, transaction, lock = false) {
  await exec(
    `INSERT INTO onev1_battle_pass (uuid, season, xp)
     SELECT :uuid, :season,
            COALESCE((SELECT xp FROM onev1_battle_pass
                       WHERE uuid = :uuid AND season = :old), 0)
     ON CONFLICT DO NOTHING`,
    { uuid, season: SEASON_446, old: SEASON_3800 },
    transaction,
  );
  const [row] = await query(
    `SELECT * FROM onev1_battle_pass WHERE uuid = :uuid AND season = :season
     ${lock ? "FOR UPDATE" : ""}`,
    { uuid, season: SEASON_446 },
    transaction,
  );
  return row;
}

// Index of the highest tier reached with this much pass XP.
export function tierOf446(xp) {
  let reached = 0;
  passTiers446().forEach((tier, index) => {
    if (xp >= tier.xp) reached = index;
  });
  return reached;
}

// The pass's claimed and earned rewards as 4.46 lists them:
// [{ Tier, IsRewardPremium, ProductId }]. Earned = reached and not claimed.
function passPlacements(pass, premium) {
  const claimed = { free: pass.claimed_free, premium: pass.claimed_premium };
  const out = { claimed: [], earned: [] };
  passTiers446()
    .slice(0, tierOf446(pass.xp) + 1)
    .forEach((tier, index) => {
      for (const [track, ids] of [
        ["free", tier.free_rewards],
        ["premium", tier.premium_rewards],
      ]) {
        for (const id of ids) {
          const placement = {
            Tier: index,
            IsRewardPremium: track === "premium",
            ProductId: id,
          };
          if (claimed[track].includes(id)) out.claimed.push(placement);
          else if (track === "free" || premium) out.earned.push(placement);
        }
      }
    });
  return out;
}

// 4.46 never asks to claim a pass reward: the server hands out every reward
// the player has reached (premium ones while the account is premium) and the
// game shows them as claimed. Runs under the profile lock; the claimed lists
// and the ledger's unique source keep each reward to one payout.
export async function grantReachedRewards(uuid, premium, transaction) {
  const pass = await passRow446(uuid, transaction, true);
  const claimed = {
    free: [...pass.claimed_free],
    premium: [...pass.claimed_premium],
  };
  let changed = false;
  for (const tier of passTiers446().slice(0, tierOf446(pass.xp) + 1)) {
    for (const [track, ids] of [
      ["free", tier.free_rewards],
      ["premium", premium ? tier.premium_rewards : []],
    ]) {
      for (const id of ids) {
        if (claimed[track].includes(id)) continue;
        const pack = coinPack446(id);
        if (pack) {
          await addCoins(
            uuid,
            pack.amount,
            "battle_pass",
            `bp:${uuid}:${SEASON_446}:${track}:${id}`,
            transaction,
          );
        } else {
          await grantItem(uuid, id, "bp", transaction);
        }
        claimed[track].push(id);
        changed = true;
      }
    }
  }
  if (changed) {
    await exec(
      `UPDATE onev1_battle_pass SET claimed_free = :free, claimed_premium = :premium
        WHERE uuid = :uuid AND season = :season`,
      {
        uuid,
        season: SEASON_446,
        free: JSON.stringify(claimed.free),
        premium: JSON.stringify(claimed.premium),
      },
      transaction,
    );
  }
}

// battlePass/buyTierUp: the next tier for our price, once per tier (the
// ledger's unique source), rewards paid out as at login. The game sends the
// pass id, which names nothing we need.
export async function buyTierUp446(uuid) {
  await sequelize.transaction(async (transaction) => {
    await lockProfile(uuid, transaction);
    const pass = await passRow446(uuid, transaction, true);
    const tiers = passTiers446();
    const next = tierOf446(pass.xp) + 1;
    if (next >= tiers.length) throw new GameError("Already at the last tier");
    const price = tierUpPrice446();
    if ((await coinBalance(uuid, transaction)) < price) {
      throw new GameError("not enough money");
    }
    const recorded = await addCoins(
      uuid,
      -price,
      "tier_up",
      `tierup:${uuid}:${SEASON_446}:${next}`,
      transaction,
    );
    if (!recorded) throw new GameError("Already bought");
    await exec(
      `UPDATE onev1_battle_pass
          SET xp = GREATEST(xp, :xp), tiers_bought = tiers_bought + 1
        WHERE uuid = :uuid AND season = :season`,
      { uuid, season: SEASON_446, xp: tiers[next].xp },
      transaction,
    );
  });
  return purchaseReply(uuid);
}

// LOL Pass premium comes with 55GMS Premium, as in 3.800: a premium account
// is told it worked, anyone else gets a 402, on which the page offers /premium.
export async function buyPremium446(uuid) {
  const account = await accountOf(uuid);
  if (!account.premium) throw new GameError("premium", 402);
  return purchaseReply(uuid);
}

// ProductPurchaseResponse<UserBattlePass>.
async function purchaseReply(uuid) {
  const { BattlePass } = await loginReply446(uuid);
  return { PurchaseData: BattlePass, TransactionId: "" };
}

// --- login -------------------------------------------------------------------

export async function loginReply446(uuid) {
  return sequelize.transaction(async (transaction) => {
    const account = await accountOf(uuid, transaction);
    const profile = await lockProfile(uuid, transaction);
    const premium = Boolean(account.premium);
    await grantReachedRewards(uuid, premium, transaction);
    // One connection, so one query at a time.
    const coins = await coinBalance(uuid, transaction);
    const items = await ownedItems(uuid, transaction);
    const pass = await passRow446(uuid, transaction);
    const challenges = await challengesReply(uuid, Date.now(), transaction);
    const equipped = profile.equipped || {};
    const elo = ratingOf(profile, COMPETITIVE_1V1);
    const placements = passPlacements(pass, premium);
    return serverUser446({
      uuid,
      nickname: account.username,
      createdAt: profile.created_at,
      coins,
      xp: profile.xp,
      elo,
      duosElo: ratingOf(profile, COMPETITIVE_2V2),
      stats: profile.stats || {},
      premium,
      skins: items.filter((id) => !isEmote446(id)),
      emotes: items.filter(isEmote446),
      equippedSkin: equipped.character?.[0] || "",
      equippedEmotes: equipped.emotes || [],
      season: SEASON_446,
      pass: { xp: pass.xp, ...placements },
      // The rank road follows the competitive 1v1 rating.
      rankRoad: { xp: elo, highestXp: elo, available: [], claimed: [] },
      challenges,
    });
  });
}

// --- cosmetics ---------------------------------------------------------------

async function setEquipped(uuid, change, transaction) {
  const profile = await lockProfile(uuid, transaction);
  await exec(
    `UPDATE onev1_profiles SET equipped = :equipped, updated_at = now()
      WHERE uuid = :uuid`,
    { uuid, equipped: JSON.stringify({ ...profile.equipped, ...change }) },
    transaction,
  );
}

// Free skins (the game's starting outfits) have no coin price and no
// remote-config entry; anything priced must be owned.
function mayWear(itemId, owned) {
  return (
    owned.includes(itemId) ||
    (coinPrice446(itemId) === null && !itemId.includes(".tier."))
  );
}

export async function equipSkin446(uuid, params) {
  const skinId = String(params.skinId || "").slice(0, 128);
  await sequelize.transaction(async (transaction) => {
    await lockProfile(uuid, transaction);
    if (skinId && !mayWear(skinId, await ownedItems(uuid, transaction))) {
      throw new GameError("Skin not owned");
    }
    await setEquipped(uuid, { character: skinId ? [skinId] : [] }, transaction);
  });
  return {};
}

// emotes/character/update: the equipped emote list, owned emotes only.
function parseList(value) {
  if (Array.isArray(value)) return value;
  try {
    const parsed = JSON.parse(String(value || "[]"));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export async function equipEmotes446(uuid, params) {
  const wanted = parseList(
    params.emotes ?? params.emoteIds ?? params.equippedEmotes,
  );
  await sequelize.transaction(async (transaction) => {
    await lockProfile(uuid, transaction);
    const owned = await ownedItems(uuid, transaction);
    const emotes = wanted
      .map((id) => (typeof id === "string" ? id : ""))
      .filter((id) => !id || owned.includes(id) || coinPrice446(id) === null)
      .slice(0, emoteSlots446());
    await setEquipped(uuid, { emotes }, transaction);
  });
  return {};
}

// product/coinPurchase: id, cost, currencyType. The price is ours.
export async function buyWithCoins446(uuid, params) {
  const itemId = String(params.id || "");
  const price = coinPrice446(itemId);
  if (price === null || String(params.currencyType || "LC") !== "LC") {
    throw new GameError("Unknown item");
  }
  await sequelize.transaction(async (transaction) => {
    await lockProfile(uuid, transaction);
    if ((await ownedItems(uuid, transaction)).includes(itemId)) {
      throw new GameError("Already owned");
    }
    if ((await coinBalance(uuid, transaction)) < price) {
      throw new GameError("not enough money");
    }
    await addCoins(uuid, -price, "shop", `shop:${uuid}:${itemId}`, transaction);
    await grantItem(uuid, itemId, "shop", transaction);
  });
  return {};
}

// updateTailoredAdsPref: kept with the settings, used for nothing else.
export async function saveAdsPref446(uuid, params) {
  const accepted =
    String(params.accepted ?? params.isAccepted ?? params.value ?? "") ===
    "true";
  await sequelize.transaction(async (transaction) => {
    const profile = await lockProfile(uuid, transaction);
    await exec(
      `UPDATE onev1_profiles SET settings = :settings, updated_at = now()
        WHERE uuid = :uuid`,
      {
        uuid,
        settings: JSON.stringify({
          ...profile.settings,
          tailoredAds: accepted,
        }),
      },
      transaction,
    );
  });
  return {};
}

// --- calls without an account ------------------------------------------------

export function regionInfo(req) {
  const country = String(req.headers["cf-ipcountry"] || "US")
    .slice(0, 2)
    .toUpperCase();
  return {
    Country: country,
    Region: "us",
    IsBlocked: false,
    HasAgeGate: false,
    AgeGateLimit: 13,
  };
}

export const guestReply = () => ({ PsfToken: "" });

// A JSON string, RFC 1123, as the original answered.
export const serverTime = () => new Date().toUTCString();

// --- routes ------------------------------------------------------------------

// Calls a guest makes: answered before the account check.
export function mountGuest(router, handle) {
  router.all("/analytics", (req, res) => res.send({}));
  router.get("/player/getRegionInfo", (req, res) => res.send(regionInfo(req)));
  router.get("/player/guestLogin", (req, res) => res.send(guestReply()));
  router.all("/userSettings/time", (req, res) =>
    res.type("application/json").send(JSON.stringify(serverTime())),
  );
  // Guests are refused for ranked by the multiplayer server's verify path;
  // the game's own MMR for them is not kept.
  router.all("/rating/guestMMR", (req, res) => res.send({}));
  // Asked before login: the day's challenges.
  router.get("/challenges/getChallengesData", (req, res) =>
    res.send(challengesData()),
  );
}

export function mount(
  router,
  handle,
  { friendLink = { create: () => "", owner: () => null } } = {},
) {
  router.get("/player/login", handle(loginReply446));
  router.all("/player", handle(loginReply446));
  router.post(
    "/battlePass/refreshBattlePass",
    handle(async (uuid) => (await loginReply446(uuid)).BattlePass),
  );
  router.all("/battlePass/buyTierUp", handle(buyTierUp446));
  router.all("/battlePass/buyPremium", handle(buyPremium446));
  // Rewards are handed out without asking, so the first look is only noted.
  router.all(
    "/battlePass/engageFirstTimeWithBpSeason",
    handle(async (uuid) => (await loginReply446(uuid)).BattlePass),
  );
  // Leaderboards are off in the remote config; these answer if asked anyway.
  router.all("/leaderboards/getLeaderboardsData", (req, res) => res.send({}));
  router.all("/leaderboards/checkForClaimableRewards", (req, res) =>
    res.send({ Nickname: "", Leaderboards: {} }),
  );
  router.all(
    "/challenges/getUserChallenges",
    handle((uuid) => challengesReply(uuid)),
  );
  // The game counts its own progress and reports it; only the referee's
  // results count, so this answers with progress as stored.
  router.all(
    "/challenges/updateChallengesProgress",
    handle((uuid) => challengesReply(uuid)),
  );
  router.post(
    "/challenges/claimChallenges",
    handle(async (uuid, params) => {
      await claimChallenges(uuid, params);
      const user = await loginReply446(uuid);
      return {
        UserBattlePass: user.BattlePass,
        UserChallenges: user.Challenges,
      };
    }),
  );
  // The game's own report of a match: the referee's result counts, so this
  // answers with the user as stored.
  router.post("/player/updateProgressAndStats", handle(loginReply446));
  router.post("/player/skins/character/equip/list", handle(equipSkin446));
  router.post("/player/emotes/character/update", handle(equipEmotes446));
  router.post("/player/updateTailoredAdsPref", handle(saveAdsPref446));
  router.post("/product/coinPurchase", handle(buyWithCoins446));
  // Account deletion is the site's; the game is told it was noted.
  router.post("/player/setAccountForDeletion", (req, res) => res.send({}));
  for (const path of [
    "/rating/updateMMR",
    "/player/boostBattlePassRewards",
    "/player/nickname",
    "/userSettings/group",
  ]) {
    router.post(path, (req, res) => res.send({}));
  }
  router.get("/friends", handle(friendList));
  // In-game "Add Friend" asks; a friend link adds at once.
  router.post("/friends/invite", handle(addFriend));
  router.post(
    "/friends/add",
    handle((uuid, params) =>
      addFriendWithLink(uuid, params, friendLink.owner(params.token)),
    ),
  );
  router.post("/friends/accept", handle(acceptFriend));
  router.post("/friends/reject", handle(rejectFriend));
  router.post("/friends/remove", handle(removeFriend));
  router.all("/friends/friendData", handle(friendData));
  router.all("/friends/recentPlayers", handle(updateRecentPlayers));
  // TokenModel for the player's friend link: names the account for
  // friends/add and nothing else (never the login or game token, since the
  // link is shared).
  router.all(
    "/friends/token",
    handle(async (uuid) => ({
      Token: friendLink.create(uuid),
      Timestamp: new Date().toISOString(),
    })),
  );
  // Daily spins are off.
  router.get("/dailySpins/getDailySpinData2", (req, res) =>
    res.send({
      SpinsLeft: 0,
      RvsLeft: 0,
      MaxRvs: 0,
      MaxSpins: 0,
      LastTimeUsed: 0,
    }),
  );
}
