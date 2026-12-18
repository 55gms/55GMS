// Reading a shared playlist or album link from another music service, for the
// Music page's Import (docs/music.md, "Importing from other services"). Each
// reader asks that service's own public web endpoints, the ones its web player
// or embed uses, with no account and nothing about the 55GMS user. Only the
// hosts below are ever fetched; a short link is followed only while every hop
// stays on them.
import crypto from "node:crypto";
import { TtlCache } from "./cache.js";
import * as ytmusic from "./ytmusic.js";

const BROWSER_UA =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";
const MAX_TRACKS = 5000;
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

const fail = (status, code) => Object.assign(new Error(code), { status, code });

// Hosts a link may name or redirect through.
const HOSTS = [
  "open.spotify.com",
  "play.spotify.com",
  "spotify.link",
  "spotify.app.link",
  "music.apple.com",
  "itunes.apple.com",
  "geo.music.apple.com",
  "embed.music.apple.com",
  "www.youtube.com",
  "youtube.com",
  "m.youtube.com",
  "music.youtube.com",
  "youtu.be",
  "www.deezer.com",
  "deezer.com",
  "link.deezer.com",
  "deezer.page.link",
  "tidal.com",
  "listen.tidal.com",
  "www.tidal.com",
  "soundcloud.com",
  "m.soundcloud.com",
  "www.soundcloud.com",
  "on.soundcloud.com",
];
const SHORT_HOSTS = new Set([
  "spotify.link",
  "spotify.app.link",
  "link.deezer.com",
  "deezer.page.link",
  "on.soundcloud.com",
]);

async function get(url, { headers = {}, as = "json", timeout = 12000 } = {}) {
  const response = await fetch(url, {
    headers: { "User-Agent": BROWSER_UA, ...headers },
    redirect: "follow",
    signal: AbortSignal.timeout(timeout),
  });
  if (response.status === 404 || response.status === 400)
    throw fail(404, "not_found");
  if (response.status === 401 || response.status === 403)
    throw Object.assign(fail(403, "private"), { upstream: response.status });
  if (!response.ok) throw fail(502, "upstream_failed");
  return as === "text" ? response.text() : response.json();
}

// A short link's destination, hop by hop, never leaving HOSTS.
async function unshorten(url) {
  let current = url;
  for (let hop = 0; hop < 5; hop++) {
    if (!SHORT_HOSTS.has(current.hostname)) return current;
    const response = await fetch(current, {
      headers: { "User-Agent": BROWSER_UA },
      redirect: "manual",
      signal: AbortSignal.timeout(8000),
    });
    let next = response.headers.get("location");
    if (!next && response.ok) {
      // Some short links answer with a page that names the target.
      const html = await response.text();
      next =
        html.match(/<meta property="og:url" content="([^"]+)"/)?.[1] ??
        html.match(/href="(https:\/\/[^"]+)"/)?.[1];
    }
    if (!next) throw fail(404, "not_found");
    const target = new URL(next, current);
    if (target.protocol !== "https:" || !HOSTS.includes(target.hostname))
      throw fail(400, "unsupported");
    current = target;
  }
  throw fail(400, "unsupported");
}

// --- link → {provider, kind, id} --------------------------------------------------

