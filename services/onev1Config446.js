import { readFileSync } from "node:fs";

// Prices, pass and catalog for build 4.46, read from the remote config 55GMS
// serves it (utils/1v1-446-config.json, scripts/build-1v1-446-config.mjs), so
// what the game shows and what the server charges cannot differ.
const config = JSON.parse(
  readFileSync(
    new URL("../utils/1v1-446-config.json", import.meta.url),
    "utf8",
  ),
);
const products = config.ProductsV7;
const pass = config.BattlePassV3;

// LOL Pass season of build 4.46. 3.800 used 1; pass XP carries over from it.
export const SEASON_446 = pass.current_season;

// Coins price of something the shop sells for coins, or null.
export function coinPrice446(itemId) {
  const product =
    products.skins_data[itemId] ||
    products.emotes_data[itemId] ||
    products.weaponskins_data[itemId];
  if (!product || product.Currency !== "LC") return null;
  const price = product.Prices?.LC;
  return Number.isInteger(price) && price > 0 ? price : null;
}

export function isSkin446(itemId) {
  return Object.hasOwn(products.skins_data, itemId);
}

export function isEmote446(itemId) {
  return Object.hasOwn(products.emotes_data, itemId);
}

// Owned by everyone without buying (the pickaxe).
export function defaultProducts446() {
  return products.default_products;
}

// { amount, priceCents } of a coin pack, or null.
export function coinPack446(productId) {
  const pack = products.coins_data[productId];
  if (!pack) return null;
  return { amount: pack.Amount, priceCents: Math.round(pack.Prices.RM * 100) };
}

// [{ xp, free_rewards, premium_rewards }], cumulative XP per tier.
export function passTiers446() {
  return pass.battle_pass.tiers;
}

export function tierUpPrice446() {
  return products.battle_pass_tier_data["lol.1v1.battle.pass.tier.1"].Prices.LC;
}

// Equipped emote slots the locker shows.
export function emoteSlots446() {
  return config.GeneralConfigV4.locker_settings.EmotesNumber;
}

// Rank road tiers [{ xp, rank_id, rewards }] and [win, loss] XP per rank.
export function rankRoad446() {
  return {
    tiers: config.RankRoad.account_road_data.tiers,
    xpPerRank: config.RankXPGainPerGameMode.default_xp_per_rank,
  };
}

// The bonus for claiming all of a day's quests: [{ RewardType, Amount }].
export function dailyBonus446() {
  return config.ChallengesV2.daily_bonus_rewards;
}
