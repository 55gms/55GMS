"use strict";

window.mediaPlayer = {
  positiveInteger(value, fallback = null) {
    return /^[1-9]\d*$/.test(value || "") ? value : fallback;
  },

  embedUrl(id, season, episode) {
    return `https://framextv.app/embed/${id}/${season}/${episode}?autoplay=1&muted=1`;
  },

  async load(id, season, episode) {
    const frame = document.getElementById("iframe");
    if (!season) return this.playFile(frame, `movie/${id}`);
    const request = Symbol();
    this.current = request;
    const path = `tv/${id}/${season}/${episode}`;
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
    if (iframe.dataset.playerMounted) {
      // Replace the child entry so Back/Forward follows the watch-page URL.
      iframe.contentWindow.location.replace(url);
    } else {
      iframe.src = url;
      iframe.dataset.playerMounted = "true";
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

  unavailable(frame, reason = "Video unavailable. Please try again later.") {
    const message = document.createElement("div");
    message.setAttribute("role", "status");
    message.textContent = reason;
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
        if (!video.isConnected) return;
        if (response.status === 404) {
          return this.unavailable(video, "No stream is available for this title.");
        }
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
