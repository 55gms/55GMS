// Who may use the music player, and the short-lived URLs its audio and cover
// art are served under (docs/music.md, "Access").
//
// Every player route needs a signed-in 55GMS account (the session cookie or
// the X-GMS-Session header). <audio> and <img> cannot send that header, and
// Bunny pull zones strip cookies, so their URLs carry their own proof:
//
// - Audio is /api/music/stream/<ticket>. A ticket is sealed (AES-256-GCM)
//   per account and per request to /source, names one song and runs out after
//   TICKET_TTL_MS. The googlevideo URL inside it never reaches the browser.
// - Cover art takes ?k=<key>, a scoped token for the account that runs out
//   after KEY_TTL_MS. The player asks /key for a new one before it lapses.
//
// Both are checked against the account on every request, so a URL lifted from
// one browser stops working within minutes and is counted against its owner.
import crypto from "node:crypto";
import zlib from "node:zlib";
import accounts from "../accounts.js";
import { TtlCache } from "./cache.js";
import { getRedisClient } from "../../utils/redisCache.js";
import {
  createScopedToken,
  readSession,
  verifyScopedToken,
} from "../../utils/sessionToken.js";

export const KEY_SCOPE = "music-art";
export const KEY_TTL_MS = 60 * 60 * 1000;
export const TICKET_TTL_MS = 20 * 60 * 1000;

const KEY = crypto
  .createHash("sha256")
  .update(
    "gms-music-ticket:" +
      (process.env.MUSIC_SECRET || process.env.ADMIN_TOKEN_SECRET || ""),
  )
  .digest();

// Music needs accounts: without the session secret nobody can sign in, so
// every player route answers 503.
export const enabled = () => Boolean(process.env.ADMIN_TOKEN_SECRET);

// --- accounts --------------------------------------------------------------

// Whether an account still exists, remembered for a few minutes per worker so
// a session for a deleted account stops working without a lookup per request.
const known = new TtlCache(5000);
const KNOWN_TTL = 5 * 60 * 1000;

export async function accountExists(uuid) {
  let pending = known.get(uuid);
  if (!pending) {
    pending = accounts.getUserByUuid(uuid).then(
      (user) => Boolean(user),
      (error) => {
        known.delete(uuid);
        throw error;
      },
    );
    known.set(uuid, pending, KNOWN_TTL);
  }
  return pending;
}

function fail(status, error, message) {
  return Object.assign(new Error(message), { status, code: error });
}

// The account uuid for a request's session, or throws 401/503.
export async function sessionAccount(req) {
  if (!enabled()) throw fail(503, "unavailable", "music is unavailable");
  const uuid = readSession(req)?.uuid;
  if (!uuid) throw fail(401, "sign_in", "Sign in to listen to music");
  let exists;
  try {
    exists = await accountExists(String(uuid));
  } catch {
    throw fail(503, "unavailable", "music is unavailable");
  }
  if (!exists) throw fail(401, "sign_in", "Sign in to listen to music");
  return String(uuid);
}

// --- cover art keys --------------------------------------------------------

export function issueKey(uuid, now = Date.now()) {
  return {
    key: createScopedToken(uuid, KEY_SCOPE, KEY_TTL_MS, now),
    expires: now + KEY_TTL_MS,
  };
}

export function checkKey(key) {
  return typeof key === "string" && key.length < 512
    ? verifyScopedToken(key, KEY_SCOPE)
    : null;
}

// --- audio tickets ---------------------------------------------------------

