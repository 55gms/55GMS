import test from "node:test";
import assert from "node:assert/strict";
import {
  setImmediate as flush,
  setTimeout as wait,
} from "node:timers/promises";
import { playMatch } from "../static/assets/sports/js/sports-player.js";

const endpoint = "/v1/matches/123/playback";
const source = (ticket) => ({
  url: "https://cdn.example/" + encodeURIComponent(ticket) + ".m3u8",
  ticket,
});
function mockApi(...results) {
  const calls = [];
  async function fetch(url, { signal }) {
    calls.push({ url, signal });
    const item = results.shift() ?? 503;
    return typeof item === "number"
      ? { ok: false, status: item }
      : { ok: true, json: async () => item };
  }
  return Object.assign(fetch, { calls });
}

class Video extends EventTarget {
  paused = true;
  currentTime = 0;
  src = "";
  blocked = false;
  plays = 0;
  canPlayType() {
    return "maybe";
  }
  emit(type) {
    this.dispatchEvent(new Event(type));
  }
  async play() {
    this.plays++;
    if (this.blocked)
      throw new DOMException("User gesture required", "NotAllowedError");
    this.paused = false;
    this.emit("play");
  }
  pause() {
    this.paused = true;
    this.emit("pause");
  }
  removeAttribute(key) {
    if (key === "src") this.src = "";
  }
  load() {}
}

test("native HLS rotates on errors, preserves opaque tickets and stops on 503", async (t) => {
  const video = new Video();
  const fetch = mockApi(source("a? b&+/#"), source("b"), 503);
  const errors = [];
  const stop = playMatch(video, endpoint, {
    fetch,
    onUnavailable: (e) => errors.push(e),
  });
  t.after(stop);
  assert.equal(typeof stop, "function");
  await flush();
  assert.equal(video.src, source("a? b&+/#").url);
  video.emit("error");
  video.emit("error");
  await flush();
  assert.equal(video.src, source("b").url);
  assert.equal(video.plays, 2);
  video.emit("error");
  await flush();
  video.emit("error");
  assert.deepEqual(
    fetch.calls.map((call) => call.url),
    [endpoint, endpoint + "?after=a%3F%20b%26%2B%2F%23", endpoint + "?after=b"],
  );
  assert.deepEqual(
    errors.map((e) => e.status),
    [503],
  );
  assert.equal(video.src, "");
});

test("a pause at the natural end of a feed still switches to the next source", async (t) => {
  const video = new Video();
  const fetch = mockApi(source("first"), source("second"));
  t.after(playMatch(video, endpoint, { fetch }));
  await flush();

  // Browsers fire pause before ended when playback reaches the end.
  video.ended = true;
  video.pause();
  video.emit("ended");
  await flush();

  assert.equal(fetch.calls.length, 2);
  assert.equal(fetch.calls[1].url, endpoint + "?after=first");
  assert.equal(video.src, source("second").url);
  assert.equal(video.paused, false);
});

test("expired playback reports 401 once and releases the previous source", async (t) => {
  const video = new Video();
  const fetch = mockApi(source("initial"), 401, source("unused"));
  const errors = [];
  t.after(
    playMatch(video, endpoint, {
      fetch,
      onUnavailable: (error) => errors.push(error.status),
    }),
  );
  await flush();
  video.emit("error");
  await flush();
  video.emit("error");
  await flush();
  assert.deepEqual(errors, [401]);
  assert.equal(fetch.calls.length, 2);
  assert.equal(video.src, "");
  assert.equal(video.paused, true);
});

