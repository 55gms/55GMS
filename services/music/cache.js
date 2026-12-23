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
// the loader. A disk copy younger than `fresh` is used as it is; one younger
// than `keep` is used while a new answer loads in the background; an older
// one is used only when the loader fails. Failures are not cached. Disk
// copies are saved as played data, so one unread for two weeks is deleted.
// An answer with nothing in it (`empty`) is only good for EMPTY_TTL.
const refreshing = new Set();

const MINUTE = 60 * 1000;
const DAY = 24 * 60 * MINUTE;
const EMPTY_TTL = 30 * MINUTE;
// Searches: as they are for a day, then refreshed in the background for a
// week. Results change slowly, and YouTube blocks a server that asks too much.
export const SEARCH_CACHE = {
  ttl: 30 * MINUTE,
  fresh: DAY,
  keep: 7 * DAY,
  empty: (answer) =>
    !answer?.top &&
    !["tracks", "albums", "artists"].some((k) => answer?.[k]?.length),
};

export function cachedOnDisk(memory, key, { ttl, fresh, keep, empty }, load) {
  const hit = memory.get(key);
  if (hit) return hit;
  const value = (async () => {
    const disk = await store.readJson(key);
    const good = disk && !(empty?.(disk.value) && disk.age >= EMPTY_TTL);
    if (good && disk.age < keep) {
      if (disk.age >= fresh) refresh(key, load);
      return disk.value;
    }
    let answer;
    try {
      answer = await load();
    } catch (error) {
      if (good) return disk.value;
      throw error;
    }
    store.writeJson(key, answer);
    return answer;
  })();
  memory.set(key, value, ttl);
  value.catch(() => memory.delete(key));
  return value;
}

function refresh(key, load) {
  if (refreshing.has(key)) return;
  refreshing.add(key);
  Promise.resolve()
    .then(load)
    .then((answer) => store.writeJson(key, answer))
    .catch(() => {})
    .finally(() => refreshing.delete(key));
}
