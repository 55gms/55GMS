// Wrapped so it can run again when swap.js brings the media page back.
(function () {
// TMDB, straight from the browser where that works, else through this server.
// Whether it works is remembered for a day, and forgotten as soon as a direct
// request fails: a laptop moves between networks. search.js uses it too.
const CACHE_KEY = "tmdb_accessibility";
const CACHE_DURATION = 24 * 60 * 60 * 1000;
const IMAGES = "https://image.tmdb.org/";
const viaServer = (url) => `/api/music/url=${encodeURIComponent(url)}`;
let access = null;

function remember(value) {
  access = Promise.resolve(value);
  try {
    localStorage.setItem(
      CACHE_KEY,
      JSON.stringify({ value, timestamp: Date.now() })
    );
  } catch {}
}

async function testAccess() {
  try {
    const signal = AbortSignal.timeout(1500);
    const answers = await Promise.all(
      [
        "https://api.themoviedb.org/3/configuration?api_key=9a2954cb0084e80efa20b3729db69067",
        IMAGES + "t/p/w92/q6y0Go1tsGEsmtFryDOJo3dEmqu.jpg",
      ].map((url) => fetch(url, { method: "HEAD", signal }))
    );
    return answers.every((answer) => answer.ok);
  } catch {
    return false;
  }
}

function checkTmdbAccess() {
  if (access) return access;
  try {
    const cached = JSON.parse(localStorage.getItem(CACHE_KEY));
    if (cached && Date.now() - cached.timestamp < CACHE_DURATION) {
      access = Promise.resolve(cached.value);
      return access;
    }
  } catch {}
  access = testAccess().then((value) => {
    remember(value);
    return value;
  });
  return access;
}

const escapeHtml = (text) =>
  String(text).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const titleOf = (item) => item.name || item.title || "";

// One poster card. TMDB's lists say movie or tv in media_type; the popular
// lists do not, so their callers pass it.
function cardHtml(item, isAccessible, { lazy = false } = {}) {
  const type = item.media_type === "tv" ? "tv" : "movie";
  const posterUrl = "https://image.tmdb.org/t/p/w500/" + item.poster_path;
  const poster = isAccessible ? posterUrl : viaServer(posterUrl);
  const rating = Math.round(item.vote_average * 10) / 10;
  const date = type === "tv" ? item.first_air_date : item.release_date;
  const year = date ? date.slice(0, 4) : "N/A";
  const title = escapeHtml(titleOf(item));
  return `<div class="card" style="padding-top: 5px">
    <div class="rating">★ ${rating}</div>
    <div class="year">${year}</div>
    <a href="/misc/media/${type}.html?id=${item.id}">
      <div class="image-container">
        <img loading="${lazy ? "lazy" : "eager"}" src="${poster}" alt="" style="border-radius: 10px">
        <div class="play-button"></div>
        <p class="item-name">${title}</p>
      </div>
    </a>
  </div>`;
}
window.gmsMediaCard = cardHtml;

// Reused by the A to Z popular lists and search.js so no key literal is duplicated.
const tmdbKeys = { movie: "", tv: "" };
window.gmsTmdbKeys = tmdbKeys;

async function displayPopular() {
  let url = "https://api.themoviedb.org/3/trending/all/week?api_key=d93115754010beb32ae8956c26dbc590";
  return showList(url, "game-container");
}
async function displayMovies() {
  let url = "https://api.themoviedb.org/3/trending/movie/day?language=en-US&api_key=9a2954cb0084e80efa20b3729db69067";
  tmdbKeys.movie = new URL(url).searchParams.get("api_key");
  return showList(url, "movie-container");
}
async function displayTV() {
  let url = "https://api.themoviedb.org/3/trending/tv/day?language=en-US&api_key=d93115754010beb32ae8956c26dbc590";
  tmdbKeys.tv = new URL(url).searchParams.get("api_key");
  return showList(url, "tv-container");
}

// Fills a row from one TMDB list and returns the titles shown, each with
// whether its poster comes straight from TMDB.
async function showList(url, containerId) {
  const { data, isAccessible } = await tmdb(url);
  const items = data.results.filter((item) => item.poster_path);
  const container = document.getElementById(containerId);
  container.innerHTML = items.map((item) => cardHtml(item, isAccessible)).join("");
  return items.map((item) => ({ item, isAccessible }));
}

async function getJson(url, options) {
  const response = await fetch(url, options);
  if (!response.ok) throw new Error(`TMDB answered ${response.status}`);
  return response.json();
}

// The answer, and whether images should come through this server too.
async function tmdb(url) {
  if (await checkTmdbAccess()) {
    try {
      const data = await getJson(url, { signal: AbortSignal.timeout(5000) });
      return { data, isAccessible: true };
    } catch {
      remember(false);
    }
  }
  const data = await getJson(viaServer(url)).catch(() =>
    getJson(viaServer(url))
  );
  return { data, isAccessible: false };
}
window.gmsTmdb = tmdb;

// A poster that cannot load directly is asked for through the server.
document.addEventListener(
  "error",
  (event) => {
    const image = event.target;
    if (image?.tagName === "IMG" && image.src.startsWith(IMAGES))
      image.src = viaServer(image.src);
  },
  true
);

// The three rows scroll on their own, staggered: each starts a little later
// than the one above, at its own point in the list and its own speed, and the
// middle row runs the other way.
const ROWS = [
  { id: "game-container", show: displayPopular, scroller: "game-scroll-container", speed: 26, direction: 1, delay: 0, phase: 0 },
  { id: "movie-container", show: displayMovies, scroller: "movie-scroll-container", speed: 32, direction: -1, delay: 450, phase: 0.35 },
  { id: "tv-container", show: displayTV, scroller: "tv-scroll-container", speed: 29, direction: 1, delay: 900, phase: 0.7 },
];

document.addEventListener("DOMContentLoaded", function () {
  // Each row on its own: one that fails leaves the others alone.
  const rows = ROWS.map((row) =>
    row
      .show()
      .then((shown) => {
        startRow(document.getElementById(row.scroller), row);
        return shown;
      })
      .catch((error) => {
        console.error("Error loading movies:", error);
        const track = document.getElementById(row.id);
        if (track) track.textContent = "Couldn't load these. Reload to try again.";
        return [];
      })
  );
  setUpAllTitles(rows);
});

// The fourth section: every title in the rows above plus TMDB's popular
// movies and shows, once each, A to Z. It loads when the page is scrolled
// near it.
function popularLists() {
  const lists = [];
  if (tmdbKeys.movie) {
    for (const page of [1, 2, 3, 4, 5]) {
      lists.push([
        `https://api.themoviedb.org/3/movie/popular?language=en-US&page=${page}&api_key=${tmdbKeys.movie}`,
        "movie",
      ]);
    }
  }
  if (tmdbKeys.tv) {
    for (const page of [1, 2, 3]) {
      lists.push([
        `https://api.themoviedb.org/3/tv/popular?language=en-US&page=${page}&api_key=${tmdbKeys.tv}`,
        "tv",
      ]);
    }
  }
  return lists;
}

function setUpAllTitles(rows) {
  const list = document.getElementById("all-container");
  if (!list) return;
  const observer = new IntersectionObserver(
    ([entry]) => {
      if (!entry.isIntersecting) return;
      observer.disconnect();
      showAllTitles(list, rows).catch((error) => {
        console.error("Error loading the A to Z list:", error);
        list.innerHTML = '<p class="error">Couldn\'t load these. Reload to try again.</p>';
      });
    },
    { rootMargin: "800px 0px" }
  );
  observer.observe(list);
}

const letterOf = (title) => {
  const first = title
    .normalize("NFD")
    .replace(/[^\p{L}\p{N}]/gu, "")
    .charAt(0)
    .toUpperCase();
  return /[A-Z]/.test(first) ? first : "#";
};

async function showAllTitles(list, rows) {
  list.innerHTML = '<p class="az-status" role="status">Loading every title…</p>';
  const popular = popularLists().map(([url, type]) =>
    tmdb(url)
      .then(({ data, isAccessible }) =>
        data.results.map((item) => ({ item: { media_type: type, ...item }, isAccessible }))
      )
      .catch(() => [])
  );
  const found = (await Promise.all([...rows, ...popular])).flat();

  const seen = new Set();
  const titles = found.filter(({ item }) => {
    const key = `${item.media_type}:${item.id}`;
    if (!item.poster_path || !titleOf(item) || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  if (!titles.length) throw new Error("no titles");

  const collator = new Intl.Collator(undefined, { sensitivity: "base", numeric: true });
  const sortKey = (item) => titleOf(item).replace(/^[^\p{L}\p{N}]+/u, "");
  titles.sort((a, b) => collator.compare(sortKey(a.item), sortKey(b.item)));

  // Grouped by first letter, with numbers and other scripts under #.
  const groups = new Map();
  for (const entry of titles) {
    const letter = letterOf(sortKey(entry.item));
    if (!groups.has(letter)) groups.set(letter, []);
    groups.get(letter).push(entry);
  }
  const letters = [...groups.keys()].sort((a, b) =>
    a === "#" ? -1 : b === "#" ? 1 : a.localeCompare(b)
  );

  const count = document.getElementById("all-count");
  if (count) count.textContent = `${titles.length} titles`;
  const jump = document.getElementById("az-jump");
  if (jump)
    jump.innerHTML = letters
      .map((letter) => `<a href="#az-${letter === "#" ? "num" : letter}">${letter}</a>`)
      .join("");
  list.innerHTML = letters
    .map(
      (letter) => `<section class="az-group" aria-labelledby="az-${letter === "#" ? "num" : letter}">
        <h3 class="az-letter" id="az-${letter === "#" ? "num" : letter}">${letter}</h3>
        <div class="az-grid">${groups
          .get(letter)
          .map(({ item, isAccessible }) => cardHtml(item, isAccessible, { lazy: true }))
          .join("")}</div>
      </section>`
    )
    .join("");
}

// The card nearest a row's centre comes forward on the z axis; its
// neighbours come forward less, and the effect is gone two cards out.
const DEPTH_PX = 90;
const DEPTH_REACH = 2.2; // in cards from the centre
// Speeding up from a stop, and slowing down on hover, take about this long.
const EASE_SECONDS = 0.6;
// How long a flick of a row takes to die down (its time constant).
const FLING_SECONDS = 0.45;

function depthOf(distanceInCards) {
  const t = Math.max(0, 1 - distanceInCards / DEPTH_REACH);
  return t * t * (3 - 2 * t);
}

function startRow(container, row) {
  if (!container) return;
  const track = container.firstElementChild;
  if (!track || track.children.length < 2) return;

  // If search hid #bigDiv before this row loaded, wait until it is measurable.
  if (!container.clientWidth) {
    const wait = new ResizeObserver(() => {
      if (!container.clientWidth) return;
      wait.disconnect();
      startRow(container, row);
    });
    wait.observe(container);
    return;
  }

  const { speed, direction, delay, phase } = row;
  const originals = [...track.children];
  const motionQuery = window.matchMedia("(prefers-reduced-motion: reduce)");
  let reduceMotion = motionQuery.matches;
  const overflows = track.scrollWidth > container.clientWidth;
  const scrolls = !reduceMotion && overflows;

  if (scrolls) {
    // Clones line up behind the originals, so an offset of one period looks
    // identical to an offset of zero and the row loops without a seam.
    for (const card of originals) {
      const clone = card.cloneNode(true);
      clone.setAttribute("aria-hidden", "true");
      clone.querySelectorAll("a").forEach((a) => (a.tabIndex = -1));
      track.appendChild(clone);
    }
  } else if (overflows) {
    container.classList.add("manual-scroll");
  }
  container.classList.add("depth-row");
  if (scrolls) container.classList.add("marquee");

  const cards = [...track.children];
  let centres = [];
  let step = 1;
  let period = 0;
  let width = 0;
  function measure() {
    centres = cards.map((card) => card.offsetLeft + card.offsetWidth / 2);
    step = cards[1].offsetLeft - cards[0].offsetLeft || 1;
    period = scrolls ? cards[originals.length].offsetLeft - cards[0].offsetLeft : 0;
    width = container.clientWidth;
  }
  measure();

  let offset = period * phase;
  let lastDepths = [];
  function paint() {
    if (scrolls) track.style.transform = `translate3d(${-offset}px, 0, 0)`;
    const view = (scrolls ? offset : container.scrollLeft) + width / 2;
    cards.forEach((card, i) => {
      const depth = Math.round(depthOf(Math.abs(centres[i] - view) / step) * 100) / 100;
      if (depth === lastDepths[i]) return;
      lastDepths[i] = depth;
      card.style.transform = depth ? `translate3d(0, 0, ${depth * DEPTH_PX}px)` : "";
      card.style.zIndex = depth ? String(Math.round(depth * 10)) : "";
    });
  }

  new ResizeObserver(() => {
    // A row hidden behind search results has no size; measure it when shown.
    if (!container.clientWidth) return;
    measure();
    lastDepths = [];
    paint();
  }).observe(container);

  const wrap = (value) => ((value % period) + period) % period;
  let velocity = 0;
  let flinging = false;

  // Keep dragging available in both animated and reduced-motion modes.
  let drag = null;
  container.addEventListener("pointerdown", (event) => {
    if (event.button !== 0) return;
    drag = {
      id: event.pointerId,
      startX: event.clientX,
      x: event.clientX,
      speed: 0,
      at: event.timeStamp,
    };
  });
  container.addEventListener("pointermove", (event) => {
    if (!drag || event.pointerId !== drag.id) return;
    if (Math.abs(event.clientX - drag.startX) > 6 && !container.classList.contains("dragging")) {
      try {
        container.setPointerCapture(event.pointerId);
      } catch {}
      container.classList.add("dragging");
      drag.x = event.clientX;
      drag.at = event.timeStamp;
    }
    if (!container.classList.contains("dragging")) return;
    const dx = event.clientX - drag.x;
    const dt = Math.max((event.timeStamp - drag.at) / 1000, 0.001);
    drag.speed = drag.speed * 0.6 + (-dx / dt) * 0.4;
    drag.x = event.clientX;
    drag.at = event.timeStamp;
    if (scrolls) {
      offset = wrap(offset - dx);
      velocity = 0;
      paint();
    } else {
      container.scrollLeft -= dx;
    }
  });
  const endDrag = (event) => {
    if (!drag || event.pointerId !== drag.id) return;
    if (container.classList.contains("dragging")) {
      if (scrolls && !reduceMotion) {
        // Keep the flick's speed if the finger was still moving when it lifted.
        const still = event.timeStamp - drag.at > 80;
        velocity = still ? 0 : Math.max(-2500, Math.min(2500, drag.speed));
        flinging = velocity !== 0;
      }
      container.classList.remove("dragging");
      drag.ended = true;
      // The click that follows a drag must not open the card.
      setTimeout(() => (drag = null));
    } else {
      drag = null;
    }
  };
  container.addEventListener("pointerup", endDrag);
  container.addEventListener("pointercancel", endDrag);
  container.addEventListener(
    "click",
    (event) => {
      if (drag && drag.ended) {
        event.preventDefault();
        event.stopPropagation();
      }
    },
    true
  );
  container.addEventListener("dragstart", (event) => event.preventDefault());

  if (!scrolls) {
    // A row that does not move on its own still shows depth as it is scrolled.
    container.addEventListener("scroll", () => requestAnimationFrame(paint), { passive: true });
    paint();
    return;
  }

  // If keyboard focus scrolls the overflow-hidden container, fold that shift
  // back into offset so offset remains the single position source.
  container.addEventListener(
    "scroll",
    () => {
      if (!container.scrollLeft) return;
      offset = wrap(offset + container.scrollLeft);
      container.scrollLeft = 0;
      paint();
    },
    { passive: true }
  );

  let held = false;
  const hold = () => (held = true);
  const release = () => (held = container.matches(":hover, :focus-within"));
  container.addEventListener("pointerenter", hold);
  container.addEventListener("pointerleave", release);
  container.addEventListener("focusin", hold);
  container.addEventListener("focusout", () => setTimeout(release));

  // Sideways by hand: a trackpad swipe or Shift+wheel moves the row, and so
  // does dragging it with a mouse, pen or finger. A flick carries on and then
  // eases back into the automatic scroll. Vertical wheel turns still scroll
  // the page.
  container.addEventListener(
    "wheel",
    (event) => {
      const sideways = Math.abs(event.deltaX) > Math.abs(event.deltaY);
      const delta = sideways ? event.deltaX : event.shiftKey ? event.deltaY : 0;
      if (!delta) return;
      event.preventDefault();
      const scale = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? width : 1;
      offset = wrap(offset + delta * scale);
      velocity = 0;
      paint();
    },
    { passive: false }
  );

  // Only rows on screen animate.
  let visible = true;
  let running = false;
  function run() {
    if (running || reduceMotion) return;
    running = true;
    frame.last = null;
    requestAnimationFrame(frame);
  }
  new IntersectionObserver(([entry]) => {
    visible = entry.isIntersecting;
    if (visible) run();
  }).observe(container);

  motionQuery.addEventListener("change", (event) => {
    reduceMotion = event.matches;
    if (reduceMotion) {
      velocity = 0;
      flinging = false;
      container.classList.remove("marquee");
      container.classList.add("row-paused");
    } else {
      container.classList.remove("row-paused");
      container.classList.add("marquee");
      if (visible) run();
    }
  });

  const startAt = performance.now() + delay;
  function frame(now) {
    if (!container.isConnected || !visible || reduceMotion) {
      running = false;
      return;
    }
    const dt = frame.last == null ? 0 : Math.min((now - frame.last) / 1000, 0.1);
    frame.last = now;
    const dragging = container.classList.contains("dragging");
    const target = held || dragging || now < startAt ? 0 : speed * direction;
    // A flick slows down gently; otherwise speed changes take EASE_SECONDS.
    if (flinging && Math.abs(velocity - target) < speed) flinging = false;
    const ease = flinging ? FLING_SECONDS : EASE_SECONDS / 3;
    if (!dragging) velocity += (target - velocity) * (1 - Math.exp(-dt / ease));
    offset = wrap(offset + velocity * dt);
    paint();
    requestAnimationFrame(frame);
  }
  paint();
  run();
}

})();
