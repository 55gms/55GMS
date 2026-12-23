// The Music page's views. Each is (el, params, app) → Promise<void> and
// renders into el. Lists of songs are registered with app.list() so the
// page's delegated click handler can play them, like them and open menus.

import {
  api,
  searchPath,
  isLiked,
  peekList,
  fetchList,
  dropList,
  thumb,
} from "/assets/js/music-api.js?v=1";
import { escapeHtml as h, icon, time } from "/assets/js/music-icons.js?v=1";
import { watchShare, shareAction } from "/assets/js/music-shares.js";
import { sharePath } from "/assets/js/music-sharing.js";
export { importer } from "/assets/js/music-import.js?v=1";

// --- small pieces ------------------------------------------------------------------

const MUSIC_ICON = icon("music");
// Shown in place of the number while a row's song plays.
const EQ = `<span class="eq" aria-hidden="true"><i></i><i></i><i></i></span>`;

// The round play button a card shows on hover: plays without opening the page.
function cardPlay(kind, id, title) {
  return `<button type="button" class="mu-card-play" data-act="play-card" data-kind="${kind}" data-id="${h(
    id,
  )}" aria-label="Play ${h(title)}">${icon("play")}</button>`;
}

export function art(src, { round = false, liked = false, cls = "" } = {}) {
  if (liked) return `<div class="art liked ${cls}">${icon("heart")}</div>`;
  const img = src
    ? `<img src="${h(src)}" alt="" loading="lazy" decoding="async">`
    : MUSIC_ICON;
  return `<div class="art${round ? " round" : ""} ${cls}">${img}</div>`;
}

export function mosaic(covers = [], cls = "") {
  const list = covers.filter(Boolean);
  if (list.length < 4) return art(list[0], { cls });
  return `<div class="art mosaic ${cls}">${list
    .slice(0, 4)
    .map((c) => `<img src="${h(c)}" alt="" loading="lazy">`)
    .join("")}</div>`;
}

function explicit(t) {
  return t.explicit ? `<span class="e" title="Explicit">E</span>` : "";
}

function artistLinks(t) {
  const list = Array.isArray(t.artists) && t.artists.length ? t.artists : null;
  if (!list) {
    return t.artistId
      ? `<a href="/music/artist/${h(t.artistId)}">${h(t.artist)}</a>`
      : h(t.artist);
  }
  return list
    .map((a) =>
      a.id ? `<a href="/music/artist/${h(a.id)}">${h(a.name)}</a>` : h(a.name),
    )
    .join(", ");
}

// One song in a table. list: the id from app.list(); i: its index there.
export function trackRow(t, i, list, opts = {}) {
  const missing = Boolean(opts.missing?.(i));
  const liked = isLiked(t.id);
  const compact = Boolean(opts.compact);
  const number = opts.number ?? i + 1;
  const album =
    t.album && t.albumId
      ? `<a class="album" href="/music/album/${h(t.albumId)}">${h(t.album)}</a>`
      : `<span class="album">${h(t.album || "")}</span>`;
  const likeBtn = `<button type="button" class="icon-btn like${liked ? " is-on" : ""}" data-act="like" aria-label="${
    liked ? "Unlike" : "Like"
  }" aria-pressed="${liked}" ${missing ? "disabled" : ""}>${icon("heart")}</button>`;
  const moreBtn = `<button type="button" class="icon-btn more" data-act="more" aria-label="More for ${h(
    t.title,
  )}">${icon("more")}</button>`;
  const main = `<div class="main">${
    opts.cover === false ? "" : art(thumb(t.cover))
  }<span><b>${h(t.title)}${explicit(t)}${
    missing ? `<span class="missing">Not found</span>` : ""
  }</b><small>${artistLinks(t)}</small></span></div>`;
  const attrs = `class="mu-tr${compact ? " compact" : ""}${
    missing ? " is-missing" : ""
  }" ${t.entryId ? `data-entry="${h(t.entryId)}"` : ""} data-list="${list}" data-i="${i}" data-id="${h(t.id)}" tabindex="0" role="button" aria-label="Play ${h(
    t.title,
  )} by ${h(t.artist)}"${opts.draggable ? ` draggable="true"` : ""}`;
  if (compact) return `<div ${attrs}>${main}${moreBtn}</div>`;
  return `<div ${attrs}><span class="num"><span>${number}</span>${icon(
    "play",
  )}${icon("pause")}${EQ}</span>${main}${album}${likeBtn}<time>${t.duration ? time(t.duration) : ""}</time>${moreBtn}</div>`;
}

