// YouTube Music metadata for the music player: search, albums, artists,
// recommendations, charts and lyrics, normalised into the flat shapes the
// client reads. Audio is resolved separately (services/music/streams.js).
import { Innertube, Log } from "youtubei.js";
import { SEARCH_CACHE, TtlCache, cachedOnDisk } from "./cache.js";
import * as store from "./store.js";
import { matchTrack } from "./catalog.js";
import { coverPaths, rememberSource, validCover } from "./covers.js";
import { guardedFetch, orElse } from "./youtubeGuard.js";

Log.setLevel(Log.Level.NONE);

// YouTube Music's own weekly chart playlists ("Top 100 Songs ...").
const CHART_PLAYLISTS = {
  us: "PL4fGSI1pDJn6O1LS0XSdF3RyO0Rq_LDeI",
  global: "PL4fGSI1pDJn6puJdseH2Rt9sMvt9E2M4i",
};
// A session is reused for this long, then rebuilt in the background.
const SESSION_TTL = 6 * 60 * 60 * 1000;

let session = null;
let creating = null;

async function yt() {
  if (session && Date.now() - session.at < SESSION_TTL) return session.client;
  if (creating) return session?.client ?? creating;
  creating = Innertube.create({
    generate_session_locally: true,
    retrieve_player: false,
    fetch: guardedFetch,
  })
    .then((client) => {
      session = { client, at: Date.now() };
      return client;
    })
    .finally(() => {
      creating = null;
    });
  // A stale session still works while its replacement is built.
  if (session) {
    creating.catch(() => {});
    return session.client;
  }
  return creating;
}

const cache = new TtlCache(2000);

async function cached(key, ttl, load) {
  const hit = cache.get(key);
  if (hit) return hit;
  const value = Promise.resolve().then(load);
  cache.set(key, value, ttl);
  value.catch(() => cache.delete(key));
  return value;
}

// Like cached(), but the data is also kept on disk (services/music/store.js),
// and every request counts as a play there: it then outlives restarts, is
// shared by every worker, and still answers when YouTube does not. Kept data older than a week
// is refreshed in the background.
const onDisk = new Set();
const writing = new Set();

export async function kept(key, ttl, load) {
  store.play("meta", key);
  const value = await cached(key, ttl, async () => {
    const disk = await store.readJson(key);
    if (!disk) {
      onDisk.delete(key);
      return load();
    }
    if (onDisk.size > 50_000) onDisk.clear();
    onDisk.add(key);
    if (disk.age > store.META_REFRESH_AFTER) {
      Promise.resolve()
        .then(load)
        .then((fresh) => store.writeJson(key, fresh, { played: disk.played }))
        .catch(() => {});
    }
    return disk.value;
  });
  if (!onDisk.has(key) && !writing.has(key)) {
    writing.add(key);
    store
      .writeJson(key, value)
      .then((ok) => {
        if (!ok) return;
        if (onDisk.size > 50_000) onDisk.clear();
        onDisk.add(key);
      })
      .finally(() => writing.delete(key));
  }
  return value;
}

// --- normalising -----------------------------------------------------------

function text(value) {
  if (value == null) return "";
  if (typeof value === "string") return value;
  return String(value.text ?? value.toString?.() ?? "");
}

function thumbnailList(item) {
  const t = item?.thumbnails ?? item?.thumbnail;
  if (Array.isArray(t)) return t;
  if (Array.isArray(t?.contents)) return t.contents;
  return [];
}

