// The music API from the browser: /api/music/… with the session header (the
// script.js fetch wrapper adds X-GMS-Session), JSON in and out. A failed call
// throws {status, error}. See docs/music.md.

export async function api(path, opts = {}) {
  const init = { method: opts.method || "GET", headers: {} };
  // A change to the library makes every kept song list stale: dropped before
  // the call (so a read racing it is not kept) and again after it.
  const changes =
    init.method !== "GET" &&
    String(path).replace(/^\/+/, "").startsWith("library/");
  if (changes) forgetLists();
  try {
    return await request(path, opts, init);
  } finally {
    if (changes) forgetLists();
  }
}

async function request(path, opts, init) {
  if (opts.body !== undefined) {
    init.headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(opts.body);
  }
  if (opts.signal) init.signal = opts.signal;
  let res;
  try {
    res = await fetch(`/api/music/${String(path).replace(/^\/+/, "")}`, init);
  } catch (e) {
    if (e?.name === "AbortError") throw e;
    throw { status: 0, error: "network" };
  }
  let data = null;
  try {
    data = await res.json();
  } catch {}
  if (!res.ok) {
    throw {
      status: res.status,
      error: data?.error || `http_${res.status}`,
      retryAfter: Number(res.headers.get("Retry-After")) || 0,
    };
  }
  return data ?? {};
}

// Song lists from the library (a playlist, the first page of Liked songs),
// kept for this tab and in sessionStorage, so a list opened again shows at
// once while a fresh copy loads behind it. A copy under FRESH_MS old is not
// fetched again (a hover's prefetch, a reload right after a view). Any change
// to the library through api() drops them all.
const FRESH_MS = 10_000;
const LIST_KEY = "gms-music-list:";
const LIST_STORE_MAX = 1_500_000;
// Both keyed by listKey(path), which names the account, so a tab whose
// account changed in another tab never shows or keeps the other's lists.
const lists = new Map(); // key → { at, data }
const listLoads = new Map(); // key → Promise
let listGen = 0;

function listKey(path) {
  let uuid = "";
  try {
    uuid = localStorage.getItem("uuid") || "";
  } catch {}
  return `${LIST_KEY}${uuid}:${path}`;
}

export function peekList(path) {
  const key = listKey(path);
  let hit = lists.get(key);
  if (!hit) {
    try {
      hit = JSON.parse(sessionStorage.getItem(key) || "null");
    } catch {}
    if (!hit?.data) return null;
    lists.set(key, hit);
  }
  return { data: hit.data, fresh: Date.now() - hit.at < FRESH_MS };
}

export function fetchList(path) {
  const key = listKey(path);
  let load = listLoads.get(key);
  if (load) return load;
  const gen = listGen;
  load = api(path)
    .then((data) => {
      // Not kept if the library changed, or the account did, meanwhile.
      if (gen !== listGen || listKey(path) !== key) return data;
      const hit = { at: Date.now(), data };
      lists.set(key, hit);
      try {
        const text = JSON.stringify(hit);
        if (text.length <= LIST_STORE_MAX) sessionStorage.setItem(key, text);
      } catch {}
      return data;
    })
    .finally(() => {
      if (listLoads.get(key) === load) listLoads.delete(key);
    });
  listLoads.set(key, load);
  return load;
}

// Drops one kept list (one the server no longer has).
export function dropList(path) {
  const key = listKey(path);
  lists.delete(key);
  try {
    sessionStorage.removeItem(key);
  } catch {}
}

// Starts loading a list the visitor is about to open, unless a fresh copy is
// kept or on its way.
export function prefetchList(path) {
  if (peekList(path)?.fresh || listLoads.has(listKey(path))) return;
  fetchList(path).catch(() => {});
}

export function forgetLists() {
  listGen++;
  lists.clear();
  listLoads.clear();
  try {
    for (let i = sessionStorage.length - 1; i >= 0; i--) {
      const key = sessionStorage.key(i);
      if (key?.startsWith(LIST_KEY)) sessionStorage.removeItem(key);
    }
  } catch {}
}

