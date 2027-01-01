// The music API's keys and the signed links it hands out (docs/music-api.md).
//
// MUSIC_API_KEYS holds "<name>:<sha256 of the key>" entries separated by
// commas; scripts/create-music-api-key.js makes them. The keys themselves are
// never stored. A link is a sealed ticket (access.js) naming the key that made
// it, so removing a key also stops its links.
import crypto from "node:crypto";
import { openTicket, sealTicket } from "./access.js";

export const LINK_TTL_MS = 60 * 60 * 1000;
export const KEY_NAME = /^[a-z0-9-]{1,32}$/;

export const hashKey = (key) =>
  crypto.createHash("sha256").update(key).digest("hex");

function readKeys(value) {
  const keys = new Map();
  for (const entry of String(value ?? "").split(",")) {
    if (!entry.trim()) continue;
    const [name, hash] = entry.trim().split(":");
    if (!KEY_NAME.test(name) || !/^[0-9a-f]{64}$/.test(hash ?? "")) {
      // The entry may be a key pasted in place of its hash, so it is not shown.
      console.warn("music API: ignoring a MUSIC_API_KEYS entry, not name:hash");
      continue;
    }
    keys.set(name, hash);
  }
  return keys;
}

const KEYS = readKeys(process.env.MUSIC_API_KEYS);

export const configured = () => KEYS.size > 0;

// The name of the key in a request's Authorization header, or null.
export function keyFor(req) {
  const key = /^Bearer\s+(\S{1,200})$/i.exec(
    req.headers.authorization ?? "",
  )?.[1];
  if (!key) return null;
  const given = Buffer.from(hashKey(key), "hex");
  for (const [name, hash] of KEYS) {
    if (crypto.timingSafeEqual(given, Buffer.from(hash, "hex"))) return name;
  }
  return null;
}

// Which key made a link: a part of its hash, so a replaced key's links stop
// even when the new key has the same name.
const mark = (name) => KEYS.get(name)?.slice(0, 16);

export function signLink(name, id, quality, now = Date.now()) {
  const expires = now + LINK_TTL_MS;
  return {
    expires,
    token: sealTicket({
      a: `api:${name}`,
      k: mark(name),
      n: crypto.randomUUID(),
      i: id,
      q: quality,
      x: expires,
    }),
  };
}

// The link's ticket ({expired: true} once it has run out), or null when it is
// forged, a site player's ticket, or from a key that is gone.
export function openLink(token) {
  const ticket = openTicket(token);
  if (!ticket || ticket.expired) return ticket;
  const name = /^api:(.+)$/.exec(ticket.a)?.[1];
  return name && ticket.k && ticket.k === mark(name) ? ticket : null;
}
