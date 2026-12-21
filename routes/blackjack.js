import {
  createScopedToken,
  readSession,
  verifyScopedToken,
} from "../utils/sessionToken.js";
import { requireMultiplayerServer } from "../utils/mpInternal.js";
import * as blackjack from "../services/blackjack.js";

// Last Stop Blackjack on 55GMS accounts (docs/multiplayer.md):
// - session routes for the page (static/misc/blackjack/): a game token for
//   the multiplayer server, the profile, the shop, the daily ticket,
//   reboarding and the leaderboard
// - /api/blackjack/internal/*: for the multiplayer server only, which deals
//   every hand an account plays: token checks, bets, settled rounds and
//   race prizes
export const GAME_TOKEN_SCOPE = "blackjack";
const GAME_TOKEN_TTL_MS = 12 * 60 * 60 * 1000;

function sendError(req, res, error) {
  if (error instanceof blackjack.BlackjackError) {
    return res.status(error.status).send({ error: error.message });
  }
  console.error(`[blackjack] ${req.routeOptions.url} failed:`, error);
  res.status(500).send({ error: "Server error" });
}

export default async function blackjackRoutes(router) {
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
    "/blackjack/token",
    session(async (uuid) => {
      const account = await blackjack.accountOf(uuid);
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
    "/blackjack/me",
    session((uuid) => blackjack.profile(uuid)),
  );
  router.post(
    "/blackjack/buy",
    session((uuid, body) => blackjack.buy(uuid, body.item)),
  );
  router.post(
    "/blackjack/equip",
    session((uuid, body) => blackjack.equip(uuid, body.item)),
  );
  router.post(
    "/blackjack/daily",
    session((uuid) => blackjack.claimDaily(uuid)),
  );
  router.post(
    "/blackjack/reboard",
    session((uuid) => blackjack.reboard(uuid)),
  );
  router.get("/blackjack/leaderboard", async (req, res) => {
    try {
      res.header("Cache-Control", "no-store");
      res.send(await blackjack.leaderboard());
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
          const profile = uuid ? await blackjack.verify(uuid) : null;
          if (!profile)
            throw new blackjack.BlackjackError("unknown_token", 404);
          return profile;
        }),
      );
      internal.post(
        "/bet",
        handle((body) =>
          blackjack.bet(String(body.uuid || ""), body.source, body.amount),
        ),
      );
      internal.post(
        "/void",
        handle((body) =>
          blackjack.voidBet(String(body.uuid || ""), body.source),
        ),
      );
      internal.post(
        "/settle",
        handle((body) => blackjack.settle(String(body.uuid || ""), body)),
      );
      internal.post(
        "/race",
        handle((body) =>
          blackjack.raceWon(String(body.uuid || ""), body.source),
        ),
      );
    },
    { prefix: "/blackjack/internal" },
  );
}
