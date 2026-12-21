import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import { JSDOM } from "jsdom";
import { playMatch } from "../static/assets/sports/js/sports-player.js";

import { createTV } from "../static/assets/sports/js/sports-tv.js";

const read = (path) =>
  readFile(new URL("../static/" + path, import.meta.url), "utf8");
const html = await read("sports.html");
const script = await read("assets/sports/js/sports.js");

async function watch(t, resolve, browse = false) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1800000000000 });
  const { window } = new JSDOM(html, {
    url: "https://site.test/sports",
    runScripts: "outside-only",
  });
  const get = (id) => window.document.getElementById("sports-" + id);
  const video = get("video");
  const game = {
    id: "0123456789abcdef",
    title: "Exhibition",
    kind: "live",
    start: new Date(Date.now() - 60000).toISOString(),
    end: new Date(Date.now() + 600000).toISOString(),
  };
  const requests = [];
  let leave;
  Object.assign(window, {
    Date,
    createTV,
    setTimeout,
    clearTimeout,
    AbortController,
    AbortSignal,
    GMSPage: { onLeave: (fn) => (leave = fn) },
    scrollTo() {},
    watchMotion() {},
    playMatch: (element, endpoint, options) =>
      playMatch(element, endpoint, { ...options, fetch: window.fetch }),
    async fetch(url) {
      if (url === "/api/sports/v1/upcoming")
        return Response.json({
          matches: browse
            ? [
                {
                  ...game,
                  id: "abcdef1234567890",
                  title: "Zürich vs Liverpool",
                  sport: "soccer",
                  kind: "upcoming",
                  start: new Date(Date.now() + 120000).toISOString(),
                },
              ]
            : [],
        });
      if (url === "/api/sports/v1/matches")
        return Response.json({ matches: [game] });
      requests.push(url);
      return resolve(requests.length, url);
    },
  });
  Object.assign(video, {
    canPlayType: () => "maybe",
    pause() {},
    load() {},
    async play() {
      video.dispatchEvent(new window.Event("playing"));
    },
  });
  t.after(() => {
    leave?.();
    window.close();
  });
  window.eval(script.replace(/^import .*$/gm, ""));
  await flush();
  const card = () => get("results").querySelector("[data-match]");
  assert.ok(card().querySelector(".sports-poster"));
  if (browse) return { get, video, window, requests };
  assert.ok(get("source-control").hidden);
  card().click();
  assert.ok(get("source-control").hidden);
  assert.equal(get("playback-status").textContent, "Checking streams…");
  return { get, video, card, requests, state: get("playback-status") };
}

test("a listing with no streams stays open and starts a late feed automatically", async (t) => {
  const { promise, resolve } = Promise.withResolvers();
  const { get, video, card, requests, state } = await watch(t, (round) =>
    round === 2
      ? promise
      : Response.json({ code: "no_streams" }, { status: 503 }),
  );
  await flush();
  assert.equal(get("watch").hidden, false);
  assert.equal(state.textContent, "No available streams");
  assert.equal(video.controls, false);
  t.mock.timers.tick(25000);
  assert.equal(requests.length, 2);
  // A fresh feed search can take longer than the original 20-second limit.
  t.mock.timers.tick(51000);
  assert.equal(state.textContent, "No available streams");
  resolve(
    Response.json({
      url: "../../media/" + "a".repeat(32) + ".m3u8",
      ticket: "playing",
    }),
  );
  await flush();
  assert.ok(state.hidden);
  assert.ok(video.controls);
  video.dispatchEvent(new video.ownerDocument.defaultView.Event("error"));
  await flush();
  assert.match(requests[2], /\?after=playing$/);
  assert.equal(state.textContent, "No available streams");
  get("back").click();
  await flush();
  assert.equal(get("list").hidden, false);
  assert.equal(card().dataset.match, "0123456789abcdef");
  t.mock.timers.tick(60000);
  assert.equal(requests.length, 3);
});

test("service errors reconnect without claiming no streams, and 401 stops retries", async (t) => {
  const { get, state, requests } = await watch(
    t,
    (round) => new Response("Unavailable", { status: round === 1 ? 503 : 401 }),
  );
  await flush();
  assert.equal(state.textContent, "Reconnecting…");
  t.mock.timers.tick(2000);
  await flush();
  assert.equal(get("signin").hidden, false);
  assert.equal(get("watch").hidden, true);
  t.mock.timers.tick(60000);
  assert.equal(requests.length, 2);
});

