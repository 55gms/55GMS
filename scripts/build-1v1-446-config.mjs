// Builds utils/1v1-446-config.json, the remote config 55GMS serves to the
// 4.46 build, from the build's own catalog (utils/1v1-446-source/) and the
// 3.800 prices and pass (utils/1v1-config.json). Each section is the object
// the game parses from that key; services/onev1Config.js stringifies them and
// moves the dates. Run: node scripts/build-1v1-446-config.mjs
import { readFileSync, writeFileSync } from "node:fs";

const read = (path) =>
  JSON.parse(readFileSync(new URL(`../${path}`, import.meta.url), "utf8"));
const old = read("utils/1v1-config.json");
const items = read("utils/1v1-446-source/items.json");
const menuModes = read("utils/1v1-446-source/modes.json").menu.map((m) => m.id);
const v6 = old.SettingsV6;
const oldPass = old.BattlePass.battle_passes[old.BattlePassId];

const SALE_START = "2024-01-01T00:00:00.000Z";
const SALE_END = "2099-01-01T00:00:00.000Z";
// sale_start_date..sale_end_date is a sale window, not availability: a
// closed window means the plain price.
const NO_SALE = "2000-01-01T00:00:00.000Z";
const NO_IMAGE = { image_data_type: "Url", image_data: {} };

function product(name, currency, prices, rarity, extra = {}) {
  return {
    Name: name,
    NameLocalizationKey: "",
    product_image: NO_IMAGE,
    product_background_image: NO_IMAGE,
    DisplaySize: "Normal",
    Currency: currency,
    Prices: prices,
    sale_start_date: NO_SALE,
    Rarity: rarity,
    sale_end_date: NO_SALE,
    SalePrices: {},
    DiscountPercentage: 0,
    IsLimitedEdition: false,
    ...extra,
  };
}
const locker = (name, currency, prices, rarity) =>
  product(name, currency, prices, rarity, { IsLegacy: false });

// Skins: 3.800 name, rarity and prices where the id existed; new skins are
// Uncommon at the 3.800 Uncommon price, named from the build's model name.
const NEW_SKIN = { rarity: "Uncommon", prices: { LC: 50, RV: 4 } };
const skins = {};
for (const item of items) {
  if (item.kind !== "skin" && item.kind !== "skin_tier") continue;
  const known = v6.skins_data[item.id];
  if (known) {
    const { LC, RV } = known.Prices;
    const prices = v6.rv_skins.includes(item.id) ? { RV: RV ?? 4 } : { LC };
    skins[item.id] = locker(known.Name, known.Currency, prices, known.Rarity);
  } else if (item.kind === "skin_tier") {
    // Pass rewards only: not sold.
    skins[item.id] = locker(item.name, "RV", { RV: 4 }, "Uncommon");
  } else {
    skins[item.id] = locker(item.name, "LC", NEW_SKIN.prices, NEW_SKIN.rarity);
  }
}

const emotes = {};
for (const item of items.filter((i) => i.kind === "emote")) {
  emotes[item.id] = locker(item.name, "LC", { LC: 200 }, "Rare");
}

const weaponskins = {};
for (const item of items.filter((i) => i.kind === "weaponskin" && i.name)) {
  weaponskins[item.id] = {
    ...locker(item.name, "LC", { LC: 0 }, "Common"),
    WeaponType: "Melee",
    WeaponTypeName: "Pickaxe",
  };
}

const coins = {};
Object.entries(v6.coins_data).forEach(([id, pack], i) => {
  coins[id] = product(`${pack.Amount} coins`, "RM", { RM: pack.Price }, "Common", {
    Tier: i + 1,
    Amount: pack.Amount,
    IsBestOffer: i === Object.keys(v6.coins_data).length - 1,
    IsNonconsumable: false,
  });
});

const products = {
  skins_data: skins,
  emotes_data: emotes,
  weaponskins_data: weaponskins,
  coins_data: coins,
  default_products: ["lol.1v1.weaponskins.melee.pickaxe.default"],
  bp_boost_data: {},
  bundle_packs_data: {},
  equipment_data: {},
  lootbox_data: {},
  equipment_slot_data: {},
  lol_tokens_data: {},
  battle_pass_premium_data: {
    "lol.1v1.battle.pass.premium": product("LOL Pass Premium", "RM", { RM: 4.99 }, "Common"),
  },
  battle_pass_tier_data: {
    "lol.1v1.battle.pass.tier.1": product(
      "LOL Pass tier",
      "LC",
      { LC: oldPass.tier_up_price },
      "Common",
      { Amount: 1 },
    ),
  },
  subscriptions_data: {},
};

