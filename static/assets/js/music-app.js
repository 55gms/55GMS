// The Music page (/music and /music/*): the sidebar, the client-side router,
// the views (music-views.js) and the full player bar (music-bar.js). Its
// URLs all show the same document, so swap.js leaves Back and Forward
// between them to this router (GMSSwap.pageKey is "music" for every one).

import {
  api,
  likedIds,
  onLiked,
  setLiked,
  isLiked,
  signedIn,
  fetchList,
  prefetchList,
  thumb,
  tooLong,
  UNSUPPORTED,
} from "/assets/js/music-api.js?v=1";
import { adCover, countdown } from "/assets/js/music-ad-view.js";
import { mountBar } from "/assets/js/music-bar.js?v=3";
import { escapeHtml as h, icon } from "/assets/js/music-icons.js?v=1";
import { openLyrics, lyricsOpen } from "/assets/js/music-lyrics.js?v=3";
import * as views from "/assets/js/music-views.js?v=4";
import { installEditing } from "/assets/js/music-edit.js?v=6";

import { parseShare, sharePath } from "/assets/js/music-sharing.js";
import { activeSaves, shareAction } from "/assets/js/music-shares.js";

const ROUTES = [
  [/^\/music\/s\/([\w-]{32})$/, "shared", ["token"]],
  [/^\/music\/?$/, "home"],
  [/^\/music\/explore\/?$/, "explore"],
  [/^\/music\/explore\/([\w%=-]{4,400})$/, "exploreCategory", ["params"]],
  [/^\/music\/search\/?$/, "search"],
  [/^\/music\/collection\/?$/, "collection"],
  [/^\/music\/liked\/?$/, "liked"],
  [/^\/music\/import\/?$/, "importer"],
  [/^\/music\/chart\/(us|global)$/, "chart", ["region"]],
  [/^\/music\/playlist\/([\w-]{1,64})$/, "playlist", ["id"]],
  [/^\/music\/yt\/([\w-]{2,64})$/, "ytPlaylist", ["id"]],
  [/^\/music\/mix\/([\w-]{11})$/, "mix", ["id"]],
  [/^\/music\/album\/([\w-]{2,64})$/, "album", ["id"]],
  [/^\/music\/artist\/([\w-]{2,64})$/, "artist", ["id"]],
];

const CACHE_TTL = 5 * 60 * 1000;
const cache = new Map(); // api path → {at, promise}, kept across visits in the tab

let app = null;

function isMusicPath(path) {
  return path === "/music" || path.startsWith("/music/");
}

export async function start() {
  const main = document.getElementById("music");
  if (!main || main.dataset.started) return;
  main.dataset.started = "1";
  if (app) app.stop();
  app = createApp(main);
  await app.run();
}