export function trackTable(tracks, list, opts = {}) {
  if (!tracks.length)
    return `<div class="mu-empty">${h(opts.empty || "No songs here yet")}</div>`;
  const offset = opts.offset || 0;
  // No Album column on an album's own page, or when no song names one.
  const noAlbum = opts.noAlbum || !tracks.some((t) => t.album);
  const cls = [opts.cls, noAlbum && "no-album"].filter(Boolean).join(" ");
  // Column names over a full table; they stick under the header on scroll.
  const head = opts.compact
    ? ""
    : `<div class="mu-th" aria-hidden="true"><span class="num">#</span><span>Title</span><span class="album">Album</span><span></span><span class="dur">${icon(
        "clock",
      )}</span><span></span></div>`;
  return `<div class="mu-tracks${cls ? " " + cls : ""}">${head}${tracks
    .map((t, i) => trackRow(t, i + offset, list, opts))
    .join("")}</div>`;
}

export function card(item, kind, index = 0) {
  if (kind === "album")
    return `<a class="mu-card" href="/music/album/${h(item.id)}"><div class="cov">${art(
      item.cover,
    )}${cardPlay("album", item.id, item.title)}</div><b>${h(
      item.title,
    )}</b><small>${[
      item.type === "single" ? "Single" : "",
      item.year,
      item.artist,
    ]
      .filter(Boolean)
      .map(h)
      .join(" · ")}</small></a>`;
  if (kind === "artist")
    return `<a class="mu-card round" href="/music/artist/${h(item.id)}"><div class="cov">${art(
      item.cover,
      {
        round: true,
      },
    )}${cardPlay("artist", item.id, item.name)}</div><b>${h(item.name)}</b><small>Artist</small></a>`;
  if (kind === "yt")
    return `<a class="mu-card" href="/music/yt/${h(item.id)}"><div class="cov">${art(
      item.cover,
    )}${cardPlay("yt", item.id, item.title)}</div><b>${h(
      item.title,
    )}</b><small>${h(item.subtitle || "")}</small></a>`;
  if (kind === "mix")
    return `<a class="mu-card mu-mix" href="/music/mix/${h(item.id)}"><div class="cov">
      ${art(item.cover)}<span class="label" aria-hidden="true">Mix ${String(index + 1).padStart(2, "0")}</span>
      ${cardPlay("mix", item.id, item.title)}</div><b>${h(item.title)}</b>
      <small>${h(item.seed || (item.artists || []).join(", "))}</small></a>`;
  if (kind === "shared")
    return `<a class="mu-card" href="${h(sharePath(item.token))}"><div class="cov">${mosaic(item.covers)}${item.count ? cardPlay("shared", item.token, item.name) : ""}</div><b>${h(item.name)}</b><small>@${h(item.handle)} · ${count(item.count, "song", "songs")}</small></a>`;
  if (kind === "playlist")
    return `<a class="mu-card" href="/music/playlist/${h(item.id)}"><div class="cov">${mosaic(
      item.covers,
    )}${cardPlay("playlist", item.id, item.name)}</div><b>${h(
      item.name,
    )}</b><small>${item.count} ${item.count === 1 ? "song" : "songs"}</small></a>`;
  return "";
}

// A grid of cards that shows the first `first` and a Show more button.
const GRID_FIRST = 48;
// The page keeps the full lists on el._cards[key] for the button.
export function cardGrid(items, kind, key, first = GRID_FIRST) {
  const shown = items
    .slice(0, first)
    .map((x) => card(x, kind))
    .join("");
  const rest = items.length - first;
  return `<div class="mu-cards">${shown}</div>${
    rest > 0
      ? `<button type="button" class="mu-btn mu-more-btn" data-act="more-cards" data-kind="${kind}" data-key="${key}">Show ${rest} more</button>`
      : ""
  }`;
}

export function moreCards(btn, items) {
  const grid = btn.previousElementSibling;
  grid.insertAdjacentHTML(
    "beforeend",
    items
      .slice(grid.children.length)
      .map((x) => card(x, btn.dataset.kind))
      .join(""),
  );
  btn.remove();
}

export function section(title, viewAllHref, body) {
  // A row of cards scrolls sideways with arrows in the heading.
  const arrows = body.startsWith('<div class="mu-cards row">')
    ? `<span class="mu-arrows"><button type="button" class="icon-btn" data-act="scroll-row" data-dir="-1" aria-label="Scroll back">${icon(
        "left",
      )}</button><button type="button" class="icon-btn" data-act="scroll-row" data-dir="1" aria-label="Scroll on">${icon(
        "right",
      )}</button></span>`
    : "";
  const all = viewAllHref ? `<a href="${h(viewAllHref)}">View all</a>` : "";
  return `<section class="mu-sec"><div class="mu-sec-head"><h2>${h(title)}</h2>${
    all || arrows ? `<span class="mu-sec-tools">${all}${arrows}</span>` : ""
  }</div>${body}</section>`;
}

