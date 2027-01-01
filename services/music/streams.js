// Audio for the music player. yt-dlp resolves a YouTube id to a googlevideo
// URL (its clients get URLs that serve the whole file without a proof-of-
// origin token, which youtubei.js's do not), and the server relays that URL:
// googlevideo URLs only work from the IP that asked for them.
//
// The browser never sees the URL. resolveSource answers it to the route, which
// seals it into a short-lived ticket for the account that asked
// (services/music/access.js), so every pm2 worker can stream it without asking
// yt-dlp again, and nobody can turn the relay at an address of their choosing.
import { spawn } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { TtlCache } from "./cache.js";
import * as store from "./store.js";

const ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
export const BUNDLED_YTDLP = path.join(ROOT, "bin", "yt-dlp");
const SETUP_YTDLP = path.join(ROOT, "scripts", "setup-yt-dlp.js");

const RESOLVE_TIMEOUT = 60 * 1000;
const QUEUE_TIMEOUT = 15 * 1000;
const CHECK_TIMEOUT = 5 * 1000;
const MAX_RESOLVING = 4;
const MAX_QUEUE = 16;
const UPDATE_EVERY = 24 * 60 * 60 * 1000;

// Hour-long mixes are not played (55 minutes, as "1 hour" uploads run a little
// under): YouTube sends them too slowly to keep, and each one held a download
// slot until it timed out. music-api.js has the same limit for the player.
export const MAX_SECONDS = 55 * 60;

function unsupported() {
  return Object.assign(new Error("Sorry, this isn't supported"), {
    status: 422,
  });
}

// Formats in order of preference. The saver, which the player gets by default,
// picks the small streams: 139 is AAC in MP4 (~48 kbps), which every browser
// plays. 140 is the same at ~128 kbps.
const FORMATS = {
  normal: "140/bestaudio[ext=m4a]/bestaudio",
  saver: "139/249/250/worstaudio[ext=m4a]/worstaudio",
};

export function ytdlpPath() {
  if (process.env.YTDLP_PATH) return process.env.YTDLP_PATH;
  if (fs.existsSync(BUNDLED_YTDLP)) return BUNDLED_YTDLP;
  return "yt-dlp";
}

// --- resolving -------------------------------------------------------------

const resolved = new TtlCache(3000);
let running = 0;
const waiting = [];

function busyError(message) {
  return Object.assign(new Error(message), { status: 503 });
}

function abortError() {
  return Object.assign(new Error("request aborted"), {
    code: "ABORT_ERR",
    status: 499,
  });
}

function removeWaiter(waiter) {
  const index = waiting.indexOf(waiter);
  if (index !== -1) waiting.splice(index, 1);
}

async function slot(signal, onGrant) {
  if (signal?.aborted) throw abortError();
  if (running < MAX_RESOLVING) {
    running++;
    onGrant?.();
    return;
  }
  if (waiting.length >= MAX_QUEUE) {
    throw busyError("resolution queue full");
  }
  await new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      fn(value);
    };
    const waiter = {
      grant() {
        running++;
        onGrant?.();
        finish(resolve);
      },
    };
    const onAbort = () => {
      removeWaiter(waiter);
      finish(reject, abortError());
    };
    const timer = setTimeout(() => {
      removeWaiter(waiter);
      finish(reject, busyError("resolution queue timed out"));
    }, QUEUE_TIMEOUT);
    timer.unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });
    waiting.push(waiter);
  });
}

function release() {
  running--;
  const next = waiting.shift();
  if (next) next.grant();
}

function runCommand(command, args, timeout = RESOLVE_TIMEOUT) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), timeout);
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(out);
      else
        reject(
          Object.assign(
            new Error(
              err.trim().split("\n").pop() || `${command} exited ${code}`,
            ),
            { stderr: err },
          ),
        );
    });
  });
}

function runYtdlp(args) {
  return runCommand(ytdlpPath(), args, RESOLVE_TIMEOUT);
}

