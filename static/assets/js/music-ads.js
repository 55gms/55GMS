// Audio ad breaks for the music player. A break is due after 10 songs played;
// it plays at the next track change, through the player's own <audio> (see
// music-player.js), and never cuts a song.
//
// The song counter lives in localStorage, so a reload or a second tab does
// not reset it. Premium accounts have audio ads off by default and can turn
// them on in Settings (stored in "adPrefs", read through adChoices()).

const KEY = "gms-music-ad-songs";
const DUE_AFTER = 10; // songs played between ads
const RETRY_AFTER = 3; // songs before trying again after no ad

function read() {
  try {
    const c = JSON.parse(localStorage.getItem(KEY) || "null");
    return {
      songs: Math.max(0, Number(c?.songs) || 0),
      lastAdAt: Number(c?.lastAdAt) || 0,
    };
  } catch {
    return { songs: 0, lastAdAt: 0 };
  }
}

function write(state) {
  try {
    localStorage.setItem(KEY, JSON.stringify(state));
  } catch {}
}

function audioAdsEnabled() {
  try {
    if (typeof window.adChoices === "function") {
      return Boolean(window.adChoices().audio);
    }
    const flag = localStorage.getItem("premium");
    if (flag !== "true" && flag !== "1") return true;
    const prefs = JSON.parse(localStorage.getItem("adPrefs") || "null");
    return Boolean(prefs?.enabled) && prefs.audio !== false;
  } catch {
    return false;
  }
}

// Records one played song (never an ad).
export function recordSong() {
  if (!audioAdsEnabled()) return;
  const state = read();
  write({ ...state, songs: state.songs + 1 });
}

export function breakDue() {
  if (!audioAdsEnabled()) return false;
  return read().songs >= DUE_AFTER;
}

// Plays one audio ad on `audio`. Returns { done, abort }: `done` resolves to
// an outcome ('completed', 'no_fill', 'premium', 'too_soon', 'disabled',
// 'muted', 'error' or 'aborted') and never rejects.
export function runBreak(audio, onState) {
  let handle = null;
  let aborted = false;
  const embed = window.GMSAdsEmbed;
  const timers = window.GMSSwap?.native ?? window;
  let timeout;
  const deadline = new Promise((resolve) => {
    timeout = timers.setTimeout(() => resolve(null), 5000);
  });
  const done = Promise.race([
    Promise.resolve().then(() => embed?.ensure()),
    deadline,
  ])
    .finally(() => timers.clearTimeout(timeout))
    .then((host) => {
      if (aborted) return "aborted";
      if (!host) return "error";
      handle = host.audioBreak({ element: audio, onState });
      return handle.done;
    })
    .catch(() => "error");
  return {
    done,
    abort() {
      aborted = true;
      handle?.abort();
    },
  };
}

// Moves the counter after a break.
export function settle(outcome) {
  if (outcome === "aborted" || outcome === "muted") return; // still due
  const state = read();
  if (outcome === "completed") {
    write({ songs: 0, lastAdAt: Date.now() });
  } else {
    // No ad this time: try again after a few more songs, not at every one.
    write({
      ...state,
      songs: Math.min(state.songs, DUE_AFTER - RETRY_AFTER),
    });
  }
}
