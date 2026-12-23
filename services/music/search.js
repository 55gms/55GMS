// One search for the Music page: YouTube Music (unfiltered and songs only)
// and Deezer together, ranked so the song people mean comes first, with a
// single top result (docs/music.md, "Search").
import { SEARCH_CACHE, TtlCache, cachedOnDisk } from "./cache.js";
import { deezerSearch, loose } from "./catalog.js";
import * as ytmusic from "./ytmusic.js";
import { orElse } from "./youtubeGuard.js";

const MINUTE = 60 * 1000;

// What a query is cached and addressed by: the same for "São Paulo" and
// "SAO  PAULO". Accents are dropped, case is folded, spaces are collapsed.
export function normaliseQuery(q) {
  return String(q ?? "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .normalize("NFC")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 200)
    .trim();
}

const cache = new TtlCache(2000);

export function searchAll(q) {
  const query = normaliseQuery(q);
  return cachedOnDisk(cache, `search-all:${query}`, SEARCH_CACHE, () =>
    run(query),
  );
}

const JUNK_WORDS =
  /\b(remix|slowed|sped ?up|nightcore|karaoke|instrumental|cover|8d|reverb|type beat|acapella|piano version|originally performed|made popular|in the style of|tribute|reprise|lofi|lo-fi)\b/gi;

function artistNames(t) {
  return (t.artists?.length ? t.artists.map((a) => a.name) : [t.artist])
    .flatMap((n) => String(n ?? "").split(/,|&| x | and | with /i))
    .map(loose)
    .filter(Boolean);
}

function shares(a, b) {
  const set = new Set(a);
  return b.some((n) => set.has(n));
}

function contains(haystack, needle) {
  return Boolean(needle) && ` ${haystack} `.includes(` ${needle} `);
}

// What one search may ask YouTube Music for beyond its two searches: videos
// checked for a song version, and Deezer hits looked up (the first one twice).
const MAX_VIDEO_LOOKUPS = 2;
const MAX_HOLES = 2;

async function run(query) {
  // Deezer only ranks and corrects what YouTube Music finds, so the search
  // fails when YouTube does: an answer without it would be kept and shown as
  // "no results". cachedOnDisk then gives the last good answer, if any.
  const [everything, songs, deezer] = await Promise.all([
    ytmusic.searchEverything(query),
    ytmusic.search(query, "songs").then((r) => r.tracks),
    deezerSearch(query, 15).catch(() => []),
  ]);
  const q = loose(query);
  const asked = new Set(
    (query.match(JUNK_WORDS) ?? []).map((w) => w.toLowerCase()),
  );
  const liveAsked = /\blive\b/.test(query);
  const junk = (title) =>
    (String(title).match(JUNK_WORDS) ?? []).some(
      (w) => !asked.has(w.toLowerCase()),
    ) ||
    // "(Live on SNL)", "- Live at …", but not "Live Forever".
    (!liveAsked && /[([][^)\]]*\blive\b|\s-\s.*\blive\b/i.test(title));

  // Deezer's artists for each title it knows, to drop other people's uploads.
  const deezerByTitle = new Map();
  for (const d of deezer) {
    const key = loose(d.title);
    const list = deezerByTitle.get(key) ?? [];
    list.push(d);
    deezerByTitle.set(key, list);
  }
  const deezerFor = (t) =>
    (deezerByTitle.get(loose(t.title)) ?? []).find((d) =>
      shares(
        d.artists.flatMap((n) => artistNames({ artist: n })),
        artistNames(t),
      ),
    );

  // The unfiltered search lists songs without their album or length; the
  // songs search has both. A song both return is taken from the songs search,
  // in the unfiltered search's place.
  const fuller = new Map(songs.map((t) => [t.id, t]));
  // Videos become their song where there is one.
  const listed = [
    ...everything.tracks.map((t) => fuller.get(t.id) ?? t),
    ...songs,
  ];
  const youtube = await ytmusic.preferSongs(listed, {
    pool: listed,
    lookups: MAX_VIDEO_LOOKUPS,
  });

  // Deezer hits YouTube did not return: look each up as a song.
  const holes = deezer
    .filter((d) => !junk(d.title) || asked.size)
    .filter(
      (d) =>
        !youtube.some(
          (t) =>
            !junk(t.title) &&
            loose(t.title) === loose(d.title) &&
            shares(
              artistNames(t),
              d.artists.flatMap((n) => artistNames({ artist: n })),
            ),
        ),
    )
    .slice(0, MAX_HOLES);
  // By title and artist first, then title and album: YouTube Music's songs
  // search can miss a song by its artist's name but find it by its album. Only
  // the best hit gets the second try.
  // The catalogue entry each filled track stands for.
  const filledFor = new Map();
  const filled = await Promise.all(
    holes.map(async (d, i) => {
      const fits = (t) =>
        t.videoType === "song" &&
        loose(t.title) === loose(d.title) &&
        shares(
          artistNames(t),
          d.artists.flatMap((n) => artistNames({ artist: n })),
        ) &&
        (!d.duration || !t.duration || Math.abs(t.duration - d.duration) <= 8);
      for (const q of [
        `${d.title} ${d.artists[0] ?? ""}`,
        i === 0 && d.album && `${d.title} ${d.album}`,
      ]) {
        if (!q) continue;
        const { tracks } = await ytmusic
          .search(q, "songs")
          .catch(orElse({ tracks: [] }));
        const found = tracks.find(fits);
        if (found) {
          filledFor.set(found.id, d);
          return found;
        }
      }
      // No song upload: the artist's own video, or an upload titled
      // "<artist> - <title>", the same length when YouTube says.
      const artists = d.artists.flatMap((n) => artistNames({ artist: n }));
      const video =
        (everything.tracks ?? []).find((t) => {
          if (junk(t.title)) return false;
          let title = loose(t.title);
          const prefix = artists.find((a) => title.startsWith(`${a} `));
          if (prefix) title = title.slice(prefix.length + 1);
          return (
            title === loose(d.title) &&
            (prefix || shares(artistNames(t), artists)) &&
            (!d.duration ||
              !t.duration ||
              Math.abs(t.duration - d.duration) <= 8)
          );
        }) ?? null;
      if (video) filledFor.set(video.id, d);
      return video;
    }),
  );

  // One of each song: the same title by the same artists is a repeat (a clean
  // and an explicit upload, a song found twice, or its video). The song
  // upload wins over a video, then a fuller entry (with duration and album),
  // then the earlier one.
  const richness = (t) =>
    (t.videoType === "song" ? 4 : 0) +
    (t.duration > 0 ? 2 : 0) +
    (t.albumId ? 1 : 0);
  const best = new Map();
  for (const t of [...youtube, ...filled.filter(Boolean)]) {
    if (!t || junk(t.title)) continue;
    const same = `${loose(t.title)}|${artistNames(t).sort().join(",")}`;
    const held = best.get(same);
    if (!held || richness(t) > richness(held)) {
      best.set(same, t);
    }
  }
  const candidates = [...best.values()];

  const kept = candidates.filter((t) => {
    if (filledFor.has(t.id)) return true;
    const known = deezerByTitle.get(loose(t.title));
    // Deezer knows this title, but not by this artist: someone else's upload.
    if (known && !deezerFor(t)) {
      return contains(q, artistNames(t)[0]);
    }
    return true;
  });

  // A filled track is scored as the catalogue entry it stands for.
  const score = (t, order) => {
    const d = filledFor.get(t.id) ?? deezerFor(t);
    const title = loose(d?.title ?? t.title);
    const names = d
      ? d.artists.flatMap((n) => artistNames({ artist: n }))
      : artistNames(t);
    const named =
      contains(q, title) && names.some((n) => contains(q, n)) ? 1 : 0;
    const titled = title === q || contains(q, title) ? 1 : 0;
    return [
      named,
      t.videoType === "song" || filledFor.has(t.id) ? 1 : 0,
      titled,
      d?.rank ?? 0,
      -order,
    ];
  };
  // A filled upload shows the song it stands for: an upload titled
  // "Drake - One Dance ft. …" is One Dance by Drake.
  const shown = (t) => {
    const d = filledFor.get(t.id);
    if (!d || t.videoType === "song") return t;
    const cleaned = {
      ...t,
      title: d.title,
      artist: d.artists.join(", "),
      artists: d.artists.map((name) => ({ id: null, name })),
      album: d.album || t.album,
    };
    ytmusic.rememberTrack(cleaned, { prefer: true });
    return cleaned;
  };
  const ranked = kept
    .map((t, order) => ({ t, s: score(t, order) }))
    .sort((a, b) => {
      for (let i = 0; i < a.s.length; i++) {
        if (a.s[i] !== b.s[i]) return b.s[i] - a.s[i];
      }
      return 0;
    })
    .map((x) => shown(x.t));

  const albums = dedupe(everything.albums ?? []).filter((a) => !junk(a.title));
  const artists = dedupe(everything.artists ?? []);

  let top = null;
  // An artist named like the query is the top result when YouTube Music
  // says so, or when no song has that title ("blinding lights" is a song).
  const artist = artists.find((a) => loose(a.name) === q);
  if (
    artist &&
    (everything.top?.item?.id === artist.id ||
      !ranked.some((t) => loose(t.title) === q))
  ) {
    top = { type: "artist", item: artist };
  }
  if (!top) {
    const album = albums.find(
      (a) =>
        loose(`${a.title} ${a.artist}`) === q ||
        loose(`${a.artist} ${a.title}`) === q,
    );
    if (album) top = { type: "album", item: album };
  }
  if (!top && ranked[0]) top = { type: "track", item: ranked[0] };
  if (!top && everything.top) top = everything.top;

  return { top, tracks: ranked.slice(0, 50), albums, artists };
}

function dedupe(list) {
  const seen = new Set();
  return list.filter((x) => x && !seen.has(x.id) && seen.add(x.id));
}