function songShelf(title, tracks, list, href = null) {
  const cards = tracks
    .slice(0, 12)
    .map(
      (t, i) =>
        `<div class="mu-song mu-card mu-tr" data-list="${list}" data-i="${i}" data-id="${h(t.id)}">
      <button type="button" class="cov" aria-label="Play ${h(t.title)} by ${h(t.artist)}">
        ${art(t.cover)}<span class="mu-card-play">${icon("play")}${icon("pause")}</span>
      </button>
      <div class="mu-song-info"><span><b>${h(t.title)}${explicit(t)}</b><small>${artistLinks(t)}</small></span>
      <button type="button" class="icon-btn more" data-act="more" aria-label="More for ${h(t.title)}">${icon("more")}</button></div>
    </div>`,
    )
    .join("");
  return section(title, href, `<div class="mu-cards row">${cards}</div>`);
}

// Fill a short listening history with distinct chart artists. Each mix uses
// the same real recommendation seed as the Mix page and its Play button.
function mixShelf(personal, tracks) {
  const mixes = [...personal];
  const names = new Set(mixes.map((m) => m.artists?.[0]));
  for (const t of tracks) {
    if (mixes.length >= 5) break;
    const name = t.artists?.[0]?.name || t.artist;
    if (!name || names.has(name) || mixes.some((m) => m.id === t.id)) continue;
    names.add(name);
    mixes.push({
      id: t.id,
      title: `${name} Mix`,
      cover: t.cover,
      seed: t.title,
    });
  }
  if (!mixes.length) return "";
  return section(
    personal.length === mixes.length ? "Your mixes" : "Track mixes",
    null,
    `<div class="mu-cards row">${mixes.map((m, i) => card(m, "mix", i)).join("")}</div>`,
  );
}

// A placeholder shaped like the page it stands for: a header, then rows.
function skeleton(rows = 6) {
  const row = `<div class="mu-skel-row"><i class="mu-skel sq"></i><span><i class="mu-skel ln"></i><i class="mu-skel ln short"></i></span></div>`;
  return `<div class="mu-skel-page" aria-busy="true" aria-label="Loading"><div class="mu-skel-head"><i class="mu-skel cover"></i><span><i class="mu-skel ln tiny"></i><i class="mu-skel ln title"></i><i class="mu-skel ln short"></i></span></div>${row.repeat(
    rows,
  )}</div>`;
}

function failure(e) {
  if (e?.status === 404)
    return `<div class="mu-empty"><h2>Not found</h2><p>This page doesn't exist, or it was removed.</p><a class="mu-btn" href="/music">Go to Music</a></div>`;
  if (e?.status === 429)
    return `<div class="mu-empty"><h2>Slow down a little</h2><p>Too many requests. Try again in a minute.</p></div>`;
  if (e?.status === 503)
    return `<div class="mu-empty"><h2>Music is busy right now</h2><p>Songs you've played lately still work. Try this again in a few minutes.</p><button type="button" class="mu-btn" data-act="retry">Try again</button></div>`;
  return `<div class="mu-empty"><h2>Couldn't load this</h2><p>Check your connection and try again.</p><button type="button" class="mu-btn" data-act="retry">Try again</button></div>`;
}

function count(n, one, many) {
  return `${n} ${n === 1 ? one : many}`;
}

function totalTime(tracks) {
  const s = tracks.reduce((sum, t) => sum + (Number(t.duration) || 0), 0);
  const hrs = Math.floor(s / 3600);
  const mins = Math.round((s % 3600) / 60);
  return hrs ? `${hrs} hr ${mins} min` : `${mins} min`;
}

// Page header. The first cover in artHtml, blurred, washes the top of the page.
function header({ kind, title, artHtml, meta, desc, round }) {
  const cover = artHtml.match(/<img src="([^"]+)"/)?.[1];
  const wash = cover
    ? `<div class="mu-wash" aria-hidden="true"><img src="${cover}" alt=""></div>`
    : "";
  return `${wash}<div class="mu-head${round ? " round" : ""}">${artHtml}<div class="mu-head-text"><div class="kind">${h(
    kind,
  )}</div><h1>${h(title)}</h1>${meta ? `<div class="meta">${meta}</div>` : ""}${
    desc ? `<p class="desc">${h(desc)}</p>` : ""
  }</div></div>`;
}