// Errors yt-dlp reports for a video nobody can play from here; the client
// answers a 403 by asking for another upload of the song.
// Only yt-dlp's own wording: a passing "HTTP Error 503: Service Unavailable"
// must not send the player to another upload.
const UNPLAYABLE =
  /video unavailable|this video is (?:private|unavailable|no longer available|not available)|this content isn.t available|private video|sign in to confirm your age|age-restricted|not available in your country|not made this video available|blocked it|has been removed|removed by the uploader|members-only|copyright/i;
const HTTP_ERROR = /HTTP Error \d{3}/i;

function unplayable(message) {
  return message
    .split("\n")
    .some((line) => !HTTP_ERROR.test(line) && UNPLAYABLE.test(line));
}

const BOT_CHECK = /not a bot|sign in to confirm you.re not/i;

// Only prefer cookies after a successful fallback. Each worker periodically
// tries anonymous playback again, even under continuous load.
const COOKIE_WINDOW = 30 * 60 * 1000;
let cookiesUntil = 0;

// Signed-in lookups get URLs that refuse any client but yt-dlp itself (a
// TVHTML5 link answers 403 to the same request from fetch or curl), so in
// that mode yt-dlp downloads the song and it is kept on disk like any played
// one. Only the anonymous mode hands out relayable URLs.
async function lookup(id, quality, cookieFile) {
  const args = [
    "--ignore-config",
    "--no-warnings",
    "--no-playlist",
    "--no-progress",
    "-f",
    FORMATS[quality],
  ];
  let directory;
  try {
    if (cookieFile) {
      // yt-dlp rewrites its jar. Give every process a private, writable
      // copy, including when the configured export is mounted read-only. The
      // directory is inside the cache, so the song can be renamed into place.
      directory = await store.tempDir();
      const copy = path.join(directory, "cookies.txt");
      await fsp.copyFile(cookieFile, copy);
      await fsp.chmod(copy, 0o600);
      args.push(
        "--cookies",
        copy,
        "--js-runtimes",
        `node:${process.execPath}`,
        ...(process.env.FFMPEG_PATH
          ? ["--ffmpeg-location", process.env.FFMPEG_PATH]
          : []),
        "--match-filter",
        `!is_live & duration <? ${MAX_SECONDS}`,
        "--max-filesize",
        String(store.MAX_AUDIO_BYTES),
        "--no-simulate",
        "--no-mtime",
        "-o",
        path.join(directory, "song.%(ext)s"),
        "--print",
        "after_move:%(.{filepath,ext,duration})j",
      );
    } else {
      // The HLS playlist is another request, and its formats cannot be relayed.
      args.push(
        "--extractor-args",
        "youtube:skip=hls",
        "--print",
        "%(.{url,ext,acodec,filesize,duration})j",
      );
    }
    const out = await runYtdlp([...args, "--", id]);
    // A signed-in download prints nothing when a filter above turned it away.
    if (cookieFile && !out.trim()) throw unsupported();
    const info = JSON.parse(out.trim().split("\n").pop());
    if (info.duration >= MAX_SECONDS) throw unsupported();
    const type = info.ext === "webm" ? "audio/webm" : "audio/mp4";
    if (cookieFile) {
      if (!info.filepath) throw new Error("yt-dlp saved no file");
      await store.adopt("audio", keptName(id, quality), info.filepath, {
        id,
        type,
        duration: info.duration || null,
        played: true,
      });
      return { kept: true, t: type, d: info.duration || null };
    }
    if (!info.url) throw new Error("yt-dlp returned no URL");
    const expire = Number(new URL(info.url).searchParams.get("expire")) * 1000;
    return {
      u: info.url,
      t: type,
      l: info.filesize || null,
      d: info.duration || null,
      e: expire || Date.now() + 5 * 60 * 60 * 1000,
    };
  } catch (error) {
    if (error.status === 422) throw error;
    // yt-dlp can append help text after the line describing the failure.
    const message = error.stderr || error.message;
    if (BOT_CHECK.test(message)) {
      throw Object.assign(new Error("YouTube bot check"), { status: 503 });
    }
    if (unplayable(message)) {
      throw Object.assign(new Error("track unavailable"), { status: 403 });
    }
    if (cookieFile) {
      console.warn(
        `music: cookie lookup failed for ${id} (${error.code || "yt-dlp"})`,
      );
      throw Object.assign(new Error("cookie lookup failed"), { status: 503 });
    }
    throw error;
  } finally {
    if (directory) {
      await fsp.rm(directory, { recursive: true, force: true }).catch(() => {
        console.warn("music: failed to remove temporary cookie directory");
      });
    }
  }
}

