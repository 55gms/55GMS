import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import module from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";

// Isolate disk cache into a temp directory before importing music services.
const cacheDir = await fsp.mkdtemp(path.join(os.tmpdir(), "gms-lyrics-test-"));
process.env.MUSIC_CACHE_DIR = cacheDir;

// Provide lightweight stubs for optional native/external deps not required by
// these unit tests (youtubei.js, sharp) so the real ytmusic/lyrics/store
// modules can be exercised directly.
const ytState = {
  getUpNextCalls: 0,
  getLyricsCalls: 0,
  upNextById: new Map(),
  lyricsById: new Map(),
};

globalThis.__GMS_YT_TEST_STATE__ = ytState;

module.registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "youtubei.js") {
      return { url: "virtual:youtubei.js", shortCircuit: true };
    }
    if (specifier === "sharp") {
      return { url: "virtual:sharp", shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === "virtual:youtubei.js") {
      return {
        format: "module",
        shortCircuit: true,
        source: `
          export const Log = { Level: { NONE: 0 }, setLevel() {} };
          export const Innertube = {
            async create() {
              const s = globalThis.__GMS_YT_TEST_STATE__;
              return {
                music: {
                  async getUpNext(id) {
                    s.getUpNextCalls++;
                    return s.upNextById.get(id) ?? { contents: [] };
                  },
                  async getInfo(id) {
                    return { basic_info: { id, title: "Unknown", author: "Unknown", duration: 180 } };
                  },
                  async getLyrics(id) {
                    s.getLyricsCalls++;
                    const v = s.lyricsById.get(id);
                    if (v instanceof Error) throw v;
                    if (!v) throw new Error("Could not find target tab.");
                    return { description: v, footer: "Source: LyricFind" };
                  },
                },
              };
            },
          };
        `,
      };
    }
    if (url === "virtual:sharp") {
      return {
        format: "module",
        shortCircuit: true,
        source: `export default function sharp() { throw new Error("unused"); }`,
      };
    }
    return nextLoad(url, context);
  },
});

const store = await import("../services/music/store.js");
const ytmusic = await import("../services/music/ytmusic.js");
const { lyricsFor, parseLrc } = await import("../services/music/lyrics.js");

test.after(async () => {
  await fsp.rm(cacheDir, { recursive: true, force: true });
});

function withFetch(handler, fn) {
  const original = globalThis.fetch;
  globalThis.fetch = handler;
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      globalThis.fetch = original;
    });
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

test("parseLrc parses and sorts timestamps including repeated stamps", () => {
  const lines = parseLrc(
    "[00:12.50] Second line\n[00:01.00][00:20.00] Chorus\n[00:05.00]\n",
  );
  assert.deepEqual(lines, [
    { time: 1, text: "Chorus" },
    { time: 5, text: "" },
    { time: 12.5, text: "Second line" },
    { time: 20, text: "Chorus" },
  ]);
});

test("lyricsFor uses remembered track hint and aborts parallel /search when /get returns synced lyrics", async () => {
  const id = "AAAAAAAAAAA";
  ytState.getUpNextCalls = 0;
  ytState.getLyricsCalls = 0;
  ytmusic.rememberTrack({
    id,
    title: "One Dance",
    artist: "Drake",
    artists: [{ id: null, name: "Drake" }],
    album: "Views",
    duration: 174,
    videoType: "song",
  });

  const calls = [];
  let searchAborted = false;

  await withFetch(
    (url, init) => {
      const u = new URL(url);
      calls.push(u.pathname);
      if (u.pathname === "/api/get") {
        return Promise.resolve(
          jsonResponse({
            syncedLyrics: "[00:01.00] Baby I like your style",
            plainLyrics: "Baby I like your style",
            duration: 174,
          }),
        );
      }
      if (u.pathname === "/api/search") {
        return new Promise((resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            searchAborted = true;
            reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
          });
        });
      }
      throw new Error(`unexpected fetch ${url}`);
    },
    async () => {
      const result = await lyricsFor(id);
      assert.equal(result.source, "lrclib");
      assert.deepEqual(result.synced, [
        { time: 1, text: "Baby I like your style" },
      ]);
      assert.equal(result.lyrics, "Baby I like your style");
    },
  );

  // Zero YouTube or Deezer calls needed on the fast path.
  assert.equal(ytState.getUpNextCalls, 0);
  assert.equal(ytState.getLyricsCalls, 0);
  assert.equal(searchAborted, true);
  assert.deepEqual(calls.sort(), ["/api/get", "/api/search"]);

  // Verify the lyrics were persisted to disk.
  await new Promise((r) => setTimeout(r, 50));
  const disk = await store.readJson(`v3:lyrics:${id}`);
  assert.equal(disk?.value?.source, "lrclib");
  assert.equal(disk?.value?.synced?.length, 1);
});

test("lyricsFor skips /api/get when album or duration is missing and goes straight to /api/search", async () => {
  const id = "BBBBBBBBBBB";
  ytState.getUpNextCalls = 0;
  ytmusic.rememberTrack({
    id,
    title: "Single Track",
    artist: "Solo Artist",
    artists: [{ id: null, name: "Solo Artist" }],
    album: "",
    duration: 200,
    videoType: "song",
  });

  const calls = [];
  await withFetch(
    (url) => {
      const u = new URL(url);
      calls.push(u.pathname);
      if (u.pathname === "/api/search") {
        return Promise.resolve(
          jsonResponse([
            {
              duration: 201,
              syncedLyrics: "[00:02.00] Found via search",
              plainLyrics: "Found via search",
            },
          ]),
        );
      }
      throw new Error(`unexpected fetch ${url}`);
    },
    async () => {
      const result = await lyricsFor(id);
      assert.equal(result.source, "lrclib");
      assert.deepEqual(result.synced, [{ time: 2, text: "Found via search" }]);
    },
  );

  assert.deepEqual(calls, ["/api/search"]);
  assert.equal(ytState.getUpNextCalls, 0);
});

