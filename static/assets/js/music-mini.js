import { adCover, countdown, adControls } from "/assets/js/music-ad-view.js";
// The floating player on every page but Music: cover, song, back/play/skip
// and an accent progress line. The cover opens the lyrics view, the song goes
// to Music. It can fold down to the cover (remembered), and hides while
// something is fullscreen.

import { openLyrics } from "/assets/js/music-lyrics.js?v=3";
import { ensureStyles, icon } from "/assets/js/music-icons.js?v=1";
import {
  isLiked,
  likedIds,
  onLiked,
  prefetchLyrics,
  setLiked,
} from "/assets/js/music-api.js?v=1";

const FOLD_KEY = "gms-mini-collapsed";

let mounted = null;

export function mountMini(music) {
  if (mounted) return mounted;
  ensureStyles();
  const native = window.GMSSwap?.native;
  const listen = (t, type, fn) =>
    native
      ? native.addEventListener(t, type, fn)
      : t.addEventListener(type, fn);

  const el = document.createElement("div");
  el.id = "gms-mini";
  el.hidden = true;
  el.setAttribute("data-gms-keep", "");
  el.setAttribute("role", "region");
  el.setAttribute("aria-label", "Music player");
  el.innerHTML = `
    <button type="button" class="mini-cover" aria-label="Open now playing"><img alt=""><span class="cover-open" aria-hidden="true">${icon("expand")}</span></button>
    <button type="button" class="mini-text" aria-label="Open Music"><b></b><small></small></button>
    <div class="mini-ctl">
      <button type="button" class="like" aria-label="Like" aria-pressed="false">${icon("heart")}</button>
      <button type="button" class="skip prev" aria-label="Previous">${icon("prev")}</button>
      <button type="button" class="play is-paused" aria-label="Play">${icon("play")}</button>
      <button type="button" class="skip next" aria-label="Next">${icon("next")}</button>
    </div>
    <button type="button" class="mini-fold" aria-label="Fold player">${icon("left")}</button>
    <div class="mini-line"><i></i></div>`;
  if (document.body) document.body.appendChild(el);
  else
    listen(document, "DOMContentLoaded", () => document.body.appendChild(el));

  const $ = (s) => el.querySelector(s);
  const img = $(".mini-cover img");
  img.addEventListener("error", () => (img.hidden = true));
  const title = $(".mini-text b");
  const artist = $(".mini-text small");
  const playBtn = $(".play");
  const like = $(".like");
  const showLike = () => {
    const on = Boolean(trackId && isLiked(trackId));
    like.classList.toggle("is-on", on);
    like.setAttribute("aria-pressed", String(on));
    like.setAttribute("aria-label", on ? "Unlike" : "Like");
  };
  const fold = $(".mini-fold");
  const line = $(".mini-line i");
  const updateControls = adControls(el);
  const updateCover = adCover($(".mini-cover"));
  let trackId = null;
  let playing = null;

  function folded() {
    try {
      return localStorage.getItem(FOLD_KEY) === "1";
    } catch {
      return false;
    }
  }

  function showFold() {
    const f = folded();
    el.classList.toggle("is-folded", f);
    fold.innerHTML = icon(f ? "right" : "left");
    fold.setAttribute("aria-label", f ? "Unfold player" : "Fold player");
  }

  function onMusicPage() {
    const p = location.pathname;
    return p === "/music" || p.startsWith("/music/");
  }

  function visible() {
    return Boolean(
      music.signedIn &&
      music.state.track &&
      !onMusicPage() &&
      !document.fullscreenElement &&
      !document.webkitFullscreenElement,
    );
  }

  function render(s = music.state) {
    el.hidden = !visible();
    updateControls(s.ad);
    updateCover(s.ad);
    const t = s.track;
    if (s.ad) {
      trackId = null;
      title.textContent = "Advertisement";
      $(".mini-text").title = "Advertisement";
      artist.textContent = countdown(s.ad);
    } else if (t && t.id !== trackId) {
      trackId = t.id;
      showLike();
      if (t.cover) img.src = t.cover;
      img.hidden = !t.cover;
      title.textContent = t.title || "";
      artist.textContent = t.artist || "";
      $(".mini-text").title = `${t.title} · ${t.artist}`;
    }
    if (s.playing !== playing) {
      playing = s.playing;
      playBtn.classList.toggle("is-paused", !playing);
      playBtn.innerHTML = icon(playing ? "pause" : "play");
      playBtn.setAttribute("aria-label", playing ? "Pause" : "Play");
    }
    playBtn.classList.toggle("is-buffering", s.buffering && !s.playing);
    progress(s.position, s.duration);
  }

  function progress(position, duration) {
    const r = duration > 0 ? Math.min(1, position / duration) : 0;
    line.style.transform = `scaleX(${r})`;
  }

  const miniCover = $(".mini-cover");
  const warmLyrics = () => prefetchLyrics(music.state.track?.id);
  miniCover.addEventListener("pointerenter", warmLyrics);
  miniCover.addEventListener("focus", warmLyrics);
  miniCover.addEventListener("click", () => openLyrics(music));
  $(".mini-text").addEventListener("click", () => {
    if (window.GMSSwap?.go) window.GMSSwap.go("/music");
    else location.href = "/music";
  });
  playBtn.addEventListener("click", () => music.toggle());
  $(".prev").addEventListener("click", () => music.prev());
  $(".next").addEventListener("click", () => music.next());
  like.addEventListener("click", () => {
    const t = music.state.track;
    if (t) setLiked(t, !isLiked(t.id)).catch(() => {});
  });
  onLiked(({ id }) => id === trackId && showLike());
  likedIds().then(showLike);
  fold.addEventListener("click", () => {
    try {
      localStorage.setItem(FOLD_KEY, folded() ? "0" : "1");
    } catch {}
    showFold();
  });

  music.on("state", render);
  music.on("time", ({ position, duration }) => progress(position, duration));
  const refresh = () => render();
  listen(document, "fullscreenchange", refresh);
  listen(document, "webkitfullscreenchange", refresh);
  listen(window, "gms:swap", refresh);
  listen(window, "popstate", refresh);
  listen(window, "storage", (e) => e.key === FOLD_KEY && showFold());

  // A partner's outstream video can sit in the same corner: the card moves
  // above it rather than covering it, and comes back down when it closes.
  let lift = -1;
  const dodge = () => {
    if (el.hidden) return;
    let bottom = 20;
    for (const ad of document.querySelectorAll(".pp-banner-iframe.show")) {
      const r = ad.getBoundingClientRect();
      if (r.width && r.left < 400 && r.bottom > innerHeight - 120)
        bottom = Math.max(bottom, innerHeight - r.top + 12);
    }
    if (bottom !== lift) {
      lift = bottom;
      el.style.bottom = `${bottom}px`;
    }
  };
  (native?.setInterval ?? setInterval)(dodge, 1000);

  showFold();
  render();
  dodge();
  mounted = { el, refresh };
  return mounted;
}
