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

async function lrclib(path, params, signal) {
  const url = new URL(`https://lrclib.net/api/${path}`);
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== "") url.searchParams.set(k, v);
  }
  const timeout = AbortSignal.timeout(8000);
  const response = await fetch(url, {
    headers: { "User-Agent": USER_AGENT, Accept: "application/json" },
    signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
  });
  if (response.status === 404 || response.status === 400) return null;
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

function closeDuration(entry, duration) {
  return (
    !duration || !entry.duration || Math.abs(entry.duration - duration) <= 3
  );
}

function pickSearchResult(results, duration) {
  const list = Array.isArray(results) ? results : [];
  const synced = list.find(
    (r) => r.syncedLyrics && closeDuration(r, duration),
  );
  if (synced) return fromLrclib(synced);
  const plain = list.find((r) => r.plainLyrics && closeDuration(r, duration));
  return fromLrclib(plain);
}

async function queryLrclib(t) {
  const artist = t?.artists?.[0]?.name || t?.artist;
  if (!t?.title || !artist) return { found: null, failed: null };

  // LRCLIB /api/get requires track_name, artist_name, album_name and duration.
  // When both album and duration are known, run /api/get and /api/search
  // together and cancel /api/search as soon as /api/get returns synced lines.
  if (t.album && t.duration) {
    const searchAbort = new AbortController();
    const getPromise = lrclib("get", {
      track_name: t.title,
      artist_name: artist,
      album_name: t.album,
      duration: t.duration,
    }).then(
      (entry) => ({ value: fromLrclib(entry), error: null }),
      (error) => ({ value: null, error }),
    );
    const searchPromise = lrclib(
      "search",
      { track_name: t.title, artist_name: artist },
      searchAbort.signal,
    ).then(
      (results) => ({
        value: pickSearchResult(results, t.duration),
        error: null,
      }),
      (error) => ({ value: null, error }),
    );

    const exact = await getPromise;
    if (exact.value?.synced) {
      searchAbort.abort();
      return { found: exact.value, failed: null };
    }
    const searched = await searchPromise;
    if (searched.value?.synced) {
      return { found: searched.value, failed: null };
    }
    const found = exact.value ?? searched.value ?? null;
    const failed = found ? null : (exact.error ?? searched.error ?? null);
    return { found, failed };
  }

  try {
    const results = await lrclib("search", {
      track_name: t.title,
      artist_name: artist,
    });
    return { found: pickSearchResult(results, t.duration), failed: null };
  } catch (error) {
    return { found: null, failed: error };
  }
}

function queryKey(t) {
  const artist = t?.artists?.[0]?.name || t?.artist || "";
  return `${t?.title || ""}\0${artist}\0${t?.album || ""}\0${t?.duration || 0}`;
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

// Tries fast metadata first (cached track, hint seen while normalising, or raw
// YouTube track) so synced lyrics resolve in one LRCLIB round-trip. Falls back
// to the full catalogue-checked track (Deezer/MusicBrainz) only when synced
// lyrics are not found, then to YouTube Music plain lyrics.
async function lookup(id) {
  const initial = await ytmusic.peekTrack(id);
  let { found, failed } = await queryLrclib(initial.track);

  if (!found?.synced && !initial.checked) {
    const checked = await ytmusic.track(id).catch((error) => {
      if (found) return null;
      throw error;
    });
    if (checked && queryKey(checked) !== queryKey(initial.track)) {
      const retry = await queryLrclib(checked);
      if (retry.found?.synced || (!found && retry.found)) {
        found = retry.found;
        failed = null;
      } else if (!found && retry.failed) {
        failed = failed ?? retry.failed;
      }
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