function createApp(main) {
  const native = window.GMSSwap?.native;
  const listen = (t, type, fn, o) =>
    native
      ? native.addEventListener(t, type, fn, o)
      : t.addEventListener(type, fn, o);
  const unlisten = (t, type, fn, o) =>
    native
      ? native.removeEventListener(t, type, fn, o)
      : t.removeEventListener(type, fn, o);
  const setTimer = (fn, ms) =>
    native ? native.setTimeout(fn, ms) : setTimeout(fn, ms);
  const clearTimer = (id) =>
    native ? native.clearTimeout(id) : clearTimeout(id);

  const side = main.querySelector(".mu-side");
  const viewHost = main.querySelector(".mu-view");
  const queuePanel = main.querySelector(".mu-queue");
  const queueBody = queuePanel.querySelector(".mu-queue-body");
  const queueClose = queuePanel.querySelector("button");
  const narrow = matchMedia("(max-width: 1199px)");
  const barEl = main.querySelector(".mu-bar");
  const searchInput = main.querySelector(".mu-search input");
  const toastEl = main.querySelector(".mu-toast");

  const offs = [];
  let music = null;
  let bar = null;
  let currentEl = null;
  let routeSeq = 0;
  let lists = new Map();
  let listSeq = 0;
  let lib = null;
  let savedSeq = 0;
  let libLoad = null;
  let coll = null;
  let stopped = false;
  let editing = null;
  let importText = "";

  // --- data ------------------------------------------------------------------------

  function cached(path) {
    const hit = cache.get(path);
    if (hit && Date.now() - hit.at < CACHE_TTL) return hit.promise;
    const promise = api(path);
    cache.set(path, { at: Date.now(), promise });
    promise.catch(() => cache.delete(path));
    return promise;
  }

  function library(force = false) {
    if (lib && !force) return Promise.resolve(lib);
    libLoad ??= api("library/")
      .then((r) => {
        r.saved = activeSaves(r.saved || []);
        lib = r;
        renderSide();
        return r;
      })
      .finally(() => {
        libLoad = null;
      });
    return libLoad;
  }

  async function refreshSaved() {
    if (!lib || stopped) return;
    const seq = ++savedSeq;
    try {
      const saved = activeSaves(await api("library/saved"));
      if (
        stopped ||
        seq !== savedSeq ||
        JSON.stringify(saved) === JSON.stringify(lib.saved)
      )
        return;
      lib.saved = saved;
      renderSide();
      if (location.pathname === "/music/collection")
        route({ restoreScroll: viewHost.scrollTop });
    } catch {}
  }

  function collection(force = false) {
    if (coll && !force) return Promise.resolve(coll);
    return api("library/collection").then((r) => (coll = r));
  }

  // --- lists of songs on the current view --------------------------------------------

  function list(tracks, ctx = {}) {
    const id = `l${++listSeq}`;
    lists.set(id, { tracks, ctx });
    return id;
  }

  function relist(id, tracks) {
    const entry = lists.get(id);
    if (entry) entry.tracks = tracks;
  }

  function playFrom(id, i, { shuffle = false, all = false } = {}) {
    const entry = lists.get(id);
    if (entry?.ctx.type === "shared") {
      if (entry.ctx.missing[i]) return;
      return shareAction(entry.ctx.id, shuffle ? "shuffle" : "play", {
        entryId: entry.tracks[i]?.entryId,
        notify: toast,
      });
    }
    if (!entry || !music) return;
    const missing = entry.ctx.missing;
    const playable = [];
    let start = 0;
    entry.tracks.forEach((t, k) => {
      if (missing?.[k]) return;
      if (k === i) start = playable.length;
      playable.push(t);
    });
    if (!playable.length) return toast("Nothing here can play");
    if (missing?.[i]) return toast("This song wasn't found on YouTube Music");
    const { missing: _, ...context } = entry.ctx;
    // The Shuffle button turns shuffle on and starts anywhere; a row or
    // Play keeps the listener's own setting.
    if (shuffle) {
      music.setShuffle(true);
      start = Math.floor(Math.random() * playable.length);
    }
    // Play and Shuffle start at a song that can play; a row is that song.
    if ((all || shuffle) && tooLong(playable[start]))
      start = playable.findIndex((t) => !tooLong(t));
    music.play(playable, Math.max(0, start), context);
  }

  // --- toast -------------------------------------------------------------------------

  let toastTimer = 0;
  function toast(text) {
    toastEl.textContent = text;
    toastEl.hidden = false;
    clearTimer(toastTimer);
    toastTimer = setTimer(() => (toastEl.hidden = true), 3200);
  }

  // --- sidebar -----------------------------------------------------------------------

  function renderSide() {
    if (!signedIn()) return;
    const path = location.pathname;
    const navs = [
      ["/music", "home", "Home", path === "/music" || path === "/music/"],
      [
        "/music/explore",
        "compass",
        "Explore",
        path.startsWith("/music/explore") || path.startsWith("/music/chart"),
      ],
      ["/music/search", "search", "Search", path.startsWith("/music/search")],
      [
        "/music/collection",
        "library",
        "Collection",
        path.startsWith("/music/collection"),
      ],
      ["/music/import", "import", "Import", path.startsWith("/music/import")],
    ];
    const ctx = music?.state.context;
    const playlists = [...(lib?.playlists || []), ...(lib?.saved || [])];
    side.innerHTML = `${navs
      .map(
        ([href, ic, label, on]) =>
          `<a class="mu-nav" href="${href}"${on ? ' aria-current="page"' : ""}>${icon(ic)}${label}${
            label === "Collection"
              ? `<svg class="chev" viewBox="0 0 24 24" aria-hidden="true"><path d="m9 18 6-6-6-6"/></svg>`
              : ""
          }</a>`,
      )
      .join("")}
      <div class="mu-side-head">Playlists<span>
        <button type="button" data-act="new-playlist" aria-label="New playlist">${icon("plus")}</button>
        <button type="button" data-act="sort-playlists" aria-label="Sort playlists">${icon("sort")}</button>
      </span></div>
      <a class="mu-pl${ctx?.type === "liked" ? " is-playing" : ""}" href="/music/liked"${
        path === "/music/liked" ? ' aria-current="page"' : ""
      }>${views.art(null, { liked: true })}<div><b>Liked songs</b><small>${
        lib
          ? `${lib.liked.count} ${lib.liked.count === 1 ? "song" : "songs"}`
          : "…"
      }</small></div></a>
      ${sortedPlaylists(playlists)
        .map((p) => {
          const href = p.token ? sharePath(p.token) : `/music/playlist/${p.id}`;
          const playing = p.token
            ? ctx?.type === "shared" && ctx.id === p.token
            : ctx?.type === "playlist" && ctx.id === p.id;
          return `<a class="mu-pl${playing ? " is-playing" : ""}" href="${h(href)}"${path === href ? ' aria-current="page"' : ""}>${views.mosaic((p.covers || []).map(thumb))}<div><b>${h(p.name)}</b><small>${p.token ? "@" + h(p.handle) + " · " : ""}${p.count} ${p.count === 1 ? "song" : "songs"}</small></div></a>`;
        })
        .join("")}
      <div class="mu-import" role="status"${importText ? "" : " hidden"}>${h(importText)}</div>`;
  }

  let sortMode = (() => {
    try {
      return localStorage.getItem("gms-music-sort") || "recent";
    } catch {
      return "recent";
    }
  })();
  function sortedPlaylists(list) {
    if (sortMode === "name")
      return [...list].sort((a, b) =>
        a.name.localeCompare(b.name, undefined, { sensitivity: "base" }),
      );
    return list;
  }

  // --- routing -----------------------------------------------------------------------

  function match(path) {
    for (const [re, name, keys = []] of ROUTES) {
      const m = path.match(re);
      if (m) {
        const params = {};
        keys.forEach((k, i) => (params[k] = m[i + 1]));
        return { name, params };
      }
    }
    return null;
  }

  async function route({ restoreScroll = null } = {}) {
    currentEl?._watch?.stop();
    clearTimer(searchTimer);
    if (narrow.matches && !queuePanel.hidden) setQueue(false);
    const seq = ++routeSeq;
    editing?.closeMenu({ focus: false });
    const path = location.pathname.replace(/\/+$/, "") || "/";
    const found = match(path) || { name: "missing", params: {} };
    const q = new URLSearchParams(location.search).get("q") || "";
    if (found.name === "search") {
      const token = parseShare(q);
      if (token) return navigate(sharePath(token), { replace: true });
      found.params.q = q;
      if (document.activeElement !== searchInput) searchInput.value = q;
    } else if (document.activeElement !== searchInput) searchInput.value = "";
    lists = new Map();
    const el = document.createElement("div");
    el.className = "mu-page";
    viewHost.replaceChildren(el);
    currentEl = el;
    viewHost.scrollTop = 0;
    topNow.innerHTML = "";
    topNow.setAttribute("aria-hidden", "true");
    main.classList.remove("is-compact", "is-scrolled");
    main.style.removeProperty("--mu-tint");
    renderSide();
    if (!signedIn() && found.name !== "shared") return views.signedOut(el);
    if (found.name === "missing") {
      el.innerHTML = `<div class="mu-empty"><h2>Not found</h2><p>This page doesn't exist.</p><a class="mu-btn" href="/music">Go to Music</a></div>`;
      return;
    }
    try {
      await views[found.name](el, found.params, api_);
    } catch (e) {
      if (!e?.shown) console.error("[music]", e);
    }
    if (seq !== routeSeq) return;
    markPlaying();
    allRowEdges();
    onViewScroll();
    if (restoreScroll != null) viewHost.scrollTop = restoreScroll;
  }

  function navigate(href, { replace = false } = {}) {
    const url = new URL(href, location.href);
    if (
      url.pathname + url.search === location.pathname + location.search &&
      !replace
    ) {
      if (narrow.matches && !queuePanel.hidden) setQueue(false);
      viewHost.scrollTo({
        top: 0,
        behavior: matchMedia("(prefers-reduced-motion: reduce)").matches
          ? "instant"
          : "smooth",
      });
      return;
    }
    const state = {
      ...(history.state || {}),
      gmsSwap: true,
      musicScroll: viewHost.scrollTop,
    };
    history.replaceState(state, "");
    const next = { gmsSwap: true, scroll: 0, musicScroll: 0 };
    if (replace) history.replaceState(next, "", url.pathname + url.search);
    else history.pushState(next, "", url.pathname + url.search);
    route();
  }

  function onPop(e) {
    if (!isMusicPath(location.pathname)) return;
    route({ restoreScroll: e.state?.musicScroll ?? null });
  }

  // --- playing state ---------------------------------------------------------------

  let lastPlayingId = null;
  let lastCtxKey = null;
  function markPlaying() {
    const s = music?.state;
    const id = s?.track?.id ?? null;
    lastPlayingId = s?.track?.entryId || id;
    // Only the rows that may change: the one marked playing and the song's.
    const sel = [".mu-tr.is-playing"];
    if (id) sel.push(`.mu-tr[data-id="${CSS.escape(id)}"]`);
    if (s?.track?.entryId)
      sel.push(`.mu-tr[data-entry="${CSS.escape(s.track.entryId)}"]`);
    for (const row of viewHost.querySelectorAll(sel.join(","))) {
      const active = row.dataset.entry
        ? row.dataset.entry === s?.track?.entryId
        : Boolean(id) && row.dataset.id === id;
      if (!active && !row.classList.contains("is-playing")) continue;
      row.classList.toggle("is-playing", active);
      const control = row.querySelector("button.cov") || row;
      const label = control.getAttribute("aria-label");
      if (label && (active || label.startsWith("Pause "))) {
        control.setAttribute(
          "aria-label",
          label.replace(
            /^(Play|Pause) /,
            active && s.playing ? "Pause " : "Play ",
          ),
        );
      }
    }
  }

  // --- header ------------------------------------------------------------------------

  // The header floats over the page: glass once the page scrolls, and once the
  // page's own header has gone it shows that header's cover, title and Play.
  const topEl = main.querySelector(".mu-top");
  const topNow = main.querySelector(".mu-top-now");
  function onViewScroll() {
    main.classList.toggle("is-scrolled", viewHost.scrollTop > 4);
    const head = currentEl?.querySelector(".mu-head, .mu-hero");
    let compact = false;
    if (head) {
      const bottom = head.getBoundingClientRect().bottom;
      compact = bottom < topEl.getBoundingClientRect().bottom + 8;
    }
    if (compact && !topNow.childElementCount) fillTopNow(head);
    // A table's column names turn to glass only while stuck under the header.
    const line = topEl.getBoundingClientRect().bottom + 1;
    for (const th of currentEl?.querySelectorAll(".mu-th") ?? [])
      th.classList.toggle("is-stuck", th.getBoundingClientRect().top <= line);
    if (main.classList.contains("is-compact") !== compact) {
      topNow.inert = !compact;
      topNow.setAttribute("aria-hidden", String(!compact));
      main.classList.toggle("is-compact", compact);
    }
  }

  function fillTopNow(head) {
    const img = head.querySelector("img")?.getAttribute("src");
    const title = head.querySelector("h1")?.textContent || "";
    const play = currentEl.querySelector(
      '[data-act="play-all"]:not(:disabled)',
    );
    topNow.innerHTML = `${
      img
        ? `<img src="${h(img)}" alt=""${head.classList.contains("mu-hero") ? ' class="round"' : ""}>`
        : ""
    }${
      play
        ? `<button type="button" class="mu-round play" data-act="play-all" data-list="${h(
            play.dataset.list,
          )}" aria-label="Play">${icon("play")}</button>`
        : ""
    }<b>${h(title)}</b>`;
    views.enablePlaylistEditing(topNow, currentEl._playlist);
  }

  // --- colour from the cover ------------------------------------------------------

  // TIDAL colours a page's title with a vivid colour from its artwork. This
  // finds the strongest hue in a small copy of the cover and lifts it to a
  // lightness that reads on the dark page.
  const tints = new Map(); // src → "hsl(...)" or ""
  function tintFrom(img) {
    const src = img.currentSrc || img.src;
    if (tints.has(src)) return tints.get(src);
    let tint = "";
    try {
      const n = 40;
      const c = document.createElement("canvas");
      c.width = c.height = n;
      const g = c.getContext("2d", { willReadFrequently: true });
      g.drawImage(img, 0, 0, n, n);
      const px = g.getImageData(0, 0, n, n).data;
      const bins = Array.from({ length: 24 }, () => ({ w: 0, h: 0, s: 0 }));
      for (let i = 0; i < px.length; i += 4) {
        const r = px[i] / 255;
        const gr = px[i + 1] / 255;
        const b = px[i + 2] / 255;
        const max = Math.max(r, gr, b);
        const min = Math.min(r, gr, b);
        const l = (max + min) / 2;
        const d = max - min;
        if (d < 0.08 || l < 0.12 || l > 0.92) continue;
        const sat = d / (1 - Math.abs(2 * l - 1));
        if (sat < 0.3) continue;
        let hue =
          max === r
            ? ((gr - b) / d) % 6
            : max === gr
              ? (b - r) / d + 2
              : (r - gr) / d + 4;
        hue = (hue * 60 + 360) % 360;
        const w = sat * (1 - Math.abs(l - 0.5));
        const bin = bins[Math.floor(hue / 15)];
        bin.w += w;
        bin.h += hue * w;
        bin.s += sat * w;
      }
      const best = bins.reduce((a, b) => (b.w > a.w ? b : a));
      // At least 3% of the cover must carry the colour, or the cover is
      // essentially grey and the title stays white.
      if (best.w > n * n * 0.03 * 0.4) {
        const hue = Math.round(best.h / best.w);
        const sat = Math.round(
          Math.min(100, Math.max(60, (best.s / best.w) * 100)),
        );
        tint = `hsl(${hue} ${sat}% 72%)`;
      }
    } catch {}
    tints.set(src, tint);
    return tint;
  }

  function applyTint(img) {
    const page = img.closest(".mu-page");
    if (page !== currentEl || !img.closest(".mu-head .art, .mu-hero")) return;
    const tint = tintFrom(img);
    if (tint) main.style.setProperty("--mu-tint", tint);
  }

  // A card row knows whether it can scroll further each way: its edges fade
  // and its arrows dim to match.
  function rowEdges(row) {
    const start = row.scrollLeft <= 1;
    const end = row.scrollLeft + row.clientWidth >= row.scrollWidth - 1;
    row.classList.toggle("at-start", start);
    row.classList.toggle("at-end", end);
    const arrows = row
      .closest(".mu-sec")
      ?.querySelectorAll(".mu-arrows button");
    if (arrows?.length === 2) {
      arrows[0].disabled = start;
      arrows[1].disabled = end;
    }
  }

  function allRowEdges() {
    for (const row of viewHost.querySelectorAll(".mu-cards.row")) rowEdges(row);
  }

  // Keep the queue outside the routed view, so browsing doesn't reset it.
  let queueLimit = 50;
  let queueTrack = null;

  function renderQueue() {
    if (queuePanel.hidden) return;
    const state = music.state;
    if (!state.track) return setQueue(false);
    const changed = queueTrack !== state.track;
    if (changed) queueLimit = 50;
    queueTrack = state.track;
    const focused = queueBody.contains(document.activeElement);
    queueBody.innerHTML = views.playQueue(state, queueLimit);
    if (state.ad) {
      adCover(queueBody.querySelector(".music-ad-row .art"))(state.ad);
      queueBody.querySelector(".music-ad-row small").textContent = countdown(
        state.ad,
      );
    }
    if (changed) queueBody.scrollTop = 0;
    if (focused) queueClose.focus({ preventScroll: true });
  }

  function setQueue(open) {
    const button = barEl.querySelector(".queue");
    button.setAttribute("aria-expanded", String(open));
    button.classList.toggle("is-on", open);
    const returnFocus = queuePanel.contains(document.activeElement);
    queuePanel.hidden = !open;
    if (open) {
      renderQueue();
      queueClose.focus({ preventScroll: true });
    } else {
      if (returnFocus) button.focus({ preventScroll: true });
      queueBody.replaceChildren();
      queueTrack = null;
    }
    allRowEdges();
    onViewScroll();
  }

  function onState(s) {
    const paused = !s.playing;
    const changed = main.classList.contains("is-paused") !== paused;
    main.classList.toggle("is-paused", paused);
    const id = s.track?.id ?? null;
    if ((s.track?.entryId || id) !== lastPlayingId || changed) markPlaying();
    const ctxKey = s.context ? `${s.context.type}:${s.context.id ?? ""}` : "";
    if (ctxKey !== lastCtxKey) {
      lastCtxKey = ctxKey;
      renderSide();
    }
    if (!queuePanel.hidden) {
      const timer = queueBody.querySelector(".music-ad-row small");
      if (queueTrack !== s.track || Boolean(timer) !== Boolean(s.ad))
        renderQueue();
      else if (timer) timer.textContent = countdown(s.ad);
    }
    barEl.hidden = !s.track;
  }

  // --- likes -------------------------------------------------------------------------

  function likedCount() {
    return lib?.liked.count ?? 0;
  }

  function onLike({ id, liked }) {
    for (const btn of main.querySelectorAll(
      `.mu-tr[data-id="${CSS.escape(id)}"] .like`,
    )) {
      btn.classList.toggle("is-on", liked);
      btn.setAttribute("aria-pressed", String(liked));
      btn.setAttribute("aria-label", liked ? "Unlike" : "Like");
    }
    // Every change (from a row, a menu, the bar or the floating player) and
    // every rollback comes through here once.
    if (lib) {
      lib.liked.count = Math.max(0, lib.liked.count + (liked ? 1 : -1));
      renderSide();
    }
  }

  async function toggleLike(track, btn) {
    const want = !isLiked(track.id);
    try {
      await setLiked(track, want);
    } catch (e) {
      toast(
        e?.status === 409
          ? "You've reached the limit of liked songs"
          : "Couldn't update your liked songs",
      );
    }
    btn?.focus?.();
  }

  // --- events ------------------------------------------------------------------------

  function rowTrack(row) {
    const entry = lists.get(row.dataset.list);
    return entry
      ? {
          entry,
          i: Number(row.dataset.i),
          track: entry.tracks[Number(row.dataset.i)],
        }
      : null;
  }

  function activateRow(row) {
    const r = rowTrack(row);
    if (!r?.track) return;
    if (
      music &&
      !r.entry.ctx.missing?.[r.i] &&
      row.classList.contains("is-playing")
    )
      music.toggle();
    else playFrom(row.dataset.list, r.i);
  }

  function onClick(e) {
    if (e.defaultPrevented || e.button !== 0) return;
    if (e.target.closest(".mu-share-dialog")) return;
    const actEl = e.target.closest("[data-act]");
    if (actEl && main.contains(actEl)) {
      e.preventDefault();
      return act(actEl.dataset.act, actEl, e);
    }
    const a = e.target.closest("a[href]");
    if (a && main.contains(a)) {
      if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || a.target) return;
      const url = new URL(a.href, location.href);
      if (url.origin === location.origin && isMusicPath(url.pathname)) {
        e.preventDefault();
        navigate(url.href);
        if (url.pathname === "/music/search") searchInput.focus();
      }
      return;
    }
    const row = e.target.closest(".mu-tr");
    if (row && viewHost.contains(row)) {
      activateRow(row);
    }
  }

  function onShortcut(e) {
    if (
      e.defaultPrevented ||
      e.altKey ||
      e.ctrlKey ||
      e.metaKey ||
      lyricsOpen() ||
      e.target.isContentEditable ||
      e.target.closest?.("input, textarea, select, dialog, [role=menu]")
    )
      return;
    if (e.key === "Escape" && !queuePanel.hidden) {
      e.preventDefault();
      setQueue(false);
    } else if (
      e.key === "/" &&
      (main.contains(e.target) || e.target === document.body)
    ) {
      e.preventDefault();
      if (narrow.matches && !queuePanel.hidden) setQueue(false);
      searchInput.focus();
      searchInput.select();
    } else if (
      e.key === " " &&
      !e.repeat &&
      music?.state.track &&
      (e.target === document.body || e.target === viewHost)
    ) {
      e.preventDefault();
      music.toggle();
    }
  }

  function onKey(e) {
    if (e.repeat || (e.key !== "Enter" && e.key !== " ")) return;
    const row = e.target.closest?.(".mu-tr");
    if (!row || e.target !== row) return;
    e.preventDefault();
    activateRow(row);
  }

  const actions = {
    "close-queue"() {
      setQueue(false);
    },
    "now-playing"() {
      openLyrics(music);
    },
    "more-queue"() {
      const first = queueLimit + 1;
      queueLimit += 50;
      renderQueue();
      queueBody.querySelectorAll(".mu-queued")[first]?.focus();
    },
    jump(el) {
      music.jump(Number(el.dataset.index));
    },
    like(el) {
      const row = el.closest(".mu-tr");
      const r = row && rowTrack(row);
      if (r?.track) toggleLike(r.track, el);
    },
    "play-all"(el) {
      playFrom(
        el.dataset.list,
        lists.get(el.dataset.list)?.ctx.type === "shared" ? -1 : 0,
        { all: true },
      );
    },
    "shuffle-all"(el) {
      playFrom(el.dataset.list, -1, { shuffle: true });
    },
    async "play-card"(el) {
      if (!music || el.disabled) return;
      if (el.dataset.kind === "shared")
        return shareAction(el.dataset.id, "play", { notify: toast });
      el.disabled = true;
      el.classList.add("is-loading");
      try {
        const { tracks, ctx } = await cardTracks(
          el.dataset.kind,
          el.dataset.id,
        );
        if (!tracks.length) return toast("Nothing here can play");
        const first = tracks.findIndex((t) => !tooLong(t));
        music.play(tracks, Math.max(0, first), ctx);
      } catch {
        toast("Couldn't play this");
      } finally {
        el.disabled = false;
        el.classList.remove("is-loading");
      }
    },
    back() {
      history.back();
    },
    forward() {
      history.forward();
    },
    "scroll-row"(el) {
      const row = el.closest(".mu-sec")?.querySelector(".mu-cards.row");
      if (!row) return;
      row.scrollBy({
        left: Number(el.dataset.dir) * row.clientWidth * 0.9,
        behavior: matchMedia("(prefers-reduced-motion: reduce)").matches
          ? "instant"
          : "smooth",
      });
    },
    "more-cards"(el) {
      const items = currentEl?._cards?.[el.dataset.key];
      if (items) views.moreCards(el, items);
    },
    "sort-playlists"() {
      sortMode = sortMode === "recent" ? "name" : "recent";
      try {
        localStorage.setItem("gms-music-sort", sortMode);
      } catch {}
      renderSide();
      toast(
        sortMode === "name"
          ? "Playlists sorted by name"
          : "Playlists sorted by recent",
      );
    },
  };

  // The songs a card's play button starts, with the context the page itself
  // would give them.
  async function cardTracks(kind, id) {
    if (kind === "album") {
      const d = await cached(`albums/${id}`);
      return {
        tracks: d.tracks || [],
        ctx: { type: "album", id, title: d.album?.title },
      };
    }
    if (kind === "artist") {
      const d = await cached(`artists/${id}`);
      return {
        tracks: d.popular || [],
        ctx: { type: "artist", id, title: d.artist?.name },
      };
    }
    if (kind === "yt") {
      const d = await cached(`playlists/${id}`);
      return {
        tracks: d.tracks || [],
        ctx: { type: "playlist", id, title: d.playlist?.title, source: "yt" },
      };
    }
    if (kind === "mix") {
      const [d, seed] = await Promise.all([
        cached(`recommendations/${id}`),
        cached(`tracks/${id}`).catch(() => null),
      ]);
      return {
        tracks: d.tracks || [],
        ctx: {
          type: "mix",
          id,
          title: seed?.artist ? `${seed.artist} Mix` : "Mix",
        },
      };
    }
    if (kind === "playlist") {
      const d = await fetchList(`library/playlists/${id}`);
      return {
        tracks: (d.tracks || []).filter((r) => !r.missing).map((r) => r.track),
        ctx: {
          type: "playlist",
          id,
          title: d.playlist?.name,
          own: d.playlist.owned,
        },
      };
    }
    return { tracks: [], ctx: null };
  }

  function act(name, el, e) {
    const fn = actions[name];
    if (fn) fn(el, e);
  }

  let searchTimer = 0;
  // Each search costs the server several YouTube requests, so typing searches
  // only once it stops, and Enter searches at once.
  function onSearchInput(e, wait = 600) {
    clearTimer(searchTimer);
    searchTimer = setTimer(() => {
      const q = searchInput.value;
      const token = parseShare(q);
      if (token) {
        searchInput.value = "";
        return navigate(sharePath(token));
      }
      const href = q.trim()
        ? `/music/search?q=${encodeURIComponent(q)}`
        : "/music/search";
      const onSearch = location.pathname.startsWith("/music/search");
      if (onSearch) {
        const before = new URLSearchParams(location.search).get("q") || "";
        if (before === q) return;
        history.replaceState(
          { ...(history.state || {}), gmsSwap: true },
          "",
          href,
        );
        route();
      } else navigate(href);
    }, wait);
  }

  function onSearchKey(e) {
    if (e.key === "Enter") {
      onSearchInput(e, 0);
    }
  }

  // --- start and stop --------------------------------------------------------------

  // The page fills the window exactly: its height is the window's less the
  // space above it (the navbar and its margins), so nothing scrolls.
  function measureNav() {
    const top = main.getBoundingClientRect().top + window.scrollY;
    main.style.setProperty("--mu-nav", `${Math.ceil(top)}px`);
  }

  async function run() {
    measureNav();
    listen(window, "resize", measureNav);
    offs.push(() => unlisten(window, "resize", measureNav));
    renderSide();
    if (!signedIn()) {
      side.innerHTML = "";
      barEl.hidden = true;
      main.classList.add("mu-guest");
      side.hidden = true;
      main.querySelector(".mu-top").hidden = true;
    }
    // A cover that fails is tried once more a little later (a page of new
    // covers can meet the server's lookup limit), then leaves its empty tile
    // rather than a broken image.
    main.addEventListener(
      "error",
      (e) => {
        const img = e.target;
        if (!(img instanceof HTMLImageElement)) return;
        img.hidden = true;
        if (img.dataset.retried) return;
        img.dataset.retried = "1";
        const src = img.getAttribute("src");
        img.removeAttribute("src");
        img.addEventListener("load", () => (img.hidden = false), {
          once: true,
        });
        setTimer(
          () => {
            if (img.isConnected && !img.hasAttribute("src")) img.src = src;
          },
          20000 + Math.random() * 20000,
        );
      },
      true,
    );
    // Covers fade in as they arrive rather than popping in.
    main.addEventListener(
      "load",
      (e) => {
        if (e.target instanceof HTMLImageElement) {
          e.target.classList.add("is-in");
          applyTint(e.target);
        }
      },
      true,
    );
    main.addEventListener(
      "scroll",
      (e) => {
        if (e.target.classList?.contains("row")) rowEdges(e.target);
      },
      true,
    );
    viewHost.addEventListener("scroll", onViewScroll, { passive: true });
    listen(window, "resize", allRowEdges);
    offs.push(() => unlisten(window, "resize", allRowEdges));
    main.addEventListener("click", onClick);
    main.addEventListener("keydown", onKey);
    // A playlist or Liked songs starts loading while the pointer rests on its
    // link, so the click usually finds it kept.
    let hoverTimer = 0;
    const listPath = (target) => {
      const a = target?.closest?.("a[href]");
      const href = a?.getAttribute("href") || "";
      if (href === "/music/liked") return "library/liked?limit=100";
      const m = /^\/music\/playlist\/([\w-]+)$/.exec(href);
      return m ? `library/playlists/${m[1]}` : null;
    };
    main.addEventListener("pointerover", (e) => {
      const path = listPath(e.target);
      clearTimer(hoverTimer);
      if (path && signedIn())
        hoverTimer = setTimer(() => prefetchList(path), 80);
    });
    main.addEventListener("focusin", (e) => {
      const path = listPath(e.target);
      if (path && signedIn()) prefetchList(path);
    });
    searchInput.addEventListener("input", onSearchInput);
    searchInput.addEventListener("keydown", onSearchKey);
    listen(document, "keydown", onShortcut);
    offs.push(() => unlisten(document, "keydown", onShortcut));
    listen(window, "popstate", onPop);
    offs.push(() => unlisten(window, "popstate", onPop));
    window.GMSPage?.onLeave?.(stop);
    if (!signedIn()) return route();
    offs.push(onLiked(onLike));
    const timer = window.setInterval(refreshSaved, 15000);
    for (const event of ["online", "focus", "gms:music-saved"]) {
      listen(window, event, refreshSaved);
      offs.push(() => unlisten(window, event, refreshSaved));
    }
    offs.push(() => window.clearInterval(timer));
    editing = installEditing(api_);

    try {
      music = await (window.GMSSwap?.music?.() ??
        import(
          window.GMSSwap?.assetUrl?.("/assets/js/music-player.js?v=5") ||
            "/assets/js/music-player.js?v=5"
        ).then((m) => m.default));
    } catch (e) {
      console.error("[music] player:", e);
    }
    if (stopped) return;
    if (music) {
      bar = mountBar(barEl, music, {
        onLyrics: () => openLyrics(music),
        onQueue: () => setQueue(queuePanel.hidden),
        linkMetadata: true,
        seekPreview: true,
      });
      const queueButton = barEl.querySelector(".queue");
      queueButton.setAttribute("aria-controls", queuePanel.id);
      queueButton.setAttribute("aria-expanded", "false");
      offs.push(music.on("queue", renderQueue));
      onState(music.state);
      offs.push(music.on("state", onState));
      offs.push(
        music.on("error", (err) => {
          if (err.error === "sign_in") toast("Sign in to play music");
          else if (err.status === 422) toast(UNSUPPORTED);
          else if (err.status === 429)
            toast("Too many songs at once. Try again in a minute.");
          else if (err.status === 403 || err.status === 404)
            toast(`“${err.track?.title || "This song"}” can't play right now`);
          else toast("Couldn't play that song");
        }),
      );
    }
    likedIds().then(() => markPlaying());
    library()
      .then(() => importOldPlayer())
      .catch(() => {});
    await route();
  }

  // --- the old player's playlists ----------------------------------------------------

  // Once per browser (the key was bumped to -2 when the import learnt the old
  // entries keep the song under track): the old player (misc/musicplayer) kept playlists and
  // recent albums and artists in localStorage on this origin. They are posted
  // one playlist at a time (the server matches each song) and the old keys
  // are left as they are. The import is idempotent by the playlist's id, so
  // an import cut short simply runs again on the next visit.
  async function importOldPlayer() {
    let done;
    let playlists = [];
    let recent = { albums: [], artists: [] };
    try {
      done = localStorage.getItem("gms-music-imported-2");
      playlists = JSON.parse(
        localStorage.getItem("monochrome-playlists") || "[]",
      );
      recent =
        JSON.parse(
          localStorage.getItem("monochrome-recent-activity") || "null",
        ) || recent;
    } catch {}
    if (done) return;
    playlists = Array.isArray(playlists)
      ? playlists.filter(
          (p) => p && p.id && Array.isArray(p.tracks) && p.tracks.length,
        )
      : [];
    const albums = Array.isArray(recent.albums) ? recent.albums : [];
    const artists = Array.isArray(recent.artists) ? recent.artists : [];
    const finish = () => {
      try {
        localStorage.setItem("gms-music-imported-2", new Date().toISOString());
      } catch {}
    };
    if (!playlists.length && !albums.length && !artists.length) return finish();
    let ok = true;
    for (let i = 0; i < playlists.length && !stopped; i++) {
      const p = playlists[i];
      importText = `Bringing over your playlists… ${i + 1} of ${playlists.length}`;
      renderSide();
      try {
        await api("library/import/playlist", {
          method: "POST",
          body: {
            sourceId: String(p.id),
            name: String(p.name || "Playlist").slice(0, 100) || "Playlist",
            tracks: p.tracks.slice(0, 5000),
          },
        });
      } catch (e) {
        ok = false;
        if ([401, 429, 503].includes(e?.status)) break;
      }
    }
    if (!stopped && ok && (albums.length || artists.length)) {
      importText = "Bringing over your albums and artists…";
      renderSide();
      try {
        await api("library/import/recent", {
          method: "POST",
          body: { albums: albums.slice(0, 50), artists: artists.slice(0, 50) },
        });
        coll = null;
      } catch {
        ok = false;
      }
    }
    importText = "";
    if (stopped) return;
    await library(true).catch(() => {});
    if (ok) {
      finish();
      if (playlists.length)
        toast(
          `Brought over ${playlists.length} ${playlists.length === 1 ? "playlist" : "playlists"} from the old player`,
        );
    } else {
      renderSide();
      toast(
        "Some playlists couldn't be brought over. We'll try again next time.",
      );
    }
  }

  function stop() {
    if (stopped) return;
    stopped = true;
    currentEl?._watch?.stop();
    offs.forEach((off) => {
      try {
        off();
      } catch {}
    });
    bar?.destroy();
    editing?.closeMenu({ focus: false });
    clearTimer(searchTimer);
    clearTimer(toastTimer);
    if (app === api_) app = null;
  }

  const api_ = {
    run,
    stop,
    cached,
    library,
    collection,
    list,
    relist,
    toast,
    likedCount,
    navigate,
    reload: ({ keepScroll = false } = {}) =>
      route(keepScroll ? { restoreScroll: viewHost.scrollTop } : {}),
    markPlaying,
    current: (el) => el === currentEl && el.isConnected,
    get music() {
      return music;
    },
    get lib() {
      return lib;
    },
    renderSide,
    refreshView() {
      topNow.innerHTML = "";
      main.style.removeProperty("--mu-tint");
      markPlaying();
      onViewScroll();
    },
    actions,
    toggleLike,
    view: () => currentEl,
    lists: () => lists,
    rowTrack,
    playFrom,
    main,
  };
  return api_;
}

window.GMSMusicApp = { start };
start();