function actions(list, extra = "") {
  return `<div class="mu-actions"><button type="button" class="mu-play" data-act="play-all" data-list="${list}">${icon(
    "play",
  )}Play</button><button type="button" class="mu-btn" data-act="shuffle-all" data-list="${list}">${icon(
    "shuffle",
  )}Shuffle</button>${extra}</div>`;
}

// Loads with a skeleton, and a retry button on failure.
async function load(el, app, fn, rows) {
  el.innerHTML = skeleton(rows);
  try {
    return await fn();
  } catch (e) {
    if (e?.name === "AbortError") throw e;
    if (!app.current(el)) throw e;
    el.innerHTML = failure(e);
    el.querySelector('[data-act="retry"]')?.addEventListener("click", () =>
      app.reload(),
    );
    throw Object.assign(new Error("shown"), { shown: true });
  }
}

// A song list from peekList is shown at once, then fetched again behind it.
// When the fresh copy differs, the view draws again where it was scrolled,
// unless busy() says the visitor has gone past what a redraw would show. A
// list the server no longer has (404) is dropped and the view drawn again,
// which shows it missing; other failures keep the kept copy on screen.
function revalidate(el, app, path, hit, busy = () => false) {
  if (!hit || hit.fresh) return;
  const shown = JSON.stringify(hit.data);
  fetchList(path)
    .then((data) => {
      if (app.current(el) && !busy() && JSON.stringify(data) !== shown)
        app.reload({ keepScroll: true });
    })
    .catch((e) => {
      if (e?.status !== 404) return;
      dropList(path);
      if (app.current(el)) app.reload();
    });
}

// --- views -------------------------------------------------------------------------

export async function home(el, params, app) {
  const [lib, hist, mixes, chart] = await load(el, app, () =>
    Promise.all([
      app.library(),
      api("library/history?limit=12").catch(() => ({ tracks: [] })),
      api("library/mixes").catch(() => ({ mixes: [] })),
      app.cached("chart/us"),
    ]),
  );
  if (!app.current(el)) return;
  const recent = [
    ...new Map(
      (hist.tracks || []).map(({ track }) => [track.id, track]),
    ).values(),
  ];
  const tracks = chart.tracks || [];
  const chartTitle = "Top 100 · US";
  const chartList = app.list(tracks, {
    type: "chart",
    id: "us",
    title: chartTitle,
  });
  const sections = [];
  if (recent.length) {
    const fill = recent.length < 5 && tracks.length > 10;
    const title = fill ? "Quick picks" : "Recently played";
    const picks = fill
      ? [
          ...recent,
          ...tracks.slice(10).filter((t) => !recent.some((r) => r.id === t.id)),
        ].slice(0, 12)
      : recent;
    sections.push(
      songShelf(
        title,
        picks,
        app.list(picks, { type: fill ? "picks" : "history", title }),
      ),
    );
  } else if (tracks.length) {
    sections.push(songShelf(chartTitle, tracks, chartList, "/music/chart/us"));
  }
  sections.push(
    mixShelf(
      mixes.mixes || [],
      recent.length ? tracks : tracks.slice(12).concat(tracks.slice(0, 12)),
    ),
  );
  if (lib.playlists.length) {
    sections.push(
      section(
        "Your playlists",
        "/music/collection",
        `<div class="mu-cards row">${lib.playlists
          .slice(0, 12)
          .map((p) => card(p, "playlist"))
          .join("")}</div>`,
      ),
    );
  }
  if (recent.length && tracks.length)
    sections.push(
      section(
        chartTitle,
        "/music/chart/us",
        trackTable(tracks.slice(0, 10), chartList),
      ),
    );
  el.innerHTML =
    sections.join("") ||
    `<div class="mu-empty"><a class="mu-btn" href="/music/explore">Explore music</a></div>`;
}

export async function chart(el, { region }, app) {
  const data = await load(el, app, () => app.cached(`chart/${region}`));
  if (!app.current(el)) return;
  const title = region === "global" ? "Top 100 · Global" : "Top 100 · US";
  const tracks = data.tracks || [];
  const list = app.list(tracks, { type: "chart", id: region, title });
  el.innerHTML =
    header({
      kind: "Chart",
      title,
      artHtml: mosaic(tracks.slice(0, 4).map((t) => t.cover)),
      meta: `YouTube Music · ${count(tracks.length, "song", "songs")}`,
    }) +
    actions(list) +
    trackTable(tracks, list);
}

