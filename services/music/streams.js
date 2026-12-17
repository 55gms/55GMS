// Audio for the music player. yt-dlp resolves a YouTube id to a googlevideo
// URL (its clients get URLs that serve the whole file without a proof-of-
// origin token, which youtubei.js's do not), and the server relays that URL:
// googlevideo URLs only work from the IP that asked for them.
//
// The browser never sees the URL. It gets /api/music/media/<token>, where the
// token is the URL encrypted with a key only the server has, so every pm2
// worker can stream it without asking yt-dlp again, and nobody can turn the
// relay at an address of their own choosing.
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import { TtlCache } from "./cache.js";
import * as store from "./store.js";

const ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
export const BUNDLED_YTDLP = path.join(ROOT, "bin", "yt-dlp");

const RESOLVE_TIMEOUT = 45 * 1000;
const MAX_RESOLVING = 4;
const UPDATE_EVERY = 24 * 60 * 60 * 1000;

// Formats in order of preference. 140 is AAC in MP4 (~128 kbps), which every
// browser plays; the saver picks the small Opus or AAC streams.
const FORMATS = {
  normal: "140/bestaudio[ext=m4a]/bestaudio",
  saver: "139/249/250/worstaudio[ext=m4a]/worstaudio",
};

export function ytdlpPath() {
  if (process.env.YTDLP_PATH) return process.env.YTDLP_PATH;
  if (fs.existsSync(BUNDLED_YTDLP)) return BUNDLED_YTDLP;
  return "yt-dlp";
}

// --- tokens ----------------------------------------------------------------

const KEY = crypto
  .createHash("sha256")
  .update(
    "gms-music-stream:" +
      (process.env.MUSIC_SECRET || process.env.ADMIN_TOKEN_SECRET || "55gms"),
  )
  .digest();

function seal(payload) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", KEY, iv);
  const body = Buffer.concat([
    cipher.update(zlib.deflateRawSync(JSON.stringify(payload))),
    cipher.final(),
  ]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64url");
}

export function openToken(token) {
  try {
    const raw = Buffer.from(token, "base64url");
    if (raw.length < 29) return null;
    const decipher = crypto.createDecipheriv(
      "aes-256-gcm",
      KEY,
      raw.subarray(0, 12),
    );
    decipher.setAuthTag(raw.subarray(12, 28));
    const plain = Buffer.concat([
      decipher.update(raw.subarray(28)),
      decipher.final(),
    ]);
    const payload = JSON.parse(zlib.inflateRawSync(plain).toString());
    const url = new URL(payload.u);
    // Belt and braces: even a token sealed with a leaked key only reaches
    // YouTube's media hosts.
    if (
      url.protocol !== "https:" ||
      !/(^|\.)googlevideo\.com$/.test(url.hostname)
    ) {
      return null;
    }
    return payload;
  } catch {
    return null;
  }
}

// --- resolving -------------------------------------------------------------

const resolved = new TtlCache(3000);
let running = 0;
const waiting = [];

async function slot() {
  if (running < MAX_RESOLVING) {
    running++;
    return;
  }
  await new Promise((resolve) => waiting.push(resolve));
  running++;
}

function release() {
  running--;
  waiting.shift()?.();
}

function runYtdlp(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(ytdlpPath(), args, {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), RESOLVE_TIMEOUT);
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
            new Error(err.trim().split("\n").pop() || `yt-dlp exited ${code}`),
            { stderr: err },
          ),
        );
    });
  });
}

// Errors yt-dlp reports for a video nobody can play from here; the client
// answers a 403 by asking for another upload of the song.
const UNPLAYABLE =
  /unavailable|private video|sign in to confirm your age|age-restricted|not available in your country|blocked it|removed|members-only|copyright/i;

const BOT_CHECK = /not a bot|sign in to confirm you.re not/i;

// YTDLP_COOKIES points yt-dlp at a Netscape cookies file from a throwaway
// Google account, for when YouTube starts asking this server to sign in.
function extraArgs() {
  return process.env.YTDLP_COOKIES
    ? ["--cookies", process.env.YTDLP_COOKIES]
    : [];
}

async function resolveFresh(id, quality) {
  await slot();
  try {
    const out = await runYtdlp([
      ...extraArgs(),
      "--no-warnings",
      "--no-playlist",
      "--no-progress",
      "-f",
      FORMATS[quality],
      "--print",
      "%(.{url,ext,acodec,filesize,duration})j",
      "--",
      id,
    ]);
    const info = JSON.parse(out.trim().split("\n").pop());
    if (!info.url) throw new Error("yt-dlp returned no URL");
    const expire = Number(new URL(info.url).searchParams.get("expire")) * 1000;
    return {
      u: info.url,
      t: info.ext === "webm" ? "audio/webm" : "audio/mp4",
      l: info.filesize || null,
      d: info.duration || null,
      e: expire || Date.now() + 5 * 60 * 60 * 1000,
    };
  } catch (error) {
    if (BOT_CHECK.test(error.message)) {
      // YouTube wants this server's IP to sign in. Kept songs still play;
      // see "Bot checks" in docs/music.md.
      console.warn(`music: YouTube bot check for ${id}: ${error.message}`);
      error.status = 503;
    } else if (UNPLAYABLE.test(error.message)) error.status = 403;
    throw error;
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

// Downloads a song that has become popular, in the background. Whole-file
// requests are fast as an open range (see relayMedia in routes/music.js).
function keep(id, quality, payload) {
  store
    .download(
      "audio",
      keptName(id, quality),
      payload.u,
      { "User-Agent": "Mozilla/5.0", Range: "bytes=0-" },
      { id, type: payload.t, duration: payload.d },
    )
    .catch((error) =>
      console.warn(`music: keeping ${id} failed: ${error.message}`),
    );
}

export async function resolveSource(
  id,
  { quality = "normal", fresh = false } = {},
) {
  if (!FORMATS[quality]) quality = "normal";
  const kept = await keptAudio(id, quality);
  if (kept) {
    return {
      protocol: "progressive",
      url: `/api/music/audio/${id}/${quality}`,
      mime: kept.type,
      duration: kept.duration ?? null,
    };
  }
  const popular = store.hit(`audio:${quality}:${id}`);
  const key = `${quality}:${id}`;
  let pending = fresh ? undefined : resolved.get(key);
  if (!pending) {
    pending = resolveFresh(id, quality);
    // A token stays valid until its URL expires; stop handing it out a while
    // before, so a song started late does not die halfway.
    pending.then(
      (p) =>
        resolved.set(
          key,
          pending,
          Math.max(60_000, p.e - Date.now() - 60 * 60 * 1000),
        ),
      () => resolved.delete(key),
    );
    resolved.set(key, pending, RESOLVE_TIMEOUT);
  }
  const payload = await pending;
  if (await popular) keep(id, quality, payload);
  return {
    protocol: "progressive",
    url: `/api/music/media/${seal(payload)}`,
    mime: payload.t,
    duration: payload.d,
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
    runYtdlp(["-U"]).then(
      (out) => {
        const line = out.trim().split("\n").pop();
        if (/updated/i.test(line)) log.info?.(`yt-dlp: ${line}`);
      },
      (e) => log.warn?.(`yt-dlp update failed: ${e.message}`),
    );
  setTimeout(update, 60 * 1000).unref();
  setInterval(update, UPDATE_EVERY).unref();
}
