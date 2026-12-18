import { adCover, countdown } from "/assets/js/music-ad-view.js";
// The lyrics view: covers the whole site, with the blurred cover behind, the
// cover on the left (it tilts toward the pointer) and Up next, Similar or
// Lyrics on the right, laid out after TIDAL's. Synced lines follow the song;
// clicking one seeks to it, and a pause before or between lines shows three
// dots that fill as it runs out.

import {
  api,
  cachedLyrics,
  lyricsFor,
  tooLong,
} from "/assets/js/music-api.js?v=1";
import { mountBar } from "/assets/js/music-bar.js?v=3";
import {
  ensureStyles,
  escapeHtml,
  icon,
  time,
} from "/assets/js/music-icons.js?v=1";

const native = window.GMSSwap?.native;
const listen = (t, type, fn) =>
  native ? native.addEventListener(t, type, fn) : t.addEventListener(type, fn);
const unlisten = (t, type, fn) =>
  native
    ? native.removeEventListener(t, type, fn)
    : t.removeEventListener(type, fn);
const later = (fn, ms) =>
  native ? native.setTimeout(fn, ms) : setTimeout(fn, ms);
const cancel = (id) => (native ? native.clearTimeout(id) : clearTimeout(id));
const frame = (fn) =>
  native ? native.requestAnimationFrame(fn) : requestAnimationFrame(fn);
const reduced = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

// An intro this long or longer gets the dots before the first line.
const INTRO_DOTS = 3;
// After the visitor scrolls the lines, they stay put this long.
const HOLD_SCROLL_MS = 3500;
// Where the sung line sits, as a share of the panel's height from the top.
const LINE_AT = 0.32;
const CLOSE_MS = 340;
const DOTS =
  '<span class="ly-dots" aria-hidden="true"><i style="--k:0"></i><i style="--k:1"></i><i style="--k:2"></i></span>';

const similarCache = new Map();

let root = null;
let view = null; // {music, tab, offs, bar, trackId, lines, active}
let lastFocus = null;
let closing = null; // {timer, finish} while the view slides away

function similarFor(id) {
  if (!similarCache.has(id)) {
    const p = api(`recommendations/${id}`).catch((e) => {
      similarCache.delete(id);
      throw e;
    });
    similarCache.set(id, p);
  }
  return similarCache.get(id);
}

let updateCover;
function build() {
  root = document.createElement("div");
  root.id = "gms-lyrics";
  root.hidden = true;
  root.setAttribute("data-gms-keep", "");
  root.setAttribute("role", "dialog");
  root.setAttribute("aria-modal", "true");
  root.setAttribute("aria-label", "Now playing");
  root.innerHTML = `
    <div class="ly-washes"></div><div class="ly-shade"></div>
    <div class="ly-in">
      <div class="ly-tabs" role="tablist">
        <button type="button" role="tab" data-tab="next" aria-selected="false">Up next</button>
        <button type="button" role="tab" data-tab="similar" aria-selected="false">Similar tracks</button>
        <button type="button" role="tab" data-tab="lyrics" aria-selected="true">Lyrics</button>
        <button type="button" class="ly-full" aria-label="Full screen">${icon("expand")}</button>
        <button type="button" class="ly-close" aria-label="Close">${icon("down")}</button>
      </div>
      <div class="ly-body">
        <div class="ly-cover"><div class="ly-art"><img alt=""><i class="ly-glare"></i></div><div class="ly-meta"><b></b><small></small></div></div>
        <div class="ly-panel" role="tabpanel"></div>
      </div>
      <div class="ly-bar"></div>
    </div>
    <div class="ly-note" hidden></div>`;
  document.body.appendChild(root);
  // A cover that fails leaves the empty square, not a broken image.
  root.addEventListener(
    "error",
    (e) => {
      if (e.target instanceof HTMLImageElement) e.target.hidden = true;
    },
    true,
  );
  root.querySelector(".ly-close").addEventListener("click", closeLyrics);
  root.querySelector(".ly-full").addEventListener("click", toggleFull);
  const art = root.querySelector(".ly-art");
  tilt(art);
  updateCover = adCover(art);
  for (const tab of root.querySelectorAll("[data-tab]"))
    tab.addEventListener("click", () => showTab(tab.dataset.tab));
}

function onKey(e) {
  if (e.key === "Escape") {
    e.preventDefault();
    closeLyrics();
  }
}