export function sealTicket(payload) {
  if (!enabled()) throw fail(503, "unavailable", "music is unavailable");
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", KEY, iv);
  const body = Buffer.concat([
    cipher.update(zlib.deflateRawSync(JSON.stringify(payload))),
    cipher.final(),
  ]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64url");
}

// The ticket's payload, or null when it is forged, damaged or expired.
export function openTicket(token, now = Date.now()) {
  if (!enabled()) return null;
  if (typeof token !== "string" || token.length > 4096) return null;
  try {
    const raw = Buffer.from(token, "base64url");
    if (raw.length < 29) return null;
    const decipher = crypto.createDecipheriv(
      "aes-256-gcm",
      KEY,
      raw.subarray(0, 12),
    );
    decipher.setAuthTag(raw.subarray(12, 28));
    const plain = Buffer.concat([
      decipher.update(raw.subarray(28)),
      decipher.final(),
    ]);
    const payload = JSON.parse(zlib.inflateRawSync(plain).toString());
    if (
      typeof payload.a !== "string" ||
      typeof payload.x !== "number" ||
      typeof payload.i !== "string" ||
      !/^[A-Za-z0-9_-]{11}$/.test(payload.i) ||
      !["normal", "saver"].includes(payload.q)
    ) {
      return null;
    }
    if (payload.x <= now) return { expired: true };
    if (payload.u) {
      // Even a ticket sealed with a leaked key only reaches YouTube's media
      // hosts.
      const url = new URL(payload.u);
      if (
        url.protocol !== "https:" ||
        !/(^|\.)googlevideo\.com$/.test(url.hostname)
      ) {
        return null;
      }
    }
    return payload;
  } catch {
    return null;
  }
}

// A ticket for one account to play one resolved song. `source` is what
// resolveSource answers: a song kept on disk, or a googlevideo URL.
export function ticketFor(uuid, id, quality, source, now = Date.now()) {
  let expires = now + TICKET_TTL_MS;
  const payload = { a: uuid, i: id, q: quality, t: source.mime };
  if (!source.kept) {
    payload.u = source.url;
    if (source.size) payload.l = source.size;
    if (source.expires) expires = Math.min(expires, source.expires);
  }
  payload.x = expires;
  return {
    protocol: "progressive",
    url: `/api/music/stream/${sealTicket(payload)}`,
    mime: source.mime,
    duration: source.duration ?? null,
    expires,
  };
}

// --- limits ----------------------------------------------------------------

// Limits are shared by every pm2 worker through Redis (REDIS_URL). Without
// Redis, or while it does not answer, each worker counts on its own, which
// lets an account through up to once per worker.
const REDIS_TIMEOUT_MS = 250;
let redisDownUntil = 0;

export async function redis(command) {
  if (!process.env.REDIS_URL || Date.now() < redisDownUntil) return null;
  let timer;
  try {
    const client = await Promise.race([
      getRedisClient(),
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("redis timed out")),
          REDIS_TIMEOUT_MS,
        );
      }),
    ]);
    if (!client) return null;
    return await Promise.race([
      client.sendCommand(command),
      new Promise((_, reject) => {
        clearTimeout(timer);
        timer = setTimeout(
          () => reject(new Error("redis timed out")),
          REDIS_TIMEOUT_MS,
        );
      }),
    ]);
  } catch (error) {
    // Stop asking for a while, so a dead Redis costs one timeout, not one
    // per request.
    if (Date.now() >= redisDownUntil) {
      console.warn(
        `music: limits and pauses fall back to per worker (${error.message})`,
      );
    }
    redisDownUntil = Date.now() + 30_000;
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

// Counts one hit and answers [count, ms until the window resets].
const COUNT = `
local count = redis.call("INCR", KEYS[1])
if count == 1 then redis.call("PEXPIRE", KEYS[1], ARGV[1]) end
local ttl = redis.call("PTTL", KEYS[1])
if ttl < 0 then
  redis.call("PEXPIRE", KEYS[1], ARGV[1])
  ttl = tonumber(ARGV[1])
end
return {count, ttl}`;

// Fixed-window counters per account. Generous for someone listening, tight
// for something downloading the catalogue.
export function accountLimit({ name, windowMs, max }) {
  const hits = new Map();
  const sweep = setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of hits) {
      if (entry.resetAt <= now) hits.delete(key);
    }
  }, windowMs);
  sweep.unref?.();

  function local(uuid, now) {
    let entry = hits.get(uuid);
    if (!entry || entry.resetAt <= now) {
      entry = { count: 0, resetAt: now + windowMs };
      hits.set(uuid, entry);
    }
    entry.count += 1;
    return [entry.count, entry.resetAt - now];
  }

  // Resolves to the seconds to wait when over the limit, else 0.
  return async (uuid, now = Date.now()) => {
    let count;
    let ttl;
    try {
      const answer = await redis([
        "EVAL",
        COUNT,
        "1",
        `music:limit:${name}:${uuid}`,
        String(windowMs),
      ]);
      if (answer) [count, ttl] = answer.map(Number);
    } catch {
      // Counted locally below.
    }
    if (count === undefined) [count, ttl] = local(uuid, now);
    return count > max ? Math.max(1, Math.ceil(ttl / 1000)) : 0;
  };
}

// Open audio streams per account, so one account cannot pull many songs at
// once. In Redis each stream is a member of a sorted set scored by when its
// lease ends; an open stream renews its lease, so a worker that dies leaves
// nothing behind for longer than STREAM_LEASE_MS.
export const MAX_OPEN_STREAMS = 3;
const STREAM_LEASE_MS = 2 * 60 * 1000;
const open = new Map();

const OPEN = `
redis.call("ZREMRANGEBYSCORE", KEYS[1], "-inf", ARGV[1])
if redis.call("ZCARD", KEYS[1]) >= tonumber(ARGV[3]) then return 0 end
redis.call("ZADD", KEYS[1], ARGV[2], ARGV[4])
redis.call("PEXPIRE", KEYS[1], ARGV[5])
return 1`;

const RENEW = `
redis.call("ZREMRANGEBYSCORE", KEYS[1], "-inf", ARGV[1])
if redis.call("ZSCORE", KEYS[1], ARGV[4]) then
  redis.call("ZADD", KEYS[1], ARGV[2], ARGV[4])
  redis.call("PEXPIRE", KEYS[1], ARGV[5])
  return 1
end
if redis.call("ZCARD", KEYS[1]) >= tonumber(ARGV[3]) then return 0 end
redis.call("ZADD", KEYS[1], ARGV[2], ARGV[4])
redis.call("PEXPIRE", KEYS[1], ARGV[5])
return 1`;

