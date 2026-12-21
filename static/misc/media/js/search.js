// Live search: results update as you type, a moment after you stop, and
// clearing the box brings the rows back. Cards and TMDB access come from
// homepage.js, which loads first.
(function () {
"use strict";

const SEARCH_DELAY_MS = 300;

document.addEventListener("DOMContentLoaded", function () {
  const searchbar = document.querySelector('input[tag="searchbar"]');
  const home = document.getElementById("bigDiv");
  if (!searchbar || !home) return;

  const results = document.createElement("div");
  results.id = "search-results";
  results.className = "search-results-container";
  results.hidden = true;
  home.before(results);

  let timer = 0;
  let latest = 0;

  function showHome() {
    latest++;
    results.hidden = true;
    results.innerHTML = "";
    home.hidden = false;
  }

  function clearSearch({ focus = false } = {}) {
    if (!searchbar.value && results.hidden) return;
    searchbar.value = "";
    update();
    if (focus) searchbar.focus();
  }

  async function search(query, request) {
    const apiKey = window.gmsTmdbKeys?.movie;
    if (!apiKey) return;
    const url = `https://api.themoviedb.org/3/search/multi?api_key=${apiKey}&language=en-US&query=${encodeURIComponent(query)}&page=1&include_adult=false`;
    let html;
    try {
      const { data, isAccessible } = await window.gmsTmdb(url);
      html = data.results
        .filter(
          (item) =>
            item.poster_path &&
            (item.media_type === "movie" || item.media_type === "tv")
        )
        .map((item) => window.gmsMediaCard(item, isAccessible))
        .join("");
      html ||= '<p class="no-results">No results found</p>';
    } catch (error) {
      console.error("Error fetching search results:", error);
      html = '<p class="error">Error fetching search results. Please try again.</p>';
    }
    // A slower answer to an older query must not replace a newer one.
    if (request !== latest) return;
    results.innerHTML = html;
    results.hidden = false;
    home.hidden = true;
  }

  function update({ now = false } = {}) {
    clearTimeout(timer);
    const query = searchbar.value.trim();
    if (!query) return showHome();
    const request = ++latest;
    if (now) search(query, request);
    else timer = setTimeout(() => search(query, request), SEARCH_DELAY_MS);
  }

  searchbar.addEventListener("input", () => update());
  searchbar.addEventListener("keydown", (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === "Enter") update({ now: true });
    if (e.key === "Escape" && searchbar.value) clearSearch();
  });
  results.addEventListener("keydown", (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === "Escape") clearSearch({ focus: true });
  });
});

// Typing anywhere on the page goes to the search box.
document.addEventListener("keydown", function (e) {
  if (
    e.isComposing ||
    e.keyCode === 229 ||
    e.ctrlKey ||
    e.metaKey ||
    e.altKey ||
    e.key.length !== 1 ||
    e.key === "a" ||
    e.key === "b"
  )
    return;

  const searchbar = document.querySelector('input[tag="searchbar"]');
  if (!searchbar) return;

  if (
    document.activeElement === searchbar ||
    (e.target &&
      (["INPUT", "TEXTAREA", "SELECT"].includes(e.target.tagName) ||
        e.target.isContentEditable))
  ) {
    return;
  }

  searchbar.focus();
  if (e.key.toLowerCase() != e.key.toUpperCase()) {
    searchbar.value += e.key;
    e.preventDefault();
    searchbar.dispatchEvent(new Event("input"));
  }
});

})();