export async function explore(el, params, app) {
  const data = await load(el, app, () => app.cached("explore"));
  if (!app.current(el)) return;
  const groups = new Map();
  for (const c of data.categories || []) {
    const g = c.group || "More";
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g).push(c);
  }
  const charts = `<div class="mu-genres"><a href="/music/chart/us">Top 100 · US</a><a href="/music/chart/global">Top 100 · Global</a></div>`;
  el.innerHTML =
    section("Charts", null, charts) +
    [...groups]
      .map(([g, list]) =>
        section(
          g,
          null,
          `<div class="mu-genres">${list
            .map(
              (c) =>
                `<a href="/music/explore/${h(c.params)}">${h(c.title)}</a>`,
            )
            .join("")}</div>`,
        ),
      )
      .join("");
}

export async function exploreCategory(el, { params }, app) {
  const data = await load(el, app, () => app.cached(`explore/${params}`));
  if (!app.current(el)) return;
  el.innerHTML = section(
    data.title || "Playlists",
    null,
    (data.playlists || []).length
      ? cardGrid(data.playlists, "yt", "playlists")
      : `<div class="mu-empty">No playlists here</div>`,
  );
  el._cards = { playlists: data.playlists || [] };
}

export async function ytPlaylist(el, { id }, app) {
  const data = await load(el, app, () => app.cached(`playlists/${id}`));
  if (!app.current(el)) return;
  const p = data.playlist || {};
  const tracks = data.tracks || [];
  const list = app.list(tracks, {
    type: "playlist",
    id,
    title: p.title,
    source: "yt",
  });
  el.innerHTML =
    header({
      kind: "Playlist",
      title: p.title || "Playlist",
      artHtml: art(p.art || p.cover),
      meta: [
        h(p.subtitle || ""),
        count(tracks.length, "song", "songs"),
        totalTime(tracks),
      ]
        .filter(Boolean)
        .join(" · "),
      desc: p.description,
    }) +
    actions(
      list,
      `<button type="button" class="mu-btn" data-act="save-yt" data-list="${list}">${icon("plus")}Save to your playlists</button>`,
    ) +
    trackTable(tracks, list);
}

export async function mix(el, { id }, app) {
  const [recs, seed] = await load(el, app, () =>
    Promise.all([
      app.cached(`recommendations/${id}`),
      app.cached(`tracks/${id}`).catch(() => null),
    ]),
  );
  if (!app.current(el)) return;
  const tracks = recs.tracks || [];
  const title = seed?.artist ? `${seed.artist} Mix` : "Mix";
  const list = app.list(tracks, { type: "mix", id, title });
  el.innerHTML =
    header({
      kind: "Mix",
      title,
      artHtml: art(seed?.art || seed?.cover || tracks[0]?.cover),
      meta: `Songs like ${h(seed?.title || "this one")} · ${count(tracks.length, "song", "songs")}`,
    }) +
    actions(list) +
    trackTable(tracks, list);
}

export async function album(el, { id }, app) {
  const [data, coll] = await load(el, app, () =>
    Promise.all([app.cached(`albums/${id}`), app.collection()]),
  );
  if (!app.current(el)) return;
  const a = data.album || {};
  const tracks = data.tracks || [];
  const saved = coll.albums.some((x) => x.id === a.id);
  const list = app.list(tracks, { type: "album", id, title: a.title });
  el.innerHTML =
    header({
      kind: a.type === "single" ? "Single" : "Album",
      title: a.title || "Album",
      artHtml: art(a.art || a.cover),
      meta: [
        a.artistId
          ? `<a href="/music/artist/${h(a.artistId)}">${h(a.artist)}</a>`
          : h(a.artist || ""),
        h(a.year || ""),
        count(tracks.length, "song", "songs"),
        totalTime(tracks),
      ]
        .filter(Boolean)
        .join(" · "),
    }) +
    actions(
      list,
      `<button type="button" class="mu-btn${saved ? " is-on" : ""}" data-act="save-album" aria-pressed="${saved}">${icon(
        saved ? "check" : "plus",
      )}${saved ? "Saved" : "Save album"}</button>`,
    ) +
    trackTable(tracks, list, { cover: false, noAlbum: true });
  el._album = a;
}