const battlePass = {
  current_season: 2,
  banner_image: NO_IMAGE,
  premium_popup_config: { background_image: NO_IMAGE },
  is_timer_visible: false,
  display_new_bp_popup: false,
  start_date: "2026-12-01T00:00:00.000Z",
  end_date: "set by gameConfig()",
  battle_pass: {
    // [win, loss] like 3.800's win_xp / lose_xp.
    placement_xp: [oldPass.win_xp, oldPass.lose_xp],
    tiers: oldPass.tiers,
  },
  activate_button_action: { Actions: [] },
};

// Put the custom modes shared with Reloaded first, followed by the rest of
// the modes already offered on 55GMS.
const custom = [
  "GrandBattleRoyale_Custom",
  "1v1_Clash_Custom",
  "1v1_Custom",
  "MiniBattleRoyale_Custom",
  "City_ZoneWars_Custom",
  "Zone_Custom",
  "BoxFight_Big_Custom",
  "Deathmatch_Custom",
];
custom.push(...menuModes.filter((id) => id.endsWith("_Custom") && !custom.includes(id)));

const modeInfo = (factor) => ({
  OverridenRangeIncreaseFactor: factor,
  OverridenBattlePassPlacementXP: [oldPass.win_xp, oldPass.lose_xp],
});
const modesInfo = {};
for (const id of menuModes) {
  modesInfo[id] = modeInfo(/2v2|Teams/.test(id) ? 24000 : 12000);
}

// 55GMS tracks ranked results for classic 1v1. Battle Royale and Clash use
// the casual Photon queue so guests can play these modes too.
const battleRoyaleMaxPlayers = 16;
const battleRoyaleScenes = { WesternUFO_BR: 50, GrandBattleRoyale: 50 };
modesInfo.GrandBattleRoyale = {
  OverridenRangeIncreaseFactor: 100000,
  MatchmakingType: "Photon",
  MinPlayers: 1,
  MaxPlayers: battleRoyaleMaxPlayers,
  OverridenScenePool: battleRoyaleScenes,
  OverridenBattlePassPlacementXP: [
    oldPass.win_xp,
    ...Array(battleRoyaleMaxPlayers - 1).fill(oldPass.lose_xp),
  ],
};
modesInfo.GrandBattleRoyale_Custom.OverridenScenePool = battleRoyaleScenes;
modesInfo["1v1_Clash"].MatchmakingType = "Photon";

const gameModes = {
  default_mode: "GrandBattleRoyale",
  competitive_modes: [["1v1_Competitive"]],
  casual_modes: [
    [
      "GrandBattleRoyale",
      "1v1_Clash",
      "1v1",
      "BoxFight_1v1",
      "BoxFight_Teams_2v2",
      "PipeRun_Race",
      "Teams_City_ZoneWars",
    ],
  ],
  practice_modes: ["Practice", "BotsPracticeMatch", "AimTrainer", "Zombies", "PipeRun"],
  custom_modes: [custom],
  featured_modes: [],
  modes_rotation_hour: v6.modes_rotation_hour,
  max_wait_time_for_players: 60,
  min_wait_time_for_players: 5,
  late_join_kick_delay: 30,
  modes_info: modesInfo,
};