async function resolveFresh(id, quality, signal, onStart) {
  await slot(signal, onStart);
  try {
    const cookieFile = process.env.YTDLP_COOKIES;
    const windowEnd = cookiesUntil;
    const preferCookies = cookieFile && Date.now() < windowEnd;
    try {
      return await lookup(id, quality, preferCookies ? cookieFile : undefined);
    } catch (error) {
      if (error.status !== 503) throw error;
      if (preferCookies) {
        // A missing or expired jar should not block anonymous playback.
        if (cookiesUntil === windowEnd) cookiesUntil = 0;
        return await lookup(id, quality);
      }
      console.warn(`music: YouTube bot check for ${id}`);
      if (!cookieFile) throw error;
    }
    const stream = await lookup(id, quality, cookieFile);
    if (Date.now() >= cookiesUntil) {
      cookiesUntil = Date.now() + COOKIE_WINDOW;
      console.info("music: using cookies for 30 minutes");
    }
    return stream;
  } finally {
    release();
  }
}

// Kept songs live on disk as audio/<id>.<quality> (services/music/store.js).
const keptName = (id, quality) => `${id}.${quality}`;

export function keptAudio(id, quality) {
  if (!FORMATS[quality]) return Promise.resolve(null);
  return store.findFile("audio", keptName(id, quality));
}

const refused = (error) => /^upstream (?:403|410)$/.test(error.message);
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms).unref());

// Downloads a song that was just played, in the background. Whole-file
// requests are fast as an open range (see relayMedia in routes/music.js).
// googlevideo refuses some requests at random, so a refusal is tried again
// with the same URL, then once with a fresh one.
async function keep(id, quality, payload) {
  const fetchInto = (url) =>
    store.download(
      "audio",
      keptName(id, quality),
      url,
      { "User-Agent": "Mozilla/5.0", Range: "bytes=0-" },
      { id, type: payload.t, duration: payload.d, played: true },
    );
  try {
    try {
      await fetchInto(payload.u);
      return;
    } catch (error) {
      if (!refused(error)) throw error;
    }
    await pause(2000);
    try {
      await fetchInto(payload.u);
      return;
    } catch (error) {
      if (!refused(error)) throw error;
    }
    // A fresh lookup only uses a free slot; listeners come first.
    if (running >= MAX_RESOLVING || waiting.length) {
      throw new Error("upstream 403, no free lookup for a retry");
    }
    const fresh = await resolveFresh(id, quality);
    if (fresh.kept) return;
    await fetchInto(fresh.u);
  } catch (error) {
    console.warn(`music: keeping ${id} failed: ${error.message}`);
  }
}