export async function artist(el, { id }, app) {
  const [data, coll] = await load(el, app, () =>
    Promise.all([app.cached(`artists/${id}`), app.collection()]),
  );
  if (!app.current(el)) return;
  const a = data.artist || {};
  const popular = data.popular || [];
  const following = coll.artists.some((x) => x.id === a.id);
  const list = app.list(popular, { type: "artist", id, title: a.name });
  // A wide banner of the artist's photo with the name over it.
  const photo = a.art || a.cover;
  el.innerHTML =
    `<div class="mu-hero">${
      photo ? `<img src="${h(photo)}" alt="">` : ""
    }<div class="mu-hero-text"><div class="kind">Artist</div><h1>${h(
      a.name || "Artist",
    )}</h1></div></div>` +
    actions(
      list,
      `<button type="button" class="mu-btn${following ? " is-on" : ""}" data-act="follow" aria-pressed="${following}">${
        following ? "Following" : "Follow"
      }</button>`,
    ) +
    (popular.length
      ? section("Popular", null, trackTable(popular.slice(0, 10), list))
      : "") +
    ((data.albums || []).length
      ? section(
          "Albums and singles",
          null,
          cardGrid(data.albums, "album", "albums"),
        )
      : "") +
    ((data.similar || []).length
      ? section(
          "Fans also like",
          null,
          `<div class="mu-cards row">${data.similar.map((x) => card(x, "artist")).join("")}</div>`,
        )
      : "");
  el._artist = a;
  el._cards = { albums: data.albums || [] };
}

export function enablePlaylistEditing(header, playlist) {
  if (!playlist?.owned) return;
  const art = header.querySelector(".art") || header.querySelector("img");
  const title = header.querySelector("h1, b");
  for (const target of [art, title]) {
    if (!target) continue;
    const button = document.createElement("button");
    button.type = "button";
    button.dataset.act = "edit-playlist";
    button.setAttribute("aria-haspopup", "dialog");
    button.setAttribute("aria-label", `Edit playlist: ${playlist.name}`);
    button.title = "Edit playlist";
    if (target === title) {
      button.textContent = title.textContent;
      title.replaceChildren(button);
    } else {
      art.replaceWith(button);
      button.append(art);
    }
  }
}

export async function playlist(el, { id }, app) {
  const path = `library/playlists/${id}`;
  const hit = peekList(path);
  const data = hit ? hit.data : await load(el, app, () => fetchList(path));
  if (!app.current(el)) return;
  revalidate(el, app, path, hit);
  const p = data.playlist;
  const rows = data.tracks || [];
  const tracks = rows.map((r) => r.track);
  const missing = rows.map((r) => Boolean(r.missing));
  const list = app.list(tracks, {
    type: "playlist",
    id: p.id,
    title: p.name,
    own: p.owned,
    missing,
  });
  el.innerHTML =
    header({
      kind: "Playlist",
      title: p.name,
      artHtml: mosaic(p.covers),
      desc: p.description,
      meta: [
        count(p.count, "song", "songs"),
        tracks.length ? totalTime(tracks) : "",
      ]
        .filter(Boolean)
        .join(" · "),
    }) +
    actions(
      list,
      p.owned
        ? `<button type="button" class="icon-btn" data-act="playlist-menu" aria-label="Playlist options">${icon("more")}</button>`
        : "",
    ) +
    trackTable(tracks, list, {
      missing: (i) => missing[i],
      draggable: p.owned,
      empty: "This playlist is empty. Add songs from their ⋯ menu.",
    });
  el._playlist = p;
  enablePlaylistEditing(el.querySelector(".mu-head"), p);
}

export async function liked(el, params, app) {
  const path = "library/liked?limit=100";
  const hit = peekList(path);
  const first = hit ? hit.data : await load(el, app, () => fetchList(path));
  if (!app.current(el)) return;
  const tracks = (first.tracks || []).map((r) => r.track);
  const firstCount = tracks.length;
  let next = first.next;
  // A redraw would show only the first page: none once Show more added rows.
  revalidate(el, app, path, hit, () => tracks.length > firstCount);
  const list = app.list(tracks, { type: "liked", title: "Liked songs" });
  el.innerHTML =
    header({
      kind: "Playlist",
      title: "Liked songs",
      artHtml: art(null, { liked: true }),
      meta: count(app.likedCount(), "song", "songs"),
    }) +
    actions(list) +
    trackTable(tracks, list, {
      empty: "Songs you like show up here. Tap the heart on any song.",
    }) +
    (next
      ? `<button type="button" class="mu-btn mu-more-btn" data-act="more-liked">Show more</button>`
      : "");
  // The next page is added under the rows already drawn, not drawn again.
  const more = el.querySelector('[data-act="more-liked"]');
  more?.addEventListener("click", async () => {
    more.disabled = true;
    try {
      const page = await api(
        `library/liked?limit=100&before=${encodeURIComponent(next)}`,
      );
      if (!app.current(el)) return;
      const added = (page.tracks || []).map((r) => r.track);
      const from = tracks.length;
      tracks.push(...added);
      next = page.next;
      app.relist(list, tracks);
      const table = el.querySelector(".mu-tracks");
      table?.insertAdjacentHTML(
        "beforeend",
        added.map((t, k) => trackRow(t, from + k, list)).join(""),
      );
      // The Album column shows once any song names one.
      if (added.some((t) => t.album)) table?.classList.remove("no-album");
      app.markPlaying();
      if (next) more.disabled = false;
      else more.remove();
    } catch {
      app.toast("Couldn't load more songs");
      more.disabled = false;
    }
  });
}

