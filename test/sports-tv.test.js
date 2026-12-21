import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import { JSDOM } from "jsdom";
import { createTV } from "../static/assets/sports/js/sports-tv.js";

const first = {
  id: "0".repeat(16),
  name: "City Sports",
  description: "Football",
};
const second = { id: "1".repeat(16), name: "Network News" };
const page = (channels = [first], nextOffset = null) =>
  Response.json({ channels, genres: ["Sports", "News", "24/7"], nextOffset });

function setup(t, ...pages) {
  const { window } = new JSDOM(
    '<main class="sports"><div id="tv"></div></main>',
    {
      url: "https://site.test/sports",
    },
  );
  const root = window.document.getElementById("tv");
  const find = (selector) => root.querySelector(selector);
  const emit = (node, type) => node.dispatchEvent(new window.Event(type));
  const requests = [];
  window.fetch = (url, options) => {
    requests.push({ url, ...options });
    return pages.shift();
  };
  window.scrollTo = t.mock.fn();
  const onSignOut = t.mock.fn();
  const onWatch = t.mock.fn(() => tv.hide());
  const tv = createTV({ root, onWatch, onSignOut });
  t.after(() => {
    tv.dispose();
    window.close();
  });
  assert.equal(requests.length, 0);
  tv.show();
  return { window, root, find, emit, requests, tv, onWatch, onSignOut };
}

test("TV filters by name, genre and ISO country, ignoring stale results", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const slow = Promise.withResolvers();
  const { find, emit, requests } = setup(
    t,
    page(),
    slow.promise,
    page(),
    page([second]),
  );
  await flush();
  const country = find("#sports-tv-country");
  const genre = find("#sports-tv-genre");
  const query = find("#sports-tv-query");
  assert.equal(country.options.length, 250);
  country.value = "US";
  assert.equal(country.selectedOptions[0].text, "United States");
  emit(country, "change");
  genre.value = "24/7";
  emit(genre, "change");
  assert.equal(requests[1].signal.aborted, true);
  for (const text of ["new", "news & tv"]) {
    query.value = text;
    emit(query, "input");
  }
  t.mock.timers.tick(290);
  assert.equal(requests.length, 3);
  t.mock.timers.tick(10);
  await flush();
  assert.equal(
    requests[3].url,
    "/api/sports/v1/tv?q=news+%26+tv&genre=24%2F7&country=US&offset=0",
  );
  slow.resolve(page());
  await flush();
  assert.equal(find("[data-channel]").dataset.channel, second.id);
});

test("TV appends unique channels and restores the directory after viewing", async (t) => {
  const { root, requests, window, onWatch, find, tv } = setup(
    t,
    page([first], 100),
    page([first, second]),
  );
  await flush();
  const more = find("#sports-tv-more");
  assert.equal(more.hidden, false);
  more.click();
  await flush();
  assert.equal(requests[1].url, "/api/sports/v1/tv?offset=100");
  assert.equal(root.querySelectorAll("[data-channel]").length, 2);
  assert.equal(more.hidden, true);
  window.scrollY = 860;
  const card = find('[data-channel="' + second.id + '"]');
  card.click();
  assert.deepEqual(onWatch.mock.calls[0].arguments, [second]);
  assert.ok(root.hidden);
  tv.show();
  assert.equal(root.hidden, false);
  assert.equal(requests.length, 2);
  assert.equal(window.document.activeElement, card);
  assert.deepEqual(window.scrollTo.mock.calls[0].arguments, [0, 860]);
});

test("loading more keeps keyboard focus until new cards are ready", async (t) => {
  const slow = Promise.withResolvers();
  const { window, find, requests } = setup(t, page([first], 100), slow.promise);
  await flush();
  const more = find("#sports-tv-more");
  more.focus();
  more.click();
  more.click();
  assert.equal(requests.length, 2);
  assert.equal(more.disabled, false);
  assert.equal(more.getAttribute("aria-disabled"), "true");
  slow.resolve(page([second]));
  await flush();
  assert.equal(window.document.activeElement.dataset.channel, second.id);
  assert.equal(more.hidden, true);
});

test("loading more does not steal focus when a viewer moves to search", async (t) => {
  const slow = Promise.withResolvers();
  const { window, find } = setup(t, page([first], 100), slow.promise);
  await flush();
  const more = find("#sports-tv-more");
  more.focus();
  more.click();
  const query = find("#sports-tv-query");
  query.focus();
  slow.resolve(page([second], 200));
  await flush();
  assert.equal(window.document.activeElement, query);
  assert.equal(more.hasAttribute("aria-disabled"), false);
});

test("TV only loads trusted logos and falls back to initials on image errors", async (t) => {
  const accepted = "https://cdn.jsdelivr.net/gh/tv-logo/tv-logos@main/city.png";
  const { root, find, emit } = setup(
    t,
    page([
      { ...first, logo: accepted },
      { ...second, logo: "https://cdn.jsdelivr.net/gh/untrusted/logo.png" },
      {
        id: "2".repeat(16),
        name: "<span>Bad</span>",
        logo: "https://a.espncdn.com.evil.test/x.png",
      },
      {
        id: "3".repeat(16),
        name: "TV",
        logo: "https://r2.thesportsdb.com/logo.png?q=1",
      },
      { id: "../bad", name: "Invalid" },
    ]),
  );
  await flush();
  assert.equal(root.querySelectorAll("[data-channel]").length, 4);
  assert.equal(root.querySelectorAll("img").length, 1);
  const logo = find("img");
  assert.equal(logo.src, accepted);
  assert.equal(logo.referrerPolicy, "no-referrer");
  emit(logo, "error");
  assert.equal(find(".sports-tv-art").textContent, "CS");
  assert.equal(find(".sports-name span"), null);
});

test("TV retries outages, reports sign-out, and cancels hidden lookups", async (t) => {
  const { find, tv, requests, onSignOut } = setup(
    t,
    new Response(null, { status: 503 }),
    new Response(null, { status: 401 }),
    new Promise(() => {}),
  );
  await flush();
  assert.match(find('[role="status"]').textContent, /temporarily unavailable/);
  find("#sports-tv-more").click();
  await flush();
  assert.equal(onSignOut.mock.callCount(), 1);
  tv.hide();
  tv.show();
  tv.dispose();
  assert.equal(requests[2].signal.aborted, true);
  assert.equal(find("[data-channel]"), null);
});
