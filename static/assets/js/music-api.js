// The music API from the browser: /api/music/… with the session header (the
// script.js fetch wrapper adds X-GMS-Session), JSON in and out. A failed call
// throws {status, error}. See docs/music.md.

export async function api(path, opts = {}) {
  const init = { method: opts.method || "GET", headers: {} };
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
