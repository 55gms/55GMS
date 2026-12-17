// Development stub for working out what 1v1.LOL 4.46 sends and expects
// (docs/1v1-backend.md). Not used in production.
//
//   node scripts/1v1-446-stub.mjs [--port 8446] [--signed-in]
//
// Serves this repo's static/ (so /misc/1v1-446/ is the hidden page) and
// answers the page's /api/1v1/* calls: /token with a fake account (with
// --signed-in), /config from services/onev1Rc446.js (or STUB_CONFIG, a JSON file), /psf/*
// with services/onev1Psf.js and /fn/* from REPLIES below, else {}. Every call
// and its reply is appended to stub-log.jsonl. The game's files come from
// the assets repo's CDN; point a browser's requests for
// cdn.jsdelivr.net/gh/55gms/assets@*/misc/1v1-446/ at a local copy to work
// offline. Photon is not stubbed: run the multiplayer server and set
// localStorage["gms-mp-base"].
import Fastify from "fastify";
import formbody from "@fastify/formbody";
import fastifyStatic from "@fastify/static";
import { appendFileSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { psfAnswer } from "../services/onev1Psf.js";
import { remoteConfig446 } from "../services/onev1Rc446.js";
import { serverUser446 } from "../services/onev1User446.js";

const args = process.argv.slice(2);
const port = Number(args[args.indexOf("--port") + 1]) || 8446;
const signedIn = args.includes("--signed-in");
const root = fileURLToPath(new URL("../static/", import.meta.url));
const LOG = process.env.STUB_LOG || "stub-log.jsonl";

const UUID = "00000000-0000-4000-8000-000000000446";
const b64 = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
const token = `${b64({ uuid: UUID, scope: "1v1", exp: Date.now() + 864e5, user_id: UUID, sub: UUID, name: "stub" })}.stub`;
const idToken = `${b64({ alg: "HS256", typ: "JWT" })}.${token}`;

// Replies by path; a function gets (params, req). Filled in as the game's
// screens are worked through.
const stubUser = (params) =>
  serverUser446({
    uuid: UUID,
    nickname: "stub",
    coins: 1234,
    xp: 3000,
    skins: ["lol.1v1.playerskins.pack.1", "lol.1v1.playerskins.pack.2"],
    equippedSkin: params.equippedSkin || "lol.1v1.playerskins.pack.1",
    pass: { xp: 600, claimed: [], earned: [] },
  });
const REPLIES = {
  "player/getRegionInfo": {
    Country: "US",
    Region: "us",
    IsBlocked: false,
    HasAgeGate: false,
    AgeGateLimit: 13,
  },
  "player/guestLogin": { PsfToken: "" },
  "player/login": (params) => stubUser(params),
  // UserBattlePass, as player/login carries it.
  "battlePass/refreshBattlePass": () => stubUser({}).BattlePass,
  // A JSON string, RFC 1123, as 3.800's multiplayer server answers.
  "userSettings/time": () => new Date().toUTCString(),
  friends: {
    Friends: [],
    SentInvites: [],
    PendingInvites: [],
    RecentlyPlayed: [],
  },
  "dailySpins/getDailySpinData2": {
    SpinsLeft: 0,
    RvsLeft: 0,
    MaxRvs: 0,
    MaxSpins: 0,
    LastTimeUsed: 0,
  },
  "challenges/getChallengesData": {
    DailyChallenges: {},
    SeasonalChallenges: {},
    SeasonalDropDays: [],
  },
};

function log(entry) {
  appendFileSync(
    LOG,
    `${JSON.stringify({ t: new Date().toISOString(), ...entry })}\n`,
  );
}

const app = Fastify();
app.register(formbody);
app.register(fastifyStatic, { root, redirect: true, dotfiles: "ignore" });
app.addContentTypeParser("*", { parseAs: "string" }, (req, body, done) =>
  done(null, body),
);

app.post("/api/1v1/token", (req, res) => {
  if (!signedIn) return res.status(401).send({ error: "sign_in" });
  res.send({ token, idToken, handle: "stub", uuid: UUID });
});
app.get("/api/1v1/config446", (req, res) => {
  const file = process.env.STUB_CONFIG;
  res.send(file ? JSON.parse(readFileSync(file, "utf8")) : remoteConfig446());
});
app.all("/api/1v1/psf/*", (req, res) => {
  const reply = psfAnswer(req.params["*"]);
  log({
    kind: "psf",
    method: req.method,
    path: req.params["*"],
    body: req.body,
    reply,
  });
  if (reply === null) return res.status(404).send({});
  res.type("application/json").send(JSON.stringify(reply));
});
app.all("/api/1v1/fn/*", (req, res) => {
  // 4.46 names its functions v446_<group>/<call>.
  const path = req.params["*"].replace(/^v446_/, "");
  const params = {
    ...req.query,
    ...(typeof req.body === "object" ? req.body : {}),
  };
  const entry = REPLIES[path];
  const reply =
    typeof entry === "function" ? entry(params, req) : (entry ?? {});
  log({
    kind: "fn",
    method: req.method,
    path,
    query: req.query,
    body: req.body,
    auth: req.headers["auth-token"] ? "yes" : "no",
    reply,
  });
  res.type("application/json").send(JSON.stringify(reply));
});
// What the multiplayer server asks (MP_SHARED_SECRET is not checked here).
app.post("/api/1v1/internal/verify", (req, res) => {
  const known = req.body?.token === token;
  log({ kind: "internal", path: "verify", known });
  if (!known) return res.status(404).send({});
  res.send({ uuid: UUID, handle: "stub", ratings: {} });
});
app.post("/api/1v1/internal/match", (req, res) => {
  log({ kind: "internal", path: "match", body: req.body });
  res.send({ ok: true });
});

await app.listen({ port, host: "::" });
console.log(`1v1 4.46 stub on http://localhost:${port}/misc/1v1-446/`);