// The cover leans toward the pointer, with a light sheen where it points, and
// settles back flat when the pointer leaves.
function tilt(art) {
  let queued = false;
  let x = 0;
  let y = 0;
  const apply = () => {
    queued = false;
    art.style.setProperty("--ry", `${(x * 16).toFixed(2)}deg`);
    art.style.setProperty("--rx", `${(-y * 16).toFixed(2)}deg`);
    art.style.setProperty("--gx", `${((x + 0.5) * 100).toFixed(1)}%`);
    art.style.setProperty("--gy", `${((y + 0.5) * 100).toFixed(1)}%`);
    // The shadow falls away from the side that lifts.
    art.style.setProperty("--sx", `${(-x * 36).toFixed(1)}px`);
    art.style.setProperty("--sy", `${(40 - y * 36).toFixed(1)}px`);
  };
  art.addEventListener("pointermove", (e) => {
    if (e.pointerType !== "mouse" || reduced()) return;
    const r = art.getBoundingClientRect();
    x = Math.min(Math.max((e.clientX - r.left) / r.width - 0.5, -0.5), 0.5);
    y = Math.min(Math.max((e.clientY - r.top) / r.height - 0.5, -0.5), 0.5);
    art.classList.add("is-tilting");
    if (!queued) {
      queued = true;
      frame(apply);
    }
  });
  art.addEventListener("pointerleave", () => {
    art.classList.remove("is-tilting");
    x = 0;
    y = 0;
    if (!queued) {
      queued = true;
      frame(apply);
    }
  });
}

function fullscreenEl() {
  return document.fullscreenElement || document.webkitFullscreenElement;
}

function toggleFull() {
  if (fullscreenEl() === root) {
    (document.exitFullscreen || document.webkitExitFullscreen)
      ?.call(document)
      ?.catch?.(() => {});
  } else {
    (root.requestFullscreen || root.webkitRequestFullscreen)
      ?.call(root)
      ?.catch?.(() => {});
  }
}

function onFullChange() {
  const on = fullscreenEl() === root;
  const btn = root.querySelector(".ly-full");
  btn.innerHTML = icon(on ? "shrink" : "expand");
  btn.setAttribute("aria-label", on ? "Exit full screen" : "Full screen");
}

// Ends a close still sliding away, so the view can open again at once.
function finishClosing() {
  if (!closing) return;
  cancel(closing.timer);
  closing.finish();
}

export function openLyrics(music, tab = "lyrics") {
  if (!music?.state.track) return;
  ensureStyles();
  if (!root || !root.isConnected) build();
  if (view) {
    showTab(tab);
    return;
  }
  finishClosing();
  lastFocus = document.activeElement;
  view = { music, tab: null, offs: [], trackId: null, lines: null, active: -1 };
  view.bar = mountBar(root.querySelector(".ly-bar"), music, {
    showCover: false,
    showAlbum: true,
    lyricsOpen: () => view?.tab === "lyrics",
    onLyrics: () =>
      view?.tab === "lyrics" ? closeLyrics() : showTab("lyrics"),
    onQueue: () => showTab("next"),
  });
  view.offs.push(
    music.on("state", (state) => {
      if (state.ad || view?.inAd) showTrack();
    }),
    music.on("track", () => showTrack()),
    music.on("queue", () => view?.tab === "next" && renderNext()),
    music.on("time", ({ position }) => follow(position)),
  );
  listen(document, "keydown", onKey);
  listen(document, "fullscreenchange", onFullChange);
  listen(document, "webkitfullscreenchange", onFullChange);
  onFullChange();
  root.hidden = false;
  document.documentElement.style.overflow = "hidden";
  view.tab = tab;
  showTrack();
  root.querySelector(".ly-close").focus();
}

export function closeLyrics() {
  if (!view) return;
  view.offs.forEach((off) => off());
  const bar = view.bar;
  view = null;
  unlisten(document, "keydown", onKey);
  unlisten(document, "fullscreenchange", onFullChange);
  unlisten(document, "webkitfullscreenchange", onFullChange);
  if (fullscreenEl() === root)
    (document.exitFullscreen || document.webkitExitFullscreen)
      ?.call(document)
      ?.catch?.(() => {});
  document.documentElement.style.overflow = "";
  if (lastFocus?.isConnected) lastFocus.focus?.();
  // The view slides back down with its content, then empties.
  root.classList.add("is-leaving");
  const finish = () => {
    closing = null;
    bar.destroy();
    updateCover(null);
    root.classList.remove("is-leaving");
    root.hidden = true;
    root.querySelector(".ly-panel").innerHTML = "";
    // A cover left leaning when the view closed opens flat next time.
    const art = root.querySelector(".ly-art");
    art.classList.remove("is-tilting");
    art.removeAttribute("style");
  };
  closing = { finish, timer: later(finish, reduced() ? 0 : CLOSE_MS) };
}

export function lyricsOpen() {
  return Boolean(view);
}

