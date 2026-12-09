import { readFileSync } from "node:fs";

// The remote config the 4.46 build reads (GET /api/1v1/config): each section
// is a JSON string {"Configs":{"default":<section>}} next to its id key, which
// names the entry to use. Sections come from utils/1v1-446-config.json
// (scripts/build-1v1-446-config.mjs); docs/1v1-backend.md lists the classes.
const sections = JSON.parse(
  readFileSync(
    new URL("../utils/1v1-446-config.json", import.meta.url),
    "utf8",
  ),
);

const ID_KEYS = {
  BattlePassV3: "BattlePassID",
  GameModesV4: "GameModesID",
  ProductsV7: "ProductsID",
  GeneralConfigV4: "GeneralConfigID",
  StoreSettingsV9: "StoreSettingsID",
  GameEventsV4: "GameEventsID",
  DailyRewardsV2: "DailyRewardsID",
  XPBank: "XPBankID",
  ChallengesV2: "ChallengesID",
  DailySpinsConfig: "DailySpinsId",
  FTUEConfigV1: "FTUEConfigID",
  GameplaySettings: "GameplaySettingsID",
  Leaderboards: "LeaderboardsID",
  LimitedLockerSpinsConfig: "LimitedLockerSpinID",
  LootBoxesDataV2: "LootBoxesId",
  LootBoxesGacha: "LootBoxesId",
  RankRoad: "RankRoadID",
  RankXPGainPerGameMode: "RankXPGainPerGameModeId",
  TrophyRoadV2: "TrophyRoadID",
  EquipmentV1: "EquipmentID",
  Subscriptions: "SubscriptionsId",
};

// The game hides the pass once end_date passes, so it always ends a year out.
const SEASON_LENGTH_MS = 365 * 24 * 3600e3;

export function remoteConfig446(now = Date.now()) {
  const live = {
    ...sections,
    BattlePassV3: {
      ...sections.BattlePassV3,
      end_date: new Date(now + SEASON_LENGTH_MS).toISOString(),
    },
  };
  const out = {};
  for (const [key, idKey] of Object.entries(ID_KEYS)) {
    out[key] = JSON.stringify({ Configs: { default: live[key] } });
    out[idKey] = "default";
  }
  return out;
}