test("unsupported HLS explains the limitation once without reconnecting", async (t) => {
  const { get, video, grid, requests } = await directory(t);
  video.canPlayType = t.mock.fn(() => "");
  grid.querySelector("button[data-match]").click();
  await flush();
  assert.match(get("playback-status").textContent, /browser can’t play HLS/);
  t.mock.timers.tick(60000);
  await flush();
  assert.equal(video.canPlayType.mock.callCount(), 1);
  assert.equal(get("watch").hidden, false);
  assert.deepEqual(requests, []);
});

test("a blocked autoplay reveals native controls for manual play", async (t) => {
  const { promise, resolve } = Promise.withResolvers();
  const { video, state } = await watch(t, () => promise);
  video.play = async () => {
    throw new DOMException("User gesture required", "NotAllowedError");
  };
  resolve(
    Response.json({
      url: "../../media/" + "b".repeat(32) + ".m3u8",
      ticket: "manual-play",
    }),
  );
  await flush();
  assert.ok(state.hidden);
  assert.ok(video.controls);
});

test("All events searches the schedule and shows only current games as playable", async (t) => {
  const { get, window, requests } = await watch(
    t,
    () => assert.fail("Unexpected playback request"),
    true,
  );
  const grid = get("results");
  assert.equal(grid.querySelectorAll("[data-match]").length, 2);
  assert.equal(grid.querySelectorAll("button[data-match]").length, 1);
  get("query").value = "zurich";
  get("query").dispatchEvent(new window.Event("input"));
  assert.equal(grid.querySelectorAll("[data-match]").length, 1);
  assert.match(grid.querySelector("article").textContent, /Liverpool/);
  get("live").click();
  await flush();
  assert.equal(grid.querySelectorAll(".sports-state.live").length, 1);
  assert.equal(grid.querySelectorAll("article").length, 0);
  get("modes").querySelector('[data-mode="upcoming"]').click();
  await flush();
  assert.equal(grid.querySelectorAll("article").length, 1);
  assert.equal(grid.querySelectorAll("button").length, 0);
  assert.deepEqual(requests, []);
});

async function directory(t) {
  const state = await watch(
    t,
    () => assert.fail("Unexpected playback request"),
    true,
  );
  const { window, get } = state;
  Object.defineProperty(window.document, "hidden", { value: false });
  window.console.warn = () => {};
  const refresh = async () => {
    window.document.dispatchEvent(new window.Event("visibilitychange"));
    await flush();
  };
  return { ...state, grid: get("results"), refresh };
}

test("a fast browser clock does not remove a live card or end playback early", async (t) => {
  const { window, get, video, grid, refresh, requests } = await directory(t);
  const serverTime = Date.now() - 60000;
  const game = {
    id: "0102030405060708",
    title: "Dallas vs Philadelphia",
    kind: "live",
    start: new Date(serverTime - 60000).toISOString(),
    end: new Date(serverTime + 30000).toISOString(),
  };
  let outage = false;
  window.fetch = async (url) => {
    if (url.endsWith("/upcoming")) return Response.json({ matches: [] });
    if (url.endsWith("/playback")) {
      requests.push(url);
      return Response.json({
        url: "../../media/" + "a".repeat(32) + ".m3u8",
        ticket: "valid",
        endsAt: new Date(serverTime + 20000).toISOString(),
      });
    }
    if (outage) return new Response(null, { status: 503 });
    const result = Response.json(
      { matches: [game] },
      { headers: { Date: new Date(serverTime).toUTCString() } },
    );
    Object.defineProperty(result, "url", {
      value: window.location.origin + url,
    });
    return result;
  };
  await refresh();
  outage = true;
  t.mock.timers.tick(5000);
  await refresh();
  grid.querySelector("button[data-match]").click();
  await flush();
  assert.equal(requests.length, 1);
  assert.equal(get("watch").hidden, false);
  assert.ok(video.controls);
  t.mock.timers.tick(14999);
  assert.equal(get("watch").hidden, false);
  t.mock.timers.tick(1);
  assert.equal(get("watch").hidden, true);
  assert.match(get("status").textContent, /broadcast has ended/);
});

