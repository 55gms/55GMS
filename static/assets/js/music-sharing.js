// Shared links carry a capability, never an origin to navigate to or fetch.
export const sharePath = (token) => "/music/s/" + token;
export const signInPath = (token) =>
  "/login?next=" + encodeURIComponent(sharePath(token));

export function parseShare(value) {
  const text = String(value ?? "").trim();
  if (!/^(?:https?:\/\/[^\s/?#@\\]+)?\/music\/s\/[\w-]{32}\/?$/i.test(text))
    return null;
  try {
    const url = new URL(text, "https://local.invalid");
    return /^\/music\/s\/([\w-]{32})\/?$/.exec(url.pathname)?.[1] ?? null;
  } catch {
    return null;
  }
}

export function attachment({ playlistToken, content }) {
  if (playlistToken)
    return /^[\w-]{32}$/.test(playlistToken)
      ? { token: playlistToken, note: content }
      : null;
  const token = parseShare(content);
  return token ? { token, note: "" } : null;
}

export async function sendToChats(destinations, send) {
  const results = await Promise.allSettled(destinations.map(send));
  return destinations.filter((_, i) => results[i].status === "rejected");
}

export function playableRows(rows) {
  return rows
    .filter((row) => !row.missing)
    .map(({ track, entryId }) => ({ ...track, entryId }));
}

// Only the unplayed suffix belongs to the editor. Play Next entries stay
// ahead of it and ordinary manual additions remain at the end.
export function refreshQueue(
  queue,
  index,
  tracks,
  shuffle,
  random = Math.random,
) {
  const history = queue.slice(0, index + 1);
  const upcoming = queue.slice(index + 1);
  const manual = upcoming.filter((t) => !t.entryId);
  const completed = new Set(history.map((t) => t.entryId));
  const remaining = tracks.filter((t) => !completed.has(t.entryId));
  const build = (list) => [
    ...history,
    ...manual.filter((t) => t.playNext),
    ...list,
    ...manual.filter((t) => !t.playNext),
  ];
  const original = build(remaining);
  if (!shuffle) return { queue: original.slice(), original };
  const byId = new Map(remaining.map((t) => [t.entryId, t]));
  const order = [];
  for (const t of upcoming) {
    if (!byId.has(t.entryId)) continue;
    order.push(byId.get(t.entryId));
    byId.delete(t.entryId);
  }
  for (const track of byId.values())
    order.splice(Math.floor(random() * (order.length + 1)), 0, track);
  return { queue: build(order), original };
}