test("hls.js ignores recoverable errors and stale callbacks, destroys each engine", async (t) => {
  const video = new Video(),
    engines = [];
  video.canPlayType = () => "";
  class Hls {
    static Events = { ERROR: "error", MANIFEST_PARSED: "manifest" };
    static isSupported() {
      return true;
    }
    constructor() {
      engines.push(this);
    }
    on(name, fn) {
      this[name] = fn;
    }
    loadSource(src) {
      this.src = src;
    }
    attachMedia(media) {
      this.media = media;
      this.manifest();
    }
    destroy() {
      this.destroyed = true;
    }
  }
  const fetch = mockApi(source("one"), source("two"));
  const base = "https://api.example" + endpoint + "?locale=en";
  const stop = playMatch(video, base, { Hls, fetch });
  t.after(stop);
  await flush();
  assert.equal(engines[0].media, video);
  assert.equal(engines[0].src, source("one").url);
  engines[0].error("error", { fatal: false });
  assert.equal(fetch.calls.length, 1);
  engines[0].error("error", { fatal: true });
  await flush();
  assert.equal(engines[0].destroyed, true);
  assert.equal(fetch.calls[1].url, base + "&after=one");
  assert.equal(engines[1].src, source("two").url);
  engines[0].error("error", { fatal: true });
  stop();
  stop();
  engines[1].error("error", { fatal: true });
  assert.equal(engines[1].destroyed, true);
  assert.equal(fetch.calls.length, 2);
});

test("blocked autoplay and a user pause do not switch sources, a real stall does", async (t) => {
  const video = new Video(),
    fetch = mockApi(source("first"), 404);
  video.blocked = true;
  const errors = [];
  t.after(
    playMatch(video, endpoint, {
      fetch,
      stallMs: 12,
      onUnavailable: (e) => errors.push(e),
    }),
  );
  await flush();
  video.emit("stalled");
  await wait(30);
  assert.equal(fetch.calls.length, 1);
  video.blocked = false;
  await video.play();
  video.pause();
  video.emit("waiting");
  await wait(30);
  assert.equal(fetch.calls.length, 1);
  await video.play();
  video.emit("waiting");
  await wait(30);
  assert.equal(fetch.calls.length, 2);
  assert.equal(errors[0].status, 404);
});

test("cleanup aborts pending requests and prevents late playback", async () => {
  const video = new Video();
  let signal,
    resolve,
    notified = false;
  const stop = playMatch(video, endpoint, {
    fetch: (_, opts) =>
      new Promise((done) => {
        signal = opts.signal;
        resolve = done;
      }),
    onUnavailable: () => {
      notified = true;
    },
  });
  stop();
  assert.equal(signal.aborted, true);
  resolve({ ok: true, json: async () => source("late") });
  await flush();
  assert.equal(video.plays, 0);
  assert.equal(notified, false);
});

test("a paused player stays paused through a genuine source failure", async (t) => {
  const video = new Video(),
    fetch = mockApi(source("one"), source("two"));
  t.after(playMatch(video, endpoint, { fetch, autoplay: false }));
  await flush();
  assert.equal(video.plays, 0);
  await video.play();
  video.pause();
  video.emit("error");
  await flush();
  assert.equal(video.src, source("two").url);
  assert.equal(video.paused, true);
  assert.equal(video.plays, 1);
});

test("unsupported HLS and non-HTTPS sources fail without playing", async (t) => {
  for (const native of [false, true]) {
    const video = new Video(),
      errors = [];
    if (!native) video.canPlayType = () => "";
    const fetch = mockApi({
      ticket: "a",
      url: "http://example.org/unsafe.m3u8",
    });
    t.after(
      playMatch(video, endpoint, {
        Hls: null,
        fetch,
        onUnavailable: (e) => errors.push(e),
      }),
    );
    await flush();
    assert.equal(fetch.calls.length, native ? 1 : 0);
    assert.equal(video.plays, 0);
    assert.equal(errors.length, 1);
    assert.equal(errors[0].code === "unsupported_hls", !native);
  }
});

test("limits attempts even if a source keeps failing and rejects duplicate tickets", async (t) => {
  for (const maxAttempts of [1, 3]) {
    const video = new Video(),
      fetch = mockApi(source("x"), source("x")),
      errors = [];
    t.after(
      playMatch(video, endpoint, {
        fetch,
        maxAttempts,
        onUnavailable: (e) => errors.push(e),
      }),
    );
    await flush();
    video.emit("error");
    await flush();
    assert.equal(fetch.calls.length, maxAttempts === 1 ? 1 : 2);
    assert.equal(video.plays, 1);
    assert.equal(errors.length, 1);
  }
});