export function parseLink(input) {
  const raw = String(input ?? "").trim();
  const uri = raw.match(/^spotify:(playlist|album):([A-Za-z0-9]{22})$/);
  if (uri) return { provider: "spotify", kind: uri[1], id: uri[2] };
  let url;
  try {
    url = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
  } catch {
    throw fail(400, "bad_link");
  }
  const host = url.hostname.toLowerCase();
  if (!HOSTS.includes(host)) {
    if (/(^|\.)amazon\.|amzn\.|music\.amazon/.test(host))
      throw fail(400, "amazon");
    throw fail(400, "unsupported");
  }
  const parts = url.pathname.split("/").filter(Boolean);
  if (SHORT_HOSTS.has(host)) return { short: url };

  if (/spotify\.com$/.test(host)) {
    const i = parts.findIndex((p) => p === "playlist" || p === "album");
    const id = parts[i + 1];
    if (i >= 0 && /^[A-Za-z0-9]{22}$/.test(id ?? ""))
      return { provider: "spotify", kind: parts[i], id };
  }
  if (/apple\.com$/.test(host)) {
    const i = parts.findIndex((p) => p === "playlist" || p === "album");
    const id = parts[i + 2] ?? parts[i + 1];
    const storefront = /^[a-z]{2}$/.test(parts[0] ?? "") ? parts[0] : "us";
    if (i >= 0 && /^(pl\.[\w-]{8,64}|\d{4,15})$/.test(id ?? ""))
      return { provider: "apple", kind: parts[i], id, storefront };
  }
  if (/youtube\.com$|youtu\.be$/.test(host)) {
    const list = url.searchParams.get("list");
    if (list && /^[\w-]{10,64}$/.test(list) && !/^RD/.test(list))
      return { provider: "youtube", kind: "playlist", id: list };
    if (parts[0] === "browse" && /^MPREb_[\w-]{4,40}$/.test(parts[1] ?? ""))
      return { provider: "youtube", kind: "album", id: parts[1] };
    if (list?.startsWith("RD")) throw fail(400, "mix");
  }
  if (/deezer\.com$/.test(host)) {
    const i = parts.findIndex((p) => p === "playlist" || p === "album");
    if (i >= 0 && /^\d{1,15}$/.test(parts[i + 1] ?? ""))
      return { provider: "deezer", kind: parts[i], id: parts[i + 1] };
  }
  if (/tidal\.com$/.test(host)) {
    const i = parts.findIndex((p) => p === "playlist" || p === "album");
    const id = parts[i + 1] ?? "";
    if (i >= 0 && parts[i] === "playlist" && /^[0-9a-f-]{36}$/i.test(id))
      return { provider: "tidal", kind: "playlist", id: id.toLowerCase() };
    if (i >= 0 && parts[i] === "album" && /^\d{1,15}$/.test(id))
      return { provider: "tidal", kind: "album", id };
  }
  if (/soundcloud\.com$/.test(host)) {
    if (parts.length >= 3 && parts[1] === "sets")
      return {
        provider: "soundcloud",
        kind: "playlist",
        id: `${parts[0]}/sets/${parts[2]}`.toLowerCase(),
      };
  }
  throw fail(400, "unsupported");
}

// --- shared shapes -------------------------------------------------------------------

const clip = (value, max = 300) => String(value ?? "").slice(0, max);

// A song as the import's match step takes it: title, artists, album, length
// in seconds, ISRC when the service gives one. `track` is a song already on
// YouTube Music (YouTube links), kept as it is.
function song({ title, artists, album, duration, isrc, track }) {
  const names = (Array.isArray(artists) ? artists : [artists])
    .map((a) => clip(a, 200).trim())
    .filter(Boolean)
    .slice(0, 10);
  return {
    title: clip(title).trim(),
    artist: names.join(", "),
    artists: names,
    album: clip(album).trim(),
    duration: Math.max(0, Math.round(Number(duration) || 0)),
    isrc: /^[A-Z]{2}[A-Z0-9]{3}\d{7}$/i.test(isrc ?? "")
      ? isrc.toUpperCase()
      : null,
    ...(track ? { track } : {}),
  };
}

// --- Spotify -------------------------------------------------------------------------

// The embed page carries the list's first 100 songs and an anonymous web
// token; the web player's own query pages through the rest.
const SPOTIFY_PLAYLIST_QUERY =
  "19ff1327c29e99c208c86d7a9d8f1929cfdf3d3202a0ff4253c821f1901aa94d";

