// The ServerUser object the 4.46 build parses from player/login (and from
// calls that answer with the whole user). Pure: callers pass what the
// database holds; every collection is present so the game never meets null.
// Field list: docs/1v1-backend.md ("ServerUser").

const DEFAULT_RATING = 1000;

const road = (seasons = {}) => ({ Seasons: seasons });

export function serverUser446({
  uuid,
  nickname,
  createdAt = new Date(0),
  coins = 0,
  xp = 0,
  elo = DEFAULT_RATING,
  duosElo = DEFAULT_RATING,
  stats = {},
  premium = false,
  skins = [],
  weaponSkins = [],
  emotes = [],
  equippedSkin = "",
  equippedEmotes = [],
  settings = {},
  season = 2,
  pass = { xp: 0, claimed: [], earned: [] },
  rankRoad = { xp: 0, highestXp: 0, available: [], claimed: [] },
  challenges = null,
  friends = null,
  now = Date.now(),
}) {
  return {
    ID: uuid,
    Nickname: nickname,
    CreatedAt: new Date(createdAt).toISOString(),
    BoxRating: DEFAULT_RATING,
    DuosRating: duosElo,
    Volatility: 0.06,
    SoftCurrency: 0,
    Rating: DEFAULT_RATING,
    XP: xp,
    // The game searches ranked 1v1 opponents around CustomRating.
    CustomRating: elo,
    Elo: elo,
    HardCurrency: coins,
    LoLTokens: 0,
    FriendInviteLink: { Token: "", Timestamp: new Date(0).toISOString() },
    DevicePerformanceTier: 0,
    Deviation: 350,
    PsfToken: "",
    AgeGate: {
      IsUnderage: false,
      GuardianEmail: "",
      GuardianPermissionGranted: [],
      ShouldShowUpdatedPermissionsPopup: false,
    },
    NonconsumablePacks: [],
    Settings: {
      Controls: settings.Controls || {},
      SettingsVersion: settings.SettingsVersion || 0,
    },
    Skins: {
      CharacterSkins: skins,
      WeaponSkins: weaponSkins,
      EquippedCharacterSkin: equippedSkin,
      EquippedWeaponSkins: [],
      OwnedEmotes: emotes,
      EquippedEmotes: equippedEmotes,
    },
    BattlePass: {
      Seasons: {
        [season]: {
          IsPremium: premium,
          XP: pass.xp,
          BoostEndTime: 0,
          IsFirstEngagement: false,
          ClaimedRewards: pass.claimed,
          EarnedRewards: pass.earned,
        },
      },
      XPBankData: { LastXPRefreshTimestamp: now / 1000, XPLeft: 0 },
    },
    PrivacySettings: {
      HasSeenTailoredAdsPopup: true,
      HasAcceptedTailoredAds: false,
    },
    TrophyRoad: road(),
    RankRoad: {
      ...road(),
      AccountRoad: {
        XP: rankRoad.xp,
        HighestXP: rankRoad.highestXp,
        AvailableRewards: rankRoad.available,
        ClaimedRewards: rankRoad.claimed,
      },
    },
    DailyRewards: {
      Version: "0",
      Rewards: [],
      InfluencerCampaign: { LastSkinClaimTimestamp: 0 },
    },
    EventsProgression: { Events: {} },
    Equipment: {
      PowerScore: 0,
      MaxHealth: 100,
      MaxArmor: 100,
      Equipment: {},
      UpgradeCards: {},
      EquippedLoadout: 0,
      AvailableLoadouts: 1,
      AvailableArmorSlots: 0,
      AvailableWeaponSlots: 0,
      Loadouts: [],
    },
    Inventory: { LootBoxes: [], Spins: [] },
    Challenges: challenges || {
      CurrentFetchTime: now,
      LastFetchTime: now,
      LastDailyBonusClaimTime: 0,
      CurrentStreak: 0,
      DidClaimStreakBonus: false,
      DidClaimDailyBonus: false,
      DailyChallengesData: {},
      SeasonalChallengesData: {},
      ClaimReceipts: [],
    },
    Leaderboards: { Nickname: nickname, Leaderboards: {} },
    Friends: friends || {
      Friends: [],
      SentInvites: [],
      PendingInvites: [],
      RecentlyPlayed: [],
    },
    Premium: { AdsDisabled: premium, LTV: 0 },
    Stats: {
      TotalKills: stats.TotalKills || 0,
      TotalDeaths: stats.TotalDeaths || 0,
      Victories: { ...stats.Victories },
      Defeats: { ...stats.Defeats },
      TotalGamesPlayed: stats.TotalGamesPlayed || 0,
      ConsecutiveWins: stats.ConsecutiveWins || 0,
    },
    Logins: {
      LastLoginTime: now,
      CurrentLoginTime: now,
      TotalLogins: 1,
      DailyConsecutiveLogins: 1,
    },
    AccountDeletion: {
      ID: "",
      AccountDeleteTimestamp: 0,
      YoungUserDeleteTimestamp: 0,
    },
    Offers: { Offers: {} },
    Subscriptions: { Subscriptions: {} },
  };
}
