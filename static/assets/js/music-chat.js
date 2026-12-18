import { escapeHtml as h, icon, time } from "/assets/js/music-icons.js?v=1";
import { attachment, sharePath } from "/assets/js/music-sharing.js";
import { shareAction, watchShare } from "/assets/js/music-shares.js";

export function attachCard(bubble, message) {
  const share = attachment(message);
  if (!share || !bubble.isConnected) return;
  const card = document.createElement("gms-playlist");
  card.token = share.token;
  bubble.querySelector(".message-text").textContent = share.note;
  bubble.append(card);
}

const visible = new IntersectionObserver((entries) => {
  for (const { target, isIntersecting } of entries) {
    if (isIntersecting && target.isConnected) target.observeShare();
    else target.suspend();
  }
});

function cover(src) {
  return src ? `<img src="${h(src)}" loading="lazy" alt="">` : icon("music");
}

class PlaylistCard extends HTMLElement {
  connectedCallback() {
    this.textContent = "Loading playlist…";
    this.onclick = (e) => this.act(e);
    visible.observe(this);
  }

  disconnectedCallback() {
    visible.unobserve(this);
    this.suspend();
  }

  suspend() {
    this.watch?.stop();
    this.watch = null;
    this.off?.();
    this.off = null;
  }

  observeShare() {
    this.suspend();
    this.watch = watchShare(
      this.token,
      (data) => {
        const first = !this.data;
        this.data = data;
        if (!data) {
          visible.unobserve(this);
          this.off?.();
          this.style.removeProperty("--art");
          this.textContent = "Playlist unavailable";
          return;
        }
        const container = this.closest("#messagesContainer");
        const atEnd =
          container &&
          container.scrollHeight -
            container.clientHeight -
            container.scrollTop <
            50;
        this.render();
        if (first && atEnd) container.scrollTop = container.scrollHeight;
      },
      {
        preview: !this.expanded,
        failed: () => {
          if (!this.data)
            this.innerHTML =
              '<button data-action="retry">Couldn’t load playlist · Retry</button>';
        },
      },
    );
    window.GMSSwap?.music()
      .then((music) => {
        if (!this.watch || !this.isConnected || this.off || this.data === null)
          return;
        this.off = music.on("state", (s) => this.sync(s));
        this.sync(music.state);
      })
      .catch(() => {});
  }

  render() {
    const d = this.data;
    const rows = this.expanded
      ? d.tracks
      : d.tracks.filter((r) => !r.missing).slice(0, 3);
    const canPlay = rows.some((r) => !r.missing);
    const covers = d.covers.length >= 4 ? d.covers : [d.covers[0]];
    const position = this.querySelector(".pc-list")?.scrollTop || 0;
    this.style.setProperty("--art", covers[0] ? `url("${covers[0]}")` : "none");
    this.innerHTML = `<a href="${sharePath(this.token)}">
      <span class="pc-art">${covers.map(cover).join("")}</span>
      <span><small>Playlist · @${h(d.handle)}</small><strong>${h(d.name)}</strong><small>${d.count} ${d.count === 1 ? "song" : "songs"} · ${time(d.duration)}</small></span></a>
      <div class="pc-controls">
        <button data-action="toggle" ${canPlay ? "" : "disabled"}>${icon("play")}Play</button>
        <button data-action="queue" ${canPlay ? "" : "disabled"}>${icon("listPlus")}Add to queue</button>
        ${d.owner ? "" : `<button data-action="save" aria-pressed="${d.saved}">${icon(d.saved ? "check" : "plus")}${d.saved ? "Saved" : "Save"}</button>`}
      </div>
      <small class="pc-now"></small>
      <div class="pc-list">${rows
        .map(
          ({ track, entryId, missing }) => `
        <button data-action="play" data-entry="${h(entryId)}" ${missing ? "disabled" : ""}>
        ${cover(track.cover)}<span><b>${h(track.title)}</b><small>${h(track.artist)}</small></span>
        <time>${missing ? "Unavailable" : time(track.duration)}</time></button>`,
        )
        .join("")}</div>
      ${this.expanded || d.count > rows.length ? `<button data-action="expand" aria-expanded="${!!this.expanded}">${this.expanded ? "Show less" : "Show all " + d.count + " songs"}${icon("down")}</button>` : ""}
      <small role="status"></small>`;
    this.querySelector(".pc-list").scrollTop = this.expanded ? position : 0;
    this.sync(window.GMSMusic?.state);
  }

  sync(state) {
    if (!this.data || !state) return;
    const current =
      state.context?.type === "shared" && state.context.id === this.token;
    const pause = current && state.playing;
    const button = this.querySelector('[data-action="toggle"]');
    if (button.dataset.pause !== String(pause)) {
      button.dataset.pause = String(pause);
      button.innerHTML = pause
        ? icon("pause") + "Pause"
        : icon("play") + "Play";
    }
    const row = current && state.track?.entryId;
    this.querySelector("[aria-current]")?.removeAttribute("aria-current");
    const active =
      row && this.querySelector(`[data-entry="${CSS.escape(row)}"]`);
    if (active) active.setAttribute("aria-current", "true");
    this.querySelector(".pc-now").textContent =
      row && !active
        ? (pause ? "Playing · " : "Paused · ") + state.track.title
        : "";
  }

  async act(event) {
    const button = event.target.closest("button[data-action]");
    if (!button || button.disabled) return;
    const action = button.dataset.action;
    if (action === "retry") return this.observeShare();
    if (action === "expand") {
      const container = this.closest("#messagesContainer");
      const top = this.getBoundingClientRect().top;
      this.expanded = !this.expanded;
      if (!this.expanded) this.render();
      this.observeShare();
      if (container)
        container.scrollTop += this.getBoundingClientRect().top - top;
      return;
    }
    button.disabled = true;
    const status = this.querySelector("[role=status]");
    status.textContent = "";
    await shareAction(this.token, action, {
      entryId: button.dataset.entry,
      saved: this.data.saved,
      notify: (text) => (status.textContent = text),
    });
    button.disabled = false;
  }
}
customElements.define("gms-playlist", PlaylistCard);
