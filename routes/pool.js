import {
  createScopedToken,
  readSession,
  verifyScopedToken,
} from "../utils/sessionToken.js";
import { requireMultiplayerServer } from "../utils/mpInternal.js";
import * as pool from "../services/pool.js";

// 8 Ball Pool's Lucky Cat league on 55GMS accounts (docs/multiplayer.md):
// - session routes for the page (static/misc/eight-ball-pool/): a game token
//   for the multiplayer server, the profile, the shop, the daily ticket and
//   the leaderboard
// - /api/pool/internal/*: for the multiplayer server only, which plays every
//   game an account plays: token checks and finished games
export const GAME_TOKEN_SCOPE = "pool";
const GAME_TOKEN_TTL_MS = 12 * 60 * 60 * 1000;

function sendError(req, res, error) {
  if (error instanceof pool.PoolError) {
    return res.status(error.status).send({ error: error.message });
  }
  console.error(`[pool] ${req.routeOptions.url} failed:`, error);
  res.status(500).send({ error: "Server error" });
}

export default async function poolRoutes(router) {
  // Session routes: the signed-in account runs `run(uuid, body)`.
  const session = (run) => async (req, res) => {
    const uuid = readSession(req)?.uuid;
    if (!uuid) return res.status(401).send({ error: "sign_in" });
    try {
      const result = await run(String(uuid), req.body || {});
      if (!result) return res.status(409).send({ error: "handle_pending" });
      res.send(result);
    } catch (error) {
      sendError(req, res, error);
    }
  };

  router.post(
    "/pool/token",
    session(async (uuid) => {
      const account = await pool.accountOf(uuid);
      if (!account) return null;
      return {
        token: createScopedToken(
          account.uuid,
          GAME_TOKEN_SCOPE,
          GAME_TOKEN_TTL_MS,
        ),
        expires: Date.now() + GAME_TOKEN_TTL_MS,
        handle: account.handle,
        uuid: account.uuid,
      };
    }),
  );
  router.get(
    "/pool/me",
    session((uuid) => pool.profile(uuid)),
  );
  router.post(
    "/pool/buy",
    session((uuid, body) => pool.buy(uuid, body.item)),
  );
  router.post(
    "/pool/equip",
    session((uuid, body) => pool.equip(uuid, body.item)),
  );
  router.post(
    "/pool/daily",
    session((uuid) => pool.claimDaily(uuid)),
  );
  router.get("/pool/leaderboard", async (req, res) => {
    try {
      res.header("Cache-Control", "no-store");
      res.send(await pool.leaderboard());
    } catch (error) {
      sendError(req, res, error);
    }
  });

  router.register(
    async function internalRoutes(internal) {
      internal.addHook("preHandler", requireMultiplayerServer);
      const handle = (run) => async (req, res) => {
        try {
          res.send(await run(req.body || {}));
        } catch (error) {
          sendError(req, res, error);
        }
      };

      internal.post(
        "/verify",
        handle(async (body) => {
          const uuid = verifyScopedToken(
            String(body.token || ""),
            GAME_TOKEN_SCOPE,
          );
          const profile = uuid ? await pool.verify(uuid) : null;
          if (!profile) throw new pool.PoolError("unknown_token", 404);
          return profile;
        }),
      );
      internal.post(
        "/result",
        handle((body) => pool.result(String(body.uuid || ""), body)),
      );
    },
    { prefix: "/pool/internal" },
  );
}
