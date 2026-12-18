// The site-wide music player: one <audio> on <body> (marked data-gms-keep, so
// page swaps never touch it), a queue with shuffle and repeat, and the ticket
// rules in docs/music.md "Playing a track". Imported once per tab through
// GMSSwap.music(); the Music page, the floating player and the lyrics view
// use only the GMSMusic object it exports.

import {
  api,
  prefetchLyrics,
  signedIn as isSignedIn,
  tooLong,
} from "/assets/js/music-api.js?v=1";

import {
  recordSong,
  breakDue,
  runBreak,
  settle,
} from "/assets/js/music-ads.js";
import { watchShare } from "/assets/js/music-shares.js";
import { playableRows, refreshQueue } from "/assets/js/music-sharing.js";

const SESSION_KEY = "gms-music-session";
const QUEUE_CAP = 500;
const HISTORY_AFTER = 30; // seconds played before a play is recorded
const RENEW_BEFORE = 60_000; // ms before a ticket expires

const swap = window.GMSSwap;
const native = swap?.native ?? {
  setTimeout: (...a) => window.setTimeout(...a),
  setInterval: (...a) => window.setInterval(...a),
  clearTimeout: (id) => window.clearTimeout(id),
  clearInterval: (id) => window.clearInterval(id),
  addEventListener: (t, type, fn, o) => t.addEventListener(type, fn, o),
};

const SNAPSHOT_FIELDS = [
  "id",
  "title",
  "artist",
  "artistId",
  "artists",
  "album",
  "albumId",
  "duration",
  "cover",
  "art",
  "explicit",
  "videoType",
];

function snapshot(track) {
  const out = {};
  for (const k of SNAPSHOT_FIELDS)
    if (track?.[k] !== undefined) out[k] = track[k];
  return out;
}

function validTrack(t) {
  return t && typeof t.id === "string" && /^[\w-]{11}$/.test(t.id);
}