// Whether googlevideo refuses this URL. A refused one mostly stays refused,
// while a fresh lookup's works. Anything unclear counts as not refused.
async function isRefused(url, signal) {
  const timeout = AbortSignal.timeout(CHECK_TIMEOUT);
  try {
    const res = await fetch(url, {
      headers: { "User-Agent": "Mozilla/5.0", Range: "bytes=0-1" },
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    res.body?.cancel().catch(() => {});
    return res.status === 403 || res.status === 410;
  } catch {
    return false;
  }
}

function awaitEntry(entry, signal) {
  if (signal?.aborted) return Promise.reject(abortError());
  entry.subscribers++;
  return new Promise((resolve, reject) => {
    let done = false;
    const cleanup = () => {
      if (done) return false;
      done = true;
      signal?.removeEventListener("abort", onAbort);
      entry.subscribers--;
      return true;
    };
    const onAbort = () => {
      if (!cleanup()) return;
      if (entry.queued && entry.subscribers === 0) {
        entry.queueAbort.abort();
      }
      reject(abortError());
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    entry.promise.then(
      (value) => {
        if (cleanup()) resolve(value);
      },
      (error) => {
        if (cleanup()) reject(error);
      },
    );
  });
}

// Where a song's audio is: kept on this server's disk ({kept: true}), or a
// googlevideo URL ({kept: false, url, expires}). `quality` is the one found: a
// song kept only at normal quality answers a saver request too, rather than
// being downloaded again. Never sent to the browser as is; routes/music.js
// turns it into a ticket. `ahead` is a song about to be needed: there is time
// to check its URL and replace a refused one before the listener gets to it.
export async function resolveSource(
  id,
  { quality = "saver", fresh = false, ahead = false, signal, who } = {},
) {
  if (signal?.aborted) throw abortError();
  if (!FORMATS[quality]) quality = "saver";
  // Every source asked for is a play, for the disk cache's expiry and its
  // permanent songs.
  store.play("audio", id, who);
  let kept = await keptAudio(id, quality);
  if (!kept && quality === "saver") {
    kept = await keptAudio(id, "normal");
    if (kept) quality = "normal";
  }
  if (signal?.aborted) throw abortError();
  if (kept) {
    if (kept.duration >= MAX_SECONDS) throw unsupported();
    kept = await store.repairAudio(keptName(id, quality), kept);
    if (signal?.aborted) throw abortError();
    return {
      kept: true,
      quality,
      mime: kept.type,
      duration: kept.duration ?? null,
    };
  }
  const key = `${quality}:${id}`;
  let entry = fresh ? undefined : resolved.get(key);
  if (!entry) {
    if (running >= MAX_RESOLVING && waiting.length >= MAX_QUEUE) {
      throw busyError("resolution queue full");
    }
    const queueAbort = new AbortController();
    entry = { promise: null, queueAbort, subscribers: 0, queued: true };
    entry.promise = resolveFresh(id, quality, queueAbort.signal, () => {
      entry.queued = false;
    });
    // Queue time and a cookie retry can span more than one process timeout.
    // Only the latest lookup may update the entry after a fresh request.
    resolved.set(key, entry, Infinity);
    // A URL stays valid until it expires; stop handing it out a while
    // before, so a song started late does not die halfway.
    entry.promise.then(
      (p) => {
        entry.queued = false;
        if (resolved.get(key) !== entry) return;
        if (p.kept) return resolved.delete(key);
        const ttl = Math.max(60_000, p.e - Date.now() - 60 * 60 * 1000);
        resolved.set(key, entry, ttl);
      },
      () => {
        entry.queued = false;
        if (resolved.get(key) === entry) resolved.delete(key);
      },
    );
  }
  const payload = await awaitEntry(entry, signal);
  if (payload.kept) {
    return { kept: true, quality, mime: payload.t, duration: payload.d };
  }
  if (ahead && (await isRefused(payload.u, signal))) {
    if (signal?.aborted) throw abortError();
    return resolveSource(id, { quality, fresh: true, signal, who });
  }
  if (payload.l <= store.MAX_AUDIO_BYTES) keep(id, quality, payload);
  return {
    kept: false,
    quality,
    url: payload.u,
    size: payload.l,
    mime: payload.t,
    duration: payload.d,
    expires: payload.e,
  };
}

// --- keeping yt-dlp current ------------------------------------------------

// YouTube changes often and yt-dlp follows within days, so the bundled copy
// updates itself once a day. Only one pm2 worker does it.
export function startSelfUpdate(log = console) {
  const instance = process.env.NODE_APP_INSTANCE;
  if (instance && instance !== "0") return;
  if (ytdlpPath() !== BUNDLED_YTDLP) return;
  const update = () =>
    runCommand(process.execPath, [SETUP_YTDLP], 150_000).then(
      (out) => {
        const line = out.trim().split("\n").pop();
        if (/updated|installed/i.test(line)) log.info?.(`yt-dlp: ${line}`);
      },
      (e) => log.warn?.(`yt-dlp update failed: ${e.message}`),
    );
  setTimeout(update, 60 * 1000).unref();
  setInterval(update, UPDATE_EVERY).unref();
}