async function spotifyEmbed(kind, id) {
  const html = await get(`https://open.spotify.com/embed/${kind}/${id}`, {
    as: "text",
  });
  const json = html.match(
    /<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/,
  )?.[1];
  if (!json) throw fail(502, "upstream_failed");
  const state = JSON.parse(json)?.props?.pageProps?.state;
  const entity = state?.data?.entity;
  if (!entity) throw fail(404, "not_found");
  return { entity, token: state?.settings?.session?.accessToken };
}

function spotifyImage(sources) {
  const list = Array.isArray(sources) ? sources : [];
  return (
    list.reduce((a, b) => ((b?.width || 0) > (a?.width || 0) ? b : a), list[0])
      ?.url ?? ""
  );
}

async function spotifyPage(token, id, offset) {
  const response = await fetch(
    "https://api-partner.spotify.com/pathfinder/v2/query",
    {
      method: "POST",
      headers: {
        "User-Agent": BROWSER_UA,
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        operationName: "fetchPlaylist",
        variables: {
          uri: `spotify:playlist:${id}`,
          offset,
          limit: 100,
          enableWatchFeedEntrypoint: false,
        },
        extensions: {
          persistedQuery: { version: 1, sha256Hash: SPOTIFY_PLAYLIST_QUERY },
        },
      }),
      signal: AbortSignal.timeout(12000),
    },
  );
  if (!response.ok) throw fail(502, "upstream_failed");
  const content = (await response.json())?.data?.playlistV2?.content;
  if (!content) throw fail(502, "upstream_failed");
  return {
    total: Number(content.totalCount) || 0,
    songs: (content.items ?? [])
      .map((x) => x?.itemV2?.data)
      .filter((t) => t?.__typename === "Track" || t?.name)
      .map((t) =>
        song({
          title: t.name,
          artists: (t.artists?.items ?? []).map((a) => a?.profile?.name),
          album: t.albumOfTrack?.name,
          duration: (t.trackDuration?.totalMilliseconds ?? 0) / 1000,
        }),
      ),
  };
}

async function readSpotify({ kind, id }) {
  const { entity, token } = await spotifyEmbed(kind, id);
  const first = (entity.trackList ?? []).map((t) =>
    song({
      title: t.title,
      artists: String(t.subtitle ?? "").split(/,\s*/),
      album: kind === "album" ? entity.name : "",
      duration: (t.duration ?? 0) / 1000,
    }),
  );
  let songs = first;
  if (kind === "playlist" && token && first.length >= 100) {
    // The embed stops at 100; the web player's query has them all.
    try {
      const all = [];
      let total = Infinity;
      for (let offset = 0; offset < Math.min(total, MAX_TRACKS);) {
        const page = await spotifyPage(token, id, offset);
        total = page.total;
        if (!page.songs.length) break;
        all.push(...page.songs);
        offset += 100;
      }
      if (all.length > first.length) songs = all;
    } catch {
      // The first 100 are better than nothing.
    }
  }
  return {
    name: entity.name || entity.title,
    owner: entity.subtitle ?? "",
    image: spotifyImage(entity.coverArt?.sources),
    songs,
  };
}

// --- Apple Music ---------------------------------------------------------------------

// Apple's web player signs its catalogue requests with a public token kept in
// its script bundle.
let appleToken = null; // {value, at}

async function appleTokens(pageHtml) {
  if (appleToken && Date.now() - appleToken.at < 12 * HOUR)
    return [appleToken.value];
  const html =
    pageHtml ??
    (await get("https://music.apple.com/us/browse", { as: "text" }));
  const script = html.match(/\/assets\/index[~\w-]*\.js/)?.[0];
  if (!script) throw fail(502, "upstream_failed");
  const js = await get(`https://music.apple.com${script}`, {
    as: "text",
    timeout: 20000,
  });
  return [...new Set(js.match(/eyJ[\w-]{20,}\.[\w-]{20,}\.[\w-]{20,}/g) ?? [])];
}