function showTrack() {
  const { track: t, ad } = view.music.state;
  updateCover(ad);
  if (ad) {
    root.querySelector(".ly-meta small").textContent = countdown(ad);
    if (view.inAd) return;
    view.inAd = true;
    view.trackId = null;
    wash("", true);
    root.querySelector(".ly-meta b").textContent = "Advertisement";
    return showTab(view.tab, true);
  }
  view.inAd = false;
  if (!t) return closeLyrics();
  if (t.id === view.trackId) return;
  const first = view.trackId === null;
  view.trackId = t.id;
  const art = t.art || t.cover || "";
  wash(art, first);
  const cover = root.querySelector(".ly-cover");
  if (!first) {
    // Replays the settle-in animation for the new song.
    cover.classList.remove("is-new");
    void cover.offsetWidth;
    cover.classList.add("is-new");
  }
  const img = root.querySelector(".ly-cover img");
  img.src = art;
  img.hidden = !art;
  root.querySelector(".ly-cover b").textContent = t.title || "";
  root.querySelector(".ly-cover small").innerHTML =
    escapeHtml(t.artist || "") +
    (t.album
      ? ` <span aria-hidden="true">·</span> ${escapeHtml(t.album)}`
      : "");
  showTab(view.tab, true);
}

// The blurred cover behind: a new song's fades in over the last one's.
function wash(art, first) {
  const box = root.querySelector(".ly-washes");
  const el = document.createElement("div");
  el.className = "ly-wash";
  if (art) el.style.backgroundImage = `url("${art.replace(/"/g, "%22")}")`;
  if (first) {
    box.replaceChildren(el);
    return;
  }
  el.classList.add("is-in");
  box.appendChild(el);
  later(() => {
    while (box.children.length > 1 && box.firstChild !== el)
      box.firstChild.remove();
  }, 1400);
}

function showTab(tab, force = false) {
  if (!view) return;
  if (tab === view.tab && !force) return;
  view.tab = tab;
  for (const el of root.querySelectorAll("[data-tab]"))
    el.setAttribute("aria-selected", String(el.dataset.tab === tab));
  view.bar.refresh();
  note("");
  view.lines = null;
  view.active = -1;
  if (view.inAd && tab !== "next")
    return panel(`<div class="ly-empty">Lyrics resume after the ad</div>`);
  if (tab === "lyrics") renderLyrics();
  else if (tab === "similar") renderSimilar();
  else renderNext();
}

function panel(html) {
  const el = root.querySelector(".ly-panel");
  el.innerHTML = html;
  return el;
}

function note(text) {
  const el = root.querySelector(".ly-note");
  el.textContent = text;
  el.hidden = !text;
}

// --- lyrics ------------------------------------------------------------------------

async function renderLyrics() {
  const id = view.trackId;
  let data = cachedLyrics(id);
  if (!data) {
    panel(`<div class="ly-empty">Loading lyrics…</div>`);
    try {
      data = await lyricsFor(id);
    } catch {
      if (view?.trackId === id && view.tab === "lyrics")
        panel(`<div class="ly-empty">Lyrics could not load</div>`);
      return;
    }
    if (view?.trackId !== id || view.tab !== "lyrics") return;
  }
  if (data?.synced?.length) {
    const lines = data.synced;
    const intro = lines[0].time >= INTRO_DOTS;
    const el = panel(
      `<div class="ly-lines"><div class="ly-pad"></div>${
        intro
          ? `<button type="button" class="ly-intro ly-gap" aria-label="Intro">${DOTS}</button>`
          : ""
      }${lines
        .map((l, i) =>
          l.text
            ? `<button type="button" class="ly-line" data-i="${i}">${escapeHtml(l.text)}</button>`
            : `<button type="button" class="ly-line ly-gap" data-i="${i}" aria-label="Instrumental">${DOTS}</button>`,
        )
        .join("")}<div class="ly-pad"></div></div>`,
    );
    const box = el.querySelector(".ly-lines");
    box.addEventListener("click", (e) => {
      if (e.target.closest(".ly-intro")) {
        view.music.seek(0);
      } else {
        const b = e.target.closest(".ly-line");
        if (!b) return;
        view.music.seek(lines[b.dataset.i].time);
      }
      if (!view.music.state.playing) view.music.resume();
      if (view.lines) view.lines.holdUntil = 0;
    });
    // Scrolling by hand holds the lines where they are for a moment.
    const hold = () => {
      if (view?.lines) view.lines.holdUntil = Date.now() + HOLD_SCROLL_MS;
    };
    box.addEventListener("wheel", hold, { passive: true });
    box.addEventListener("touchmove", hold, { passive: true });
    // Dragging the scrollbar only says so when it starts; the scrolling it
    // causes keeps the hold going.
    box.addEventListener("pointerdown", (e) => e.target === box && hold());
    box.addEventListener(
      "scroll",
      () => Date.now() < (view?.lines?.holdUntil ?? 0) && hold(),
      { passive: true },
    );
    view.lines = {
      times: lines.map((l) => l.time),
      gap: lines.map((l) => !l.text),
      box,
      intro: box.querySelector(".ly-intro"),
      els: box.querySelectorAll(".ly-line"),
      holdUntil: 0,
    };
    view.active = -1;
    follow(view.music.state.position, true);
  } else if (data?.plain) {
    panel(
      `<div class="ly-lines"><div class="ly-plain">${escapeHtml(data.plain)}</div></div>`,
    );
    note("Lyrics not synced");
  } else {
    panel(`<div class="ly-empty">No lyrics for this song</div>`);
  }
}

