// Lyrics: synced lines from LRCLIB (lrclib.net) where it has them, else
// plain text from LRCLIB or YouTube Music.
import * as ytmusic from "./ytmusic.js";

const USER_AGENT = "55GMS-music/1.0 (+https://55gms.com)";

// "[mm:ss.xx] text" lines into [{time (seconds), text}], sorted. A line with
// several stamps appears once per stamp; blank lines are kept as "".
export function parseLrc(text) {
  const lines = [];
  for (const raw of String(text ?? "").split(/\r?\n/)) {
    const stamps = [
      ...raw.matchAll(/\[(\d{1,3}):(\d{1,2}(?:[.:]\d{1,3})?)\]/g),
    ];
    if (!stamps.length) continue;
    const body = raw.replace(/\[[^\]]*\]/g, "").trim();
    for (const [, min, sec] of stamps) {
      lines.push({
        time:
          Math.round(
            (Number(min) * 60 + Number(sec.replace(":", "."))) * 1000,
          ) / 1000,
        text: body,
      });
    }
  }
  return lines.sort((a, b) => a.time - b.time);
}

async function lrclib(path, params) {
  const url = new URL(`https://lrclib.net/api/${path}`);
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== "") url.searchParams.set(k, v);
  }
  const response = await fetch(url, {
    headers: { "User-Agent": USER_AGENT, Accept: "application/json" },
    signal: AbortSignal.timeout(8000),
  });
  if (response.status === 404) return null;
  if (!response.ok) {
    throw Object.assign(new Error(`lrclib ${response.status}`), {
      status: 502,
    });
  }
  return response.json();
}

function fromLrclib(entry) {
  if (!entry) return null;
  const synced = entry.syncedLyrics ? parseLrc(entry.syncedLyrics) : null;
  const plain = entry.plainLyrics?.trim() || null;
  if (!synced?.length && !plain) return null;
  return {
    synced: synced?.length ? synced : null,
    plain,
    source: "lrclib",
  };
}

// `{synced, plain, source}`, kept on disk with the track's data. `lyrics`
// repeats the text for the old player, which reads only that.
export async function lyricsFor(id) {
  const found = await ytmusic.kept(`v3:lyrics:${id}`, DAY, () => lookup(id));
  return {
    ...found,
    lyrics:
      found.plain ?? (found.synced?.map((l) => l.text).join("\n") || null),
  };
}

const DAY = 24 * 60 * 60 * 1000;

// Uses the catalogue-checked track (title, artist, album, duration).
async function lookup(id) {
  const t = await ytmusic.track(id);
  const artist = t.artists?.[0]?.name || t.artist;
  let found = null;
  let failed = null;
  if (t.title && artist) {
    try {
      found = fromLrclib(
        await lrclib("get", {
          track_name: t.title,
          artist_name: artist,
          album_name: t.album,
          duration: t.duration || undefined,
        }),
      );
      if (!found?.synced) {
        const results = await lrclib("search", {
          track_name: t.title,
          artist_name: artist,
        });
        const close = (results ?? []).find(
          (r) =>
            r.syncedLyrics &&
            (!t.duration ||
              !r.duration ||
              Math.abs(r.duration - t.duration) <= 3),
        );
        found = fromLrclib(close) ?? found;
      }
    } catch (error) {
      failed = error;
    }
  }
  if (found) return found;
  const yt = await ytmusic.lyrics(id).catch((error) => {
    throw failed ?? error;
  });
  if (yt.lyrics) return { synced: null, plain: yt.lyrics, source: "youtube" };
  // A failed LRCLIB lookup is not an answer, so it is not cached.
  if (failed) throw failed;
  return { synced: null, plain: null, source: null };
}