test("lyricsFor falls back to catalogue-checked track when initial hint misses LRCLIB", async () => {
  const id = "CCCCCCCCCCC";
  ytState.getUpNextCalls = 0;
  ytState.upNextById.set(id, {
    contents: [
      {
        video_id: id,
        title: "Artist - Real Song (Official Video)",
        artists: [{ name: "Uploader" }],
        duration: 210,
      },
    ],
  });

  ytmusic.rememberTrack({
    id,
    title: "Artist - Real Song (Official Video)",
    artist: "Uploader",
    artists: [{ id: null, name: "Uploader" }],
    album: "",
    duration: 210,
    videoType: "video",
  });

  const lrclibQueries = [];
  await withFetch(
    (url) => {
      const u = new URL(url);
      if (u.hostname === "lrclib.net") {
        lrclibQueries.push({
          path: u.pathname,
          track: u.searchParams.get("track_name"),
          artist: u.searchParams.get("artist_name"),
        });
        if (u.searchParams.get("track_name") === "Real Song") {
          return Promise.resolve(
            jsonResponse(
              u.pathname === "/api/get"
                ? {
                    syncedLyrics: "[00:05.00] Cleaned title hit",
                    plainLyrics: "Cleaned title hit",
                    duration: 210,
                  }
                : [],
            ),
          );
        }
        return Promise.resolve(jsonResponse([], 200));
      }
      if (u.hostname === "api.deezer.com") {
        if (u.pathname === "/search") {
          const q = u.searchParams.get("q") || "";
          if (q.includes("real song")) {
            return Promise.resolve(
              jsonResponse({
                data: [
                  {
                    id: 999,
                    title: "Real Song",
                    artist: { name: "Artist" },
                    album: { title: "Real Album" },
                    duration: 210,
                  },
                ],
              }),
            );
          }
          return Promise.resolve(jsonResponse({ data: [] }));
        }
        if (u.pathname === "/track/999") {
          return Promise.resolve(
            jsonResponse({
              id: 999,
              title: "Real Song",
              contributors: [{ name: "Artist" }],
              album: { title: "Real Album", release_date: "2024-01-01" },
              duration: 210,
            }),
          );
        }
      }
      if (u.hostname === "musicbrainz.org") {
        return Promise.resolve(jsonResponse({ recordings: [] }));
      }
      throw new Error(`unexpected fetch ${url}`);
    },
    async () => {
      const result = await lyricsFor(id);
      assert.equal(result.source, "lrclib");
      assert.deepEqual(result.synced, [
        { time: 5, text: "Cleaned title hit" },
      ]);
    },
  );

  assert.equal(ytState.getUpNextCalls, 1);
  assert.ok(lrclibQueries.some((q) => q.track === "Real Song"));
});

test("lyricsFor throws 502 and does not cache when LRCLIB fails and YouTube has no lyrics", async () => {
  const id = "DDDDDDDDDDD";
  ytmusic.rememberTrack({
    id,
    title: "Outage Song",
    artist: "Outage Artist",
    artists: [{ id: null, name: "Outage Artist" }],
    album: "",
    duration: 180,
    videoType: "song",
  });
  await store.writeJson(`v2:track:${id}`, {
    id,
    title: "Outage Song",
    artist: "Outage Artist",
    artists: [{ id: null, name: "Outage Artist" }],
    album: "",
    duration: 180,
  });

  await withFetch(
    () => Promise.resolve(new Response("error", { status: 503 })),
    async () => {
      await assert.rejects(() => lyricsFor(id), { status: 502 });
    },
  );

  const disk = await store.readJson(`v3:lyrics:${id}`);
  assert.equal(disk, null);
});

test("frontend music-api lyrics cache deduplicates, serves synchronously, and evicts failures", async () => {
  globalThis.window = {
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {},
  };
  globalThis.localStorage = {
    getItem(k) {
      return k === "uuid" ? "user-123" : null;
    },
  };

  const musicApi = await import("../static/assets/js/music-api.js");
  let fetches = 0;

  await withFetch(
    (url) => {
      fetches++;
      if (String(url).includes("FAILTRACK01")) {
        return Promise.resolve(jsonResponse({ error: "boom" }, 502));
      }
      return Promise.resolve(
        jsonResponse({
          synced: [{ time: 1, text: "Preloaded line" }],
          plain: "Preloaded line",
          source: "lrclib",
        }),
      );
    },
    async () => {
      assert.equal(musicApi.cachedLyrics("PRELOAD0001"), null);
      musicApi.prefetchLyrics("PRELOAD0001");
      // Second call while in flight reuses the exact same fetch.
      const data = await musicApi.lyricsFor("PRELOAD0001");
      assert.equal(fetches, 1);
      assert.equal(data.plain, "Preloaded line");
      // Cached synchronously so the UI renders without a loading flash.
      assert.equal(
        musicApi.cachedLyrics("PRELOAD0001")?.plain,
        "Preloaded line",
      );

      // Failed prefetch is evicted so a later explicit click retries.
      musicApi.prefetchLyrics("FAILTRACK01");
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(musicApi.cachedLyrics("FAILTRACK01"), null);
      await assert.rejects(() => musicApi.lyricsFor("FAILTRACK01"), {
        status: 502,
      });
      assert.equal(fetches, 3);
    },
  );
});
