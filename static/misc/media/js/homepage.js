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

async function displayPopular() {
  let url = "https://api.themoviedb.org/3/trending/all/week?api_key=d93115754010beb32ae8956c26dbc590";
  const { data, isAccessible } = await tmdb(url);
  const popular = data.results;

  const gameContainer = document.getElementById("game-container");
  gameContainer.innerHTML = "";
  popular.forEach(function (movie) {
    let poster;
    if (movie.poster_path === null || !movie.poster_path) {
      return;
    } else {
      let posterUrl = "https://image.tmdb.org/t/p/w500/" + movie.poster_path;
      if (!isAccessible) {
        poster = "/api/music/url=" + encodeURIComponent(posterUrl);
      } else {
        poster = posterUrl;
      }
    }

    let gameHtml;
    let rating = Math.round(movie.vote_average * 10) / 10;
    let year = movie.release_date ? movie.release_date.slice(0, 4) : "N/A";
    if (movie.media_type === "tv") {
      year = movie.first_air_date ? movie.first_air_date.slice(0, 4) : "N/A";
      gameHtml = `<div class="card" style="padding-top: 5px">
        <div class="rating">★ ${rating}</div>
        <div class="year">${year}</div>
        <div class="image-container">
          <a href='/misc/media/tv.html?id=${movie.id}'"> 
            <div class="image-container">
              <img loading="eager" src="${poster}" style="border-radius: 10px">
              <div class="play-button"></div>
              <p class="item-name">${movie.name || movie.title}</p> 
            </div>
          </a>
        </div>
      </div>`;
    } else if (movie.media_type === "movie") {
      gameHtml = `<div class="card" style="padding-top: 5px">
        <div class="rating">★ ${rating}</div>
        <div class="year">${year}</div>
        <a href="/misc/media/movie.html?id=${movie.id}"> 
          <div class="image-container">
            <img loading="eager" src="${poster}" style="border-radius: 10px">
            <div class="play-button"></div>
            <p class="item-name">${movie.name || movie.title}</p> 
          </div>
        </a>
      </div>`;
    }
    gameContainer.insertAdjacentHTML("beforeend", gameHtml);
  });
}
async function displayMovies() {
  let url = "https://api.themoviedb.org/3/trending/movie/day?language=en-US&api_key=9a2954cb0084e80efa20b3729db69067";
  const { data, isAccessible } = await tmdb(url);
  const popular = data.results;

  const gameContainer = document.getElementById("movie-container");
  gameContainer.innerHTML = "";
  popular.forEach(function (movie) {
    let poster;
    if (movie.poster_path === null || !movie.poster_path) {
      return;
    } else {
      let posterUrl = "https://image.tmdb.org/t/p/w500/" + movie.poster_path;
      if (!isAccessible) {
        poster = "/api/music/url=" + encodeURIComponent(posterUrl);
      } else {
        poster = posterUrl;
      }
    }

    let gameHtml;
    let rating = Math.round(movie.vote_average * 10) / 10;
    let year = movie.release_date ? movie.release_date.slice(0, 4) : "N/A";
    if (movie.media_type === "tv") {
      year = movie.first_air_date ? movie.first_air_date.slice(0, 4) : "N/A";
      gameHtml = `<div class="card" style="padding-top: 5px">
        <div class="rating">★ ${rating}</div>
        <div class="year">${year}</div>
        <div class="image-container">
          <a href='/misc/media/tv.html?id=${movie.id}'"> 
            <div class="image-container">
              <img loading="eager" src="${poster}" style="border-radius: 10px">
              <div class="play-button"></div>
              <p class="item-name">${movie.name || movie.title}</p> 
            </div>
          </a>
        </div>
      </div>`;
    } else if (movie.media_type === "movie") {
      gameHtml = `<div class="card" style="padding-top: 5px">
        <div class="rating">★ ${rating}</div>
        <div class="year">${year}</div>
        <a href='/misc/media/movie.html?id=${movie.id}'"> 
          <div class="image-container">
            <img loading="eager" src="${poster}" style="border-radius: 10px">
            <div class="play-button"></div>
            <p class="item-name">${movie.name || movie.title}</p> 
          </div>
        </a>
      </div>`;
    }
    gameContainer.insertAdjacentHTML("beforeend", gameHtml);
  });
}
async function displayTV() {
  let url = "https://api.themoviedb.org/3/trending/tv/day?language=en-US&api_key=d93115754010beb32ae8956c26dbc590";
  const { data, isAccessible } = await tmdb(url);
  const popular = data.results;

  const gameContainer = document.getElementById("tv-container");
  gameContainer.innerHTML = "";
  popular.forEach(function (movie) {
    let poster;
    if (movie.poster_path === null || !movie.poster_path) {
      return;
    } else {
      let posterUrl = "https://image.tmdb.org/t/p/w500/" + movie.poster_path;
      if (!isAccessible) {
        poster = "/api/music/url=" + encodeURIComponent(posterUrl);
      } else {
        poster = posterUrl;
      }
    }

    let gameHtml;
    let rating = Math.round(movie.vote_average * 10) / 10;
    let year = movie.release_date ? movie.release_date.slice(0, 4) : "N/A";
    if (movie.media_type === "tv") {
      year = movie.first_air_date ? movie.first_air_date.slice(0, 4) : "N/A";
      gameHtml = `<div class="card" style="padding-top: 5px">
        <div class="rating">★ ${rating}</div>
        <div class="year">${year}</div>
        <div class="image-container">
          <a href='/misc/media/tv.html?id=${movie.id}'"> 
            <div class="image-container">
              <img loading="eager" src="${poster}" style="border-radius: 10px">
              <div class="play-button"></div>
              <p class="item-name">${movie.name || movie.title}</p> 
            </div>
          </a>
        </div>
      </div>`;
    } else if (movie.media_type === "movie") {
      gameHtml = `<div class="card" style="padding-top: 5px">
        <div class="rating">★ ${rating}</div>
        <div class="year">${year}</div>
        <a href="/misc/media/movie.html?id=${movie.id}"> 
          <div class="image-container">
            <img loading="eager" src="${poster}" style="border-radius: 10px">
            <div class="play-button"></div>
            <p class="item-name">${movie.name || movie.title}</p> 
          </div>
        </a>
      </div>`;
    }
    gameContainer.insertAdjacentHTML("beforeend", gameHtml);
  });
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

document.addEventListener("DOMContentLoaded", function () {
  // Each row on its own: one that fails leaves the others alone.
  for (const [id, show] of [
    ["game-container", displayPopular],
    ["movie-container", displayMovies],
    ["tv-container", displayTV],
  ]) {
    show().catch((error) => {
      console.error("Error loading movies:", error);
      const row = document.getElementById(id);
      if (row) row.textContent = "Couldn't load these. Reload to try again.";
    });
  }
  startAutoScroll();
});

function startAutoScroll() {
  const scrollContainers = document.querySelectorAll(".scroll-container");

  scrollContainers.forEach((container) => {
    let scrollInterval;

    const startScrolling = () => {
      scrollInterval = setInterval(() => {
        if (
          container.scrollLeft + container.clientWidth >=
          container.scrollWidth
        ) {
          container.scrollTo({ left: 0, behavior: "smooth" });
        } else {
          container.scrollBy({
            left: container.clientWidth,
            behavior: "smooth",
          });
        }
      }, 5000);
    };

    const stopScrolling = () => {
      clearInterval(scrollInterval);
    };

    container.addEventListener("mouseenter", stopScrolling);
    container.addEventListener("mouseleave", startScrolling);

    startScrolling();
  });
}

})();