function shuffled(list) {
  const a = list.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// --- state -------------------------------------------------------------------------

const audio = document.createElement("audio");
audio.preload = "auto";
audio.setAttribute("data-gms-keep", "");
audio.id = "gms-music-audio";
// swap.js may import this from <head> (a restored session), before <body>.
if (document.body) document.body.appendChild(audio);
else
  native.addEventListener(
    document,
    "DOMContentLoaded",
    () => document.body.appendChild(audio),
    { once: true },
  );

let queue = []; // play order
let original = []; // the order given, for turning shuffle off
let index = -1;
let shuffle = false;
let repeat = "off";
let context = null;
let shareWatch = null;

function watchQueue() {
  shareWatch?.stop();
  shareWatch = null;
  if (context?.type !== "shared") return;
  const ctx = context;
  shareWatch = watchShare(
    ctx.id,
    (data) => {
      if (context !== ctx) return;
      if (!data) {
        // Keep the audio element and its position. Do not roll on into
        // recommendations or repeat the share after the last manual pick.
        ({ queue, original } = refreshQueue(queue, index, [], false));
        context = { type: "revoked" };
        repeat = "off";
      } else {
        if (!data.tracks || data.revision === ctx.revision) return;
        ctx.revision = data.revision;
        ctx.title = data.name;
        ({ queue, original } = refreshQueue(
          queue,
          index,
          playableRows(data.tracks),
          shuffle,
        ));
      }
      emit("queue", queue);
      changed();
      scheduleNextLyricsPrefetch();
    },
    { revision: ctx.revision },
  );
}
let buffering = false;
let ticket = null; // {id, url, expires, duration} for the loaded track
let prepared = null; // a renewed ticket waiting to be used
let loadSeq = 0;
let endedSeq = 0;
let resumeAt = 0; // position to start from on the next load (restored session)
let wantPlaying = false; // what the listener asked for last
let loaded = false; // the current track's source is on the audio element
let retries = 0;
let played = 0; // seconds of the current track actually heard
// An audio ad between songs: the running break's { abort } handle, and what
// the views show ({ remaining, duration, companion, clickUrl }) while it plays.
let adBreak = null;
let adState = null;
let lastTick = 0;
let historyPosted = false;
let songCounted = false;
let filling = null;
let lyricsTimer = 0;
let nextLyricsTimer = 0;

// Never advance into a stale share, including immediately after reconnect.
async function checkShare() {
  const ctx = context;
  const seq = loadSeq;
  const ok = await shareWatch?.refresh();
  return (
    seq === loadSeq && ((ok && context === ctx) || context?.type === "revoked")
  );
}

function upcomingTrack() {
  if (index < queue.length - 1) return queue[index + 1] ?? null;
  if (repeat === "all" && queue.length > 1) return queue[0] ?? null;
  return null;
}

function scheduleLyricsPrefetch(track, delay = 200) {
  if (lyricsTimer) native.clearTimeout(lyricsTimer);
  lyricsTimer = 0;
  if (!track?.id || !isSignedIn()) return;
  const id = track.id;
  if (delay <= 0) {
    prefetchLyrics(id);
    return;
  }
  lyricsTimer = native.setTimeout(() => {
    lyricsTimer = 0;
    if (current()?.id === id) prefetchLyrics(id);
  }, delay);
}

function scheduleNextLyricsPrefetch(delay = 1500) {
  if (nextLyricsTimer) native.clearTimeout(nextLyricsTimer);
  nextLyricsTimer = 0;
  if (!isSignedIn()) return;
  const nextTrack = upcomingTrack();
  if (!nextTrack?.id || nextTrack.id === current()?.id) return;
  const id = nextTrack.id;
  nextLyricsTimer = native.setTimeout(() => {
    nextLyricsTimer = 0;
    if (upcomingTrack()?.id === id && loaded && !audio.paused && !audio.ended) {
      prefetchLyrics(id);
    }
  }, delay);
}

const listeners = new Map();
function emit(event, value) {
  for (const fn of listeners.get(event) ?? []) {
    try {
      fn(value);
    } catch (e) {
      console.error("[music]", e);
    }
  }
}
function on(event, fn) {
  if (!listeners.has(event)) listeners.set(event, new Set());
  listeners.get(event).add(fn);
  return () => listeners.get(event)?.delete(fn);
}

function current() {
  return queue[index] ?? null;
}

function knownDuration(track = current()) {
  if (ticket && track && ticket.id === track.id && ticket.duration > 0) {
    return ticket.duration;
  }
  return Number(track?.duration) > 0 ? Number(track.duration) : 0;
}

// Raw YouTube DASH m4a containers can report ~2x duration in browsers, playing
// silence after the real song ends. Cap to the known track length when the
// audio element's duration is substantially inflated.
function durationCap(track = current()) {
  if (adBreak || adState) return 0;
  const known = knownDuration(track);
  const raw = loaded && Number.isFinite(audio.duration) ? audio.duration : 0;
  if (known > 0 && raw > known * 1.15 && raw - known > 10) return known;
  return 0;
}

function effectiveDuration(track = current()) {
  const cap = durationCap(track);
  if (cap) return cap;
  return (
    (loaded && Number.isFinite(audio.duration) && audio.duration) ||
    knownDuration(track) ||
    0
  );
}

function getState() {
  const track = current();
  const cap = durationCap(track);
  return {
    track,
    queue,
    index,
    position: adState
      ? audio.currentTime
      : loaded
        ? cap
          ? Math.min(audio.currentTime, cap)
          : audio.currentTime
        : resumeAt,
    duration: adState ? adState.duration : effectiveDuration(track),
    playing: Boolean(adState || loaded) && !audio.paused && !audio.ended,
    ad: adState,
    buffering,
    shuffle,
    repeat,
    volume: audio.volume,
    context,
  };
}

let stateQueued = false;
function changed() {
  if (stateQueued) return;
  stateQueued = true;
  queueMicrotask(() => {
    stateQueued = false;
    emit("state", getState());
    updateSession();
  });
}

function fail(error, extra) {
  emit("error", { error, track: current(), ...extra });
}

// Says a song is too long to play; answers false for play() and the queue.
function refuse(track) {
  fail("unsupported", { status: 422, track });
  return false;
}

// --- loading a track ---------------------------------------------------------------

async function getSource(id, fresh) {
  return api(`source/${id}${fresh ? "?fresh=1" : ""}`);
}

// The next song's source, asked for shortly before this one ends, so the wait
// for the server's lookup (several seconds for a song it has not kept) is over
// by the time it is needed, after an ad included.
const AHEAD_SECONDS = 10;
let ahead = null; // {id, promise}
let aheadFillSeq = 0;

function lookAhead() {
  if (!loaded || audio.paused || repeat === "one" || !isSignedIn()) return;
  const duration = effectiveDuration();
  if (!duration || duration - audio.currentTime > AHEAD_SECONDS) return;
  const track = upcomingTrack();
  if (!track) {
    // The queue is about to run out: next() would fetch more songs, so do it
    // now, once. The next timeupdate finds the new song.
    if (repeat === "off" && !["shared", "revoked"].includes(context?.type)) {
      if (aheadFillSeq === loadSeq) return;
      aheadFillSeq = loadSeq;
      fillFromRecommendations();
    }
    return;
  }
  if (ahead?.id === track.id || tooLong(track)) return;
  const promise = api(`source/${track.id}?ahead=1`);
  promise.catch(() => {}); // load() deals with it
  ahead = { id: track.id, promise };
}

// The source looked up ahead when it is for this song and still good, else a
// new one.
async function sourceFor(id, fresh) {
  const early = ahead;
  ahead = null;
  if (!fresh && early?.id === id) {
    try {
      const src = await early.promise;
      if (src?.url && src.expires > Date.now() + 60_000) return src;
    } catch (e) {
      if (e?.status === 403) throw e; // unplayable: asking again won't help
    }
  }
  return getSource(id, fresh);
}

function setSrc(url, at, autoplay) {
  loaded = true;
  audio.src = url;
  if (at > 0) {
    const seq = loadSeq;
    const seekTo = () => {
      if (seq !== loadSeq) return;
      try {
        audio.currentTime = at;
      } catch {}
    };
    audio.addEventListener("loadedmetadata", seekTo, { once: true });
  }
  if (autoplay) {
    audio.play().catch((e) => {
      if (e?.name === "NotAllowedError") changed();
    });
  }
}

// Loads the track at `index` and plays it from `at` seconds.
async function load(at = 0, autoplay = true, { fresh = false } = {}) {
  const seq = ++loadSeq;
  const track = current();
  if (!track) return;
  prepared = null;
  ticket = null;
  buffering = true;
  wantPlaying = autoplay;
  loaded = false;
  resumeAt = at;
  audio.pause();
  if (!fresh) {
    retries = 0;
    played = 0;
    historyPosted = false;
    songCounted = false;
  }
  changed();
  emit("track", track);
  setMediaSession(track);
  if (nextLyricsTimer) {
    native.clearTimeout(nextLyricsTimer);
    nextLyricsTimer = 0;
  }
  scheduleLyricsPrefetch(track, 200);
  let src;
  try {
    if (tooLong(track)) throw { status: 422, error: "unsupported" };
    src = await sourceFor(track.id, fresh);
  } catch (e) {
    if (seq !== loadSeq) return;
    if (e?.status === 403) {
      // Not playable: another upload of the same song stands in for it.
      try {
        const alt = await api(`alternate/${track.id}`);
        if (seq !== loadSeq) return;
        if (alt?.track && alt?.source) {
          const replaced = { ...track, ...alt.track };
          queue[index] = replaced;
          const o = original.indexOf(track);
          if (o >= 0) original[o] = replaced;
          src = alt.source;
          emit("queue", queue);
          emit("track", replaced);
          setMediaSession(replaced);
          scheduleLyricsPrefetch(replaced, 0);
        }
      } catch {}
    }
    if (!src) {
      if (seq !== loadSeq) return;
      buffering = false;
      fail(e?.error || "source", { status: e?.status });
      changed();
      if ([403, 404, 422].includes(e?.status)) skipBroken();
      return;
    }
  }
  if (seq !== loadSeq) return;
  ticket = {
    id: current().id,
    url: src.url,
    expires: src.expires || 0,
    duration: Number(src.duration) > 0 ? Number(src.duration) : 0,
  };
  setSrc(src.url, at, autoplay);
  changed();
}

// --- audio ad breaks ---------------------------------------------------------------

function setAdMediaSession(state) {
  if (!("mediaSession" in navigator)) return;
  try {
    navigator.mediaSession.metadata = new MediaMetadata({
      title: "Advertisement",
      artist: "55GMS Music",
      artwork: state?.companion?.imageUrl
        ? [{ src: absolute(state.companion.imageUrl) }]
        : [],
    });
  } catch {}
}

// Plays an audio ad if one is due, before the track at `index` loads.
// A new selection invalidates this transition via loadSeq.
async function loadAfterBreak() {
  if (adBreak) return;
  if (!breakDue()) return load(0, true);
  const seq = ++loadSeq;
  // The old song is gone from the element once the ad is on it.
  audio.pause();
  loaded = false;
  ticket = null;
  prepared = null;
  resumeAt = 0;
  buffering = true;
  wantPlaying = true;
  changed();
  let shown = false;
  const handle = runBreak(audio, (state) => {
    adState = state;
    buffering = false;
    if (state && !shown) {
      shown = true;
      setAdMediaSession(state);
    }
    changed();
  });
  adBreak = handle;
  const outcome = await handle.done;
  settle(outcome);
  // Unless abortBreak already handed the element to another song.
  if (adBreak === handle) {
    adBreak = null;
    adState = null;
    buffering = false;
    setMediaSession(current());
  }
  changed();
  if (seq !== loadSeq || (context?.type === "revoked" && current()?.entryId))
    return;
  return load(0, true);
}

// The listener picked a song during an ad: stop it now and give the element
// back at once. The break stays due.
function abortBreak() {
  const handle = adBreak;
  adBreak = null;
  adState = null;
  handle?.abort();
}

let skips = 0;
function skipBroken() {
  // An unplayable song moves on, but a queue of nothing but broken songs stops.
  if (++skips > 3 || index >= queue.length - 1) {
    skips = 0;
    return;
  }
  if (context?.type === "shared") return void next(true);
  index++;
  load(0, true);
}

// After expiry a new request for the stream gets 410; before it, a 403 or 404
// means YouTube refused the URL or a kept song was dropped (fresh=1).
async function recover() {
  if (adBreak) return;
  const track = current();
  if (!track || retries >= 3) {
    if (track) {
      fail("stream", { status: 0 });
      skipBroken();
    }
    return;
  }
  retries++;
  const at = audio.currentTime || resumeAt;
  const wasPlaying = wantPlaying;
  if (prepared && prepared.id === track.id && prepared.expires > Date.now()) {
    ticket = prepared;
    prepared = null;
    setSrc(ticket.url, at, wasPlaying);
    return;
  }
  const expired = !ticket || ticket.expires <= Date.now() + 5000;
  if (expired && retries === 1) {
    const seq = loadSeq;
    try {
      const src = await getSource(track.id, false);
      if (seq !== loadSeq) return;
      ticket = {
        id: track.id,
        url: src.url,
        expires: src.expires || 0,
        duration:
          Number(src.duration) > 0
            ? Number(src.duration)
            : ticket?.duration || 0,
      };
      setSrc(src.url, at, wasPlaying);
      return;
    } catch {
      if (seq !== loadSeq) return;
    }
  }
  load(at, wasPlaying, { fresh: true });
}

// A minute before the ticket expires, a new one is fetched. A song already
// fully buffered never asks for the stream again, so it keeps it for a seek
// or a replay; one still loading moves to it at the same time.
async function renewSoon() {
  if (!ticket || !loaded || prepared) return;
  if (ticket.expires - Date.now() > RENEW_BEFORE) return;
  const seq = loadSeq;
  const id = ticket.id;
  prepared = { id, url: null, expires: 0, pending: true };
  try {
    const src = await getSource(id, false);
    if (seq !== loadSeq) return;
    if (current()?.id !== id) return void (prepared = null);
    prepared = {
      id,
      url: src.url,
      expires: src.expires || 0,
      duration:
        Number(src.duration) > 0 ? Number(src.duration) : ticket?.duration || 0,
    };
  } catch {
    prepared = null;
    return;
  }
  if (fullyBuffered()) return;
  const switchNow = () => {
    if (seq !== loadSeq || !prepared?.url || current()?.id !== id) return;
    ticket = prepared;
    prepared = null;
    const at = audio.currentTime;
    setSrc(ticket.url, at, wantPlaying);
  };
  if (audio.paused || !wantPlaying) switchNow();
  else audio.addEventListener("timeupdate", switchNow, { once: true });
}

function fullyBuffered() {
  const d = effectiveDuration();
  if (!Number.isFinite(d) || d <= 0 || !audio.buffered.length) return false;
  for (let i = 0; i < audio.buffered.length; i++) {
    if (audio.buffered.start(i) <= 0.5 && audio.buffered.end(i) >= d - 0.5)
      return true;
  }
  return false;
}

// --- audio events ------------------------------------------------------------------

audio.addEventListener("playing", () => {
  if (adBreak) return; // the ad's own handlers track it
  buffering = false;
  skips = 0;
  lastTick = audio.currentTime;
  if (!songCounted) {
    songCounted = true;
    recordSong();
  }
  changed();
  prefetchLyrics(current()?.id);
  scheduleNextLyricsPrefetch(1500);
});
audio.addEventListener("pause", changed);
audio.addEventListener("play", changed);
audio.addEventListener("waiting", () => {
  buffering = true;
  changed();
});
audio.addEventListener("canplay", () => {
  if (buffering) {
    buffering = false;
    changed();
  }
});
audio.addEventListener("loadedmetadata", changed);
audio.addEventListener("volumechange", changed);
async function handleEnded() {
  if (adBreak || endedSeq === loadSeq) return;
  const seq = loadSeq;
  endedSeq = seq;
  if (!songCounted && played > 0) {
    songCounted = true;
    recordSong();
  }
  if (repeat === "one" && context?.type === "shared" && !(await checkShare())) {
    if (endedSeq === seq) endedSeq = 0;
    return;
  }
  if (seq !== loadSeq) return;
  if (repeat === "one") {
    if (breakDue()) return void loadAfterBreak();
    audio.currentTime = 0;
    endedSeq = 0;
    played = 0;
    historyPosted = false;
    songCounted = false;
    audio.play().catch(() => {});
    return;
  }
  audio.pause();
  next(true);
}

function checkDurationCap() {
  if (adBreak || adState) return false;
  const cap = durationCap();
  if (cap && !audio.paused && !audio.ended && audio.currentTime >= cap + 0.5) {
    handleEnded();
    return true;
  }
  return false;
}

audio.addEventListener("ended", handleEnded);
audio.addEventListener("error", () => {
  // An ad that fails is the ad's business: the music goes on to the next song.
  if (adBreak || !loaded || !audio.src) return;
  recover();
});
audio.addEventListener("timeupdate", () => {
  if (adBreak) return; // ad time is not music time
  const t = audio.currentTime;
  const step = t - lastTick;
  lastTick = t;
  if (!audio.paused && step > 0 && step < 2) {
    played += step;
  }
  if (!historyPosted && played >= HISTORY_AFTER) {
    historyPosted = true;
    const track = current();
    if (track && isSignedIn())
      api("library/history", { method: "POST", body: snapshot(track) }).catch(
        () => {},
      );
  }
  if (checkDurationCap()) return;
  renewSoon();
  lookAhead();
});

// Smooth time for the lyrics view and progress lines (timeupdate is ~4 Hz).
let ticker = 0;
function tick() {
  if (checkDurationCap()) return;
  const { position, duration } = getState();
  emit("time", { position, duration });
  positionState();
}
function startTicker() {
  if (!ticker) ticker = native.setInterval(tick, 200);
}
function stopTicker() {
  if (ticker) native.clearInterval(ticker);
  ticker = 0;
  tick();
}
audio.addEventListener("playing", startTicker);
audio.addEventListener("pause", stopTicker);
audio.addEventListener("seeked", tick);

// --- controls ----------------------------------------------------------------------

function play(tracks, start = 0, ctx = null) {
  if (!isSignedIn()) return void fail("sign_in", { status: 401 });
  const list = (tracks || [])
    .filter(validTrack)
    .map((t) =>
      ctx?.type === "shared"
        ? { ...snapshot(t), entryId: t.entryId }
        : snapshot(t),
    );
  if (!list.length) return;
  const at = Math.min(Math.max(0, start | 0), list.length - 1);
  // What is playing now carries on.
  if (tooLong(list[at])) return refuse(list[at]);
  original = list;
  context = ctx || null;
  if (shuffle) {
    const first = list[at];
    queue = [first, ...shuffled(list.filter((_, i) => i !== at))];
    index = 0;
  } else {
    queue = list.slice();
    index = at;
  }
  watchQueue();
  emit("queue", queue);
  // Picking something else during an ad ends the ad; the break stays due.
  if (adBreak) {
    abortBreak();
    return void load(0, true);
  }
  // Starting a new list while a song is on is a track change too.
  if (loaded) return void loadAfterBreak();
  load(0, true);
}

async function resume() {
  if (adBreak) return void (adState && audio.play().catch(() => {}));
  if (context?.type === "shared" && !(await checkShare())) return;
  if (
    context?.type === "revoked" &&
    current()?.entryId &&
    (!loaded || audio.ended)
  )
    return;
  if (!current()) return;
  wantPlaying = true;
  if (!loaded) return void load(resumeAt, true);
  const cap = durationCap();
  if (cap && audio.currentTime >= cap) {
    audio.currentTime = 0;
    endedSeq = 0;
  }
  audio.play().catch(() => {});
}

function pause() {
  wantPlaying = false;
  audio.pause();
}

function toggle() {
  // An ad can be paused and resumed, nothing more.
  if (adBreak && !adState) return;
  if (adBreak)
    return void (audio.paused ? audio.play().catch(() => {}) : audio.pause());
  if (!current()) return;
  if (!loaded || audio.paused || audio.ended) resume();
  else pause();
}

async function fillFromRecommendations() {
  const last = queue[queue.length - 1];
  if (!last) return false;
  const pendingContext = context;
  filling ??= api(`recommendations/${last.id}`)
    .then((r) => {
      if (context !== pendingContext || queue.at(-1) !== last) return false;
      const have = new Set(queue.map((t) => t.id));
      const more = (r?.tracks || [])
        .filter((t) => validTrack(t) && !tooLong(t) && !have.has(t.id))
        .map(snapshot);
      queue.push(...more);
      original.push(...more);
      if (more.length) {
        emit("queue", queue);
        if (loaded && !audio.paused && !audio.ended)
          scheduleNextLyricsPrefetch(1500);
      }
      return more.length > 0;
    })
    .catch(() => false)
    .finally(() => {
      filling = null;
    });
  return filling;
}

async function next(auto = false) {
  if (adBreak) return; // ads cannot be skipped
  if (context?.type === "shared" && !(await checkShare())) return;
  if (!queue.length) return;
  if (index < queue.length - 1) {
    index++;
  } else if (context?.type === "revoked") {
    return;
  } else if (repeat === "all") {
    index = 0;
  } else {
    const seq = loadSeq;
    const more = await fillFromRecommendations();
    if (seq !== loadSeq) return;
    if (!more) {
      if (auto) {
        audio.pause();
        changed();
      }
      return;
    }
    index++;
  }
  // A due ad plays here, between the two songs.
  return loadAfterBreak();
}

async function prev() {
  if (adBreak) return;
  if (context?.type === "shared" && !(await checkShare())) return;
  if (context?.type === "revoked" && queue[index - 1]?.entryId) return;
  if (!queue.length) return;
  if ((loaded ? audio.currentTime : resumeAt) > 3 || index === 0) {
    if (index === 0 && repeat === "all" && audio.currentTime <= 3) {
      index = queue.length - 1;
      return void load(0, true);
    }
    return seek(0);
  }
  index--;
  load(0, true);
}

function seek(seconds) {
  if (adBreak) return;
  const cap = durationCap();
  const raw = Math.max(0, Number(seconds) || 0);
  const t = cap ? Math.min(raw, cap) : raw;
  if (cap && t < cap) endedSeq = 0;
  if (!loaded) {
    resumeAt = t;
    changed();
    tick();
    return;
  }
  try {
    audio.currentTime = t;
  } catch {}
  lastTick = t;
}

function setVolume(v) {
  audio.volume = Math.min(1, Math.max(0, Number(v) || 0));
}

function setShuffle(onOff) {
  if (adBreak) return;
  onOff = Boolean(onOff);
  if (onOff === shuffle) return;
  shuffle = onOff;
  const track = current();
  if (context?.type === "shared" || context?.type === "revoked") {
    const tracks = original.filter((t) => t.entryId);
    ({ queue, original } = refreshQueue(queue, index, tracks, false));
    if (shuffle) {
      const random = shuffled(queue.slice(index + 1).filter((t) => t.entryId));
      queue = refreshQueue(queue, index, random, false).queue;
    }
  } else if (shuffle) {
    original = queue.slice();
    queue = track
      ? [track, ...shuffled(queue.filter((t) => t !== track))]
      : shuffled(queue);
    index = track ? 0 : -1;
  } else {
    queue = original.slice();
    index = track ? queue.indexOf(track) : -1;
  }
  emit("queue", queue);
  changed();
  if (loaded && !audio.paused && !audio.ended) scheduleNextLyricsPrefetch(1500);
}

function setRepeat(mode) {
  if (!["off", "all", "one"].includes(mode)) return;
  repeat = mode;
  changed();
  if (loaded && !audio.paused && !audio.ended) scheduleNextLyricsPrefetch(1500);
}

function playNext(track) {
  if (!validTrack(track)) return;
  if (tooLong(track)) return refuse(track);
  const t = { ...snapshot(track), playNext: true };
  if (!current()) return play([t]);
  queue.splice(index + 1, 0, t);
  const o = original.indexOf(current());
  original.splice(o + 1, 0, t);
  emit("queue", queue);
  changed();
  if (loaded && !audio.paused && !audio.ended) scheduleNextLyricsPrefetch(1500);
}

function enqueue(tracks) {
  const valid = (tracks || []).filter(validTrack);
  const list = valid.filter((t) => !tooLong(t)).map(snapshot);
  if (!list.length) return valid.length ? refuse(valid[0]) : undefined;
  if (!current()) return play(list);
  queue.push(...list);
  original.push(...list);
  emit("queue", queue);
  changed();
  if (loaded && !audio.paused && !audio.ended) scheduleNextLyricsPrefetch(1500);
}

// Plays queue[i] (the Up next list).
async function jump(i) {
  const target = queue[i];
  if (context?.type === "shared") {
    if (!(await checkShare())) return;
    i = queue.findIndex(
      (t) => t === target || (target?.entryId && t.entryId === target.entryId),
    );
  }
  if (context?.type === "revoked" && queue[i]?.entryId) return;
  if (i < 0 || i >= queue.length) return;
  index = i;
  if (adBreak) {
    abortBreak();
    return void load(0, true);
  }
  if (loaded) return void loadAfterBreak();
  load(0, true);
}

// --- Media Session -----------------------------------------------------------------

function absolute(url) {
  try {
    return new URL(url, location.origin).href;
  } catch {
    return null;
  }
}

function setMediaSession(track) {
  if (!("mediaSession" in navigator) || !track) return;
  const artwork = [];
  if (track.cover)
    artwork.push({
      src: absolute(track.cover),
      sizes: "300x300",
      type: "image/jpeg",
    });
  if (track.art)
    artwork.push({
      src: absolute(track.art),
      sizes: "544x544",
      type: "image/jpeg",
    });
  try {
    navigator.mediaSession.metadata = new MediaMetadata({
      title: track.title || "",
      artist: track.artist || "",
      album: track.album || "",
      artwork,
    });
  } catch {}
}

let lastPositionState = 0;
function positionState() {
  if (!("mediaSession" in navigator) || !loaded) return;
  const now = Date.now();
  if (now - lastPositionState < 1000) return;
  lastPositionState = now;
  const d = effectiveDuration();
  if (!Number.isFinite(d) || d <= 0) return;
  try {
    navigator.mediaSession.setPositionState({
      duration: d,
      playbackRate: audio.playbackRate || 1,
      position: Math.min(audio.currentTime, d),
    });
  } catch {}
}

if ("mediaSession" in navigator) {
  const handlers = {
    play: resume,
    pause,
    previoustrack: () => prev(),
    nexttrack: () => next(),
    seekto: (d) => seek(d.seekTime),
    seekbackward: (d) => seek(audio.currentTime - (d.seekOffset || 10)),
    seekforward: (d) => seek(audio.currentTime + (d.seekOffset || 10)),
  };
  for (const [action, fn] of Object.entries(handlers)) {
    try {
      navigator.mediaSession.setActionHandler(action, fn);
    } catch {}
  }
}

// --- the saved session -------------------------------------------------------------

let sessionDirty = false;
function updateSession() {
  sessionDirty = true;
}

function saveSession() {
  if (!current()) {
    try {
      sessionStorage.removeItem(SESSION_KEY);
    } catch {}
    return;
  }
  // At most QUEUE_CAP entries, starting a little before the current song.
  let from = 0;
  if (queue.length > QUEUE_CAP)
    from = Math.min(Math.max(0, index - 50), queue.length - QUEUE_CAP);
  const saved = {
    queue: queue.slice(from, from + QUEUE_CAP),
    index: index - from,
    position: loaded ? audio.currentTime : resumeAt,
    volume: audio.volume,
    shuffle,
    repeat,
    context,
  };
  try {
    sessionStorage.setItem(SESSION_KEY, JSON.stringify(saved));
    sessionDirty = false;
  } catch {}
}

function restoreSession() {
  let saved;
  try {
    saved = JSON.parse(sessionStorage.getItem(SESSION_KEY) || "null");
  } catch {}
  if (!saved || !Array.isArray(saved.queue)) return;
  const list = saved.queue
    .filter(validTrack)
    .map((t) => ({ ...snapshot(t), entryId: t.entryId, playNext: t.playNext }));
  if (!list.length) return;
  queue = list;
  original = list.slice();
  index = Math.min(Math.max(0, saved.index | 0), list.length - 1);
  resumeAt = Math.max(0, Number(saved.position) || 0);
  if (Number.isFinite(saved.volume)) setVolume(saved.volume);
  shuffle = Boolean(saved.shuffle);
  repeat = ["off", "all", "one"].includes(saved.repeat) ? saved.repeat : "off";
  context = saved.context ?? null;
  if (context?.type === "shared") {
    // The saved queue may be truncated or shuffled. Restore the complete
    // playlist order from the server before the next edit.
    delete context.revision;
    watchQueue();
  }
  setMediaSession(current());
  scheduleLyricsPrefetch(current(), 300);
}

if (isSignedIn()) restoreSession();
native.setInterval(() => {
  if (sessionDirty || (loaded && !audio.paused)) saveSession();
}, 5000);
native.addEventListener(window, "pagehide", saveSession);

// --- the public object -------------------------------------------------------------

const GMSMusic = {
  play,
  toggle,
  pause,
  resume,
  next: () => next(),
  prev,
  seek,
  setVolume,
  setShuffle,
  setRepeat,
  playNext,
  enqueue,
  jump,
  on,
  get state() {
    return getState();
  },
  get signedIn() {
    return isSignedIn();
  },
  audio,
};

window.GMSMusic = GMSMusic;
export default GMSMusic;
