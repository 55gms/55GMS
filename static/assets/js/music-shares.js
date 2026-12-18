import { api, signedIn, UNSUPPORTED } from "/assets/js/music-api.js?v=1";
import { playableRows, signInPath } from "/assets/js/music-sharing.js";

// Tokens are never reused. A late response must not resurrect a revoked
// card, view or queue, even when another subscriber observed the 404.
const revoked = new Set();
const watchers = new Set();
export const activeSaves = (rows) =>
  rows.filter((row) => !revoked.has(row.token));
const native = window.GMSSwap?.native;
export function unavailable(token) {
  if (revoked.has(token)) return;
  revoked.add(token);
  window.dispatchEvent(new Event("gms:music-saved"));
  for (const w of [...watchers]) if (w.token === token) w.remove();
}

async function request(token, path, method = "GET") {
  if (revoked.has(token)) throw { status: 404 };
  try {
    const data = await api("library/shares/" + token + path, { method });
    if (revoked.has(token)) throw { status: 404 };
    return data;
  } catch (e) {
    if (e.status === 404) unavailable(token);
    if (e.status === 401) location.assign(signInPath(token));
    throw e;
  }
}

export function watchShare(
  token,
  update,
  { preview = false, revision, failed } = {},
) {
  let data = revision ? { revision } : null;
  let seq = 0;
  let latest;
  const watcher = {
    token,
    refresh,
    remove() {
      stop();
      update(null);
    },
  };
  function stop() {
    seq++;
    watchers.delete(watcher);
  }
  function refresh() {
    latest = read();
    return latest;
  }
  async function read() {
    if (revoked.has(token)) return watcher.remove();
    const id = ++seq;
    try {
      const result = await request(
        token,
        `?preview=${preview ? 1 : 0}&revision=${data?.revision ?? ""}`,
      );
      if (id !== seq) return watchers.has(watcher) ? latest : false;
      if (
        !result.tracks &&
        result.saved === data?.saved &&
        result.owner === data?.owner &&
        result.handle === data?.handle
      )
        return true;
      data = { ...data, ...result };
      update(data);
      return true;
    } catch (e) {
      if (id === seq) failed?.(e);
    }
  }
  watchers.add(watcher);
  refresh();
  return { stop, refresh };
}

function refreshAll() {
  for (const w of [...watchers]) w.refresh();
}
if (native) {
  native.setInterval(refreshAll, 15000);
  native.addEventListener(window, "online", refreshAll);
  native.addEventListener(window, "focus", refreshAll);
} else {
  window.setInterval(refreshAll, 15000);
  window.addEventListener("online", refreshAll);
  window.addEventListener("focus", refreshAll);
}

export async function shareAction(
  token,
  action,
  { entryId, saved, notify = () => {} } = {},
) {
  if (!signedIn()) return location.assign(signInPath(token));
  try {
    if (action === "save") {
      await request(token, "/save", saved ? "DELETE" : "PUT");
      for (const w of watchers) if (w.token === token) w.refresh();
      window.dispatchEvent(new Event("gms:music-saved"));
      return;
    }
    const music = await (window.GMSSwap?.music() ??
      import(
        window.GMSSwap?.assetUrl?.("/assets/js/music-player.js?v=5") ||
          "/assets/js/music-player.js?v=5"
      ).then((m) => m.default));
    const isCurrent = () =>
      music.state.context?.type === "shared" &&
      music.state.context.id === token;
    if (action === "toggle" && isCurrent() && music.state.playing)
      return music.pause();
    const data = await request(token, "/listen", "POST");
    if (action === "toggle" && isCurrent()) return music.resume();
    const tracks = playableRows(data.tracks);
    if (!tracks.length) return notify("Nothing here can play");
    let start = entryId ? tracks.findIndex((t) => t.entryId === entryId) : 0;
    if (start < 0) return notify("That song is no longer available");
    if (action === "queue") {
      const added = music.enqueue(entryId ? [tracks[start]] : tracks);
      return notify(added === false ? UNSUPPORTED : "Added to queue");
    }
    if (action === "next") {
      const added = music.playNext(tracks[start]);
      return notify(added === false ? UNSUPPORTED : "Plays next");
    }
    if (action === "shuffle") {
      music.setShuffle(true);
      start = Math.floor(Math.random() * tracks.length);
    }
    const started = music.play(tracks, start, {
      type: "shared",
      id: token,
      title: data.name,
      revision: data.revision,
    });
    if (started === false) notify(UNSUPPORTED);
  } catch (e) {
    notify(
      e.status === 404
        ? "Playlist unavailable"
        : "Couldn’t update the playlist. Try again.",
    );
  }
}
