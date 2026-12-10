# 1v1.lol backend (build 4.46)

1v1.LOL 4.46 (`static/misc/nowgg/`) keeps a signed-in player's data on
its own backend, Firebase Cloud Functions at
`https://us-central1-justbuild-cdb86.cloudfunctions.net/`, its configuration
in Firebase Remote Config and its login and telemetry on Playtika's PSF. None
of these work for us. 55GMS answers them instead. This page records what the
game sends and what it accepts. It was worked out from the IL2CPP metadata
(Il2CppDumper 6.7.46 on the build's wasm and `global-metadata.dat`: request
and reply classes, their `JsonProperty` names, the string literals), the
build's data (`LocalProductsData`, `ModesMenuSettings`, `ModesProperties`,
`PhotonServerSettings`, the Addressables catalog) and by driving the game
headless against `scripts/1v1-446-stub.mjs`, which logs every call. Rows
marked _unverified_ are read from the classes and still have to be seen
working; the task that builds the call checks them against the stub.

The 3.800 contract this replaces is in git history.

## Build

- Unity 2021.3.28f1, WebGL, IL2CPP, Addressables 1.22.3. Company
  `JustPlay.LOL`, product `1v1.LOL`, version `4.46`.
- Files: `Build/WebGL.{data,wasm,framework.js,loader.js}` and
  `StreamingAssets/aa/` (catalog and 16 bundles). The catalog's bundle ids are
  `{UnityEngine.AddressableAssets.Addressables.RuntimePath}/WebGL/<name>`, so
  bundles load from `<streamingAssetsUrl>/aa/WebGL/`.
- Hosted on 55gms/assets under `misc/1v1-446/`, files over 20 MB in 10 MB
  parts, loaded with `GameLoader`/`GameParts` like `misc/bike-bros`.
- The build's catalog (`utils/1v1-446-source/`, from
  `scripts/1v1-446-source.py`): 286 skins `lol.1v1.playerskins.pack.<n>`,
  24 pass masks `lol.1v1.playerskins.pack.tier.RV<n>`, 20 emotes
  `lol.1v1.playeremotes.pack.<n>`, 75 stickers, weapons, armors, loot boxes,
  bundles, 7 coin packs, `lol.1v1.battle.pass.premium`; 58 modes. Skin names
  are not in the build (the original served them in remote config): 3.800's
  names are kept for the ids it had, the rest are named from the model.

## The page's side (framework externs)

The game calls these on `window`; the page defines them.

| Function                                                                          | What the page does                                                                     |
| --------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| `initializeFireBase()`                                                            | Starts the remote-config send (below).                                                 |
| `checkIfConnected()`                                                              | Answers the login state: `SendMessage("PersistantObjects", "OnGotWebResponse", json)`. |
| `signInSilently()`, `signInAnonymously()`                                         | Same answer.                                                                           |
| `signInWithGoogle()`                                                              | Refreshes the 55GMS token; signed out → `/login?next=<page>`.                          |
| `signOut()`                                                                       | Answers as a guest.                                                                    |
| `returnIdToken()`                                                                 | The current id token, or `""`.                                                         |
| `initWebRVAd`, `showWebRVAd`, `requestNewAd`, `showInter`                         | 55GMS Ads (below).                                                                     |
| `showAds`, `hideAds`, `impl`, `setCOPPAFlag`, `updateFullscreen`, `lockedOccured` | No-ops.                                                                                |
| `getFirestoreListener(id)`, `detachFirestoreListener(id)`                         | No-ops; the first returns its id.                                                      |
| `xsollaPurchase(token, isSandbox, productId, done)`                               | Stripe panel, as 3.800's Xsolla stand-in.                                              |

The GameObject is spelt `PersistantObjects`.

**Login answer.** `OnGotWebResponse` takes `{"Result": 0, "Response": "<id token>"}`
when signed in and `{"Result": 1, "Response": "Not connected"}` for a guest.
The game splits the id token on `.` and reads the payload of the second part,
so it must look like a JWT: the page sends
`base64url({"alg":"HS256","typ":"JWT"}) + "." + <game token>`, and the game
token's payload carries `uuid`, `user_id`, `sub` and `name`. The game sends
the same id token back in `auth-token`; 55GMS drops the first segment of a
three-segment token before verifying it.

