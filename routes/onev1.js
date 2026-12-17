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
//   build 4.46 (static/misc/nowgg/) names them v446_<path>, answered by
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

export default async function onev1Routes(
  router,
  { game, game446, coins, billing = false },
) {
  // Unity also sends opaque telemetry. Only the JSON and form payloads
  // contribute arguments to game calls, as before.
  router.addContentTypeParser("*", { parseAs: "buffer" }, (req, body, done) =>
    done(null, {}),
  );

  router.post("/1v1/token", async (req, res) => {
    const session = readSession(req);
    if (!session?.uuid) return res.status(401).send({ error: "sign_in" });
    try {
      const account = await accountOf(String(session.uuid));
      if (!account) return res.status(401).send({ error: "sign_in" });
      if (account.handle_pending) {
        return res.status(409).send({ error: "handle_pending" });
      }
      // 4.46 reads the payload of its login token as a JWT's.
      const token = createScopedToken(
        account.uuid,
        GAME_TOKEN_SCOPE,
        GAME_TOKEN_TTL_MS,
        Date.now(),
        { user_id: account.uuid, sub: account.uuid, name: account.username },
      );
      res.send({
        token,
        idToken: token && `${JWT_HEADER}.${token}`,
        handle: account.username,
        uuid: account.uuid,
      });
    } catch (error) {
      console.error("[1v1] token failed:", error);
      res.status(503).send({ error: "unavailable" });
    }
  });

  if (coins) router.get("/1v1/coins/done", coins.coinsDonePage);

  router.get("/1v1/config", (req, res) => {
    res.header("Cache-Control", "public, max-age=300");
    res.send(gameConfig());
  });

  router.get("/1v1/config446", (req, res) => {
    res.header("Cache-Control", "public, max-age=300");
    res.send(remoteConfig446());
  });

  mountPsf(router);

  // --- the game's backend calls ----------------------------------------

  const perAccount = rateLimit({
    windowMs: 60 * 1000,
    max: 120,
    message: "Too many requests",
    key: (req) => req.uuid,
  });

  // analytics is sent without a token and dropped.
  router.post("/1v1/fn/analytics", (req, res) => res.send({}));

  const authenticate = (req, res, next) => {
    const uuid = tokenUuid(req.headers["auth-token"]);
    if (!uuid) return res.status(401).send({ error: "User not logged in" });
    // The token alone is not enough: the 55GMS session it was made for must
    // still be signed in, so signing out of the site signs the game out too.
    const session = readSession(req);
    if (!session?.uuid || String(session.uuid) !== uuid) {
      return res.status(401).send({ error: "User not logged in" });
    }
    req.uuid = uuid;
    next();
  };

  // Each handler returns the reply body, or throws a GameError for the
  // game's {"error": message} with a 4xx.
  const handle = (run) => async (req, res) => {
    try {
      const params = {
        ...req.query,
        ...(typeof req.body === "object" ? req.body : {}),
      };
      const out = await run(req.uuid, params, req);
      res.send(out ?? {});
    } catch (error) {
      if (error?.status) {
        return res.status(error.status).send({ error: error.message });
      }
      console.error(`[1v1] ${req.routeOptions.url} failed:`, error);
      res.status(500).send({ error: "Server error" });
    }
  };
  const unsupported = (req, res) =>
    res.status(404).send({ error: "Not supported" });
  router.register(
    async function gameRoutes(fn) {
      fn.addHook("preHandler", authenticate);
      fn.addHook("preHandler", perAccount);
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
        fn.post(path, (req, res) => res.send({}));
      }
      fn.all("/*", unsupported);
    },
    { prefix: "/1v1/fn" },
  );

  // Build 4.46: guest calls, then the account's.
  router.register(
    async function build446(guest) {
      if (game446) game446.mountGuest(guest, handle);
      guest.register(async function signedIn(fn446) {
        fn446.addHook("preHandler", authenticate);
        fn446.addHook("preHandler", perAccount);
        if (game446) {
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
        fn446.all("/*", unsupported);
      });
    },
    { prefix: "/1v1/fn/v446" },
  );

  // --- the multiplayer server -------------------------------------------

  router.register(
    async function internalRoutes(internal) {
      internal.addHook("preHandler", requireMultiplayerServer);
      internal.post("/verify", async (req, res) => {
        const uuid = verifyScopedToken(
          String(req.body?.token || ""),
          GAME_TOKEN_SCOPE,
        );
        if (!uuid) return res.status(404).send({ error: "unknown_token" });
        try {
          const account = await accountOf(uuid);
          if (!account || account.handle_pending) {
            return res.status(404).send({ error: "unknown_token" });
          }
          const ratings = game ? await game.ratingsOf(uuid) : {};
          res.send({ uuid, handle: account.username, ratings });
        } catch (error) {
          console.error("[1v1] verify failed:", error);
          res.status(503).send({ error: "unavailable" });
        }
      });
      // Friends and pending requests of an account, for 4.46's chat (multiplayer server).
      internal.post("/friends", async (req, res) => {
        const uuid = String(req.body?.uuid || "");
        if (!/^[0-9a-f-]{36}$/i.test(uuid))
          return res.status(400).send({ error: "uuid" });
        try {
          res.send(await friendUuids(uuid));
        } catch (error) {
          console.error("[1v1] friends failed:", error);
          res.status(503).send({ error: "unavailable" });
        }
      });
      if (game) {
        internal.post("/match", async (req, res) => {
          try {
            res.send(await game.applyMatch(req.body || {}));
          } catch (error) {
            if (error?.status) {
              return res.status(error.status).send({ error: error.message });
            }
            console.error("[1v1] match failed:", error);
            res.status(500).send({ error: "Server error" });
          }
        });
      }
    },
    { prefix: "/1v1/internal" },
  );
}
