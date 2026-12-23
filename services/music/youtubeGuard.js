// Stands between the YouTube Music client and YouTube. When Google answers
// that this server is "sending automated queries", every pm2 worker stops
// asking for a while: more requests only keep the block going, and each takes
// seconds to be refused. See docs/music.md, "When YouTube blocks the server".
import { Platform } from "youtubei.js";
import { redis } from "./access.js";

const MINUTE = 60 * 1000;
// Each block within STRIKES_TTL of the last one pauses for longer.
const PAUSES = [2, 5, 15, 30, 60].map((n) => n * MINUTE);
const STRIKES_TTL = 6 * 60 * MINUTE;
const PAUSE_KEY = "music:youtube:pause";
const STRIKES_KEY = "music:youtube:strikes";

let pausedUntil = 0;
let strikes = 0;
let lastStrike = 0;

export const isPaused = (error) => error?.code === "youtube_paused";

function paused() {
  return Object.assign(new Error("YouTube is paused after a block"), {
    status: 503,
    code: "youtube_paused",
  });
}

async function checkPause() {
  if (Date.now() < pausedUntil) throw paused();
  const left = Number(await redis(["PTTL", PAUSE_KEY]).catch(() => null));
  if (left > 0) {
    pausedUntil = Date.now() + left;
    throw paused();
  }
}

// Starts a pause, once per block however many requests it refused at once.
const PAUSE = `
if redis.call("EXISTS", KEYS[1]) == 1 then return {0, redis.call("PTTL", KEYS[1])} end
local strikes = redis.call("INCR", KEYS[2])
redis.call("PEXPIRE", KEYS[2], ARGV[1])
local ms = ARGV[math.min(strikes, #ARGV - 1) + 1]
redis.call("SET", KEYS[1], "1", "PX", ms)
return {1, tonumber(ms)}`;

async function pause(status) {
  const now = Date.now();
  if (now < pausedUntil) return;
  // Held at once, so requests failing together count as one block.
  pausedUntil = now + PAUSES[0];
  const answer = await redis([
    "EVAL",
    PAUSE,
    "2",
    PAUSE_KEY,
    STRIKES_KEY,
    String(STRIKES_TTL),
    ...PAUSES.map(String),
  ]).catch(() => null);
  let first = true;
  let ms;
  if (answer) {
    first = Number(answer[0]) === 1;
    ms = Number(answer[1]);
  } else {
    strikes = now - lastStrike > STRIKES_TTL ? 1 : strikes + 1;
    lastStrike = now;
    ms = PAUSES[Math.min(strikes, PAUSES.length) - 1];
  }
  pausedUntil = now + ms;
  if (first) {
    console.warn(
      `music: YouTube blocked this server (${status}); pausing requests for ${Math.round(ms / MINUTE)} min`,
    );
  }
}

// Google's block page, not a 403 about one video or playlist.
async function isBlock(response) {
  if (response.status === 429) return true;
  if (response.status !== 403) return false;
  const body = await response
    .clone()
    .text()
    .catch(() => "");
  return /automated queries|<title>Sorry/i.test(body);
}

export async function guardedFetch(input, init) {
  await checkPause();
  const response = await Platform.shim.fetch(input, init);
  if (await isBlock(response)) {
    await pause(response.status);
    throw paused();
  }
  return response;
}