test("request timeout aborts and reports unavailability without waiting for fetch", async () => {
  const video = new Video();
  let signal, problem;
  const stop = playMatch(video, endpoint, {
    requestTimeoutMs: 10,
    fetch: (_, opts) =>
      new Promise(() => {
        signal = opts.signal;
      }),
    onUnavailable: (e) => {
      problem = e;
    },
  });
  await wait(30);
  stop();
  assert.ok(signal.aborted);
  assert.match(problem.message, /timed out/);
});

const path = "/api/sports/v1/matches/123/playback";
const file = "0123456789abcdef0123456789abcdef.m3u8";
const signature = "?sig=a%2Bb%3D";
const relative = { url: "../../media/" + file, ticket: "first" };

test("Sports limits relative and absolute playback URLs to its media route", async (t) => {
  const mediaRoot = new URL("https://host.example/api/sports/v1/media/");
  const expected = new URL(file, mediaRoot).href;
  for (const [url, allowed] of [
    [relative.url, true],
    [expected, true],
    [relative.url + signature, false],
    [expected + signature, false],
    ["https://cdn.example/api/sports/v1/media/" + file, false],
    ["https://host.example:8443/api/sports/v1/media/" + file, false],
    ["https://host.example/other/" + file, false],
    ["../../media-other/" + file, false],
    ["../../media/nested/" + file, false],
    ["../../media/" + file.replace(".m3u8", ".mp4"), false],
    ["../../media/invalid.m3u8", false],
  ]) {
    const video = new Video();
    const errors = [];
    t.after(
      playMatch(video, mediaRoot.origin + path, {
        mediaRoot,
        fetch: mockApi({ url, ticket: "first" }),
        onUnavailable: (error) => errors.push(error),
      }),
    );
    await flush();
    assert.equal(video.src, allowed ? expected : "", url);
    assert.equal(video.plays, allowed ? 1 : 0, url);
    assert.equal(errors.length, allowed ? 0 : 1, url);
  }
});

test("Sports only accepts retry tickets the adapter can forward", async (t) => {
  const mediaRoot = new URL("https://host.example/api/sports/v1/media/");
  for (const ticket of ["abc=", "a/b", "t".repeat(257), "Ab_-".repeat(64)]) {
    const video = new Video();
    const allowed = ticket === "Ab_-".repeat(64);
    const errors = [];
    t.after(
      playMatch(video, mediaRoot.origin + path, {
        mediaRoot,
        fetch: mockApi({ ...relative, ticket }),
        onUnavailable: (error) => errors.push(error),
      }),
    );
    await flush();
    assert.equal(video.plays, allowed ? 1 : 0);
    assert.equal(errors.length, allowed ? 0 : 1);
  }
});

test("native playback uses the response URL, preserving proxy prefix and signature", async (t) => {
  const video = new Video();
  video.ownerDocument = { baseURI: "https://host.example/app/index.html" };
  const fetch = async () => ({
    ok: true,
    url: "https://host.example/mounted" + path + "?after=previous",
    json: async () => ({ ...relative, url: relative.url + signature }),
  });
  t.after(playMatch(video, path, { fetch }));
  await flush();
  assert.equal(
    video.src,
    "https://host.example/mounted/api/sports/v1/media/" + file + signature,
  );
});

test("hls.js resolves against the playback endpoint when the response URL is missing", async (t) => {
  const video = new Video();
  video.canPlayType = () => "";
  video.ownerDocument = { baseURI: "http://localhost:3000/app/deep/page.html" };
  let loaded,
    destroyed = false;
  class Hls {
    static Events = { ERROR: "err", MANIFEST_PARSED: "manifest" };
    static isSupported() {
      return true;
    }
    on(name, fn) {
      this[name] = fn;
    }
    loadSource(url) {
      loaded = url;
    }
    attachMedia() {
      this.manifest();
    }
    destroy() {
      destroyed = true;
    }
  }
  const stop = playMatch(video, path, { Hls, fetch: mockApi(relative) });
  t.after(stop);
  await flush();
  assert.equal(loaded, "http://localhost:3000/api/sports/v1/media/" + file);
  assert.equal(video.plays, 1);
  stop();
  assert.ok(destroyed);
});