export async function collection(el, params, app) {
  const [coll, lib] = await load(el, app, () =>
    Promise.all([app.collection(true), app.library()]),
  );
  if (!app.current(el)) return;
  const playlists = [
    `<a class="mu-card" href="/music/liked">${art(null, { liked: true })}<b>Liked songs</b><small>${count(
      lib.liked.count,
      "song",
      "songs",
    )}</small></a>`,
    ...lib.playlists.map((p) => card(p, "playlist")),
    ...(lib.saved || []).map((p) => card(p, "shared")),
    `<a class="mu-card mu-card-import" href="/music/import"><div class="art">${icon(
      "import",
    )}</div><b>Import a playlist</b><small>Spotify, Apple Music and more</small></a>`,
  ];
  el.innerHTML =
    section(
      "Playlists",
      null,
      `<div class="mu-cards">${playlists.join("")}</div>`,
    ) +
    section(
      "Albums",
      null,
      coll.albums.length
        ? cardGrid(coll.albums, "album", "albums")
        : `<div class="mu-empty">Albums you save show up here</div>`,
    ) +
    section(
      "Artists",
      null,
      coll.artists.length
        ? cardGrid(coll.artists, "artist", "artists")
        : `<div class="mu-empty">Artists you follow show up here</div>`,
    );
  el._cards = { albums: coll.albums, artists: coll.artists };
}

export async function search(el, { q }, app) {
  if (!q.trim()) {
    const data = await load(el, app, () => app.cached("chart/us"));
    if (!app.current(el)) return;
    const tracks = data.tracks || [];
    el.innerHTML = section(
      "Trending in the US",
      "/music/chart/us",
      trackTable(
        tracks.slice(0, 10),
        app.list(tracks, { type: "chart", id: "us", title: "Top 100 · US" }),
      ),
    );
    return;
  }
  el.innerHTML = skeleton(4);
  let data;
  try {
    data = await app.cached(searchPath(q));
  } catch (e) {
    if (!app.current(el)) return;
    el.innerHTML = failure(e);
    el.querySelector('[data-act="retry"]')?.addEventListener("click", () =>
      app.reload(),
    );
    return;
  }
  if (!app.current(el)) return;
  const tracks = data.tracks || [];
  const albums = data.albums || [];
  const artists = data.artists || [];
  if (!tracks.length && !albums.length && !artists.length) {
    el.innerHTML = `<div class="mu-empty"><h2>No results for “${h(q)}”</h2><p>Check the spelling, or try fewer words.</p></div>`;
    return;
  }
  const list = app.list(tracks, { type: "search", title: `Search: ${q}` });
  const top = data.top;
  let topCard = "";
  if (top?.type === "artist")
    topCard = `<a class="mu-top-card round" href="/music/artist/${h(top.item.id)}">${art(
      top.item.cover,
      {
        round: true,
      },
    )}<b>${h(top.item.name)}</b><small>Artist</small></a>`;
  else if (top?.type === "album")
    topCard = `<a class="mu-top-card" href="/music/album/${h(top.item.id)}">${art(top.item.cover)}<b>${h(
      top.item.title,
    )}</b><small>${top.item.type === "single" ? "Single" : "Album"} · ${h(top.item.artist)}</small></a>`;
  else if (top?.type === "track") {
    const i = Math.max(
      0,
      tracks.findIndex((t) => t.id === top.item.id),
    );
    topCard = `<div class="mu-top-card mu-tr" data-list="${list}" data-i="${i}" data-id="${h(
      top.item.id,
    )}" tabindex="0" role="button" aria-label="Play ${h(top.item.title)}">${art(top.item.cover)}<b>${h(
      top.item.title,
    )}</b><small>Song · ${h(top.item.artist)}</small></div>`;
  }
  el.innerHTML =
    (topCard && tracks.length
      ? `<div class="mu-top-result"><div>${section("Top result", null, topCard)}</div><div>${section(
          "Songs",
          null,
          trackTable(tracks.slice(0, 4), list, { compact: true }),
        )}</div></div>`
      : topCard
        ? section("Top result", null, topCard)
        : tracks.length
          ? section("Songs", null, trackTable(tracks.slice(0, 4), list))
          : "") +
    (tracks.length > 4
      ? section(
          "More songs",
          null,
          trackTable(tracks.slice(4, 20), list, { offset: 4 }),
        )
      : "") +
    (albums.length
      ? section(
          "Albums",
          null,
          `<div class="mu-cards row">${albums.map((a) => card(a, "album")).join("")}</div>`,
        )
      : "") +
    (artists.length
      ? section(
          "Artists",
          null,
          `<div class="mu-cards row">${artists.map((a) => card(a, "artist")).join("")}</div>`,
        )
      : "");
}