async function appleGet(path, tokens) {
  let lastError = fail(502, "upstream_failed");
  for (const token of tokens) {
    try {
      const json = await get(`https://amp-api.music.apple.com${path}`, {
        headers: {
          Authorization: `Bearer ${token}`,
          Origin: "https://music.apple.com",
        },
      });
      appleToken = {
        value: token,
        at: appleToken?.value === token ? appleToken.at : Date.now(),
      };
      return json;
    } catch (error) {
      lastError = error;
      if (error.code === "not_found") throw error;
      if (appleToken?.value === token) appleToken = null;
    }
  }
  throw lastError;
}

function appleImage(artwork) {
  return artwork?.url
    ? artwork.url
        .replace("{w}", "600")
        .replace("{h}", "600")
        .replace("{f}", "jpg")
    : "";
}

async function readApple({ kind, id, storefront }) {
  let tokens;
  try {
    tokens = await appleTokens();
  } catch {
    tokens = await appleTokens(
      await get(`https://music.apple.com/${storefront}/${kind}/x/${id}`, {
        as: "text",
      }),
    );
  }
  const type = kind === "album" ? "albums" : "playlists";
  const head = await appleGet(
    `/v1/catalog/${storefront}/${type}/${encodeURIComponent(id)}`,
    tokens,
  );
  const item = head?.data?.[0];
  if (!item) throw fail(404, "not_found");
  const attrs = item.attributes ?? {};
  const rows = [...(item.relationships?.tracks?.data ?? [])];
  let next = item.relationships?.tracks?.next;
  while (next && rows.length < MAX_TRACKS) {
    const page = await appleGet(
      `${next}${next.includes("?") ? "&" : "?"}limit=100`,
      tokens,
    );
    rows.push(...(page?.data ?? []));
    next = page?.next;
  }
  return {
    name: attrs.name,
    owner: attrs.curatorName ?? attrs.artistName ?? "",
    image: appleImage(attrs.artwork),
    songs: rows
      .filter((r) => r?.attributes?.name)
      .map(({ attributes: t }) =>
        song({
          title: t.name,
          artists: t.artistName,
          album: t.albumName,
          duration: (t.durationInMillis ?? 0) / 1000,
          isrc: t.isrc,
        }),
      ),
  };
}

// --- YouTube and YouTube Music -------------------------------------------------------

async function readYoutube({ kind, id }) {
  if (kind === "album") {
    const data = await ytmusic.album(id);
    return {
      name: data.album?.title,
      owner: data.album?.artist,
      image: "",
      cover: data.album?.cover,
      songs: (data.tracks ?? []).map((t) =>
        song({ ...t, artists: t.artist, track: t }),
      ),
    };
  }
  const data = await ytmusic.playlistAll(id, MAX_TRACKS);
  return {
    name: data.title,
    owner: data.subtitle,
    image: data.image,
    cover: data.tracks[0]?.cover,
    songs: data.tracks.map((t) => song({ ...t, artists: t.artist, track: t })),
  };
}

// --- Deezer --------------------------------------------------------------------------

async function readDeezer({ kind, id }) {
  const head = await get(`https://api.deezer.com/${kind}/${id}`);
  if (head?.error) {
    throw head.error.code === 800
      ? fail(404, "not_found")
      : fail(403, "private");
  }
  const rows = [];
  for (let index = 0; rows.length < MAX_TRACKS; index += 100) {
    const page = await get(
      `https://api.deezer.com/${kind}/${id}/tracks?limit=100&index=${index}`,
    );
    if (page?.error) break;
    rows.push(...(page?.data ?? []));
    if (!page?.next || !page?.data?.length) break;
  }
  return {
    name: head.title,
    owner: head.creator?.name ?? head.artist?.name ?? "",
    image: head.picture_xl ?? head.cover_xl ?? "",
    songs: rows.map((t) =>
      song({
        title: t.title,
        artists: t.artist?.name,
        album: t.album?.title ?? (kind === "album" ? head.title : ""),
        duration: t.duration,
        isrc: t.isrc,
      }),
    ),
  };
}