test("missing, invalid, implausible and cross-origin dates use the browser clock", async (t) => {
  const { window, get, grid, refresh, requests } = await directory(t);
  const ago = (seconds) => new Date(Date.now() - seconds * 1000);
  for (const [origin, date] of [
    [window.location.origin, null],
    [window.location.origin, "invalid"],
    [window.location.origin, ago(172800).toUTCString()],
    ["https://other.test", ago(60).toUTCString()],
  ]) {
    window.fetch = async (url) => {
      if (url.endsWith("/upcoming")) return Response.json({ matches: [] });
      if (url.endsWith("/playback")) {
        requests.push(url);
        return new Response(null, { status: 503 });
      }
      const result = Response.json(
        {
          matches: [
            {
              id: "1100000000000000",
              title: "Expired",
              kind: "live",
              start: ago(120).toISOString(),
              end: ago(30).toISOString(),
            },
          ],
        },
        { headers: date ? { Date: date } : {} },
      );
      Object.defineProperty(result, "url", { value: origin + url });
      return result;
    };
    await refresh();
    grid.querySelector("button[data-match]").click();
    assert.equal(get("watch").hidden, true);
  }
  assert.deepEqual(requests, []);
});

test("sport and league filters survive an upcoming game moving to live", async (t) => {
  const { window, get, grid, refresh } = await directory(t);
  const live = Promise.withResolvers();
  const game = {
    id: "abcdef1234567890",
    title: "Arsenal vs Chelsea",
    sport: "soccer",
    league: "Premier League",
    kind: "upcoming",
    start: new Date(Date.now() + 120000).toISOString(),
  };
  const normal = window.fetch;
  window.fetch = (url) =>
    url.endsWith("/upcoming")
      ? Response.json({ matches: [game] })
      : normal(url);
  await refresh();
  const soccer = () => get("categories").querySelector('[data-sport="soccer"]');
  soccer().click();
  get("league").value = game.league;
  get("league").dispatchEvent(new window.Event("change"));
  const other = await (await normal("/api/sports/v1/matches")).json();
  window.fetch = (url) =>
    url.endsWith("/upcoming") ? Response.json({ matches: [] }) : live.promise;
  await refresh();
  assert.equal(get("league").value, game.league);
  live.resolve(
    Response.json({
      matches: [
        ...other.matches,
        {
          ...game,
          kind: "live",
          start: new Date(Date.now() - 60000).toISOString(),
          end: new Date(Date.now() + 600000).toISOString(),
        },
      ],
    }),
  );
  await flush();
  assert.equal(soccer().getAttribute("aria-pressed"), "true");
  assert.equal(get("league").value, game.league);
  assert.equal(grid.querySelectorAll("[data-match]").length, 1);
  assert.equal(grid.querySelector("button[data-match]").dataset.match, game.id);
});

test("server status wins over clock skew and unconfirmed cards never imply a time or play", async (t) => {
  const { window, get, grid, refresh } = await directory(t);
  const time = (seconds) => new Date(Date.now() + seconds * 1000).toISOString();
  const game = {
    id: "1000000000000000",
    title: "North vs South",
    sourceTitle: "Cup semifinal",
    kind: "live",
    start: time(10),
    end: time(2000),
  };
  const next = [
    { ...game, kind: "starting", start: time(-15) },
    {
      id: "2000000000000000",
      kind: "starting",
      title: "West vs East",
      start: time(-15),
    },
    {
      id: "3000000000000000",
      kind: "unconfirmed",
      title: "Round 2",
      start: null,
      end: null,
    },
    {
      id: "4000000000000000",
      kind: "upcoming",
      title: "Next race",
      start: time(-5),
    },
    {
      id: "5000000000000000",
      kind: "upcoming",
      title: "Invalid",
      start: "bad",
    },
  ];
  window.fetch = async (url) =>
    Response.json({
      matches: url.endsWith("upcoming")
        ? next
        : [
            game,
            { ...game, id: "bad" },
            { ...game, id: "6000000000000000", kind: "invalid" },
            { ...game, id: "7000000000000000", end: "bad" },
          ],
    });
  await refresh();
  assert.equal(grid.querySelectorAll("button[data-match]").length, 1);
  assert.equal(grid.querySelectorAll("article").length, 3);
  assert.match(grid.textContent, /Awaiting live confirmation/);
  assert.match(grid.textContent, /Time unconfirmed/);
  for (const kind of ["starting", "unconfirmed"]) {
    const card = grid.querySelector("." + kind).closest("article");
    assert.doesNotMatch(card.textContent, /Invalid Date|1970|\d:\d\d/);
    card.click();
    assert.equal(get("watch").hidden, true);
  }
  get("query").value = "semifinal";
  get("query").dispatchEvent(new window.Event("input"));
  assert.equal(grid.querySelectorAll("[data-match]").length, 1);
  assert.match(grid.textContent, /North vs South/);
  get("modes").querySelector('[data-mode="upcoming"]').click();
  await flush();
  assert.equal(grid.querySelectorAll("[data-match]").length, 1);
  assert.match(grid.textContent, /Next race/);
});

