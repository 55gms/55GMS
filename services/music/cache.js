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
const refreshing = new Set();

const MINUTE = 60 * 1000;
// Searches: as they are for 30 minutes, then refreshed in the background for
// a day, so a restart or deploy does not send every search back upstream.
export const SEARCH_CACHE = {
  ttl: 30 * MINUTE,
  fresh: 30 * MINUTE,
  keep: 24 * 60 * MINUTE,
};

export function cachedOnDisk(memory, key, { ttl, fresh, keep }, load) {
  const hit = memory.get(key);
  if (hit) return hit;
  const value = (async () => {
    const disk = await store.readJson(key);
    if (disk && disk.age < keep) {
      if (disk.age >= fresh) refresh(key, load);
      return disk.value;
    }
    let answer;
    try {
      answer = await load();
    } catch (error) {
      if (disk) return disk.value;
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