// --- TIDAL ---------------------------------------------------------------------------

// The token TIDAL's own web embeds use.
const TIDAL_TOKEN = "CzET4vdadNUFQ5JU";

function tidalImage(uuid) {
  return /^[0-9a-f-]{36}$/i.test(uuid ?? "")
    ? `https://resources.tidal.com/images/${uuid.replace(/-/g, "/")}/640x640.jpg`
    : "";
}

async function readTidal({ kind, id }) {
  const headers = { "x-tidal-token": TIDAL_TOKEN };
  const type = kind === "album" ? "albums" : "playlists";
  const head = await get(
    `https://api.tidal.com/v1/${type}/${id}?countryCode=US`,
    { headers },
  );
  const rows = [];
  for (let offset = 0; rows.length < MAX_TRACKS; offset += 100) {
    const page = await get(
      `https://api.tidal.com/v1/${type}/${id}/tracks?countryCode=US&limit=100&offset=${offset}`,
      { headers },
    );
    rows.push(...(page?.items ?? []));
    if (!page?.items?.length || rows.length >= (page.totalNumberOfItems ?? 0))
      break;
  }
  return {
    name: head.title,
    owner: head.creator?.name ?? head.artist?.name ?? "",
    image: tidalImage(head.squareImage ?? head.image ?? head.cover),
    songs: rows.map((t) =>
      song({
        title: t.version ? `${t.title} (${t.version})` : t.title,
        artists: (t.artists ?? []).map((a) => a.name),
        album: t.album?.title,
        duration: t.duration,
        isrc: t.isrc,
      }),
    ),
  };
}

// --- SoundCloud ----------------------------------------------------------------------

let soundcloudId = null; // {value, at}

async function soundcloudClientId(force = false) {
  if (!force && soundcloudId && Date.now() - soundcloudId.at < 12 * HOUR)
    return soundcloudId.value;
  const html = await get("https://soundcloud.com/discover", { as: "text" });
  const scripts =
    html.match(/https:\/\/a-v2\.sndcdn\.com\/assets\/[\w-]+\.js/g) ?? [];
  for (const src of scripts.reverse()) {
    const js = await get(src, { as: "text" }).catch(() => "");
    const id = js.match(/client_id:"([A-Za-z0-9]{20,40})"/)?.[1];
    if (id) {
      soundcloudId = { value: id, at: Date.now() };
      return id;
    }
  }
  throw fail(502, "upstream_failed");
}

async function soundcloudGet(path, retry = true) {
  const id = await soundcloudClientId();
  try {
    return await get(
      `https://api-v2.soundcloud.com${path}${path.includes("?") ? "&" : "?"}client_id=${id}`,
    );
  } catch (error) {
    if (retry && error.code === "private" && error.upstream === 401) {
      await soundcloudClientId(true);
      return soundcloudGet(path, false);
    }
    throw error;
  }
}

// SoundCloud titles carry upload noise: file names, bitrates, "(Official
// Audio)".
function soundcloudTitle(value) {
  return String(value ?? "")
    .replace(/\.(mp3|wav|m4a|flac)$/i, "")
    .replace(/[_ ]?\d{2,3} ?kbps/gi, "")
    .replace(
      /[([]\s*(official\s+(audio|video|music video|mv)|lyrics?(\s+video)?|audio|free download)\s*[)\]]/gi,
      "",
    )
    .replace(/\s+/g, " ")
    .trim();
}

