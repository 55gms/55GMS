import { icon, time } from "/assets/js/music-icons.js?v=1";

export const countdown = (ad) => `Ad · ${time(ad.remaining)}`;

// Keep the original button and its event listeners for the next song.
export function adCover(cover) {
  let tile = null;
  return (ad) => {
    if (!ad) {
      tile?.replaceWith(cover);
      tile = null;
      return;
    }
    if (tile) return;
    tile = document.createElement(ad.clickUrl ? "a" : "span");
    tile.className = cover.className + " music-ad-art";
    tile.setAttribute("aria-label", "Advertisement");
    if (ad.clickUrl) {
      tile.href = ad.clickUrl;
      tile.target = "_blank";
      tile.rel = "noopener sponsored";
    }
    tile.innerHTML = icon("volume");
    if (ad.companion?.imageUrl) {
      const img = document.createElement("img");
      img.alt = "Advertisement";
      img.addEventListener("error", () => img.remove(), { once: true });
      img.src = ad.companion.imageUrl;
      tile.append(img);
    }
    cover.replaceWith(tile);
  };
}

export function adControls(el) {
  const controls = el.querySelectorAll(
    ".seek, .skip, .shuffle, .like, .repeat",
  );
  let active = false;
  return (ad) => {
    if (active === Boolean(ad)) return;
    active = Boolean(ad);
    for (const control of controls) {
      control.disabled = active;
      control.setAttribute("aria-disabled", String(active));
    }
  };
}
