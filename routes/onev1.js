import express from "express";
import { sequelize } from "../models/index.js";
import {
  createScopedToken,
  readSession,
  verifyScopedToken,
} from "../utils/sessionToken.js";
import { rateLimit } from "../utils/rateLimit.js";
import { requireMultiplayerServer } from "../utils/mpInternal.js";
import { gameConfig } from "../services/onev1Config.js";
import { remoteConfig446 } from "../services/onev1Rc446.js";
import { mountPsf } from "../services/onev1Psf.js";
import { friendUuids } from "../services/onev1Friends.js";

// 1v1.lol on 55GMS accounts (docs/1v1-backend.md):
// - POST /api/1v1/token: a game token for the signed-in account
// - GET  /api/1v1/config: the remote config the game reads
// - GET  /api/1v1/config446: the same for build 4.46
// - /api/1v1/fn/<path>: the game's own backend calls, which the page
//   (static/misc/nowgg/index.html) sends here with the token in auth-token;
//   build 4.46 (static/misc/1v1-446/) names them v446_<path>, answered by
//   services/onev1Game446.js
// - /api/1v1/psf/*: 4.46's Playtika platform calls (services/onev1Psf.js)
// - /api/1v1/internal/*: for the multiplayer server only (MP_SHARED_SECRET)
export const GAME_TOKEN_SCOPE = "1v1";
const GAME_TOKEN_TTL_MS = 12 * 60 * 60 * 1000;
// 4.46 friend links (friends/token, friends/add).
const FRIEND_LINK_SCOPE = "1v1-friend-link";
const FRIEND_LINK_TTL_MS = 7 * 24 * 60 * 60 * 1000;

async function accountOf(uuid) {
  const [rows] = await sequelize.query(
    `SELECT uuid, username, handle_pending, premium FROM users WHERE uuid = :uuid`,
    { replacements: { uuid } },
  );
  return rows[0] || null;
}

// The account an auth-token names. 4.46 sends the id token the page gave it,
// a JWT-shaped "<header>.<game token>": the header is dropped.
function tokenUuid(raw) {
  const parts = String(raw || "").split(".");
  const token = parts.length === 3 ? parts.slice(1).join(".") : parts.join(".");
  return verifyScopedToken(token, GAME_TOKEN_SCOPE);
}

const b64 = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
const JWT_HEADER = b64({ alg: "HS256", typ: "JWT" });

