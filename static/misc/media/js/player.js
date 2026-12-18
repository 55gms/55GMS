"use strict";

window.mediaPlayer = {
  positiveInteger(value, fallback = null) {
    return /^[1-9]\d*$/.test(value || "") ? value : fallback;
  },

  embedUrl(id, season, episode) {
    const path = season ? `${id}/${season}/${episode}` : id;
    return `https://framextv.app/embed/${path}?autoplay=1&muted=1`;
  },

  load(id, season, episode) {
    const iframe = document.getElementById("iframe");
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
