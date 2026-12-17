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
