import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";

const gzip = promisify(zlib.gzip);
const gunzip = promisify(zlib.gunzip);

// Krillion (krillion.io) is a daily game: seven prompts, the same for
// everyone, and an answer scores by how rare it is. This server keeps its own
// copy of each day and plays the part of the game's API (the page under
// /misc/krillion/ calls /api/krillion/*) without sending any visitor to
// krillion.io.
//
// The day's answers come from krillion.io's public answer popularity (how
// many players gave each answer today, the counts its results screen shows):
// every answer in it is one their server accepted, and the share of players
// who gave it sets its tier here. It is fetched when the day starts and again
// every REFRESH_MS while the day lasts, so answers players find during the
// day are added; past days are only kept as they were last fetched.
//
// One copy per day, on disk, shared by every pm2 worker: the worker holding
// the lock file fetches, the rest read the files.
const UPSTREAM = "https://krillion.io";
export const KRILLION_CACHE_DIR =
  process.env.KRILLION_CACHE_DIR ||
  path.join(
    path.dirname(fileURLToPath(import.meta.url)),
    "..",
    ".krillion-cache",
  );
const FETCH_TIMEOUT_MS = 180_000;
const RETRY_MS = 30_000;
const REFRESH_MS = 15 * 60_000;
const REFRESH_RETRY_MS = 60_000;
// Tiers by the share of the day's players who gave the answer.
const TIER_SHARES = [
  { tier: "plankton", min: 0.03, score: 10 },
  { tier: "schooler", min: 0.005, score: 30 },
  { tier: "rare", min: 0.0005, score: 60 },
  { tier: "deepcut", min: 0, score: 85 },
];
const LOCK_STALE_MS = 2 * 60_000;
const LOCK_WAIT_MS = 30_000;
const KEEP_FILES = 3; // days of score logs
const DATE = /^\d{4}-\d{2}-\d{2}$/;

const CACHE_DIR = KRILLION_CACHE_DIR;

const todayFile = (date) => path.join(CACHE_DIR, `${date}.today.json`);
const revealFile = (date) => path.join(CACHE_DIR, `${date}.reveal.json.gz`);
const lockFile = path.join(CACHE_DIR, "fetch.lock");

export const isDate = (value) => typeof value === "string" && DATE.test(value);

