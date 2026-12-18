"use strict";

window.mediaPlayer = {
  positiveInteger(value, fallback = null) {
    return /^[1-9]\d*$/.test(value || "") ? value : fallback;
  },

  embedUrl(id, season, episode) {
    if (!season) return `https://vidsrc.party/embed/movie/${id}`;
    return `https://framextv.app/embed/${id}/${season}/${episode}?autoplay=1&muted=1`;
  },

  async load(id, season, episode) {
    const frame = document.getElementById("iframe");
    const request = Symbol();
    this.current = request;
    const path = season ? `tv/${id}/${season}/${episode}` : `movie/${id}`;
    let sources;
    try {
      this.config ??= fetch("/api/video/config", {
        signal: AbortSignal.timeout(5000),
      }).then(async (response) => {
        if (!response.ok) throw new Error("Player configuration unavailable");
        const config = await response.json();
        if (typeof config.files !== "boolean")
          throw new Error("Invalid player configuration");
        return config;
      });
      sources = await this.config;
    } catch {
      this.config = null;
      if (frame.isConnected && this.current === request)
        this.unavailable(frame);
      return;
    }
    if (!frame.isConnected || this.current !== request) return;
    if (sources.files || sources.titles?.includes(path)) {
      this.playFile(frame, path);
      return;
    }
    let iframe = frame;
    if (frame.tagName !== "IFRAME") {
      iframe = document.createElement("iframe");
      iframe.title = "Video player";
      this.replace(frame, iframe);
      iframe.style.border = "0";
    }
    iframe.allow = "fullscreen; autoplay; encrypted-media; picture-in-picture";
    iframe.sandbox = "allow-scripts allow-same-origin allow-presentation";
    const url = this.embedUrl(id, season, episode);
    if (!season) return this.movieSources(iframe, id, url);
    if (iframe.dataset.playerMounted) {
      // Replace the child entry so Back/Forward follows the watch-page URL.
      iframe.contentWindow.location.replace(url);
    } else {
      iframe.src = url;
      iframe.dataset.playerMounted = "true";
    }
  },

  movieSources(iframe, id, primary) {
    const backup = `https://framextv.app/embed/${id}?autoplay=1&muted=1`;
    const panel = document.createElement("section");
    this.replace(iframe, panel);
    panel.style.display = "grid";
    const notice = document.createElement("p");
    notice.textContent =
      "External players may show adult or misleading ads. Ignore verification prompts.";
    notice.style.cssText =
      "align-self:center;text-align:center;padding:0 1rem;font:16px/1.5 system-ui";
    const controls = document.createElement("div");
    controls.style.cssText =
      "display:flex;gap:10px;justify-content:center;padding:8px";
    panel.append(notice, controls);
    iframe.removeAttribute("id");
    iframe.style.cssText =
      "display:block;width:100%;height:100%;min-height:0;border:0";
    panel.style.gridTemplateRows = "minmax(0, 1fr) auto";
    for (const [name, url] of [
      ["VidSrc", primary],
      ["FrameX", backup],
    ]) {
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = name;
      button.style.cssText =
        "background:#282832;color:white;border:1px solid #ffffff50;border-radius:8px;padding:8px 18px;cursor:pointer;font:600 14px system-ui";
      button.onclick = () => {
        if (notice.isConnected) {
          notice.replaceWith(iframe);
          iframe.src = url;
        } else {
          iframe.contentWindow.location.replace(url);
        }
        for (const item of controls.children) {
          item.setAttribute("aria-pressed", String(item === button));
          item.style.background = item === button ? "#495985" : "#282832";
        }
      };
      controls.append(button);
    }
  },

  replace(frame, element) {
    if (frame.tagName === "VIDEO") {
      frame.onerror = null;
      frame.pause();
      frame.removeAttribute("src");
      frame.load();
    }
    element.id = "iframe";
    element.style.cssText =
      "width:100%;height:100%;display:block;background:#101015;color:white";
    if (frame.parentElement === document.body) {
      Object.assign(element.style, { position: "fixed", inset: "0" });
    }
    frame.replaceWith(element);
  },

  unavailable(frame) {
    const message = document.createElement("div");
    message.setAttribute("role", "status");
    message.textContent =
      "Video unavailable. Try another episode or reload the page.";
    this.replace(frame, message);
    message.style.display = "grid";
    message.style.placeItems = "center";
  },

  playFile(frame, path) {
    const video = document.createElement("video");
    video.controls = true;
    video.playsInline = true;
    video.preload = "metadata";
    video.setAttribute("aria-label", "Video player");
    const key = "55gms:video:" + path;
    video.onloadedmetadata = () => {
      try {
        const time = Number(localStorage.getItem(key));
        if (time > 5 && time < video.duration - 10) video.currentTime = time;
      } catch {}
    };
    let saved = 0;
    video.ontimeupdate = () => {
      if (Math.abs(video.currentTime - saved) < 5) return;
      saved = video.currentTime;
      try {
        localStorage.setItem(key, String(saved));
      } catch {}
    };
    video.onended = () => {
      try {
        localStorage.removeItem(key);
      } catch {}
    };
    this.replace(frame, video);
    const openSession = async () => {
      try {
        const response = await fetch(`/api/video/session/${path}`, {
          method: "POST",
          signal: AbortSignal.timeout(10000),
        });
        if (!response.ok) throw new Error("Video unavailable");
        const { src, expires } = await response.json();
        if (!video.isConnected) return;
        video.onerror = () => {
          if (!video.isConnected) return;
          if (Date.now() / 1000 >= expires) {
            video.onerror = null;
            openSession();
          } else {
            this.unavailable(video);
          }
        };
        video.src = src;
      } catch {
        if (video.isConnected) this.unavailable(video);
      }
    };
    openSession();
  },

  async metadata(path) {
    const url = new URL(`https://api.themoviedb.org/3/${path}`);
    url.searchParams.set("api_key", "9a2954cb0084e80efa20b3729db69067");
    url.searchParams.set("language", "en-US");
    // The catalog already uses this allowlisted route on blocked networks.
    const response = await fetch(`/api/music/url=${encodeURIComponent(url)}`, {
      signal: AbortSignal.timeout(10000),
    });
    if (!response.ok)
      throw new Error(`Metadata request failed (${response.status})`);
    return response.json();
  },
};
