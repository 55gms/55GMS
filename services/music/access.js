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
    if (typeof payload.a !== "string" || typeof payload.x !== "number") {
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

// Fixed-window counters per account, in memory per pm2 worker. Generous for
// someone listening, tight for something downloading the catalogue.
export function accountLimit({ windowMs, max }) {
  const hits = new Map();
  const sweep = setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of hits) {
      if (entry.resetAt <= now) hits.delete(key);
    }
  }, windowMs);
  sweep.unref?.();
  // Returns the seconds to wait when over the limit, else 0.
  return (uuid, now = Date.now()) => {
    let entry = hits.get(uuid);
    if (!entry || entry.resetAt <= now) {
      entry = { count: 0, resetAt: now + windowMs };
      hits.set(uuid, entry);
    }
    entry.count += 1;
    return entry.count > max ? Math.ceil((entry.resetAt - now) / 1000) : 0;
  };
}

// Open audio streams per account, so one account cannot pull many songs at
// once.
const open = new Map();
export const MAX_OPEN_STREAMS = 3;

export function openStream(uuid) {
  const count = open.get(uuid) ?? 0;
  if (count >= MAX_OPEN_STREAMS) return null;
  open.set(uuid, count + 1);
  let closed = false;
  return () => {
    if (closed) return;
    closed = true;
    const left = (open.get(uuid) ?? 1) - 1;
    if (left > 0) open.set(uuid, left);
    else open.delete(uuid);
  };
}

// Browsers mark a request another site made (a hotlinked <img> or <audio>)
// as cross-site. Requests without the header (old browsers) pass; the ticket
// or key still has to be valid.
export function crossSite(req) {
  return req.headers["sec-fetch-site"] === "cross-site";
}
