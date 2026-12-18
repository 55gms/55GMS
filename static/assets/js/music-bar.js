// The full player bar: the song with its like button, the controls with the
// progress slider, then lyrics, queue and volume. The lyrics view shows it
// along its bottom; the Music page shows it in its own panel.

import {
  isLiked,
  likedIds,
  onLiked,
  prefetchLyrics,
  setLiked,
} from "/assets/js/music-api.js?v=1";
import { icon, time } from "/assets/js/music-icons.js?v=1";

// opts: {onLyrics(), onQueue(), onCover(), lyricsOpen: () => boolean, showCover}
// The cover opens the lyrics view (onCover, else onLyrics), as TIDAL's does.
export function mountBar(el, music, opts = {}) {
  el.classList.add("gms-bar", "gms-music");
  el.innerHTML = `
    <div class="bar-now">
      <button type="button" class="bar-cover" aria-label="Open now playing" hidden><img alt=""><span class="cover-open" aria-hidden="true">${icon("expand")}</span></button>
      <div class="bar-text"><b></b><small></small></div>
      <button type="button" class="like" aria-label="Like" aria-pressed="false">${icon("heart")}</button>
    </div>
    <div class="bar-ctl">
      <div class="bar-buttons">
        <button type="button" class="shuffle" aria-label="Shuffle" aria-pressed="false">${icon("shuffle")}</button>
        <button type="button" class="skip prev" aria-label="Previous">${icon("prev")}</button>
        <button type="button" class="play is-paused" aria-label="Play">${icon("play")}</button>
        <button type="button" class="skip next" aria-label="Next">${icon("next")}</button>
        <button type="button" class="repeat" aria-label="Repeat: off">${icon("repeat")}</button>
      </div>
      <div class="bar-prog"><span class="pos">0:00</span><input class="gms-range seek" type="range" min="0" max="1" step="0.1" value="0" aria-label="Seek"><span class="dur">0:00</span></div>
    </div>
    <div class="bar-right">
      <button type="button" class="lyrics" aria-label="Lyrics">${icon("mic")}</button>
      <button type="button" class="queue" aria-label="Up next">${icon("queue")}</button>
      <button type="button" class="vol" aria-label="Mute">${icon("volume")}</button>
      <input class="gms-range volume" type="range" min="0" max="1" step="0.01" aria-label="Volume">
    </div>`;

  const $ = (s) => el.querySelector(s);
  const nowEl = $(".bar-now");
  const cover = $(".bar-cover");
  const img = $(".bar-cover img");
  img.addEventListener("error", () => (cover.hidden = true));
  const title = $(".bar-text b");
  const artist = $(".bar-text small");
  const like = $(".like");
  const playBtn = $(".play");
  const shuffleBtn = $(".shuffle");
  const repeatBtn = $(".repeat");
  const seek = $(".seek");
  const pos = $(".pos");
  const dur = $(".dur");
  const lyricsBtn = $(".lyrics");
  const vol = $(".volume");
  const volBtn = $(".vol");
  let seeking = false;
  let lastVolume = 1;
  let trackId = null;

  const fill = (range) => {
    const max = Number(range.max) || 1;
    range.style.setProperty("--fill", `${(Number(range.value) / max) * 100}%`);
  };

  function showLike() {
    const on = trackId && isLiked(trackId);
    like.classList.toggle("is-on", Boolean(on));
    like.setAttribute("aria-pressed", String(Boolean(on)));
    like.setAttribute("aria-label", on ? "Unlike" : "Like");
  }

  function render(s) {
    const t = s.track;
    if (t?.id !== trackId) {
      // Replays the settle-in animation for the new song.
      if (trackId && t) {
        nowEl.classList.remove("is-new");
        void nowEl.offsetWidth;
        nowEl.classList.add("is-new");
      }
      trackId = t?.id ?? null;
      title.textContent = t?.title ?? "";
      artist.textContent = t?.artist ?? "";
      if (opts.showCover !== false && t?.cover) {
        img.src = t.cover;
        cover.hidden = false;
      } else cover.hidden = true;
      showLike();
    }
    playBtn.classList.toggle("is-paused", !s.playing);
    playBtn.innerHTML = icon(s.playing ? "pause" : "play");
    playBtn.setAttribute("aria-label", s.playing ? "Pause" : "Play");
    shuffleBtn.classList.toggle("is-on", s.shuffle);
    shuffleBtn.setAttribute("aria-pressed", String(s.shuffle));
    repeatBtn.classList.toggle("is-on", s.repeat !== "off");
    repeatBtn.innerHTML = icon(s.repeat === "one" ? "repeat1" : "repeat");
    repeatBtn.setAttribute("aria-label", `Repeat: ${s.repeat}`);
    lyricsBtn.classList.toggle("is-on", Boolean(opts.lyricsOpen?.()));
    if (document.activeElement !== vol) vol.value = String(s.volume);
    fill(vol);
    volBtn.innerHTML = icon(s.volume === 0 ? "mute" : "volume");
    showTime(s.position, s.duration);
  }

  function showTime(position, duration) {
    if (seeking) return;
    seek.max = String(duration || 1);
    seek.value = String(Math.min(position, duration || 1));
    fill(seek);
    pos.textContent = time(position);
    dur.textContent = time(duration);
  }

  playBtn.addEventListener("click", () => music.toggle());
  $(".prev").addEventListener("click", () => music.prev());
  $(".next").addEventListener("click", () => music.next());
  shuffleBtn.addEventListener("click", () =>
    music.setShuffle(!music.state.shuffle),
  );
  repeatBtn.addEventListener("click", () => {
    const order = ["off", "all", "one"];
    music.setRepeat(order[(order.indexOf(music.state.repeat) + 1) % 3]);
  });
  seek.addEventListener("input", () => {
    seeking = true;
    fill(seek);
    pos.textContent = time(seek.value);
  });
  seek.addEventListener("change", () => {
    seeking = false;
    music.seek(Number(seek.value));
  });
  vol.addEventListener("input", () => {
    music.setVolume(Number(vol.value));
    fill(vol);
  });
  volBtn.addEventListener("click", () => {
    const v = music.state.volume;
    if (v > 0) lastVolume = v;
    music.setVolume(v > 0 ? 0 : lastVolume || 1);
  });
  const warmLyrics = () => prefetchLyrics(music.state.track?.id);
  lyricsBtn.addEventListener("pointerenter", warmLyrics);
  lyricsBtn.addEventListener("focus", warmLyrics);
  cover.addEventListener("pointerenter", warmLyrics);
  cover.addEventListener("focus", warmLyrics);
  lyricsBtn.addEventListener("click", () => opts.onLyrics?.());
  cover.addEventListener("click", () => (opts.onCover ?? opts.onLyrics)?.());
  $(".queue").addEventListener("click", () => opts.onQueue?.());
  like.addEventListener("click", () => {
    const t = music.state.track;
    if (!t) return;
    setLiked(t, !isLiked(t.id)).catch(() => {});
  });

  const offs = [
    music.on("state", render),
    music.on("time", ({ position, duration }) => showTime(position, duration)),
    onLiked(({ id }) => id === trackId && showLike()),
  ];
  likedIds().then(showLike);
  render(music.state);

  return {
    refresh: () => render(music.state),
    destroy() {
      offs.forEach((off) => off());
      el.innerHTML = "";
    },
  };
}