// The largest image a YouTube item offers. Google image hosts take the size in
// the URL, so it is asked for at 1200 px.
function bestImage(item) {
  const list = thumbnailList(item);
  if (!list.length) return "";
  const best = list.reduce((a, b) => ((b.width || 0) > (a.width || 0) ? b : a));
  let url = best.url || "";
  if (url.startsWith("//")) url = `https:${url}`;
  if (/googleusercontent\.com|ggpht\.com/.test(url)) {
    url = url.replace(/=(w\d+-h\d+|s\d+)[^/?#]*$/, "=w1200-h1200-l90-rj");
  }
  return url;
}

// A cover by id (services/music/covers.js), noting where its image is.
function coverFor(kind, id, item) {
  if (!validCover(kind, id)) return { cover: "", art: "" };
  rememberSource(kind, id, bestImage(item));
  const { cover, art } = coverPaths(kind, id);
  return { cover, art };
}

function artistList(item) {
  const list = item?.artists ?? item?.authors ?? [];
  const out = list
    .filter((a) => a?.name)
    .map((a) => ({ id: a.channel_id || null, name: a.name }));
  if (!out.length) {
    const name = text(item?.author?.name ?? item?.author);
    if (name) out.push({ id: item?.author?.channel_id || null, name });
  }
  return out;
}

function seconds(duration) {
  if (typeof duration === "number") return duration;
  return duration?.seconds || 0;
}

export function normaliseTrack(item, extra = {}) {
  const id = item?.id ?? item?.video_id;
  if (!id) return null;
  let artists = artistList(item);
  if (!artists.length && extra.artist) {
    artists = [{ id: extra.artistId || null, name: extra.artist }];
  }
  const album = item?.album;
  const albumId = album?.id || extra.albumId || null;
  // A song's cover is its album's; a track with no album has its own.
  const { cover, art } = validCover("album", albumId)
    ? coverFor("album", albumId, item)
    : coverFor("track", id, item);
  const track = {
    id,
    title: text(item.title ?? item.name),
    artist: artists.map((a) => a.name).join(", ") || extra.artist || "",
    artistId: artists[0]?.id || extra.artistId || null,
    artists,
    album: text(album?.name ?? album) || extra.album || "",
    albumId,
    duration: seconds(item.duration),
    cover,
    art,
    explicit: (item.badges || []).some((b) =>
      /explicit/i.test(b?.icon_type || b?.label || ""),
    ),
    videoType: videoType(item),
    stream: `/api/music/source/${id}`,
  };
  rememberTrack(track);
  return track;
}

// "song" for the audio-only upload of a release (YouTube's ATV type), "video"
// for a music video, a fan upload or any other video.
function videoType(item) {
  const type =
    item?.music_video_type ??
    item?.overlay?.content?.endpoint?.payload
      ?.watchEndpointMusicSupportedConfigs?.watchEndpointMusicConfig
      ?.musicVideoType ??
    "";
  if (/ATV/.test(type)) return "song";
  if (/OMV|UGC|OFFICIAL_SOURCE_MUSIC/.test(type)) return "video";
  return item?.item_type === "video" ? "video" : "song";
}

export function normaliseAlbum(item) {
  if (!item?.id) return null;
  const artists = artistList(item);
  const subtitle = text(item.subtitle);
  return {
    id: item.id,
    title: text(item.title ?? item.name),
    artist: artists.map((a) => a.name).join(", "),
    artistId: artists[0]?.id || null,
    year: item.year || subtitle.match(/\b(19|20)\d{2}\b/)?.[0] || "",
    type: /single|ep\b/i.test(subtitle) ? "single" : "album",
    ...coverFor("album", item.id, item),
  };
}

export function normaliseArtist(item) {
  if (!item?.id) return null;
  return {
    id: item.id,
    name: text(item.name ?? item.title),
    cover: coverFor("artist", item.id, item).cover,
  };
}

const compact = (list) => list.filter(Boolean);
// Only playable songs and videos; search also returns podcasts and the like.
const isTrack = (item) =>
  item &&
  (item.item_type === "song" ||
    item.item_type === "video" ||
    item.type === "PlaylistPanelVideo" ||
    !item.item_type);

// --- song versions -----------------------------------------------------------

// Titles and names compared loosely: no accents, case, brackets or punctuation.
export function looseText(value) {
  return String(value ?? "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/\(.*?\)|\[.*?\]/g, " ")
    .replace(/\bf(?:ea)?t\..*$/, " ")
    .replace(/[^\p{L}\p{N} ]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

// Versions nobody means unless they ask for them.
export const JUNK =
  /\b(remix|slowed|sped ?up|nightcore|karaoke|instrumental|cover|8d|reverb|type beat|acapella|piano version|originally performed)\b/i;

function artistNames(t) {
  const list = t.artists?.length ? t.artists.map((a) => a.name) : [t.artist];
  return list
    .flatMap((n) => String(n ?? "").split(/,|&| x | and /i))
    .map(looseText)
    .filter(Boolean);
}

export function sameArtist(a, b) {
  const names = new Set(artistNames(a));
  return artistNames(b).some((n) => names.has(n));
}

// The first song in a list that is this track: the same title, a shared
// artist, and no remix or cover unless the track is one. A title that only
// starts with the other's counts too unless `exact` ("One" is not "One More").
function songIn(list, track, { exact = false } = {}) {
  const title = looseText(track.title);
  if (!title) return null;
  const wantsJunk = JUNK.test(track.title);
  for (const song of list) {
    if (song?.videoType !== "song") continue;
    if (!wantsJunk && JUNK.test(song.title)) continue;
    const songTitle = looseText(song.title);
    const titled =
      songTitle === title ||
      (!exact &&
        (songTitle.startsWith(`${title} `) ||
          title.startsWith(`${songTitle} `)));
    if (titled && sameArtist(song, track)) return song;
  }
  return null;
}

// YouTube Music's own song for a video, from its song/video switch.
async function switchedSong(id) {
  const client = await yt();
  const next = await client.music.getUpNext(id, false);
  const first = next?.contents?.[0];
  const other = first?.counterpart;
  return first?.type === "PlaylistPanelVideoWrapper" &&
    /ATV/.test(other?.music_video_type ?? "")
    ? normaliseTrack(other)
    : null;
}

// The song (ATV) upload of a track that came back as a video: from YouTube
// Music's song/video switch when it offers one, else the first song from a
// songs search with the same title and a shared artist. Music videos run
// longer than the song (intros, skits), so durations are not compared.
async function songCounterpart(track) {
  const found = await kept(`counterpart:${track.id}`, 30 * DAY, async () => {
    const switched = await switchedSong(track.id).catch(orElse(null));
    if (switched) return switched;
    if (!track.title) return null;
    const client = await yt();
    const result = await client.music.search(`${track.title} ${track.artist}`, {
      type: "song",
    });
    const shelf =
      result.songs?.contents ?? result.contents?.[0]?.contents ?? [];
    return songIn(
      compact(shelf.slice(0, 5).map((s) => normaliseTrack(s))),
      track,
    );
  });
  return found ?? null;
}

// The same for a search, which already holds a page of songs: a song among
// `pool` or one found before costs nothing, and only `budget.left` videos are
// asked about, one request each.
async function cheapCounterpart(track, pool, budget) {
  const pooled = songIn(pool, track, { exact: true });
  if (pooled) return pooled;
  for (const key of [
    `counterpart:${track.id}`,
    `counterpart-next:${track.id}`,
  ]) {
    const known = await store.readJson(key);
    if (known) return known.value;
  }
  if (budget.left <= 0) return null;
  budget.left--;
  return kept(`counterpart-next:${track.id}`, 30 * DAY, () =>
    switchedSong(track.id),
  );
}

// Swaps every video in a list for its song version where there is one, in
// order, without repeating a song. With `pool` (songs already at hand), at
// most `lookups` videos are asked about upstream.
export async function preferSongs(tracks, { pool, lookups = 0 } = {}) {
  const budget = { left: lookups };
  const find = (t) =>
    pool ? cheapCounterpart(t, pool, budget) : songCounterpart(t);
  const out = new Array(tracks.length);
  let next = 0;
  async function worker() {
    while (next < tracks.length) {
      const i = next++;
      const t = tracks[i];
      out[i] =
        t.videoType === "video"
          ? ((await find(t).catch(orElse(null))) ?? t)
          : t;
    }
  }
  await Promise.all(Array.from({ length: 6 }, worker));
  const seen = new Set();
  return out.filter((t) => t && !seen.has(t.id) && seen.add(t.id));
}

// --- API -------------------------------------------------------------------

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

export function search(query, type = "songs") {
  const kind = { songs: "song", albums: "album", artists: "artist" }[type];
  if (!kind) throw Object.assign(new Error("unknown type"), { status: 400 });
  return cachedOnDisk(
    cache,
    `search:${type}:${query.toLowerCase()}`,
    SEARCH_CACHE,
    async () => {
      const client = await yt();
      const result = await client.music.search(query, { type: kind });
      const shelf =
        result[type]?.contents ?? result.contents?.[0]?.contents ?? [];
      if (type === "albums")
        return { albums: compact(shelf.map(normaliseAlbum)) };
      if (type === "artists")
        return { artists: compact(shelf.map(normaliseArtist)) };
      return {
        tracks: await preferSongs(
          compact(shelf.filter(isTrack).map((s) => normaliseTrack(s))),
        ),
      };
    },
  );
}

// One unfiltered YouTube Music search: its top result card, and every song,
// video, album and artist it lists, in its order. Not cached here
// (services/music/search.js caches the merged answer).
export async function searchEverything(query) {
  const client = await yt();
  const result = await client.music.search(query);
  const out = { top: null, tracks: [], albums: [], artists: [] };
  const add = (item) => {
    if (!item) return;
    if (item.item_type === "song" || item.item_type === "video") {
      const t = normaliseTrack(item);
      if (t) out.tracks.push(t);
    } else if (item.item_type === "album") {
      const a = normaliseAlbum(item);
      if (a) out.albums.push(a);
    } else if (item.item_type === "artist") {
      const a = normaliseArtist(item);
      if (a) out.artists.push(a);
    }
  };
  for (const shelf of result.contents ?? []) {
    if (shelf.type === "MusicCardShelf") {
      const payload = shelf.on_tap?.payload ?? shelf.title?.endpoint?.payload;
      if (/^UC/.test(payload?.browseId ?? "")) {
        const artist = normaliseArtist({
          id: payload.browseId,
          name: text(shelf.title),
          thumbnails: thumbnailList(shelf),
        });
        if (artist) {
          out.top = { type: "artist", item: artist };
          out.artists.push(artist);
        }
      } else if (/^MPREb_/.test(payload?.browseId ?? "")) {
        const album = normaliseAlbum({
          id: payload.browseId,
          title: shelf.title,
          subtitle: shelf.subtitle,
          thumbnails: thumbnailList(shelf),
        });
        if (album) out.top = { type: "album", item: album };
      } else if (payload?.videoId) {
        const t = normaliseTrack({
          id: payload.videoId,
          title: shelf.title,
          subtitle: shelf.subtitle,
          thumbnails: thumbnailList(shelf),
          music_video_type:
            payload.watchEndpointMusicSupportedConfigs?.watchEndpointMusicConfig
              ?.musicVideoType,
        });
        if (t) out.top = { type: "track", item: t };
      }
    }
    for (const item of shelf.contents ?? []) add(item);
  }
  return out;
}

const seenTracks = new TtlCache(20_000);

// Notes a track's title, artists, album and duration as normalising sees it,
// so a lyrics lookup can ask LRCLIB straight away without a YouTube or
// catalogue round-trip. Written to disk once per id per worker; `prefer`
// (a search entry cleaned with Deezer) replaces a raw YouTube one.
export function rememberTrack(track, { prefer = false } = {}) {
  if (!track?.id || !/^[A-Za-z0-9_-]{11}$/.test(track.id)) return;
  const artist = track.artists?.[0]?.name || track.artist;
  if (!track.title || !artist) return;
  const known = seenTracks.get(track.id);
  if (known && !prefer) return;
  const hint = {
    id: track.id,
    title: track.title,
    artist: track.artist || artist,
    artists: track.artists?.length
      ? track.artists
      : [{ id: null, name: artist }],
    album: track.album || "",
    duration: track.duration || 0,
    videoType: track.videoType || "song",
  };
  if (
    known &&
    known.title === hint.title &&
    known.artist === hint.artist &&
    known.album === hint.album &&
    known.duration === hint.duration
  ) {
    return;
  }
  seenTracks.set(track.id, hint, DAY);
  store.writeJson(`track-hint:${track.id}`, hint, { played: false });
}

// The fastest metadata available for a track: the catalogue-checked track if
// already cached in memory or on disk, else the hint seen while normalising
// search/album/playlist/chart results, else YouTube Music's raw track without
// the Deezer/MusicBrainz catalogue check.
export async function peekTrack(id) {
  const key = `v2:track:${id}`;
  const hit = cache.get(key);
  if (hit) {
    try {
      const value = await hit;
      if (value) return { track: value, checked: true };
    } catch {}
  }
  const disk = await store.readJson(key);
  if (disk?.value) return { track: disk.value, checked: true };
  const seen = seenTracks.get(id);
  if (seen) return { track: seen, checked: false };
  const hint = await store.readJson(`track-hint:${id}`);
  if (hint?.value) {
    seenTracks.set(id, hint.value, DAY);
    return { track: hint.value, checked: false };
  }
  return { track: await youtubeTrack(id), checked: false };
}

export function track(id) {
  return kept(`v2:track:${id}`, 6 * HOUR, async () =>
    withCatalogue(await youtubeTrack(id)),
  );
}

// A track as YouTube Music has it, without the catalogue's title and album.
export function youtubeTrack(id) {
  return cached(`yttrack:${id}`, 6 * HOUR, async () => {
    const client = await yt();
    // The up-next queue's first entry is the track itself, with album and
    // artist links that the player response lacks.
    const next = await client.music.getUpNext(id, false).catch(() => null);
    const first = next?.contents?.find((c) => c.video_id === id);
    if (first) return normaliseTrack(first);
    const info = await client.music.getInfo(id);
    const b = info.basic_info;
    return normaliseTrack({
      id: b.id,
      title: b.title,
      author: { name: b.author, channel_id: b.channel_id },
      duration: b.duration,
      thumbnail: b.thumbnail,
    });
  });
}

// A track with its real title, album, year and explicit flag from the
// catalogue (services/music/catalog.js). YouTube's id and artist links stay.
async function withCatalogue(t) {
  if (!t) return t;
  let match = await matchTrack({
    title: t.title,
    artist: t.artists.map((a) => a.name),
    duration: t.duration,
  }).catch(() => null);
  // An upload titled "<artist> - <title>" on someone else's channel.
  const split = /^(.+?)\s+-\s+(.+)$/.exec(t.title);
  if (!match && split) {
    match = await matchTrack({
      title: split[2],
      artist: split[1],
      duration: t.duration,
    }).catch(() => null);
    if (match) {
      t = {
        ...t,
        artist: match.artists.join(", "),
        artists: match.artists.map((name) => ({ id: null, name })),
      };
    }
  }
  if (!match) return t;
  // A song with no album gets the catalogue's album cover.
  if (match.coverUrl && !validCover("album", t.albumId)) {
    rememberSource("track", t.id, match.coverUrl, { prefer: true });
  }
  return {
    ...t,
    title: match.title || t.title,
    album: match.album || t.album,
    year: match.year || "",
    explicit: match.explicit || t.explicit,
    isrc: match.isrc,
  };
}

export function album(id) {
  return kept(`v2:album:${id}`, 6 * HOUR, async () => {
    const client = await yt();
    const page = await client.music.getAlbum(id);
    const header = page.header ?? {};
    const strap = header.strapline_text_one;
    const artistRun = strap?.runs?.find((r) => r.endpoint?.payload?.browseId);
    const info = {
      id,
      title: text(header.title),
      artist: text(strap) || text(header.author?.name ?? header.author) || "",
      artistId:
        artistRun?.endpoint?.payload?.browseId ||
        header.author?.channel_id ||
        header.author?.endpoint?.payload?.browseId ||
        null,
      year: text(header.subtitle).match(/\b(19|20)\d{2}\b/)?.[0] || "",
      description: text(header.description?.description ?? header.description),
      ...coverFor("album", id, header),
    };
    const extra = {
      album: info.title,
      albumId: id,
      artist: info.artist,
      artistId: info.artistId,
    };
    const tracks = compact(
      (page.contents ?? []).map((t) => normaliseTrack(t, extra)),
    );
    return { album: info, tracks };
  });
}

export function artist(id) {
  return kept(`v2:artist:${id}`, 6 * HOUR, async () => {
    const client = await yt();
    const page = await client.music.getArtist(id);
    const header = page.header ?? {};
    const sections = page.sections ?? [];
    const titled = (re) =>
      sections.find((s) => re.test(text(s.header?.title ?? s.title)));
    const songs =
      titled(/songs/i) ?? sections.find((s) => s.type === "MusicShelf");
    const albums = titled(/^albums/i);
    const singles = titled(/singles/i);
    const similar = titled(/might also like|similar/i);
    return {
      artist: {
        id,
        name: text(header.title),
        description: text(header.description),
        cover: coverFor("artist", id, header).art,
      },
      popular: await preferSongs(
        compact((songs?.contents ?? []).map((t) => normaliseTrack(t))),
      ),
      albums: compact([
        ...(albums?.contents ?? []).map(normaliseAlbum),
        ...(singles?.contents ?? []).map((a) => {
          const out = normaliseAlbum(a);
          if (out) out.type = "single";
          return out;
        }),
      ]),
      similar: compact((similar?.contents ?? []).map(normaliseArtist)),
    };
  });
}

export function recommendations(seed) {
  return cached(`recs:${seed}`, 1 * HOUR, async () => {
    const client = await yt();
    const next = await client.music.getUpNext(seed, true);
    const tracks = compact(
      (next.contents ?? [])
        .filter((c) => c.video_id && c.video_id !== seed)
        .map((c) => normaliseTrack(c)),
    );
    return { tracks: await preferSongs(tracks) };
  });
}

export function chart(region = "us") {
  const id = CHART_PLAYLISTS[region] ?? CHART_PLAYLISTS.us;
  return cached(`chart:${id}`, 3 * HOUR, async () => {
    const client = await yt();
    const playlist = await client.music.getPlaylist(id);
    const tracks = compact(
      (playlist.contents ?? []).filter(isTrack).map((t) => normaliseTrack(t)),
    );
    return { tracks: await preferSongs(tracks) };
  });
}

export function lyrics(id) {
  return kept(`v2:lyrics:${id}`, 24 * HOUR, async () => {
    const client = await yt();
    // Only "this song has no lyrics" is an answer; a failed lookup throws, so
    // it is not cached in memory, at Bunny or on disk.
    const shelf = await client.music.getLyrics(id).catch((error) => {
      if (noLyrics(error, id)) return null;
      throw error;
    });
    const body = text(shelf?.description);
    if (!body) return { lyrics: null };
    return {
      lyrics: body,
      source: text(shelf.footer).replace(/^Source:\s*/i, "") || null,
    };
  });
}

// youtubei.js throws these two when YouTube Music answers that a song has no
// lyrics: no lyrics tab, or a lyrics page holding only a message (which it
// tags with the video id). Anything else is a failed request.
function noLyrics(error, id) {
  return (
    error?.message === "Could not find target tab." ||
    (error?.info === id && typeof error?.message === "string")
  );
}

// --- explore -----------------------------------------------------------------

const ARGB = (n) =>
  typeof n === "number"
    ? `#${(n & 0xffffff).toString(16).padStart(6, "0")}`
    : null;

function runsText(value) {
  return (value?.runs ?? []).map((r) => r.text).join("");
}

function browseSections(data) {
  return (
    data?.contents?.singleColumnBrowseResultsRenderer?.tabs?.[0]?.tabRenderer
      ?.content?.sectionListRenderer?.contents ?? []
  );
}

// YouTube Music's moods and genres: {categories: [{title, params, color}]}.
export function explore() {
  return cached("explore", 6 * HOUR, async () => {
    const client = await yt();
    const response = await client.actions.execute("/browse", {
      browseId: "FEmusic_moods_and_genres",
      client: "YTMUSIC",
    });
    const categories = [];
    for (const section of browseSections(response.data)) {
      const grid = section.gridRenderer;
      const group = runsText(grid?.header?.gridHeaderRenderer?.title);
      for (const item of grid?.items ?? []) {
        const button = item.musicNavigationButtonRenderer;
        const params = button?.clickCommand?.browseEndpoint?.params;
        if (!params) continue;
        categories.push({
          title: runsText(button.buttonText),
          group,
          params,
          color: ARGB(button.solid?.leftStripeColor),
        });
      }
    }
    return { categories };
  });
}

// The playlists of one mood or genre.
export function exploreCategory(params) {
  return cached(`explore:${params}`, 6 * HOUR, async () => {
    const client = await yt();
    const response = await client.actions.execute("/browse", {
      browseId: "FEmusic_moods_and_genres_category",
      params,
      client: "YTMUSIC",
    });
    const header = response.data?.header?.musicHeaderRenderer;
    const playlists = [];
    const seen = new Set();
    for (const section of browseSections(response.data)) {
      const shelf =
        section.musicCarouselShelfRenderer ?? section.gridRenderer ?? {};
      for (const entry of shelf.contents ?? shelf.items ?? []) {
        const item = entry.musicTwoRowItemRenderer;
        const id = item?.navigationEndpoint?.browseEndpoint?.browseId;
        if (!id || !/^VL/.test(id) || seen.has(id)) continue;
        seen.add(id);
        const thumbs =
          item.thumbnailRenderer?.musicThumbnailRenderer?.thumbnail
            ?.thumbnails ?? [];
        playlists.push({
          id: id.slice(2),
          title: runsText(item.title),
          subtitle: runsText(item.subtitle),
          ...coverFor("playlist", id.slice(2), { thumbnails: thumbs }),
        });
      }
    }
    if (!playlists.length && !header) {
      throw Object.assign(new Error("no such category"), { status: 404 });
    }
    return { title: runsText(header?.title), playlists };
  });
}

// A YouTube Music playlist (charts, moods, mixes): its songs, videos swapped
// for their song uploads.
export function playlist(id) {
  return cached(`playlist:${id}`, 6 * HOUR, async () => {
    const client = await yt();
    const page = await client.music.getPlaylist(id);
    const header = page.header ?? {};
    const tracks = await preferSongs(
      compact(
        (page.contents ?? []).filter(isTrack).map((t) => normaliseTrack(t)),
      ),
    );
    return {
      playlist: {
        id,
        title: text(header.title),
        subtitle: text(header.subtitle),
        description: text(
          header.description?.description ?? header.description,
        ),
        ...coverFor("playlist", id, header),
      },
      tracks,
    };
  });
}

// Every song of a playlist (up to `max`), following its continuations, for
// imports. Not cached: an import reads a playlist once.
export async function playlistAll(id, max = 5000) {
  const client = await yt();
  let page = await client.music.getPlaylist(id);
  const header = page.header ?? {};
  const items = [...(page.contents ?? [])];
  for (let i = 0; i < 60 && items.length < max && page.has_continuation; i++) {
    page = await page.getContinuation();
    items.push(...(page.contents ?? []));
  }
  const tracks = await preferSongs(
    compact(items.filter(isTrack).map((t) => normaliseTrack(t))),
  );
  return {
    title: text(header.title),
    subtitle: text(header.subtitle ?? header.strapline_text_one),
    image: bestImage(header),
    tracks: tracks.slice(0, max),
  };
}

// Where a cover's image is on YouTube Music, looked up fresh: the album's or
// artist's header, or the track's own thumbnail.
export async function coverSource(kind, id) {
  const client = await yt();
  if (kind === "album") {
    return bestImage((await client.music.getAlbum(id)).header) || null;
  }
  if (kind === "artist") {
    return bestImage((await client.music.getArtist(id)).header) || null;
  }
  if (kind === "playlist") {
    return bestImage((await client.music.getPlaylist(id)).header) || null;
  }
  const next = await client.music.getUpNext(id, false);
  const first = next?.contents?.find((c) => c.video_id === id);
  return bestImage(first) || `https://i.ytimg.com/vi/${id}/hqdefault.jpg`;
}

// Another upload of the same song, for a track whose own audio is refused
// (blocked in this region, age-restricted, removed).
export async function alternate(id) {
  const original = await track(id);
  if (!original?.title?.trim()) return null;
  const query = `${original.title} ${original.artist ?? ""}`.trim();
  const { tracks } = await search(query, "songs");
  const close = (t) =>
    !original.duration ||
    !t.duration ||
    Math.abs(t.duration - original.duration) <= 8;
  return tracks.find((t) => t.id !== id && close(t)) ?? null;
}
