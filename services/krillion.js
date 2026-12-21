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
// The day's answers are the tables krillion.io's results screen shows when a
// player opens a prompt: every answer with its tier, score, aliases and quip.
// The page gets them from a Next.js server action (renderDailyAnswerRound);
// its id changes with each deployment, so it is looked up in the site's
// chunks. They are fetched when the day starts and every ROUNDS_REFRESH_MS
// after, with the answer popularity (how many players gave each answer, for
// the results screen) every REFRESH_MS. If the tables cannot be had, the
// popularity stands in for them: every answer in it is one krillion.io
// accepted, with its tier set here by its share of players. Neither is
// served for past days, so a day is kept as it was last fetched.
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
const ROUNDS_REFRESH_MS = 2 * 60 * 60_000;
const ROUND_ACTION = "renderDailyAnswerRound";
const TIER_NAMES = new Set([
  "plankton",
  "tooclever",
  "schooler",
  "rare",
  "deepcut",
  "krillion",
]);
const REFRESH_RETRY_MS = 60_000;
// Tiers by the share of the day's players who gave the answer.
const TIER_SHARES = [
  { tier: "plankton", min: 0.03, score: 10 },
  { tier: "schooler", min: 0.005, score: 30 },
  { tier: "rare", min: 0.0005, score: 60 },
  { tier: "deepcut", min: 0, score: 85 },
];
const LOCK_STALE_MS = 5 * 60_000;
const LOCK_WAIT_MS = 30_000;
const KEEP_FILES = 3; // days of score logs
const DATE = /^\d{4}-\d{2}-\d{2}$/;

const CACHE_DIR = KRILLION_CACHE_DIR;

const todayFile = (date) => path.join(CACHE_DIR, `${date}.today.json`);
const revealFile = (date) => path.join(CACHE_DIR, `${date}.reveal.json.gz`);
const lockFile = path.join(CACHE_DIR, "fetch.lock");

export const isDate = (value) => typeof value === "string" && DATE.test(value);

