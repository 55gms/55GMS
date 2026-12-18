// Audio ad breaks for the music player. A break is due after 15 minutes of
// music actually heard; it plays at the next track change, through the
// player's own <audio> (see music-player.js), and never cuts a song.
//
// The listening clock lives in localStorage, so a reload or a second tab does
// not reset it. The ad server also refuses a second audio ad within 14
// minutes, so a tampered clock cannot raise the rate. Premium accounts never
// get audio ads: the server decides that from the session; the local flag
// below only saves the request.

const KEY = "gms-music-ad-clock";
const DUE_AFTER = 15 * 60; // seconds of music between ads
const RETRY_AFTER = 5 * 60; // music before trying again after no ad
const WRITE_EVERY = 5000;

window.addEventListener("pagehide", () => {
  if (pending) flush();
});

let pending = 0; // seconds heard since the last write
let lastWrite = 0;

function read() {
  try {
    const c = JSON.parse(localStorage.getItem(KEY) || "null");
    return {
      listened: Math.max(0, Number(c?.listened) || 0),
      lastAdAt: Number(c?.lastAdAt) || 0,
    };
  } catch {
    return { listened: 0, lastAdAt: 0 };
  }
}

function write(clock) {
  lastWrite = Date.now();
  try {
    localStorage.setItem(KEY, JSON.stringify(clock));
  } catch {}
}

function flush() {
  const clock = read();
  clock.listened += pending;
  pending = 0;
  write(clock);
}

function premium() {
  try {
    const flag = localStorage.getItem("premium");
    return flag === "true" || flag === "1";
  } catch {
    return false;
  }
}

// Seconds of music heard (never ad time).
export function addListened(seconds) {
  if (!(seconds > 0)) return;
  pending += seconds;
  if (Date.now() - lastWrite >= WRITE_EVERY) flush();
}

export function breakDue() {
  if (premium()) return false;
  return read().listened + pending >= DUE_AFTER;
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

// Moves the clock after a break.
export function settle(outcome) {
  if (outcome === "aborted" || outcome === "muted") return; // still due
  flush();
  const clock = read();
  if (outcome === "completed") {
    write({ listened: 0, lastAdAt: Date.now() });
  } else {
    // No ad this time: try again after a few more songs, not at every one.
    write({
      ...clock,
      listened: Math.min(clock.listened, DUE_AFTER - RETRY_AFTER),
    });
  }
}
