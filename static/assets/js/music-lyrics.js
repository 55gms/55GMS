// The lyrics view: covers the whole site, with the blurred cover behind, the
// cover and song on the left, and Up next, Similar or Lyrics on the right.
// Synced lines follow the song; clicking one seeks to it.

import { api } from "/assets/js/music-api.js?v=1";
import { mountBar } from "/assets/js/music-bar.js?v=1";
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

const lyricsCache = new Map(); // id → Promise<{synced, plain}>
const similarCache = new Map();

let root = null;
let view = null; // {music, tab, offs, bar, trackId, lines, active}
let lastFocus = null;

function lyricsFor(id) {
  if (!lyricsCache.has(id)) {
    const p = api(`lyrics/${id}`).catch((e) => {
      lyricsCache.delete(id);
      throw e;
    });
    lyricsCache.set(id, p);
  }
  return lyricsCache.get(id);
}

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

function build() {
  root = document.createElement("div");
  root.id = "gms-lyrics";
  root.hidden = true;
  root.setAttribute("data-gms-keep", "");
  root.setAttribute("role", "dialog");
  root.setAttribute("aria-modal", "true");
  root.setAttribute("aria-label", "Now playing");
  root.innerHTML = `
    <div class="ly-wash"></div><div class="ly-shade"></div>
    <div class="ly-in">
      <div class="ly-tabs" role="tablist">
        <button type="button" role="tab" data-tab="next" aria-selected="false">Up next</button>
        <button type="button" role="tab" data-tab="similar" aria-selected="false">Similar</button>
        <button type="button" role="tab" data-tab="lyrics" aria-selected="true">Lyrics</button>
        <button type="button" class="ly-close" aria-label="Close">${icon("down")}</button>
      </div>
      <div class="ly-body">
        <div class="ly-cover"><img alt=""><div><b></b><small></small></div></div>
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
  for (const tab of root.querySelectorAll("[data-tab]"))
    tab.addEventListener("click", () => showTab(tab.dataset.tab));
}

function onKey(e) {
  if (e.key === "Escape") {
    e.preventDefault();
    closeLyrics();
  }
}

export function openLyrics(music, tab = "lyrics") {
  if (!music?.state.track) return;
  ensureStyles();
  if (!root || !root.isConnected) build();
  if (view) {
    showTab(tab);
    return;
  }
  lastFocus = document.activeElement;
  view = { music, tab: null, offs: [], trackId: null, lines: null, active: -1 };
  view.bar = mountBar(root.querySelector(".ly-bar"), music, {
    showCover: false,
    lyricsOpen: () => view?.tab === "lyrics",
    onLyrics: () =>
      view?.tab === "lyrics" ? closeLyrics() : showTab("lyrics"),
    onQueue: () => showTab("next"),
  });
  view.offs.push(
    music.on("track", () => showTrack()),
    music.on("queue", () => view?.tab === "next" && renderNext()),
    music.on("time", ({ position }) => follow(position)),
  );
  listen(document, "keydown", onKey);
  root.hidden = false;
  document.documentElement.style.overflow = "hidden";
  view.tab = tab;
  showTrack();
  root.querySelector(".ly-close").focus();
}

export function closeLyrics() {
  if (!view) return;
  view.offs.forEach((off) => off());
  view.bar.destroy();
  view = null;
  unlisten(document, "keydown", onKey);
  root.hidden = true;
  root.querySelector(".ly-panel").innerHTML = "";
  document.documentElement.style.overflow = "";
  if (lastFocus?.isConnected) lastFocus.focus?.();
}

export function lyricsOpen() {
  return Boolean(view);
}

function showTrack() {
  const t = view.music.state.track;
  if (!t) return closeLyrics();
  if (t.id === view.trackId) return;
  view.trackId = t.id;
  const art = t.art || t.cover || "";
  root.querySelector(".ly-wash").style.backgroundImage = art
    ? `url("${art.replace(/"/g, "%22")}")`
    : "";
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
  panel(`<div class="ly-empty">Loading lyrics…</div>`);
  let data;
  try {
    data = await lyricsFor(id);
  } catch {
    if (view?.trackId === id && view.tab === "lyrics")
      panel(`<div class="ly-empty">Lyrics could not load</div>`);
    return;
  }
  if (view?.trackId !== id || view.tab !== "lyrics") return;
  if (data?.synced?.length) {
    const lines = data.synced;
    const el = panel(
      `<div class="ly-lines"><div class="ly-pad"></div>${lines
        .map(
          (l, i) =>
            `<button type="button" class="ly-line" data-i="${i}">${
              l.text ? escapeHtml(l.text) : "&#8226;&#8226;&#8226;"
            }</button>`,
        )
        .join("")}<div class="ly-pad"></div></div>`,
    );
    const box = el.querySelector(".ly-lines");
    box.addEventListener("click", (e) => {
      const b = e.target.closest(".ly-line");
      if (!b) return;
      view.music.seek(lines[b.dataset.i].time);
      if (!view.music.state.playing) view.music.resume();
    });
    view.lines = {
      times: lines.map((l) => l.time),
      box,
      els: box.querySelectorAll(".ly-line"),
    };
    view.active = -1;
    note("Synced lyrics");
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

function follow(position, jump = false) {
  const l = view?.lines;
  if (!l) return;
  const i = lineAt(l.times, position);
  if (i === view.active && !jump) return;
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
  const target = l.els[Math.max(i, 0)];
  if (!target) return;
  const top =
    target.offsetTop - l.box.clientHeight * 0.4 + target.offsetHeight / 2;
  const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
  l.box.scrollTo({ top, behavior: jump || reduce ? "auto" : "smooth" });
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
  tracks = tracks.filter((t) => t.id !== id);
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