// The last line whose time has come.
function lineAt(times, t) {
  let lo = 0;
  let hi = times.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (times[mid] <= t + 0.15) {
      found = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return found;
}

// How far through a pause the song is, for its dots: 0 to 1.
function fillDots(l, i, position) {
  let el = null;
  let from = 0;
  let to = 0;
  if (i < 0 && l.intro) {
    el = l.intro;
    to = l.times[0];
  } else if (i >= 0 && l.gap[i]) {
    el = l.els[i];
    from = l.times[i];
    to = l.times[i + 1] ?? (view.music.state.duration || from + 5);
  }
  if (!el) return;
  const p = to > from ? (position - from) / (to - from) : 1;
  el.style.setProperty("--p", Math.min(Math.max(p, 0), 1).toFixed(3));
}

function follow(position, jump = false) {
  const l = view?.lines;
  if (!l) return;
  const i = lineAt(l.times, position);
  fillDots(l, i, position);
  if (i === view.active && !jump) return;
  if (l.intro) {
    l.intro.classList.toggle("is-now", i < 0);
    l.intro.classList.toggle("is-past", i >= 0);
  }
  const prev = view.active;
  view.active = i;
  if (jump || Math.abs(i - prev) > 1) {
    l.els.forEach((el, k) => {
      el.classList.toggle("is-past", k < i);
      el.classList.toggle("is-now", k === i);
    });
  } else {
    if (prev >= 0) {
      l.els[prev].classList.remove("is-now");
      l.els[prev].classList.add("is-past");
    }
    if (i >= 0) l.els[i].classList.add("is-now");
  }
  if (!jump && Date.now() < l.holdUntil) return;
  const target = i < 0 && l.intro ? l.intro : l.els[Math.max(i, 0)];
  if (!target) return;
  // The first row of a wrapped line sits there, so a long line grows down.
  const top = target.offsetTop - l.box.clientHeight * LINE_AT;
  l.box.scrollTo({ top, behavior: jump || reduced() ? "auto" : "smooth" });
}

// --- lists -------------------------------------------------------------------------

function rows(tracks, offset, playingIndex) {
  return tracks
    .map(
      (t, i) => `<button type="button" class="ly-row${
        offset + i === playingIndex ? " is-playing" : ""
      }" data-i="${offset + i}">
        <img src="${escapeHtml(t.cover || "")}" alt="" loading="lazy">
        <span><b>${escapeHtml(t.title)}</b><small>${escapeHtml(t.artist)}</small></span>
        <time>${time(t.duration)}</time>
      </button>`,
    )
    .join("");
}

function renderNext() {
  const { queue, index } = view.music.state;
  const upcoming = queue.slice(index + 1, index + 101);
  if (!upcoming.length) {
    panel(
      `<div class="ly-empty">Nothing up next. Similar songs play when the queue ends.</div>`,
    );
    return;
  }
  const el = panel(
    `<div class="ly-list"><h4>Up next</h4>${rows(upcoming, index + 1, -1)}</div>`,
  );
  el.querySelector(".ly-list").addEventListener("click", (e) => {
    const b = e.target.closest(".ly-row");
    if (b) view.music.jump(Number(b.dataset.i));
  });
}

async function renderSimilar() {
  const id = view.trackId;
  panel(`<div class="ly-empty">Loading…</div>`);
  let tracks;
  try {
    tracks = (await similarFor(id))?.tracks || [];
  } catch {
    if (view?.trackId === id && view.tab === "similar")
      panel(`<div class="ly-empty">Similar songs could not load</div>`);
    return;
  }
  if (view?.trackId !== id || view.tab !== "similar") return;
  tracks = tracks.filter((t) => t.id !== id && !tooLong(t));
  if (!tracks.length)
    return void panel(`<div class="ly-empty">No similar songs found</div>`);
  const el = panel(
    `<div class="ly-list"><h4>Similar to this song</h4>${rows(tracks, 0, -1)}</div>`,
  );
  el.querySelector(".ly-list").addEventListener("click", (e) => {
    const b = e.target.closest(".ly-row");
    if (b)
      view.music.play(tracks, Number(b.dataset.i), {
        type: "mix",
        id,
        title: "Similar songs",
      });
  });
}
