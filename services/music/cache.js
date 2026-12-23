import * as store from "./store.js";

// A small in-memory cache with a per-entry lifetime and a size cap. Each pm2
// worker has its own; that only costs a repeat lookup.
export class TtlCache {
  constructor(max = 1000) {
    this.max = max;
    this.map = new Map();
  }

  get(key) {
    const entry = this.map.get(key);
    if (!entry) return undefined;
    if (entry.expires <= Date.now()) {
      this.map.delete(key);
      return undefined;
    }
    return entry.value;
  }

  set(key, value, ttl) {
    this.map.delete(key);
    this.map.set(key, { value, expires: Date.now() + ttl });
    while (this.map.size > this.max) {
      this.map.delete(this.map.keys().next().value);
    }
  }

  delete(key) {
    this.map.delete(key);
  }
}

// Answers that should outlive a restart and be shared by every pm2 worker,
// such as searches: in memory, then on disk (services/music/store.js), then
// the loader. A disk copy is used at any age; one older than `fresh` is used
// while a new answer loads in the background. Failures are not cached. Disk
// copies are permanent (store.markPermanent), except an answer with nothing in
// it (`empty`), which is only good for EMPTY_TTL and never replaces a real one.
const refreshing = new Set();

const MINUTE = 60 * 1000;
const DAY = 24 * 60 * MINUTE;
const EMPTY_TTL = 30 * MINUTE;
export const isEmptySearch = (answer) =>
  !answer?.top &&
  !["tracks", "albums", "artists"].some((k) => answer?.[k]?.length);
// Searches are kept for good and refreshed when asked for again after 3 days,
// so new releases appear. YouTube blocks a server that asks too much.
export const SEARCH_CACHE = {
  ttl: 30 * MINUTE,
  fresh: 3 * DAY,
  empty: isEmptySearch,
};

export function cachedOnDisk(memory, key, { ttl, fresh, empty }, load) {
  const hit = memory.get(key);
  if (hit) return hit;
  const value = (async () => {
    const disk = await store.readJson(key);
    const good = disk && !(empty?.(disk.value) && disk.age >= EMPTY_TTL);
    if (good) {
      if (!empty?.(disk.value)) store.markPermanent("meta", key);
      // In memory only for the rest of its time.
      else memory.set(key, value, Math.min(ttl, EMPTY_TTL - disk.age));
      if (disk.age >= fresh) refresh(key, load, empty);
      return disk.value;
    }
    const answer = await load();
    if (empty?.(answer)) {
      // Another worker may have found something meanwhile.
      const other = await store.readJson(key);
      if (other && !empty(other.value)) return other.value;
      store.writeJson(key, answer);
    } else save(key, answer);
    return answer;
  })();
  memory.set(key, value, ttl);
  value.catch(() => memory.delete(key));
  return value;
}

async function save(key, answer) {
  if (await store.writeJson(key, answer)) store.markPermanent("meta", key);
}

function refresh(key, load, empty) {
  if (refreshing.has(key)) return;
  refreshing.add(key);
  Promise.resolve()
    .then(load)
    .then((answer) => {
      if (!empty?.(answer)) return save(key, answer);
    })
    .catch(() => {})
    .finally(() => refreshing.delete(key));
}
