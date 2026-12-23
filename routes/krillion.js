import accepts from "accepts";
import zlib from "node:zlib";
import { rateLimit } from "../utils/rateLimit.js";
import {
  currentDiveDate,
  findAnswer,
  getDay,
  getDayFor,
  getPopularity,
  getReveal,
  isDate,
} from "../services/krillion.js";
import { recordScore } from "../services/krillionScores.js";
import {
  answersJson,
  getPool,
  findInPrompt,
  poolForParty,
} from "../services/krillionPool.js";
import { getGame } from "../services/krillionUnlimited.js";
import { readSession, createScopedToken } from "../utils/sessionToken.js";
import { requireMultiplayerServer } from "../utils/mpInternal.js";

// The API the Krillion pages under /misc/krillion/ talk to:
// - the daily game, answered from the day's cached copy (services/krillion.js)
// - Unlimited (/unlimited/<n>), dealt here from the prompt pool
//   (services/krillionPool.js, services/krillionUnlimited.js)
// - Puffer Party's token (/party/token); the game itself runs on the
//   multiplayer server, which reads the pool and the accounts through
//   /internal/* (MP_SHARED_SECRET)
// - GMS profiles, friend scores and the local archive and themed packs.
const MAX_ANSWER_LENGTH = 120;
const PARTY_TOKEN_TTL_MS = 12 * 60 * 60 * 1000;

let accounts = null;
let party = null;
export function enableKrillionParty(service, multiplayer = true) {
  accounts = service;
  if (multiplayer) party = service;
}

async function finish(req, dive, score) {
  const uuid = readSession(req)?.uuid;
  if (
    !accounts ||
    !uuid ||
    !Number.isInteger(score) ||
    score < 0 ||
    score > 700
  )
    return false;
  try {
    await accounts.saveDive(uuid, dive, score);
    return true;
  } catch (error) {
    console.error("[krillion] saving dive:", error.message);
    return false;
  }
}