// Song rows draw covers at 40 to 48px: the server's 96px thumbnail of a
// cover by id, instead of its 300.jpg.
export function thumb(src) {
  return typeof src === "string"
    ? src.replace(/^(\/api\/music\/cover\/\w+\/[\w-]+\/)300\.jpg$/, "$196.jpg")
    : src;
}

// Hour-long mixes are not played; the same limit as services/music/streams.js.
export const UNSUPPORTED = "Sorry, this isn't supported";
export function tooLong(track) {
  return Number(track?.duration) >= 55 * 60;
}

// The server's search rule (services/music/search.js normaliseQuery), so
// equal searches share one cached URL.
export function normaliseQuery(q) {
  return String(q ?? "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .normalize("NFC")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 200)
    .trim();
}

export function base64url(text) {
  const bytes = new TextEncoder().encode(text);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function searchPath(q, type) {
  const enc = base64url(normaliseQuery(q));
  return type ? `search/${type}/${enc}` : `search/${enc}`;
}

export function signedIn() {
  try {
    return Boolean(localStorage.getItem("uuid"));
  } catch {
    return false;
  }
}

// Liked songs, shared by every player and view in the tab. Changes are
// optimistic: the set changes at once and goes back if the server refuses.
let likedSet = null;
let likedLoad = null;
const likedEvent = "gms:music-liked";

export function likedIds() {
  if (likedSet) return Promise.resolve(likedSet);
  likedLoad ??= api("library/liked/ids")
    .then((r) => (likedSet = new Set(r?.ids || [])))
    .catch(() => {
      likedLoad = null;
      return new Set();
    });
  return likedLoad;
}

export function isLiked(id) {
  return Boolean(likedSet?.has(id));
}

export async function setLiked(track, liked) {
  const ids = await likedIds();
  const was = ids.has(track.id);
  if (was === liked) return;
  const announce = () =>
    window.dispatchEvent(
      new CustomEvent(likedEvent, {
        detail: { id: track.id, liked: ids.has(track.id) },
      }),
    );
  liked ? ids.add(track.id) : ids.delete(track.id);
  announce();
  try {
    await api(
      `library/liked/${track.id}`,
      liked ? { method: "PUT", body: track } : { method: "DELETE" },
    );
  } catch (e) {
    was ? ids.add(track.id) : ids.delete(track.id);
    announce();
    throw e;
  }
}

export function onLiked(fn) {
  const handler = (e) => fn(e.detail);
  const add = window.GMSSwap?.native?.addEventListener;
  const remove = window.GMSSwap?.native?.removeEventListener;
  add
    ? add(window, likedEvent, handler)
    : window.addEventListener(likedEvent, handler);
  return () =>
    remove
      ? remove(window, likedEvent, handler)
      : window.removeEventListener(likedEvent, handler);
}

// Lyrics cache, shared between the player (which preloads the active and
// upcoming song) and the lyrics view. Failed lookups are evicted so opening
// Lyrics retries them.
const LYRICS_CACHE_MAX = 100;
const lyricsCache = new Map(); // id → { promise, value, ready }

function pruneLyricsCache() {
  while (lyricsCache.size > LYRICS_CACHE_MAX) {
    lyricsCache.delete(lyricsCache.keys().next().value);
  }
}

export function lyricsFor(id) {
  if (!id) return Promise.resolve(null);
  let entry = lyricsCache.get(id);
  if (entry) {
    lyricsCache.delete(id);
    lyricsCache.set(id, entry);
    return entry.promise;
  }
  entry = { promise: null, value: null, ready: false };
  entry.promise = api(`lyrics/${id}`).then(
    (data) => {
      entry.value = data;
      entry.ready = true;
      return data;
    },
    (e) => {
      if (lyricsCache.get(id) === entry) lyricsCache.delete(id);
      throw e;
    },
  );
  lyricsCache.set(id, entry);
  pruneLyricsCache();
  return entry.promise;
}

export function cachedLyrics(id) {
  const entry = lyricsCache.get(id);
  return entry?.ready ? entry.value : null;
}

export function prefetchLyrics(id) {
  if (!id || !signedIn()) return;
  lyricsFor(id).catch(() => {});
}
