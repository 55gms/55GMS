import { adCover, countdown, adControls } from "/assets/js/music-ad-view.js";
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

// opts: {onLyrics(), onQueue(), onCover(), lyricsOpen: () => boolean, showCover, showAlbum, linkMetadata, seekPreview}
// The cover opens the lyrics view (onCover, else onLyrics), as TIDAL's does.
export function mountBar(el, music, opts = {}) {
  el.classList.add("gms-bar", "gms-music");
  el.innerHTML = `
    <div class="bar-now">
      <button type="button" class="bar-cover" aria-label="Open now playing" hidden><img alt=""><span class="cover-open" aria-hidden="true">${icon("expand")}</span></button>
      <div class="bar-text"><b></b><small></small>${opts.showAlbum ? `<div class="bar-album" hidden>${icon("album")}<span></span></div>` : ""}</div>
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
  img.addEventListener("load", () => {
    if (opts.showCover !== false && music.state.track?.cover)
      cover.hidden = false;
  });
  const title = $(".bar-text b");
  const artist = $(".bar-text small");
  const album = $(".bar-album");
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
  const updateControls = adControls(el);
  const updateCover = adCover(cover);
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

  function metadata(text, kind, id) {
    if (!text || !opts.linkMetadata || !id) return text || "";
    const link = document.createElement("a");
    link.href = `/music/${kind}/${encodeURIComponent(id)}`;
    link.textContent = text;
    return link;
  }

  function showAlbum(name) {
    if (!album) return;
    album.hidden = !name;
    album.lastElementChild.textContent = name || "";
  }

  function render(s) {
    updateControls(s.ad);
    if (opts.showCover !== false) updateCover(s.ad);
    const t = s.track;
    if (s.ad) {
      trackId = null;
      title.textContent = "Advertisement";
      title.title = "Advertisement";
      showAlbum("");
      artist.title = "";
      seeking = false;
      artist.textContent = countdown(s.ad);
    } else if (t?.id !== trackId) {
      // Replays the settle-in animation for the new song.
      if (trackId && t) {
        nowEl.classList.remove("is-new");
        void nowEl.offsetWidth;
        nowEl.classList.add("is-new");
      }
      trackId = t?.id ?? null;
      title.replaceChildren(metadata(t?.title, "album", t?.albumId));
      title.title = t?.title || "";
      showAlbum(t?.album);
      artist.title = t?.artist || "";
      if (opts.linkMetadata && Array.isArray(t?.artists) && t.artists.length) {
        artist.replaceChildren();
        for (const a of t.artists) {
          if (artist.childNodes.length) artist.append(", ");
          artist.append(metadata(a.name, "artist", a.id));
        }
      } else artist.replaceChildren(metadata(t?.artist, "artist", t?.artistId));
      seeking = false;
      if (opts.showCover !== false && t?.cover) {
        img.hidden = false;
        delete img.dataset.retried;
        img.src = t.cover;
        cover.hidden = false;
      } else cover.hidden = true;
      showLike();
    }
    playBtn.classList.toggle("is-paused", !s.playing);
    playBtn.classList.toggle("is-buffering", s.buffering);
    playBtn.setAttribute("aria-busy", String(s.buffering));
    playBtn.innerHTML = icon(s.playing ? "pause" : "play");
    playBtn.setAttribute("aria-label", s.playing ? "Pause" : "Play");
    shuffleBtn.classList.toggle("is-on", s.shuffle);
    shuffleBtn.setAttribute("aria-pressed", String(s.shuffle));
    repeatBtn.classList.toggle("is-on", s.repeat !== "off");
    repeatBtn.innerHTML = icon(s.repeat === "one" ? "repeat1" : "repeat");
    repeatBtn.setAttribute("aria-label", `Repeat: ${s.repeat}`);
    lyricsBtn.classList.toggle("is-on", Boolean(opts.lyricsOpen?.()));
    vol.value = String(s.volume);
    volBtn.setAttribute("aria-label", s.volume === 0 ? "Unmute" : "Mute");
    fill(vol);
    volBtn.innerHTML = icon(s.volume === 0 ? "mute" : "volume");
    showTime(s.position, s.duration);
    if (s.ad) {
      pos.textContent = countdown(s.ad);
      dur.textContent = "";
      seek.setAttribute("aria-valuetext", pos.textContent);
    }
  }

  function showTime(position, duration) {
    if (seeking) return;
    seek.max = String(duration || 1);
    seek.value = String(Math.min(position, duration || 1));
    fill(seek);
    pos.textContent = time(position);
    dur.textContent = time(duration);
    seek.setAttribute(
      "aria-valuetext",
      `${pos.textContent} of ${dur.textContent}`,
    );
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
  if (opts.seekPreview) {
    const hint = document.createElement("span");
    hint.className = "seek-hint";
    hint.hidden = true;
    hint.setAttribute("aria-hidden", "true");
    seek.parentElement.appendChild(hint);
    seek.addEventListener("pointermove", (event) => {
      if (
        seek.disabled ||
        event.pointerType === "touch" ||
        !music.state.duration
      )
        return;
      const { left, width } = seek.getBoundingClientRect();
      const x = Math.min(width, Math.max(0, event.clientX - left));
      hint.textContent = time((music.state.duration * x) / width);
      hint.style.left = `${seek.offsetLeft + x}px`;
      hint.hidden = false;
    });
    seek.addEventListener("pointerleave", () => (hint.hidden = true));
  }
  seek.addEventListener("input", () => {
    seeking = true;
    fill(seek);
    pos.textContent = time(seek.value);
    seek.setAttribute(
      "aria-valuetext",
      `${pos.textContent} of ${dur.textContent}`,
    );
  });
  seek.addEventListener("pointercancel", () => {
    seeking = false;
    showTime(music.state.position, music.state.duration);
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