test("temporary listing failures retain only recent unexpired cards and end at sign-out", async (t) => {
  const { window, get, grid, refresh } = await directory(t);
  const normal = window.fetch;
  window.fetch = async (url) =>
    url.endsWith("upcoming")
      ? new Response(null, { status: 503 })
      : normal(url);
  await refresh();
  assert.equal(grid.querySelectorAll("[data-match]").length, 2);
  assert.equal(get("status").hidden, false);
  assert.match(get("status").textContent, /refresh scheduled events/i);
  t.mock.timers.tick(75000);
  await refresh();
  assert.equal(grid.querySelectorAll("[data-match]").length, 1);
  assert.equal(grid.querySelector("article"), null);
  window.fetch = normal;
  await refresh();
  assert.equal(grid.querySelectorAll("[data-match]").length, 2);
  assert.equal(get("status").hidden, true);
  window.fetch = async () => new Response(null, { status: 401 });
  await refresh();
  assert.ok(!get("signin").hidden && !grid.children.length);
  window.fetch = async () => new Response(null, { status: 503 });
  window.dispatchEvent(
    new window.StorageEvent("storage", {
      key: "uuid",
      newValue: "another-user",
    }),
  );
  await flush();
  assert.equal(grid.children.length, 0);
});

test("recently listed games remain playable only in All events without a live claim", async (t) => {
  const { window, get, grid, refresh, requests } = await directory(t);
  const existing = window.fetch;
  const game = {
    id: "aabbccdd12345678",
    kind: "recent",
    title: "Cup final",
    league: "Regional",
    start: new Date(Date.now() - 120000).toISOString(),
    end: new Date(Date.now() + 120000).toISOString(),
  };
  window.fetch = async (url) => {
    if (url.endsWith("/playback")) {
      requests.push(url);
      return Response.json({ code: "no_streams" }, { status: 503 });
    }
    if (!url.endsWith("/matches")) return existing(url);
    return Response.json({
      matches: [game, ...(await (await existing(url)).json()).matches],
    });
  };
  await refresh();
  const recent = grid.querySelector('button[data-match="' + game.id + '"]');
  assert.equal(grid.querySelectorAll("h2")[1].textContent, "Recently listed");
  assert.match(recent.textContent, /Recently listed/);
  assert.doesNotMatch(recent.textContent, /live|on air/i);
  recent.click();
  await flush();
  assert.equal(
    requests.at(-1),
    "/api/sports/v1/matches/" + game.id + "/playback",
  );
  assert.match(get("subtitle").textContent, /Recently listed/);
  get("back").click();
  get("live").click();
  await flush();
  assert.doesNotMatch(grid.textContent, /Recently listed|Cup final/);
});

test("TV defaults to Automatic, lets the viewer choose, and clears the picker on return", async (t) => {
  const channel = "1122334455667788";
  const source = "aabbccdd11223344";
  const { get, window, requests } = await watch(
    t,
    (_, url) => {
      if (url.includes("/tv?"))
        return Response.json({
          channels: [{ id: channel, name: "Sports TV" }],
        });
      if (url.endsWith("/sources"))
        return Response.json({
          sources: [
            { id: source, label: "English" },
            { id: "invalid", label: "Other" },
          ],
        });
      return Response.json({ code: "no_streams" }, { status: 503 });
    },
    true,
  );
  const mode = (key) =>
    get("modes")
      .querySelector('[data-mode="' + key + '"]')
      .click();
  mode("tv");
  await flush();
  get("tv").querySelector("[data-channel]").click();
  await flush();
  assert.equal(get("source-control").hidden, false);
  assert.equal(get("source").options.length, 2);
  const path = "/api/sports/v1/tv/" + channel + "/playback";
  assert.equal(requests.at(-1), path);
  for (const id of [source, ""]) {
    get("source").value = id;
    get("source").dispatchEvent(new window.Event("change"));
    await flush();
    assert.equal(requests.at(-1), path + (id ? "?source=" + id : ""));
    assert.equal(get("playback-status").textContent, "No available streams");
  }
  get("back").click();
  assert.equal(get("tv").hidden, false);
  assert.equal(get("source").options.length, 0);
  mode("live");
  await flush();
  get("results").querySelector("button").click();
  await flush();
  assert.equal(get("source-control").hidden, true);
  assert.match(requests.at(-1), /\/matches\/\w+\/playback$/);
  window.dispatchEvent(
    new window.StorageEvent("storage", { key: "uuid", newValue: null }),
  );
  assert.equal(get("signin").hidden, false);
  assert.ok(get("modes").hidden && get("watch").hidden && get("tv").hidden);
  assert.equal(get("tv").children.length, 0);
});