function soundcloudSong(t) {
  let title = soundcloudTitle(t.title);
  let artist = t.publisher_metadata?.artist || "";
  let alt = null;
  // Uploads are often titled "Artist - Song", sometimes the other way round.
  const dash = title.match(/^(.{1,80}?)\s+[-–—|]\s+(.+)$/);
  if (!artist && dash) {
    [, artist, title] = dash;
    alt = song({
      title: dash[1],
      artists: dash[2],
      duration: (t.full_duration ?? t.duration ?? 0) / 1000,
    });
  }
  const out = song({
    title,
    artists: artist || t.user?.username,
    album: t.publisher_metadata?.album_title,
    duration: (t.full_duration ?? t.duration ?? 0) / 1000,
    isrc: t.publisher_metadata?.isrc,
  });
  // With no artist from the uploader, the title alone may be the song.
  out.loose = !t.publisher_metadata?.artist;
  if (alt)
    out.alt = {
      title: alt.title,
      artist: alt.artist,
      artists: alt.artists,
      duration: alt.duration,
    };
  return out;
}

async function readSoundcloud({ id }) {
  const set = await soundcloudGet(
    `/resolve?url=${encodeURIComponent(`https://soundcloud.com/${id}`)}`,
  );
  if (set?.kind !== "playlist") throw fail(404, "not_found");
  const tracks = (set.tracks ?? []).slice(0, MAX_TRACKS);
  // Past the first few, the set lists only ids: fetch those 50 at a time.
  const stubs = tracks.filter((t) => !t.title).map((t) => t.id);
  const full = new Map();
  for (let i = 0; i < stubs.length; i += 50) {
    const page = await soundcloudGet(
      `/tracks?ids=${stubs.slice(i, i + 50).join(",")}`,
    );
    for (const t of Array.isArray(page) ? page : []) full.set(t.id, t);
  }
  return {
    name: set.title,
    owner: set.user?.username ?? "",
    image: String(set.artwork_url ?? tracks[0]?.artwork_url ?? "").replace(
      "-large.",
      "-t500x500.",
    ),
    songs: tracks
      .map((t) => (t.title ? t : full.get(t.id)))
      .filter((t) => t?.title)
      .map(soundcloudSong),
  };
}

// --- entry ---------------------------------------------------------------------------

const READERS = {
  spotify: readSpotify,
  apple: readApple,
  youtube: readYoutube,
  deezer: readDeezer,
  tidal: readTidal,
  soundcloud: readSoundcloud,
};

export const PROVIDER_NAMES = {
  spotify: "Spotify",
  apple: "Apple Music",
  youtube: "YouTube Music",
  deezer: "Deezer",
  tidal: "TIDAL",
  soundcloud: "SoundCloud",
};

const read = new TtlCache(200);

// The playlist or album a link names: {provider, kind, sourceId, name, owner,
// image, songs}. Kept 15 minutes, so reading it again is free.
export async function readLink(input) {
  let link = parseLink(input);
  if (link.short) link = parseLink((await unshorten(link.short)).href);
  const sourceId = `${link.provider}:${link.kind}:${link.id}`;
  const hit = read.get(sourceId);
  if (hit) return hit;
  const value = (async () => {
    const data = await READERS[link.provider](link);
    const songs = (data.songs ?? [])
      .filter((s) => s.title)
      .slice(0, MAX_TRACKS);
    if (!songs.length) throw fail(404, "empty");
    return {
      provider: link.provider,
      providerName: PROVIDER_NAMES[link.provider],
      kind: link.kind,
      sourceId,
      name: clip(data.name || "Imported playlist", 100),
      owner: clip(data.owner, 100),
      image: /^https:\/\//.test(data.image ?? "") ? data.image : "",
      cover: data.cover || "",
      songs,
    };
  })();
  read.set(sourceId, value, 15 * MINUTE);
  value.catch(() => read.delete(sourceId));
  return value;
}

// An id for a pasted list, stable for the same songs.
export function textSourceId(songs) {
  const hash = crypto
    .createHash("sha256")
    .update(JSON.stringify(songs.map((s) => [s.title, s.artist])))
    .digest("base64url")
    .slice(0, 22);
  return `text:list:${hash}`;
}

export { song as importSong };