// "Mr. Peabody & Sherman", "mr peabody and sherman" and "Mr Peabody and
// Sherman" are one answer; apostrophes, dotted initials ("U.S.A.", "D.C."),
// and C++/C#/F# stay distinct and consistent.
export function normalize(text) {
  return String(text)
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/['’‘`]/g, "")
    .replace(/\b(?:[a-z]\.){2,}/g, (m) => m.replace(/\./g, ""))
    .replace(/(^|[\s(/])([a-z])\+\+(?=$|[\s),.!?;:/])/g, "$1$2 plus plus")
    .replace(/(^|[\s(/])([a-z])#(?=$|[\s),.!?;:/])/g, "$1$2 sharp")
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
  if (!ok) throw new Error("Krillion's answers for the day are empty");
}

// Tiers from the share of players, for a prompt without its table.
function answersFromCounts(counts) {
  const given = Object.entries(counts).filter(
    ([answer, count]) =>
      answer.trim() && Number.isSafeInteger(count) && count > 0,
  );
  const total = given.reduce((sum, [, count]) => sum + count, 0);
  return given
    .map(([answer, count]) => {
      const { tier, score } = TIER_SHARES.find((t) => count / total >= t.min);
      return { answer, tier, score, count };
    })
    .sort((a, b) => b.score - a.score || a.answer.localeCompare(b.answer));
}

// The day's answers, in the shape of the reveal the page shows at the end:
// each prompt's table where there is one (with the popularity's counts),
// else the popularity's answers.
function buildReveal(today, { rounds, roundsAt, popularity, fetchedAt }) {
  if (
    popularity &&
    (popularity.date !== today.date || typeof popularity.prompts !== "object")
  ) {
    throw new Error("Krillion's answer popularity has an unexpected shape");
  }
  const prompts = today.prompts.map((prompt) => {
    const raw = popularity?.prompts?.[prompt.id];
    const counts = raw && typeof raw === "object" ? raw : {};
    const table = rounds?.get(prompt.id);
    const answers = table
      ? table.map((a) =>
          Number.isSafeInteger(counts[a.answer]) && counts[a.answer] > 0
            ? { ...a, count: counts[a.answer] }
            : a,
        )
      : answersFromCounts(counts);
    return { id: prompt.id, text: prompt.text, answers };
  });
  return { date: today.date, fetchedAt, roundsAt, prompts };
}

// Indexes normalized answer names (and their aliases) into exact and spaceless
// maps so "WALL-E" matches "walle" and "A Bug's Life" matches "Bugs Life".
export function buildAnswerIndex(answers) {
  const keys = new Map();
  const compactKeys = new Map();
  const addKey = (map, key, at, score) => {
    const known = map.get(key);
    if (known === undefined || answers[known].score < score) {
      map.set(key, at);
    }
  };
  answers.forEach((item, at) => {
    const score = Number(item.score) || 0;
    for (const name of [item.answer, ...(item.aliases || [])]) {
      const key = normalize(name);
      if (!key) continue;
      addKey(keys, key, at, score);
      const compact = key.replace(/\s+/g, "");
      if (compact.length >= 4 && compact !== key) {
        addKey(compactKeys, compact, at, score);
      }
      // Also index without a leading article ("The Beatles" -> "beatles").
      const bare = key.replace(/^(?:the|a|an) /, "");
      if (bare !== key && bare) {
        addKey(keys, bare, at, score);
        const bareCompact = bare.replace(/\s+/g, "");
        if (bareCompact.length >= 4 && bareCompact !== bare) {
          addKey(compactKeys, bareCompact, at, score);
        }
      }
    }
  });
  return { keys, compactKeys };
}

// The answers as a lookup, one per prompt. Only what a reply needs is kept
// (the reveal file itself is served from the compressed copy).
function indexDay(today, todayText, revealGz, reveal) {
  const prompts = new Map();
  for (const prompt of reveal.prompts) {
    const answers = [];
    for (const item of prompt.answers) {
      answers.push({
        answer: String(item.answer),
        tier: String(item.tier),
        score: Number(item.score),
        quip: typeof item.quip === "string" ? item.quip : undefined,
        displayAnswer:
          typeof item.displayAnswer === "string"
            ? item.displayAnswer
            : undefined,
        aliases: Array.isArray(item.aliases) ? item.aliases : undefined,
      });
    }
    const { keys, compactKeys } = buildAnswerIndex(answers);
    // Drop aliases from the in-memory daily entries once indexed.
    for (const entry of answers) delete entry.aliases;
    prompts.set(prompt.id, { answers, keys, compactKeys });
  }
  // The counts, for the results screen's popularity (days fetched before
  // the counts were kept have none).
  let popularityText = null;
  if (reveal.fetchedAt > 0) {
    const counts = {};
    for (const prompt of reveal.prompts) {
      counts[prompt.id] = Object.fromEntries(
        prompt.answers
          .filter((a) => Number(a.count) > 0)
          .map((a) => [a.answer, Number(a.count)]),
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
    roundsAt: Number(reveal.roundsAt) || 0,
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

async function getText(url, init = {}) {
  const response = await fetch(url, {
    ...init,
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`${url} answered ${response.status}`);
  return response.text();
}

// --- the answer tables (krillion.io's renderDailyAnswerRound action) -------

let roundAction = null;

// The action's id in the deployment krillion.io serves now, from the chunks
// its home page loads.
async function findRoundAction() {
  const html = await getText(`${UPSTREAM}/`);
  const chunks = [
    ...new Set(html.match(/\/_next\/static\/chunks\/[\w.~-]+\.js/g) || []),
  ];
  const pattern = new RegExp(
    `createServerReference\\)\\("([0-9a-f]{20,})"[^()]{0,200}"${ROUND_ACTION}"\\)`,
  );
  for (const chunk of chunks) {
    const id = (await getText(`${UPSTREAM}${chunk}`)).match(pattern)?.[1];
    if (id) return id;
  }
  throw new Error(`Krillion's ${ROUND_ACTION} action was not found`);
}

// React's encoding of the props: "$undefined" is a missing value, "$$" a
// string that starts with "$".
const fromFlight = (v) =>
  v === "$undefined"
    ? undefined
    : typeof v === "string" && v.startsWith("$$")
      ? v.slice(1)
      : v;

function cleanRound(answers) {
  const out = [];
  for (const raw of answers) {
    const answer = fromFlight(raw?.answer);
    const tier = fromFlight(raw?.tier);
    const score = Number(fromFlight(raw?.score));
    if (typeof answer !== "string" || !answer.trim() || !TIER_NAMES.has(tier)) {
      continue;
    }
    if (!Number.isFinite(score)) continue;
    const entry = { answer, tier, score };
    const aliases = fromFlight(raw.aliases);
    if (Array.isArray(aliases)) {
      entry.aliases = aliases
        .map(fromFlight)
        .filter((a) => typeof a === "string");
    }
    for (const key of ["displayAnswer", "quip"]) {
      const value = fromFlight(raw[key]);
      if (typeof value === "string") entry[key] = value;
    }
    out.push(entry);
  }
  return out;
}

// One prompt's table, or null when the action answers but has none.
async function fetchRound(id, date, promptId) {
  const text = await getText(`${UPSTREAM}/`, {
    method: "POST",
    headers: {
      "Next-Action": id,
      Accept: "text/x-component",
      "Content-Type": "text/plain;charset=UTF-8",
    },
    body: JSON.stringify([date, promptId, null, "web"]),
  });
  for (const line of text.split("\n")) {
    const at = line.indexOf(":");
    if (at < 1 || line[at + 1] !== "[") continue;
    let row;
    try {
      row = JSON.parse(line.slice(at + 1));
    } catch {
      continue;
    }
    const props = Array.isArray(row) ? row[3] : null;
    if (props?.promptId === promptId && Array.isArray(props.answers)) {
      return cleanRound(props.answers);
    }
  }
  throw new Error(`Krillion's ${ROUND_ACTION} answered without a table`);
}

// Every prompt's table, looking the action up again once if the one known
// no longer answers (a new deployment).
async function fetchRounds(today) {
  for (let attempt = 0; attempt < 2; attempt++) {
    if (!roundAction || attempt > 0) roundAction = await findRoundAction();
    try {
      const rounds = new Map();
      for (const prompt of today.prompts) {
        const table = await fetchRound(roundAction, today.date, prompt.id);
        if (!table.length) throw new Error(`no answers for ${prompt.id}`);
        rounds.set(prompt.id, table);
      }
      return rounds;
    } catch (error) {
      if (attempt > 0) throw error;
    }
  }
  return null;
}

// The tables a day already has on disk, to keep between their refreshes.
async function savedRounds(day) {
  if (!day?.roundsAt) return null;
  const reveal = JSON.parse(await gunzip(day.revealGz));
  return new Map(
    reveal.prompts.map((p) => [
      p.id,
      p.answers.map(({ count, ...answer }) => answer),
    ]),
  );
}

// A new day (no previous day), or today's answers again (the day as it is).
async function fetchFromUpstream(previous = null) {
  const todayText =
    previous?.todayText ??
    (await getJson(`${UPSTREAM}/api/today`)).toString("utf8");
  const today = JSON.parse(todayText);
  checkToday(today);
  if (Date.parse(today.resetsAt) <= Date.now()) {
    // Their edge cache can hold the old day for a minute after the reset.
    throw new Error("Krillion has not moved on to the new day yet");
  }
  const popularity = await getJson(
    `${UPSTREAM}/api/answer-popularity?date=${encodeURIComponent(today.date)}`,
  )
    .then((body) => JSON.parse(body))
    .catch((error) => {
      console.error("[krillion] answer popularity:", error.message);
      return null;
    });
  let rounds = null;
  let roundsAt = 0;
  if (
    !previous?.roundsAt ||
    Date.now() - previous.roundsAt >= ROUNDS_REFRESH_MS
  ) {
    rounds = await fetchRounds(today).catch((error) => {
      console.error("[krillion] answer tables:", error.message);
      return null;
    });
    if (rounds) roundsAt = Date.now();
  }
  if (!rounds && previous?.roundsAt) {
    rounds = await savedRounds(previous);
    roundsAt = previous.roundsAt;
  }
  if (!rounds && !popularity) {
    throw new Error("Neither the answer tables nor the popularity answered");
  }
  const reveal = buildReveal(today, {
    rounds,
    roundsAt,
    popularity,
    fetchedAt: Date.now(),
  });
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
export function currentDiveDate() {
  return current?.date ?? null;
}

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
      take(await fetchFromUpstream(onDisk ?? day));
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

const PREFIX_SWAPS = [
  ["st ", "saint "],
  ["saint ", "st "],
  ["mt ", "mount "],
  ["mount ", "mt "],
  ["ft ", "fort "],
  ["fort ", "ft "],
  ["dr ", "doctor "],
  ["doctor ", "dr "],
];

function pluralVariants(form) {
  if (form.length < 4) return [];
  if (form.endsWith("ies") && form.length >= 5) {
    return [`${form.slice(0, -3)}y`, form.slice(0, -1)];
  }
  if (form.endsWith("ves") && form.length >= 5) {
    return [
      `${form.slice(0, -3)}f`,
      `${form.slice(0, -3)}fe`,
      form.slice(0, -1),
    ];
  }
  if (form.endsWith("es")) {
    return [form.slice(0, -1), form.slice(0, -2)];
  }
  if (form.endsWith("s")) {
    return [form.slice(0, -1)];
  }
  if (/[bcdfghjklmnpqrstvwxz]y$/.test(form)) {
    return [`${form.slice(0, -1)}ies`, `${form}s`];
  }
  return [`${form}s`, `${form}es`];
}

// Where a normalized answer is in a prompt's keys: as typed, without a
// leading article, with St./Saint or Mt./Mount swapped, as singular/plural,
// or spaceless ("walle" -> "wall e").
export function lookupKey(keys, key, compactKeys = null) {
  const base = [key];
  const bare = key.replace(/^(?:the|a|an) /, "");
  if (bare !== key && bare) base.push(bare);

  const forms = [...base];
  for (const form of base) {
    for (const [from, to] of PREFIX_SWAPS) {
      if (form.startsWith(from)) forms.push(`${to}${form.slice(from.length)}`);
    }
  }

  for (const form of forms) {
    if (keys.has(form)) return keys.get(form);
  }
  for (const form of forms) {
    for (const alt of pluralVariants(form)) {
      if (keys.has(alt)) return keys.get(alt);
    }
  }
  if (compactKeys) {
    for (const form of forms) {
      const compact = form.replace(/\s+/g, "");
      if (compact.length < 4) continue;
      if (compactKeys.has(compact)) return compactKeys.get(compact);
      if (keys.has(compact)) return keys.get(compact);
      for (const alt of pluralVariants(compact)) {
        if (compactKeys.has(alt)) return compactKeys.get(alt);
        if (keys.has(alt)) return keys.get(alt);
      }
    }
  }
  return undefined;
}

// The scored answer for what a player typed, or null.
export function findAnswer(day, promptId, text) {
  const prompt = day.prompts.get(promptId);
  if (!prompt) return null;
  const key = normalize(text);
  if (!key) return null;
  const at = lookupKey(prompt.keys, key, prompt.compactKeys);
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