// "Mr. Peabody & Sherman", "mr peabody and sherman" and "Mr Peabody and
// Sherman" are one answer.
export function normalize(text) {
  return String(text)
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

function checkToday(today) {
  const ok =
    today &&
    isDate(today.date) &&
    Number.isFinite(Date.parse(today.resetsAt)) &&
    Array.isArray(today.prompts) &&
    today.prompts.length > 0 &&
    today.prompts.every(
      (p) => typeof p?.id === "string" && typeof p.text === "string",
    );
  if (!ok) throw new Error("Krillion's /api/today has an unexpected shape");
}

function checkReveal(reveal, today) {
  const ok =
    reveal?.date === today.date &&
    Array.isArray(reveal.prompts) &&
    today.prompts.every((p) => {
      const found = reveal.prompts.find((r) => r?.id === p.id);
      return found && Array.isArray(found.answers) && found.answers.length > 0;
    });
  if (!ok) throw new Error("Krillion's answer popularity has no answers yet");
}

// The day's answers, in the shape of the reveal the page shows at the end.
function buildReveal(today, popularity, fetchedAt) {
  if (
    popularity?.date !== today.date ||
    typeof popularity.prompts !== "object"
  ) {
    throw new Error("Krillion's answer popularity has an unexpected shape");
  }
  const prompts = today.prompts.map((prompt) => {
    const counts = popularity.prompts?.[prompt.id];
    const given =
      counts && typeof counts === "object"
        ? Object.entries(counts).filter(
            ([answer, count]) =>
              answer.trim() && Number.isSafeInteger(count) && count > 0,
          )
        : [];
    const total = given.reduce((sum, [, count]) => sum + count, 0);
    const answers = given
      .map(([answer, count]) => {
        const { tier, score } = TIER_SHARES.find((t) => count / total >= t.min);
        return { answer, tier, score, count };
      })
      .sort((a, b) => b.score - a.score || a.answer.localeCompare(b.answer));
    return { id: prompt.id, text: prompt.text, answers };
  });
  return { date: today.date, fetchedAt, prompts };
}

// The answers as a lookup, one per prompt. Only what a reply needs is kept
// (the reveal file itself is served from the compressed copy).
function indexDay(today, todayText, revealGz, reveal) {
  const prompts = new Map();
  for (const prompt of reveal.prompts) {
    const answers = [];
    const keys = new Map();
    for (const item of prompt.answers) {
      const entry = {
        answer: String(item.answer),
        tier: String(item.tier),
        score: Number(item.score),
        quip: typeof item.quip === "string" ? item.quip : undefined,
      };
      const at = answers.push(entry) - 1;
      for (const name of [item.answer, ...(item.aliases || [])]) {
        const key = normalize(name);
        if (!key) continue;
        const known = keys.get(key);
        if (known === undefined || answers[known].score < entry.score) {
          keys.set(key, at);
        }
      }
    }
    prompts.set(prompt.id, { answers, keys });
  }
  // The counts, for the results screen's popularity (days fetched before
  // the counts were kept have none).
  let popularityText = null;
  if (reveal.fetchedAt > 0) {
    const counts = {};
    for (const prompt of reveal.prompts) {
      counts[prompt.id] = Object.fromEntries(
        prompt.answers.map((a) => [a.answer, Number(a.count) || 0]),
      );
    }
    popularityText = JSON.stringify({
      date: today.date,
      asOf: new Date(reveal.fetchedAt).toISOString(),
      prompts: counts,
    });
  }
  return {
    date: today.date,
    resetsAtMs: Date.parse(today.resetsAt),
    fetchedAt: Number(reveal.fetchedAt) || 0,
    todayText,
    revealGz,
    popularityText,
    prompts,
  };
}

async function readDay(date) {
  try {
    const [todayText, revealGz] = await Promise.all([
      fs.readFile(todayFile(date), "utf8"),
      fs.readFile(revealFile(date)),
    ]);
    const today = JSON.parse(todayText);
    checkToday(today);
    const reveal = JSON.parse(await gunzip(revealGz));
    checkReveal(reveal, today);
    return indexDay(today, todayText, revealGz, reveal);
  } catch {
    return null;
  }
}

async function newestDay() {
  let names;
  try {
    names = await fs.readdir(CACHE_DIR);
  } catch {
    return null;
  }
  const dates = names
    .map((name) => name.match(/^(\d{4}-\d{2}-\d{2})\.today\.json$/)?.[1])
    .filter(Boolean)
    .sort()
    .reverse();
  for (const date of dates.slice(0, 2)) {
    const day = await readDay(date);
    if (day && day.resetsAtMs > Date.now()) return day;
  }
  return null;
}

async function getJson(url) {
  const response = await fetch(url, {
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`${url} answered ${response.status}`);
  return Buffer.from(await response.arrayBuffer());
}

async function writeAtomic(file, data) {
  const temp = `${file}.${process.pid}.tmp`;
  await fs.writeFile(temp, data);
  await fs.rename(temp, file);
}

// Every day's prompts and answers are kept for good: they are the pool that
// Unlimited and Puffer Party deal from (services/krillionPool.js). Only the
// old days' score logs go.
async function prune() {
  try {
    const names = await fs.readdir(CACHE_DIR);
    const dates = [
      ...new Set(
        names.map((name) => name.match(/^(\d{4}-\d{2}-\d{2})\./)?.[1]),
      ),
    ]
      .filter(Boolean)
      .sort()
      .reverse();
    for (const date of dates.slice(KEEP_FILES)) {
      await fs.rm(path.join(CACHE_DIR, `${date}.scores.log`), { force: true });
    }
  } catch {
    // Old files are only clutter.
  }
}

// A new day (no todayText), or today's answers again (the day's todayText).
async function fetchFromUpstream(knownToday = null) {
  const todayText =
    knownToday ?? (await getJson(`${UPSTREAM}/api/today`)).toString("utf8");
  const today = JSON.parse(todayText);
  checkToday(today);
  if (Date.parse(today.resetsAt) <= Date.now()) {
    // Their edge cache can hold the old day for a minute after the reset.
    throw new Error("Krillion has not moved on to the new day yet");
  }
  const popularity = JSON.parse(
    await getJson(
      `${UPSTREAM}/api/answer-popularity?date=${encodeURIComponent(today.date)}`,
    ),
  );
  const reveal = buildReveal(today, popularity, Date.now());
  checkReveal(reveal, today);
  const revealGz = await gzip(JSON.stringify(reveal), { level: 9 });

  await fs.mkdir(CACHE_DIR, { recursive: true });
  // The reveal goes last: a day is there only when both files are.
  await writeAtomic(todayFile(today.date), todayText);
  await writeAtomic(revealFile(today.date), revealGz);
  void prune();
  return indexDay(today, todayText, revealGz, reveal);
}

async function takeLock() {
  await fs.mkdir(CACHE_DIR, { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const handle = await fs.open(lockFile, "wx");
      await handle.close();
      return true;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      const { mtimeMs } = await fs.stat(lockFile).catch(() => ({ mtimeMs: 0 }));
      if (Date.now() - mtimeMs < LOCK_STALE_MS) return false;
      await fs.rm(lockFile, { force: true });
    }
  }
  return false;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function loadDay() {
  const onDisk = await newestDay();
  if (onDisk) return onDisk;

  if (await takeLock()) {
    try {
      return await fetchFromUpstream();
    } finally {
      await fs.rm(lockFile, { force: true });
    }
  }
  // Another worker is fetching it.
  const until = Date.now() + LOCK_WAIT_MS;
  while (Date.now() < until) {
    await sleep(500);
    const day = await newestDay();
    if (day) return day;
  }
  throw new Error("Timed out waiting for another worker's Krillion fetch");
}

let current = null;
let loading = null;
let retryAt = 0;
let lastError = null;

// Today's day. Past the reset it fetches the next one; if that fails the old
// day keeps being served, and the fetch is tried again every 30 seconds.
export async function getDay() {
  if (current && Date.now() < current.resetsAtMs) {
    if (Date.now() - current.fetchedAt >= REFRESH_MS) refreshDay();
    return current;
  }
  if (Date.now() < retryAt) {
    if (current) return current;
    throw lastError;
  }
  const pending = (loading ||= loadDay()
    .then((day) => {
      current = day;
      lastError = null;
      return day;
    })
    .catch((error) => {
      console.error("[krillion]", error.message);
      retryAt = Date.now() + RETRY_MS;
      lastError = error;
      if (!current) throw error;
      return current;
    })
    .finally(() => {
      loading = null;
    }));
  // The old day is still good for players while the new one is on its way.
  return current ?? pending;
}

// Today's answers again, in the background: from disk if another worker
// fetched them lately, else from krillion.io under the lock.
let refreshing = null;
let refreshAfter = 0;
function refreshDay() {
  if (refreshing || loading || Date.now() < refreshAfter) return;
  refreshAfter = Date.now() + REFRESH_RETRY_MS;
  const day = current;
  const take = (fresh) => {
    if (fresh && current === day && fresh.fetchedAt > day.fetchedAt) {
      current = fresh;
    }
  };
  refreshing = (async () => {
    const onDisk = await readDay(day.date);
    take(onDisk);
    if (onDisk && Date.now() - onDisk.fetchedAt < REFRESH_MS) return;
    if (!(await takeLock())) return;
    try {
      take(await fetchFromUpstream(day.todayText));
    } finally {
      await fs.rm(lockFile, { force: true });
    }
  })()
    .catch((error) => console.error("[krillion] refresh:", error.message))
    .finally(() => {
      refreshing = null;
    });
}

let pastDay = null;

async function getPastDay(date) {
  if (!isDate(date)) return null;
  if (pastDay?.date === date) return pastDay;
  const past = await readDay(date);
  if (past?.date !== date) return null;
  pastDay = past;
  return past;
}

// The day a player is on, for scoring: today's, the new one this worker is
// still loading (its old day is returned meanwhile, while the page may have
// had the new one from another worker), or a recent one from disk, so a game
// started before the reset can be finished even if today's load fails.
export async function getDayFor(date) {
  let day;
  try {
    day = await getDay();
  } catch (error) {
    const past = await getPastDay(date);
    if (past) return past;
    throw error;
  }
  if (day.date === date) return day;
  if (loading) {
    const next = await loading.catch(() => null);
    if (next?.date === date) return next;
  }
  return getPastDay(date);
}

// The compressed reveal for a day: today's from memory, a recent one from disk.
export async function getReveal(date) {
  const day = await getDay().catch(() => null);
  if (day && day.date === date) return day.revealGz;
  if (!isDate(date)) return null;
  return fs.readFile(revealFile(date)).catch(() => null);
}

// Today's answer counts for the results screen, or null.
export async function getPopularity(date) {
  const day = await getDay().catch(() => null);
  return day && day.date === date ? day.popularityText : null;
}

// Where a normalized answer is in a prompt's keys: as typed, without a
// leading "the", or as the singular or plural of a listed answer (the counts
// carry one name per answer, without the reveal's aliases).
export function lookupKey(keys, key) {
  const forms = key.startsWith("the ") ? [key, key.slice(4)] : [key];
  for (const form of forms) {
    if (keys.has(form)) return keys.get(form);
  }
  for (const form of forms) {
    if (form.length < 4) continue;
    const other = form.endsWith("es")
      ? [form.slice(0, -1), form.slice(0, -2)]
      : form.endsWith("s")
        ? [form.slice(0, -1)]
        : [`${form}s`, `${form}es`];
    for (const o of other) if (keys.has(o)) return keys.get(o);
  }
  return undefined;
}

// The scored answer for what a player typed, or null.
export function findAnswer(day, promptId, text) {
  const prompt = day.prompts.get(promptId);
  if (!prompt) return null;
  const key = normalize(text);
  if (!key) return null;
  const at = lookupKey(prompt.keys, key);
  return at === undefined ? null : prompt.answers[at];
}

// Fetch the day at boot so the first player does not wait for it, and keep
// it fresh without waiting for players to ask.
let keeper = null;
export function warmKrillion() {
  getDay().catch(() => {});
  keeper ||= setInterval(() => getDay().catch(() => {}), 5 * 60_000);
  keeper.unref?.();
}