test("unexpected relative origins, insecure remote URLs and embedded credentials are refused", async (t) => {
  for (const [url, origin, redirected] of [
    ["//remote.example/stream.m3u8", "https://host.example"],
    [relative.url, "https://host.example", "https://remote.example"],
    [relative.url, "http://host.example"],
    ["http://localhost:444/media.m3u8", "http://localhost:3000"],
    ["https://user:secret@host.example/media.m3u8", "https://host.example"],
    ["javascript:void(0)", "https://host.example"],
  ]) {
    const video = new Video(),
      errors = [];
    const fetch = async () => ({
      ok: true,
      url: (redirected || origin) + path,
      json: async () => ({ url, ticket: "t" }),
    });
    t.after(
      playMatch(video, origin + path, {
        fetch,
        onUnavailable: (e) => errors.push(e),
      }),
    );
    await flush();
    assert.equal(errors.length, 1, url);
    assert.equal(video.plays, 0);
  }
});

test("an expired match never fetches or starts playback", async () => {
  const video = new Video(),
    fetch = mockApi(source("a"));
  let ended = 0;
  const stop = playMatch(video, endpoint, {
    endsAt: new Date(Date.now() - 100).toISOString(),
    fetch,
    onEnded: () => ended++,
  });
  await flush();
  stop();
  assert.equal(ended, 1);
  assert.equal(fetch.calls.length, 0);
  assert.equal(video.plays, 0);
});

test("a server deadline survives source changes, releases media and never retries afterward", async (t) => {
  t.mock.timers.enable({
    apis: ["Date", "setTimeout"],
    now: 1_800_000_000_000,
  });
  const video = new Video();
  let ended = 0;
  // A fast client clock would mark every source as already expired.
  const now = () => Date.now() - 60000;
  const stamp = (ms) => new Date(now() + ms).toISOString();
  const schedule = stamp(30000);
  const cutoff = stamp(70);
  const deadlines = [];
  const fetch = mockApi(
    { ...source("a"), endsAt: cutoff },
    { ...source("b"), endsAt: stamp(10000) },
  );
  t.after(
    playMatch(video, endpoint, {
      fetch,
      now,
      endsAt: schedule,
      onDeadline: (iso) => deadlines.push(iso),
      onEnded: () => ended++,
    }),
  );
  await flush();
  video.emit("ended");
  await flush();
  assert.equal(video.src, source("b").url);
  assert.deepEqual(deadlines, [schedule, cutoff]);
  t.mock.timers.tick(69);
  assert.equal(video.src, source("b").url);
  t.mock.timers.tick(1);
  assert.equal(video.src, "");
  assert.ok(video.paused);
  video.emit("error");
  assert.equal(fetch.calls.length, 2);
  assert.equal(ended, 1);
});

test("the supplied match deadline aborts an outstanding playback request", async (t) => {
  t.mock.timers.enable({
    apis: ["Date", "setTimeout"],
    now: 1_800_000_000_000,
  });
  const video = new Video();
  let signal,
    ended = 0;
  const stop = playMatch(video, endpoint, {
    endsAt: new Date(Date.now() + 30).toISOString(),
    onEnded: () => ended++,
    fetch: (_, opts) =>
      new Promise(() => {
        signal = opts.signal;
      }),
  });
  t.mock.timers.tick(30);
  assert.ok(signal.aborted);
  assert.equal(ended, 1);
  stop();
});

test("rejected sources cannot publish a shorter playback deadline", async (t) => {
  const mediaRoot = new URL("https://host.example/api/sports/v1/media/");
  const schedule = new Date(Date.now() + 300000).toISOString();
  const endsAt = new Date(Date.now() - 10000).toISOString();
  for (const bad of [{ ticket: "invalid=" }, { url: "../invalid.m3u8" }]) {
    const video = new Video();
    const deadlines = [],
      errors = [];
    t.after(
      playMatch(video, mediaRoot.origin + path, {
        mediaRoot,
        endsAt: schedule,
        fetch: mockApi({ ...relative, endsAt, ...bad }),
        onDeadline: (iso) => deadlines.push(iso),
        onEnded: () => assert.fail("rejected source ended the match"),
        onUnavailable: (e) => errors.push(e),
      }),
    );
    await flush();
    assert.deepEqual(deadlines, [schedule]);
    assert.equal(video.plays, 0);
    assert.equal(errors.length, 1);
  }
});