const link = (url) => ({ link: url, android_link: "", ios_link: "", web_link: "", steam_link: "" });
const general = {
  links_data: Object.fromEntries(
    Object.entries(v6.links_data).map(([k, v]) => [k, link(v.link)]),
  ),
  rv_settings: { PriceLC: v6.rv_settings.PriceLC, IsRandom: false, ZombiesMaxRvRevives: 1 },
  main_menu_settings: {
    ShowBanner: false,
    ModeButtonLayout: "SelectedMode",
    Banners: [],
    ShowVibrate: false,
    AnnouncementBannerSettings: { IsVisible: false, Link: "", SmallImage: NO_IMAGE, LargeImage: NO_IMAGE },
    ConnectControllerButtonSettings: { IsVisible: false, AnimationDelay: 0 },
  },
  mobile_settings: {
    ShowPushNotifications: false,
    InputSmoothness: 0,
    LookAcceleration: { LookAccelerationType: 0, DeltaFactor: 1, AccelerationFactor: 1 },
    YSensitivityFactor: 1,
    PushNotificationTitleLocalizationKey: "",
    PushNotificationLocalizationDescriptionKey: "",
    DefaultFPS: 60,
  },
  ads_settings: {
    ...v6.ads_settings,
    ShowAdsInParty: false,
    ShowTailoredAds: false,
    SkipGames: 2,
    SkipSessions: 1,
  },
  news_settings: { News: [], DaysTillOutdated: 14 },
  version_settings: {
    AndroidLink: "",
    IOSLink: "",
    ForceUpdateVersion: 0,
    LatestServerVersion: 0,
    PhotonVersion: "",
    PCVersionExpirationDate: SALE_END,
  },
  rate_us_settings: { ShowRateUs: false, WinsToRate: 0, MaxTimesToShowRateUs: 0 },
  tutorial_settings: {
    TutorialType: "None",
    ShowPracticeMatch: false,
    WeakDeviceThreshold: 0,
    WeakDeviceDefaultMode: "1v1",
    WeakDeviceTutorialType: "None",
    ShowSetNameScreen: false,
  },
  friends_settings: { InviteTokenLifetime: 168, MaxFriends: 100 },
  locker_settings: { EmotesNumber: 8 },
  network_settings: { PhotonBackgroundKeepAliveTime: 60 },
  language_settings: { is_localization_enabled: false, use_localized_legal_links: false },
  log_level: "Error",
  override_crossplay: false,
  limited_locker_settings: { IsLimitedLockerEnabled: false, IsSpinRouletteEnabled: false },
  age_gate_settings: { logins_to_start_showing_deletion_popups: 1000000 },
  matchmaker_settings: { unity_matchmaker_enabled: false, is_region_limited: false, matchmaking_regions: [] },
  monetization_settings: { monetization_blocked_countries: [] },
  lobby_banner_settings: { is_enabled: false, banner_items: [] },
};

const storeProduct = (id) => ({ product_id: id, prefab_type: "Default", item_type: "Product" });
const store = {
  is_disabled: false,
  store_settings: {
    TabToFocusOnOpen: "Skins",
    NewItemsShine: true,
    SkinsRotationHour: v6.skins_rotation_hour,
    ShowNewPreviewItem: false,
    ShowTrySkinButton: false,
    ShowFreePrizeInMainMenu: false,
    ButtonLayout: "",
    SupportGachaSkins: false,
  },
  store_products: [
    {
      LayoutGroupType: "Horizontal",
      GroupType: "Skins",
      GroupNameLocalizationKey: "tab_skins",
      DailyProducts: v6.player_skins_store.map((day) => day.map(storeProduct)),
    },
    {
      LayoutGroupType: "Horizontal",
      GroupType: "InGameCurrency",
      GroupNameLocalizationKey: "tab_currency",
      DailyProducts: [Object.keys(coins).map(storeProduct)],
    },
  ],
  equipment_slot_store: {
    active_loadout_slot_product: "",
    active_weapon_slot_product: "",
    active_armor_slot_product: "",
  },
  offers: {},
  use_padding: false,
};

const noReward = [];
const challenges = {
  are_challenges_enabled: true,
  daily_rotation_hour: 0,
  daily_reroll_data: { cost: 0, currency_type: "LC" },
  seasonal_reroll_data: { cost: 0, currency_type: "LC" },
  // Paid by services/onev1Challenges.js once all three daily quests are
  // claimed; the game always shows the bonus, so it must be real.
  daily_bonus_rewards: [{ RewardType: "BPExp", Amount: 250 }],
  streak_bonus_days_count: 0,
  is_streak_bonus_enabled: false,
  streak_bonus_rewards: noReward,
  challenges_notification_data: {
    are_notifications_enabled: false,
    daily_challenges_reset_title_key: "",
    daily_challenges_reset_description_key: "",
    seasonal_challenges_reset_title_key: "",
    seasonal_challenges_reset_description_key: "",
  },
};