const MAX_PENDING_REMOVALS = 10_000;
const pendingRemovals = new Map();
let removalTimer = null;

function queueRemoval(key, id, expiresAt) {
  if (expiresAt <= Date.now()) return;
  const token = `${key}\0${id}`;
  if (
    !pendingRemovals.has(token) &&
    pendingRemovals.size >= MAX_PENDING_REMOVALS
  ) {
    const oldest = pendingRemovals.keys().next().value;
    if (oldest !== undefined) pendingRemovals.delete(oldest);
  }
  pendingRemovals.set(token, { key, id, expiresAt });
  scheduleRemovalFlush();
}

function scheduleRemovalFlush() {
  if (removalTimer || pendingRemovals.size === 0) return;
  const delay = Math.max(1000, redisDownUntil - Date.now() + 50);
  removalTimer = setTimeout(() => {
    removalTimer = null;
    flushPendingRemovals().catch(() => {});
  }, delay);
  removalTimer.unref?.();
}

async function flushPendingRemovals(onlyKey = null) {
  const now = Date.now();
  for (const [token, entry] of pendingRemovals) {
    if (entry.expiresAt <= now) pendingRemovals.delete(token);
  }
  if (pendingRemovals.size === 0) return;
  if (!process.env.REDIS_URL || Date.now() < redisDownUntil) {
    scheduleRemovalFlush();
    return;
  }
  for (const [token, entry] of [...pendingRemovals]) {
    if (onlyKey && entry.key !== onlyKey) continue;
    if (entry.expiresAt <= Date.now()) {
      pendingRemovals.delete(token);
      continue;
    }
    try {
      const answer = await redis(["ZREM", entry.key, entry.id]);
      if (answer === null || answer === undefined) break;
      pendingRemovals.delete(token);
    } catch {
      break;
    }
  }
  if (pendingRemovals.size > 0) scheduleRemovalFlush();
}

function releaseLease(key, id, expiresAt) {
  if (!process.env.REDIS_URL) return;
  if (Date.now() < redisDownUntil) {
    queueRemoval(key, id, expiresAt);
    return;
  }
  redis(["ZREM", key, id]).then(
    (answer) => {
      if (answer === null || answer === undefined) {
        queueRemoval(key, id, expiresAt);
      }
    },
    () => {
      queueRemoval(key, id, expiresAt);
    },
  );
}

function openLocally(uuid) {
  const count = open.get(uuid) ?? 0;
  if (count >= MAX_OPEN_STREAMS) return null;
  open.set(uuid, count + 1);
  return () => {
    const left = (open.get(uuid) ?? 1) - 1;
    if (left > 0) open.set(uuid, left);
    else open.delete(uuid);
  };
}

// Resolves to a function that closes the stream, or null when the account
// already has MAX_OPEN_STREAMS open.
export async function openStream(uuid, { onLost } = {}) {
  const key = `music:streams:${uuid}`;
  const id = crypto.randomUUID();
  await flushPendingRemovals(key);
  const now = Date.now();
  let leaseEndsAt = now + STREAM_LEASE_MS;
  let allowed;
  try {
    allowed = await redis([
      "EVAL",
      OPEN,
      "1",
      key,
      String(now),
      String(leaseEndsAt),
      String(MAX_OPEN_STREAMS),
      id,
      String(STREAM_LEASE_MS),
    ]);
  } catch {
    allowed = null;
  }

  let closed = false;
  let close;
  if (allowed === null || allowed === undefined) {
    close = openLocally(uuid);
    if (!close) return null;
  } else if (Number(allowed) !== 1) {
    return null;
  } else {
    const renew = setInterval(() => {
      if (closed) return;
      const renewNow = Date.now();
      const nextEndsAt = renewNow + STREAM_LEASE_MS;
      redis([
        "EVAL",
        RENEW,
        "1",
        key,
        String(renewNow),
        String(nextEndsAt),
        String(MAX_OPEN_STREAMS),
        id,
        String(STREAM_LEASE_MS),
      ])
        .then((kept) => {
          if (kept === null || kept === undefined) return;
          if (Number(kept) === 1) {
            leaseEndsAt = nextEndsAt;
            if (closed) releaseLease(key, id, leaseEndsAt);
            return;
          }
          if (!closed) {
            clearInterval(renew);
            closed = true;
            onLost?.();
          }
        })
        .catch(() => {});
    }, STREAM_LEASE_MS / 2);
    renew.unref?.();
    close = () => {
      clearInterval(renew);
      releaseLease(key, id, leaseEndsAt);
    };
  }

  return () => {
    if (closed) return;
    closed = true;
    close();
  };
}

// Browsers mark a request another site made (a hotlinked <img> or <audio>)
// as cross-site. Requests without the header (old browsers) pass; the ticket
// or key still has to be valid.
export function crossSite(req) {
  return req.headers["sec-fetch-site"] === "cross-site";
}