export function createOneV1Router({
  game,
  game446,
  coins,
  billing = false,
} = {}) {
  const router = express.Router();

  router.post("/1v1/token", async (req, res) => {
    const session = readSession(req);
    if (!session?.uuid) return res.status(401).json({ error: "sign_in" });
    try {
      const account = await accountOf(String(session.uuid));
      if (!account) return res.status(401).json({ error: "sign_in" });
      if (account.handle_pending) {
        return res.status(409).json({ error: "handle_pending" });
      }
      // 4.46 reads the payload of its login token as a JWT's.
      const token = createScopedToken(
        account.uuid,
        GAME_TOKEN_SCOPE,
        GAME_TOKEN_TTL_MS,
        Date.now(),
        { user_id: account.uuid, sub: account.uuid, name: account.username },
      );
      res.json({
        token,
        idToken: token && `${JWT_HEADER}.${token}`,
        handle: account.username,
        uuid: account.uuid,
      });
    } catch (error) {
      console.error("[1v1] token failed:", error);
      res.status(503).json({ error: "unavailable" });
    }
  });

  if (coins) router.get("/1v1/coins/done", coins.coinsDonePage);

  router.get("/1v1/config", (req, res) => {
    res.set("Cache-Control", "public, max-age=300");
    res.json(gameConfig());
  });

  router.get("/1v1/config446", (req, res) => {
    res.set("Cache-Control", "public, max-age=300");
    res.json(remoteConfig446());
  });

  mountPsf(router);

  // --- the game's backend calls ----------------------------------------

  const fn = express.Router();
  const fn446 = express.Router();
  fn.use((req, res, next) => {
    if (!req.url.startsWith("/v446_")) return next();
    req.url = `/${req.url.slice("/v446_".length)}`;
    fn446(req, res, next);
  });
  const perAccount = rateLimit({
    windowMs: 60 * 1000,
    max: 120,
    message: "Too many requests",
    key: (req) => req.uuid,
  });

  // analytics is sent without a token and dropped.
  fn.post("/analytics", (req, res) => res.json({}));

  const authenticate = (req, res, next) => {
    const uuid = tokenUuid(req.headers["auth-token"]);
    if (!uuid) return res.status(401).json({ error: "User not logged in" });
    // The token alone is not enough: the 55GMS session it was made for must
    // still be signed in, so signing out of the site signs the game out too.
    const session = readSession(req);
    if (!session?.uuid || String(session.uuid) !== uuid) {
      return res.status(401).json({ error: "User not logged in" });
    }
    req.uuid = uuid;
    next();
  };
  fn.use(authenticate, perAccount);

  // Each handler returns the reply body, or throws a GameError for the
  // game's {"error": message} with a 4xx.
  const handle = (run) => async (req, res) => {
    try {
      const params = { ...req.query, ...(req.body || {}) };
      const out = await run(req.uuid, params, req);
      res.json(out ?? {});
    } catch (error) {
      if (error?.status) {
        return res.status(error.status).json({ error: error.message });
      }
      console.error(`[1v1] ${req.path} failed:`, error);
      res.status(500).json({ error: "Server error" });
    }
  };
  if (game) game.mount(fn, handle);
  if (coins) coins.mount(fn, handle, { billing });
  // Calls this build makes that change nothing here: the game's own
  // reports of results (the multiplayer server decides those), renames (the
  // name is the 55GMS handle) and the rest of docs/1v1-backend.md.
  for (const path of [
    "/rating/updateMMR",
    "/player/updateProgressAndStats",
    "/player/boostBattlePassRewards",
    "/player/nickname",
    "/battlePass/earnRewards",
  ]) {
    fn.post(path, (req, res) => res.json({}));
  }
  fn.use((req, res) => res.status(404).json({ error: "Not supported" }));
  router.use("/1v1/fn", fn);

  // Build 4.46: guest calls, then the account's.
  if (game446) {
    game446.mountGuest(fn446, handle);
    fn446.use(authenticate, perAccount);
    game446.mount(fn446, handle, {
      friendLink: {
        create: (uuid) =>
          createScopedToken(uuid, FRIEND_LINK_SCOPE, FRIEND_LINK_TTL_MS),
        owner: (token) =>
          typeof token === "string"
            ? verifyScopedToken(token, FRIEND_LINK_SCOPE)
            : null,
      },
    });
    if (coins) coins.mount(fn446, handle, { billing });
  }
  fn446.use((req, res) => res.status(404).json({ error: "Not supported" }));

  // --- the multiplayer server -------------------------------------------

  router.use("/1v1/internal", requireMultiplayerServer);
  router.post("/1v1/internal/verify", async (req, res) => {
    const uuid = verifyScopedToken(
      String(req.body?.token || ""),
      GAME_TOKEN_SCOPE,
    );
    if (!uuid) return res.status(404).json({ error: "unknown_token" });
    try {
      const account = await accountOf(uuid);
      if (!account || account.handle_pending) {
        return res.status(404).json({ error: "unknown_token" });
      }
      const ratings = game ? await game.ratingsOf(uuid) : {};
      res.json({ uuid, handle: account.username, ratings });
    } catch (error) {
      console.error("[1v1] verify failed:", error);
      res.status(503).json({ error: "unavailable" });
    }
  });
  // Friends and pending requests of an account, for 4.46's chat (multiplayer server).
  router.post("/1v1/internal/friends", async (req, res) => {
    const uuid = String(req.body?.uuid || "");
    if (!/^[0-9a-f-]{36}$/i.test(uuid))
      return res.status(400).json({ error: "uuid" });
    try {
      res.json(await friendUuids(uuid));
    } catch (error) {
      console.error("[1v1] friends failed:", error);
      res.status(503).json({ error: "unavailable" });
    }
  });
  if (game) {
    router.post("/1v1/internal/match", async (req, res) => {
      try {
        res.json(await game.applyMatch(req.body || {}));
      } catch (error) {
        if (error?.status) {
          return res.status(error.status).json({ error: error.message });
        }
        console.error("[1v1] match failed:", error);
        res.status(500).json({ error: "Server error" });
      }
    });
  }

  return router;
}