// Rank road: unranked, then three ranks in each of the build's divisions
// (LocalRanksData). XP per rank and mode is [win, loss].
const DIVISIONS = ["BRONZE", "SILVER", "GOLD", "PLATINUM", "CHAMPION", "ELITE"];
const coinsReward = (amount, id) => ({ RewardType: "LOLCoins", Amount: amount, ProductID: id, TransactionID: id });
const rankTiers = [{ xp: 0, rank_id: "rank_unranked", rank_name: "Unranked", rank_division: "BRONZE", rewards: [] }];
const rankXp = { rank_unranked: [20, 0] };
DIVISIONS.forEach((division, d) => {
  for (let n = 1; n <= 3; n++) {
    const i = d * 3 + n;
    const id = `rank_${division.toLowerCase()}_${n}`;
    const name = division[0] + division.slice(1).toLowerCase();
    rankTiers.push({ xp: 40 * i * (i + 1), rank_id: id, rank_name: name, rank_division: division, rewards: [coinsReward(10 * (d + 1), `rankroad.${i}`)] });
    rankXp[id] = [Math.max(10, 20 - d * 2), -2 * (i - 1)];
  }
});
const rankRoad = {
  is_account_road_active: true,
  is_timer_visible: false,
  seasons: {},
  account_road_data: { season_number: 1, start_date: SALE_START, end_date: SALE_END, tiers: rankTiers },
};

// Trophy road: coin rewards every few trophies.
const trophyTiers = [{ xp: 0, free_rewards: [] }];
for (let i = 1; i <= 30; i++) {
  trophyTiers.push({ xp: 10 * i * i, free_rewards: [coinsReward(5 * i, `trophyroad.${i}`)] });
}

const noMonitor = {};
const config = {
  BattlePassV3: battlePass,
  GameModesV4: gameModes,
  ProductsV7: products,
  GeneralConfigV4: general,
  StoreSettingsV9: store,
  GameEventsV4: { game_events: {} },
  DailyRewardsV2: { daily_rewards: { Version: "0", Rewards: [] } },
  XPBank: { is_active: false },
  ChallengesV2: challenges,
  DailySpinsConfig: { is_enabled: false, product: "", hours_to_refresh: 24 },
  FTUEConfigV1: { FirstTimeNotifications: [] },
  GameplaySettings: {
    fps_settings: {
      android_fps_monitor_settings: noMonitor,
      ios_fps_monitor_settings: noMonitor,
      web_fps_monitor_settings: noMonitor,
    },
    hud_settings: { default_hud_mode: "LOLStyle" },
    player_settings: { HitBoxSizeMultiplier: 1, StartingPlayerState: "Combat", DefaultSelectedWeapon: 1 },
    building_settings: { DefaultSelectedBuilding: "Wall" },
    touch_aim_assist: { UseLegacyAimAssist: false },
    controller_aim_assist: { UseLegacyAimAssist: false },
    matchmaking_settings: { trophy_count_weight: 1, power_score_weight: 0 },
  },
  Leaderboards: { are_events_enabled: false, events: {}, leaderboards: {} },
  LimitedLockerSpinsConfig: { is_enabled: false, product: "", hours_to_refresh: 24 },
  LootBoxesDataV2: { LootBoxes: {}, Pools: {} },
  LootBoxesGacha: {
    LootBoxes: {},
    ConfigurationsByRank: {},
    Pools: {},
    NumberOfLootboxSlots: 0,
    LobbyLootBoxesEnabled: false,
  },
  RankRoad: rankRoad,
  RankXPGainPerGameMode: { default_xp_per_rank: rankXp, gamemode_xp_per_rank_overrides: {} },
  TrophyRoadV2: {
    is_timer_visible: false,
    seasons: { 1: { start_date: SALE_START, end_date: SALE_END, tiers: trophyTiers } },
  },
  EquipmentV1: { are_loadouts_enabled: false },
  Subscriptions: { subscriptions: {} },
};

writeFileSync(
  new URL("../utils/1v1-446-config.json", import.meta.url),
  `${JSON.stringify(config, null, 1)}\n`,
);
console.log(
  Object.keys(skins).length, "skins,",
  Object.keys(emotes).length, "emotes,",
  Object.keys(coins).length, "coin packs",
);