export default async function krillionRoutes(router) {
  const submitLimit = rateLimit({
    windowMs: 60_000,
    max: 90,
    message: "Too many answers. Wait a moment.",
  });
  // Unlimited's answers count apart from the daily game's.
  const unlimitedSubmitLimit = rateLimit({
    windowMs: 60_000,
    max: 90,
    message: "Too many answers. Wait a moment.",
  });

  // A day that cannot be loaded at all (first boot with krillion.io down).
  const withDay = async (req, res) => {
    try {
      req.krillionDay = await getDay();
    } catch {
      res.status(503).send({ error: "Today's prompts are not available yet" });
    }
  };

  router.get("/today", { preHandler: withDay }, (req, res) => {
    res.header("Cache-Control", "public, max-age=30");
    res.type("application/json").send(req.krillionDay.todayText);
  });

  router.get("/reveal", { preHandler: withDay }, async (req, res) => {
    const date =
      req.query.date === undefined ? req.krillionDay.date : req.query.date;
    if (!isDate(date)) return res.status(400).send({ error: "Bad date" });
    try {
      const gz = await getReveal(date);
      if (!gz) return res.status(404).send({ error: "That day is not cached" });
      // Today's answers grow while the day lasts.
      const maxAge = date === req.krillionDay.date ? 60 : 600;
      res.headers({
        "Cache-Control": `public, max-age=${maxAge}`,
        Vary: "Accept-Encoding",
      });
      res.type("application/json");
      if (accepts(req.raw).encodings("gzip")) {
        res.header("Content-Encoding", "gzip");
        return res.send(gz);
      }
      res.send(zlib.gunzipSync(gz));
    } catch {
      res.status(500).send({ error: "Could not read that day" });
    }
  });

  // Scores what the player typed against the day's answer table. There is no
  // leaderboard here, so no receipt comes back.
  // A game started before the reset is scored against its own day.
  router.post("/submit", { preHandler: submitLimit }, async (req, res) => {
    const { date, promptId, answer } = req.body ?? {};
    let day;
    try {
      day = await getDayFor(date);
    } catch {
      return res
        .status(503)
        .send({ error: "Today's prompts are not available yet" });
    }
    if (!day) {
      return res.status(409).send({ error: "That day is over" });
    }
    if (typeof promptId !== "string" || !day.prompts.has(promptId)) {
      return res.status(400).send({ error: "Unknown prompt" });
    }
    if (typeof answer !== "string" || answer.length > MAX_ANSWER_LENGTH) {
      return res.send({ accepted: false });
    }
    const found = findAnswer(day, promptId, answer);
    if (!found) return res.send({ accepted: false });
    res.send({
      accepted: true,
      tier: found.tier,
      score: found.score,
      answer: found.answer,
      ...(found.displayAnswer ? { displayAnswer: found.displayAnswer } : {}),
      ...(found.quip ? { quip: found.quip } : {}),
    });
  });

  // Never an announcement. Every Krillion page asks, so the answer must not
  // wait on (or fail with) the daily fetch; it holds for an hour.
  router.get("/announcements/current", (req, res) => {
    res.send({
      announcement: null,
      expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    });
  });

  const completeLimit = rateLimit({
    windowMs: 60_000,
    max: 20,
    message: "Too many finishes. Wait a moment.",
  });

  // A finished day: counted among today's scores (services/krillionScores.js)
  // for the results screen's percentile and distribution chart.
  router.post(
    "/today/complete",
    { preHandler: [completeLimit, withDay] },
    async (req, res) => {
      const { date, playerId, score } = req.body ?? {};
      if (date !== req.krillionDay.date || !Number.isFinite(score)) {
        return res.send({ ok: true });
      }
      await finish(req, "daily:" + date, score);
      try {
        const { betterThan, dist } = await recordScore(
          date,
          String(playerId ?? ""),
          score,
        );
        res.send({ ok: true, betterThan, dist });
      } catch {
        res.send({ ok: true });
      }
    },
  );

  // How many players gave each answer, as of the day's last fetch. A 403
  // tells the page to stop asking (a 404 would be retried every 45 seconds).
  router.get("/answer-popularity", async (req, res) => {
    const text = await getPopularity(String(req.query.date ?? ""));
    if (!text) {
      return res
        .status(403)
        .send({ error: "Popularity is not available for this day" });
    }
    res.header("Cache-Control", "public, max-age=60");
    res.type("application/json").send(text);
  });

  // --- Unlimited --------------------------------------------------------

  const unlimitedGame = async (req, res) => {
    try {
      const game = await getGame(Number(req.params.game));
      if (!game || game.tooFar) {
        return res.status(404).send({
          error: "No such dive",
          ...(game ? { lastGame: game.lastGame } : {}),
        });
      }
      req.unlimited = game;
    } catch (error) {
      console.error("[krillion] unlimited:", error.message);
      res.status(503).send({ error: "Unlimited is not available yet" });
    }
  };

  router.get("/unlimited/:game", { preHandler: unlimitedGame }, (req, res) => {
    const { game, version, lastGame, rounds } = req.unlimited;
    res.send({
      game,
      version,
      lastGame,
      prompts: rounds.map((r) => ({ id: r.round, text: r.prompt.text })),
    });
  });

  router.get(
    "/unlimited/:game/reveal",
    { preHandler: unlimitedGame },
    async (req, res) => {
      const rounds = await Promise.all(
        req.unlimited.rounds.map(async ({ round, prompt }) => {
          // The answers are JSON already, and long: put in as they are.
          const start = JSON.stringify({ round, text: prompt.text });
          return `${start.slice(0, -1)},"answers":${await answersJson(prompt)}}`;
        }),
      );
      res.header("Cache-Control", "public, max-age=600");
      res.type("application/json").send(`{"rounds":[${rounds.join(",")}]}`);
    },
  );

  router.post(
    "/unlimited/:game/submit",
    { preHandler: [unlimitedSubmitLimit, unlimitedGame] },
    async (req, res) => {
      const { round, answer, version } = req.body ?? {};
      if (version !== req.unlimited.version) {
        return res.status(409).send({ error: "This dive changed" });
      }
      const entry = req.unlimited.rounds.find((r) => r.round === round);
      if (!entry) return res.status(400).send({ error: "Unknown round" });
      // The client posts a finish only after all seven rounds have a
      // receipt. These mark completed rounds, not proof of a ranked score.
      const receipt = version + ":" + round;
      if (typeof answer !== "string" || answer.length > MAX_ANSWER_LENGTH)
        return res.send({ accepted: false, receipt });
      const found = await findInPrompt(entry.prompt, answer);
      if (!found) return res.send({ accepted: false, receipt });
      res.send({
        accepted: true,
        receipt,
        tier: found.tier,
        score: found.score,
        answer: found.answer,
        ...(found.quip ? { quip: found.quip } : {}),
      });
    },
  );

  router.post(
    "/unlimited/:game/complete",
    { preHandler: [completeLimit, unlimitedGame] },
    async (req, res) => {
      const { version, score } = req.body ?? {};
      if (version !== req.unlimited.version)
        return res.status(409).send({ error: "This dive changed" });
      await finish(req, "unlimited:" + req.unlimited.game, score);
      res.send({ ok: true });
    },
  );

  router.get("/account", async (req, res) => {
    const uuid = readSession(req)?.uuid;
    if (!uuid) return res.status(401).send({ error: "Sign in to 55GMS" });
    if (!accounts)
      return res.status(503).send({ error: "GMS profiles are unavailable" });
    const profile = await accounts.profile(uuid, currentDiveDate());
    if (!profile)
      return res
        .status(403)
        .send({ error: "Choose a GMS handle in your profile first" });
    res.send(profile);
  });

  router.get("/library", async () => [...(await getPool()).dives.keys()]);
  router.get("/library/:id", async (req, res) => {
    const dive = (await getPool()).dives.get(req.params.id);
    if (!dive) return res.status(404).send({ error: "Dive unavailable" });
    res.send(dive.map((p) => p.text));
  });
  router.post(
    "/library/:id",
    { preHandler: completeLimit },
    async (req, res) => {
      const dive = (await getPool()).dives.get(req.params.id);
      const answers = req.body?.answers;
      if (
        !dive ||
        !Array.isArray(answers) ||
        answers.length !== 7 ||
        answers.some(
          (a) => typeof a !== "string" || a.length > MAX_ANSWER_LENGTH,
        )
      )
        return res.status(400).send({ error: "Expected seven answers" });
      const results = await Promise.all(
        dive.map(async (prompt, i) => {
          const match = await findInPrompt(prompt, answers[i]);
          return {
            answer: match?.answer ?? null,
            score: match?.score ?? 0,
            best: prompt.best,
          };
        }),
      );
      const score = results.reduce((sum, r) => sum + r.score, 0);
      const saved = await finish(req, req.params.id, score);
      res.send({ score, results, saved });
    },
  );

  // --- Puffer Party ------------------------------------------------------

  // The token the Party page sends the multiplayer server: a signed-in
  // 55GMS account's, else "guest". The page adds the session header itself
  // (static/misc/krillion/party/index.html) where the cookie is stripped.
  router.all("/party/token", async (req, res) => {
    const exp = Math.floor((Date.now() + PARTY_TOKEN_TTL_MS) / 1000);
    const session = readSession(req);
    if (session?.uuid && party) {
      try {
        const account = await party.accountOf(String(session.uuid));
        const token =
          account &&
          createScopedToken(
            account.uuid,
            party.PARTY_TOKEN_SCOPE,
            PARTY_TOKEN_TTL_MS,
          );
        if (token) return res.send({ token, exp, handle: account.handle });
      } catch (error) {
        console.error("[krillion] party token failed:", error);
      }
    }
    res.send({ token: "guest", exp });
  });

  // --- the multiplayer server --------------------------------------------

  router.register(
    async function internalRoutes(internal) {
      internal.addHook("preHandler", requireMultiplayerServer);
      internal.get("/pool", async (req, res) => {
        try {
          const pool = await getPool();
          if (!pool.prompts.length) {
            return res.status(503).send({ error: "The pool is empty" });
          }
          if (req.query.version === pool.version) {
            return res.send({ version: pool.version });
          }
          const gz = await poolForParty(pool);
          res.headers({
            "Content-Encoding": "gzip",
            "Content-Type": "application/json",
          });
          res.send(gz);
        } catch (error) {
          console.error("[krillion] pool failed:", error);
          res.status(500).send({ error: "Server error" });
        }
      });
      const accountCall = (run) => async (req, res) => {
        if (!party) return res.status(503).send({ error: "Accounts are off" });
        try {
          res.send(await run(req.body || {}));
        } catch (error) {
          if (error instanceof party.PartyError) {
            return res.status(error.status).send({ error: error.message });
          }
          console.error(`[krillion] ${req.routeOptions.url} failed:`, error);
          res.status(500).send({ error: "Server error" });
        }
      };
      internal.post("/verify", async (req, res) => {
        if (!party) return res.status(503).send({ error: "Accounts are off" });
        try {
          const account = await party.verify(req.body?.token);
          if (!account) return res.status(404).send({ error: "unknown_token" });
          res.send(account);
        } catch (error) {
          console.error("[krillion] verify failed:", error);
          res.status(503).send({ error: "unavailable" });
        }
      });
      internal.post(
        "/rating",
        accountCall((body) => party.ratingOf(String(body.uuid || ""))),
      );
      internal.post(
        "/game",
        accountCall((body) => party.applyGame(body)),
      );
    },
    { prefix: "/internal" },
  );

  const missing = (req, res) => {
    res.status(404).send({ error: "Not part of the cached daily game" });
  };
  router.all("/", missing);
  router.all("/*", missing);
}