**Remote config.** The game reads it from
`SendMessage("PersistantObjects", "ActivateRemoteConfig", json)`, a JSON object
of strings, once, after `initializeFireBase` has been called; the page sends
it a second later. Sending it before boot reaches Firebase loses it; sending
nothing stops boot at `KeyNotFoundException: 'BattlePassID'`.

## Remote config

`GET /api/1v1/config446` (`services/onev1Rc446.js`). Each section is a string
`{"Configs":{"default":<section>}}` beside an id key whose value, `"default"`,
picks the entry. Enums are accepted as names (`"LC"`, `"Rare"`,
`"LOLCoins"`). The sections are built by `scripts/build-1v1-446-config.mjs`
into `utils/1v1-446-config.json`; `end_date` of the pass is set a year ahead
at serve time.

| Section                             | Id key                    | Class                                                                          | What 55GMS serves                                                                |
| ----------------------------------- | ------------------------- | ------------------------------------------------------------------------------ | -------------------------------------------------------------------------------- |
| `BattlePassV3`                      | `BattlePassID`            | `FirebaseBattlePassData`                                                       | season 2, 3.800's 22 tiers, `placement_xp` [win, loss]                           |
| `GameModesV4`                       | `GameModesID`             | `FirebaseGameModesData`                                                        | default Battle Royale, casual 1v1 Clash, ranked classic 1v1, practice and custom |
| `ProductsV7`                        | `ProductsID`              | `FirebaseProductsData`                                                         | skins, emotes, pickaxe, coin packs, pass premium and tier                        |
| `GeneralConfigV4`                   | `GeneralConfigID`         | `FirebaseGeneralConfigData`                                                    | links, ads, rv price, no tutorial, no age-gate popups                            |
| `StoreSettingsV9`                   | `StoreSettingsID`         | `FirebaseStoreSettingsData`                                                    | groups `tab_skins` (3.800's daily skins) and `tab_currency`                      |
| `GameEventsV4`                      | `GameEventsID`            | `FirebaseGameEventsData`                                                       | none                                                                             |
| `DailyRewardsV2`                    | `DailyRewardsID`          | `FirebaseDailyRewardsData`                                                     | none                                                                             |
| `XPBank`                            | `XPBankID`                | `is_active`, `max_xp`, …                                                       | off                                                                              |
| `ChallengesV2`                      | `ChallengesID`            | `FirebaseChallengesData`                                                       | on, no bonuses                                                                   |
| `DailySpinsConfig`                  | `DailySpinsId`            | `is_enabled`, `product`, `hours_to_refresh`                                    | off                                                                              |
| `FTUEConfigV1`                      | `FTUEConfigID`            | `FirebaseFTUEConfigData`                                                       | none                                                                             |
| `GameplaySettings`                  | `GameplaySettingsID`      | `FirebaseGameplaySettingsData`                                                 | LOL-style HUD                                                                    |
| `Leaderboards`                      | `LeaderboardsID`          | `FirebaseLeaderboardsData`                                                     | none yet (Task 5)                                                                |
| `LimitedLockerSpinsConfig`          | `LimitedLockerSpinID`     | as daily spins                                                                 | off                                                                              |
| `LootBoxesDataV2`, `LootBoxesGacha` | `LootBoxesId`             | `FirebaseLootBoxesData`, `FirebaseGachaLootBoxesData`                          | empty                                                                            |
| `RankRoad`                          | `RankRoadID`              | `FirebaseRankRoadData`                                                         | account road: unranked + 3 ranks in each of BRONZE … ELITE, coin rewards         |
| `RankXPGainPerGameMode`             | `RankXPGainPerGameModeId` | `default_xp_per_rank {rank_id: [win, loss]}`, `gamemode_xp_per_rank_overrides` | per rank                                                                         |
| `TrophyRoadV2`                      | `TrophyRoadID`            | `FirebaseTrophyRoadData`                                                       | season 1, 30 coin tiers                                                          |
| `EquipmentV1`                       | `EquipmentID`             | `are_loadouts_enabled`                                                         | off                                                                              |
| `Subscriptions`                     | `SubscriptionsId`         | `FirebaseSubscriptionsData`                                                    | none                                                                             |

Learned the hard way:

- `sale_start_date`/`sale_end_date` are a **sale window**, not availability.
  An open window with no `SalePrices` shows placeholder prices and throws
  `Nullable object must have a value`; products carry a closed window.
- Rank road needs `account_road_data.tiers`, else boot throws in
  `SelectMany`.
- Store group names are localization keys: `tab_skins`, `tab_currency`,
  `tab_offers`, `tab_battlepass`.

## Calling convention

- Calls go to `<base>v446_<group>/<call>`. The page rewrites the base to
  `/api/1v1/fn/`; 55GMS strips the `v446_` prefix.
- `auth-token: <id token>` on every call once signed in.
- POST bodies are `application/x-www-form-urlencoded`; JSON values travel
  inside a field. GETs carry parameters in the query string.
- A 2xx answer is parsed by Newtonsoft (property names case-insensitive);
  an error is a non-2xx.

## Boot sequence

Seen against the stub:

1. `GET challenges/getChallengesData` (no token, before login).
2. Remote config, then ~90 s of locale loading on a software renderer.
3. `GET player/getRegionInfo`.
4. Signed in: `GET player/login?device=&nickname=&limitedLockerSkins=<json>&equippedSkin=`
   → `ServerUser`. Then, signed in or not, `GET player/guestLogin?id=<install id>`.
5. Photon: name server, then master (below). `GET dailySpins/getDailySpinData2`,
   `GET userSettings/time`, `POST battlePass/refreshBattlePass battlePassId=default`,
   `GET friends`, `POST analytics events=<json>` every 10 s.
6. A legal-consent popup ("Welcome … Accept") the first time; local only.

## Calls

| Call                                                                                                                                                                                                                                                                                                     | Request                                                                    | Reply                                                                                                                                                                  | Seen working                                      |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------- |
| `GET player/getRegionInfo`                                                                                                                                                                                                                                                                               | none                                                                       | `RegionInfo {Country, Region, IsBlocked, HasAgeGate, AgeGateLimit}`                                                                                                    | yes                                               |
| `GET player/guestLogin`                                                                                                                                                                                                                                                                                  | `?id=<install id>`                                                         | `GuestLoginModel {PsfToken}` (`""`)                                                                                                                                    | yes                                               |
| `GET player/login`                                                                                                                                                                                                                                                                                       | above                                                                      | `ServerUser` (below)                                                                                                                                                   | yes                                               |
| `GET userSettings/time`                                                                                                                                                                                                                                                                                  | none                                                                       | a JSON string, RFC 1123 date. `{}` makes the game retry every 5 s and keeps the shop disabled                                                                          | yes                                               |
| `POST battlePass/refreshBattlePass`                                                                                                                                                                                                                                                                      | `battlePassId=default`                                                     | `UserBattlePass {Seasons, XPBankData}`. `{}` wipes the pass shown                                                                                                      | yes                                               |
| `GET friends`                                                                                                                                                                                                                                                                                            | none                                                                       | `UserFriends {Friends, SentInvites, PendingInvites, RecentlyPlayed}` of `FriendEntry {UserId, Timestamp, Status}`                                                      | parses                                            |
| `GET dailySpins/getDailySpinData2`                                                                                                                                                                                                                                                                       | none                                                                       | `{SpinsLeft, RvsLeft, MaxRvs, MaxSpins, LastTimeUsed}`                                                                                                                 | parses                                            |
| `GET challenges/getChallengesData`                                                                                                                                                                                                                                                                       | none                                                                       | `RemoteChallengesData {DailyChallenges, SeasonalChallenges: {id: {ID, Type, ConditionType, ConditionObject, PointsToComplete, Rewards, IsPremium}}, SeasonalDropDays}` | empty lists parse                                 |
| `POST product/coinPurchase` (buy with coins)                                                                                                                                                                                                                                                             | `id=<product>&cost=<price>&currencyType=LC`                                | `{}`: "Purchase success", coins taken off locally. One tap buys, no confirm                                                                                            | yes                                               |
| `POST player/skins/character/equip/list`                                                                                                                                                                                                                                                                 | `skinId=<id>`                                                              | `{}`                                                                                                                                                                   | sent                                              |
| `POST analytics`                                                                                                                                                                                                                                                                                         | `events=<json array>`                                                      | `{}`                                                                                                                                                                   | yes                                               |
| `POST player/emotes/character/update`                                                                                                                                                                                                                                                                    | _unverified_                                                               | `{}`                                                                                                                                                                   |                                                   |
| `POST player/skins/character/equip/weapon`                                                                                                                                                                                                                                                               | _unverified_                                                               | `{}`                                                                                                                                                                   |                                                   |
| `POST battlePass/claimReward`, `buyTierUp`, `buyPremium`, `engageFirstTimeWithBpSeason`                                                                                                                                                                                                                  | _unverified_ (Task 5)                                                      |                                                                                                                                                                        |                                                   |
| `POST challenges/claimChallenges`                                                                                                                                                                                                                                                                        | `dailyChallengesClaimed`, `seasonalChallengesClaimed` (JSON arrays of ids) | `ClaimChallengesMessage {UserBattlePass, UserChallenges}` _unverified_ (Task 6)                                                                                        |                                                   |
| `GET challenges/getUserChallenges`, `POST challenges/updateChallengesProgress`                                                                                                                                                                                                                           | _unverified_ (Task 6)                                                      | `UserChallenges`                                                                                                                                                       |                                                   |
| `GET friends`                                                                                                                                                                                                                                                                                            |                                                                            | `UserFriends {Friends, SentInvites, PendingInvites, RecentlyPlayed}` of `{UserId, Timestamp, Status}`                                                                  | yes                                               |
| `POST friends/invite` (in-game Add Friend: a request)                                                                                                                                                                                                                                                    | `friendId` (typed IDs arrive without dashes)                               | `{}`                                                                                                                                                                   | yes                                               |
| `POST friends/accept`, `reject`, `remove`                                                                                                                                                                                                                                                                | `friendId`                                                                 | `{}`                                                                                                                                                                   | accept yes; the game's Remove confirm never opens |
| `friends/token`, `POST friends/add` (friend link)                                                                                                                                                                                                                                                        | `add`: `friendId`, `token` _(name unverified)_                             | `token` → `TokenModel {Token, Timestamp}`, a friend-link token, never the login token                                                                                  |                                                   |
| `friends/friendData`, `recentPlayers`                                                                                                                                                                                                                                                                    | ids as a GET form body (dropped by the browser)                            | `{uuid: FriendData {Nickname, IsRandomGeneratedName, EquippedCharacterSkin, LastLogin}}`                                                                               | yes                                               |
| `leaderboards/getLeaderboardsData`, `checkForClaimableRewards`                                                                                                                                                                                                                                           | _unverified_ (Task 5)                                                      |                                                                                                                                                                        |                                                   |
| `rankRoad/claimRoadReward`, `trophyRoad/claimTierRewards`                                                                                                                                                                                                                                                | _unverified_                                                               |                                                                                                                                                                        |                                                   |
| `player/updateProgressAndStats`, `rating/updateMMR`, `player/boostBattlePassRewards`                                                                                                                                                                                                                     | game-side results                                                          | ignored: results come from the referee                                                                                                                                 |                                                   |
| `rating/guestMMR`                                                                                                                                                                                                                                                                                        | _unverified_                                                               |                                                                                                                                                                        |                                                   |
| `dailySpins/consumeSpin2`, `consumeRv2`, `lootBox/*`, `dailyReward/*`, `ageGate/*`, `product/{multiProductPurchase,rvCoinPurchase,xsollaToken,checkTransaction}`, Steam and receipt calls, `player/setAccountForDeletion`, `player/nickname`, `reports/reportUser`, `userSettings`, `userSettings/group` |                                                                            | not supported, or `{}` (Tasks 4–5)                                                                                                                                     |                                                   |

## `ServerUser`

`services/onev1User446.js` builds it. Every collection is present (an empty
list or object), so the game never meets null. Main fields:

- `ID`, `Nickname`, `CreatedAt`, `HardCurrency` (coins), `SoftCurrency` 0,
  `LoLTokens` 0, `XP`.
- Ratings: `Elo`, `CustomRating` (the game matches ranked 1v1 around it),
  `DuosRating`, `BoxRating`, `Rating`, `Deviation`, `Volatility`.
- `Skins {CharacterSkins, WeaponSkins, EquippedCharacterSkin, EquippedWeaponSkins, OwnedEmotes, EquippedEmotes}`.
  `EquippedCharacterSkin` is one id (3.800 had a list).
- `BattlePass {Seasons: {<season>: {IsPremium, XP, BoostEndTime, IsFirstEngagement, ClaimedRewards, EarnedRewards}}, XPBankData}`;
  rewards are placements `{Tier, IsRewardPremium, ProductId}`. The game reads
  the season named by `BattlePassV3.current_season` (2): 600 XP shows tier 3,
  100/250.
- `RankRoad {Seasons, AccountRoad {XP, HighestXP, AvailableRewards, ClaimedRewards}}`,
  `TrophyRoad {Seasons}`.
- `Challenges {CurrentFetchTime, LastFetchTime, LastDailyBonusClaimTime, CurrentStreak, DidClaimStreakBonus, DidClaimDailyBonus, DailyChallengesData, SeasonalChallengesData: {id: {Points, DidClaim, IsNew}}, ClaimReceipts}`.
- `Friends` as `GET friends`. `Premium {AdsDisabled, LTV}`.
  `Stats {TotalKills, TotalDeaths, Victories, Defeats, TotalGamesPlayed, ConsecutiveWins}`.
- Also present and empty: `AgeGate`, `Settings`, `PrivacySettings`,
  `DailyRewards`, `EventsProgression`, `Equipment`, `Inventory`,
  `Leaderboards`, `Logins`, `AccountDeletion`, `Offers`, `Subscriptions`.

## Playtika (PSF)

The game also talks to `onevone.psf.playtika.com`: registration, mobile
login and refresh, `login-service/me`, event streams and a STOMP messaging
socket. The page sends these to `/api/1v1/psf/*` (`services/onev1Psf.js`),
which answers with stand-in tokens; the messaging match is refused (404).
Event streams are accepted and dropped.

## Photon

- PUN AppId `748df142-c087-424c-b6ca-b57f4b0db24d`, AppVersion sent
  `0.287_2.42`, region `eu` (fixed), libversion 4.1.6.24.
- Photon Chat AppId `a91bc262-1acd-4909-9b09-03afb98ee202`, AppVersion
  `0.287`, region `us`; name-server auth carries `UserId` (225) = the player's
  `ID`. After that it sends chat op 5 (`UpdateStatus`, status 2).
- The page rewrites `*.exitgames.com` and `*.photonengine.io` sockets to
  `/api/mp/1v1/ns?name=&gms=<game token>`.
- Casual 1v1 against the current (3.800) server: `JoinLobby` `Typed:2`
  `1v1Lobby`, `JoinRandomGame` with SQL filter `C0 = '1v1'`, create, join the
  game server with player props `{platform, inputType, rankXP, elo, openSkill, skin, isLoggedIn, …}`.
  That works as is.

## Ads

`requestNewAd` (interstitial between matches) must end with
`OnWebInterstitialEnded`; the game holds matchmaking until it does.
`showWebRVAd` answers `OnWebRVStarted`, then `OnWebRVEnded` (no argument:
the game cannot be told the ad was not watched), then `OnWebRVReady`. A
no-fill or a blocked ad script ends at once; an ad that never settles is
given up after 45 s (interstitial) or 120 s (rewarded). The reward is paid by
55GMS only with the 55GMS Ads grant the page sends with the next rewarded
call (`X-GMS-Ad-Grant`).