export function playQueue({ queue, index, track, context, ad }, limit) {
  const remaining = queue.length - index - 1;
  function entry(t, at) {
    const current = !ad && at === index;
    return `<button type="button" class="mu-queued${current ? " current" : ""}" data-act="${current ? "now-playing" : "jump"}" data-index="${at}">
      ${art(t.cover)}
      <span><b>${h(t.title)}${explicit(t)}</b><small>${h(t.artist)}</small></span>
      ${current ? icon("expand") : `<time>${t.duration ? time(t.duration) : ""}</time>`}
    </button>`;
  }
  return `${ad ? '<div class="mu-queued current music-ad-row"><span class="art"></span><span><b>Advertisement</b><small></small></span></div>' : ""}${entry(track, index)}
    <div class="mu-up-next"><h2>Up next</h2>${remaining ? `<small>${count(remaining, "song", "songs")}</small>` : ""}</div>
    ${context?.title ? `<p>${h(context.title)}</p>` : ""}
    ${
      remaining
        ? queue
            .slice(index + 1, index + 1 + limit)
            .map((t, i) => entry(t, index + i + 1))
            .join("")
        : "<p>Use a song’s menu to add it to the queue.</p>"
    }
    ${remaining > limit ? '<button type="button" data-act="more-queue" class="mu-btn">Show more</button>' : ""}`;
}

export function signedOut(el) {
  el.innerHTML = `<div class="mu-welcome">
    <div class="mu-record" aria-hidden="true">${MUSIC_ICON}</div>
    <div><h1>Music</h1>
    <p>Listen while you play, follow the lyrics, and keep your playlists on every device.</p>
    <a class="mu-play" href="/login?next=/music">Sign in to listen ${icon("right")}</a></div>
  </div>`;
}

export function shared(el, { token }, app) {
  el.innerHTML = skeleton(4);
  el.classList.add("mu-shared");
  const ctx = { type: "shared", id: token };
  const list = app.list([], ctx);
  el._watch = watchShare(
    token,
    (data) => {
      if (!app.current(el)) return;
      if (!data) {
        app.relist(list, []);
        el.innerHTML =
          '<div class="mu-empty"><h2>Playlist unavailable</h2><p>This link no longer works.</p></div>';
        app.refreshView();
        return;
      }
      const tracks = data.tracks.map((row) => ({
        ...row.track,
        entryId: row.entryId,
      }));
      ctx.missing = data.tracks.map((row) => row.missing);
      app.relist(list, tracks);
      const playable = ctx.missing.includes(false);
      const save = data.owner
        ? ""
        : `<button class="mu-btn" data-share="save" aria-pressed="${data.saved}">${icon(data.saved ? "check" : "plus")}${data.saved ? "Saved" : "Save"}</button>`;
      const queue = `<button class="mu-btn" data-share="queue">${icon("listPlus")}Add to queue</button>`;
      el.innerHTML =
        header({
          kind: "Shared playlist",
          title: data.name,
          artHtml: mosaic(data.covers),
          meta: `@${h(data.handle)} · ${count(data.count, "song", "songs")} · ${time(data.duration)}`,
        }) +
        actions(list, queue + save) +
        trackTable(tracks, list, {
          missing: (i) => ctx.missing[i],
          empty: "This playlist is empty.",
        });
      for (const button of el.querySelectorAll("[data-share]")) {
        button.onclick = async () => {
          button.disabled = true;
          await shareAction(token, button.dataset.share, {
            saved: data.saved,
            notify: app.toast,
          });
          button.disabled = false;
        };
      }
      if (!playable)
        for (const button of el.querySelectorAll(
          ".mu-actions button:not([data-share=save])",
        ))
          button.disabled = true;
      app.refreshView();
    },
    {
      failed() {
        if (!app.current(el) || ctx.missing) return;
        el.innerHTML =
          '<div class="mu-empty">Couldn’t load the playlist. <button class="mu-btn">Retry</button></div>';
        el.querySelector("button").onclick = app.reload;
      },
    },
  );
}
