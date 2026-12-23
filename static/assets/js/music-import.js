// The Music page's Import view (/music/import): a playlist or album from
// another service, by its share link, or a pasted list or CSV export. The
// server reads the link (library/import/read), the songs are matched on
// YouTube Music 25 at a time so the page can show each one land
// (library/import/match), and the result is saved as one playlist
// (library/import/save). See docs/music.md, "Importing from other services".

import { api } from "/assets/js/music-api.js?v=1";
import { escapeHtml as h, icon, time } from "/assets/js/music-icons.js?v=1";

const SERVICES = [
  ["spotify", "Spotify", /(^|\.)spotify\.(com|link|app\.link)$|^spotify:/],
  ["apple", "Apple Music", /(^|\.)music\.apple\.com$|^itunes\.apple\.com$/],
  ["youtube", "YouTube Music", /(^|\.)youtube\.com$|^youtu\.be$/],
  ["deezer", "Deezer", /(^|\.)deezer\.(com|page\.link)$/],
  ["tidal", "TIDAL", /(^|\.)tidal\.com$/],
  ["soundcloud", "SoundCloud", /(^|\.)soundcloud\.com$/],
];

const ERRORS = {
  bad_link:
    "That doesn't look like a link. Copy the share link and paste it here.",
  unsupported:
    "That link isn't a playlist or album we can read. Use a share link to a playlist or album.",
  amazon:
    "Amazon Music doesn't share playlists publicly. Export it as text or CSV (for example with TuneMyMusic) and paste it below.",
  mix: "YouTube mixes are made for each listener and can't be imported. Save it as a playlist first.",
  not_found: "We couldn't find that playlist. Check that it's public.",
  private:
    "That playlist is private. Make it public on the service, then try again.",
  empty: "That playlist has no songs we can read.",
  upstream_failed: "That service didn't answer. Try again in a minute.",
  youtube_paused:
    "YouTube isn't answering us right now. Try again in a few minutes.",
  rate_limited: "You've imported a lot today. Try again later.",
};

const MAX_SONGS = 5000;
const CHUNK = 25;

function serviceOf(text) {
  const raw = String(text ?? "").trim();
  if (/^spotify:/.test(raw)) return "spotify";
  let host = "";
  try {
    host = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`).hostname;
  } catch {
    return null;
  }
  return SERVICES.find(([, , re]) => re.test(host))?.[0] ?? null;
}

function serviceName(id) {
  return SERVICES.find(([k]) => k === id)?.[1] ?? "";
}

function plural(n, one, many) {
  return `${n.toLocaleString()} ${n === 1 ? one : many}`;
}

function totalTime(songs) {
  const s = songs.reduce((sum, t) => sum + (Number(t.duration) || 0), 0);
  const hrs = Math.floor(s / 3600);
  const mins = Math.round((s % 3600) / 60);
  return hrs ? `${hrs} hr ${mins} min` : `${mins} min`;
}

function errorText(e) {
  return (
    ERRORS[e?.error] ??
    (e?.status === 429
      ? ERRORS.rate_limited
      : "Something went wrong. Try again.")
  );
}

// --- pasted lists --------------------------------------------------------------------

function parseCsv(text) {
  const rows = [];
  let row = [];
  let cell = "";
  let quoted = false;
  const sep = (() => {
    const first = text.split(/\r?\n/, 1)[0];
    const counts = [",", ";", "\t"].map((c) => [c, first.split(c).length]);
    return counts.sort((a, b) => b[1] - a[1])[0][0];
  })();
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (c === '"') quoted = false;
      else cell += c;
    } else if (c === '"' && cell === "") quoted = true;
    else if (c === sep) {
      row.push(cell);
      cell = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else cell += c;
  }
  if (cell || row.length) {
    row.push(cell);
    rows.push(row);
  }
  return rows.filter((r) => r.some((x) => x.trim()));
}

function seconds(value, header = "") {
  const v = String(value ?? "").trim();
  if (/^\d+:\d{2}(:\d{2})?$/.test(v))
    return v.split(":").reduce((s, n) => s * 60 + Number(n), 0);
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return /ms|milli/i.test(header) || n > 20000 ? Math.round(n / 1000) : n;
}

const COLUMN = {
  title: /^(track|song|title|name|track ?name|song ?name|track ?title)$/i,
  artist: /^(artist|artists|artist ?name(\(s\))?|artist ?names?|performer)$/i,
  album: /^(album|album ?name|album ?title|release)$/i,
  duration:
    /^(duration|length|time|duration ?\(ms\)|track ?duration ?\(ms\)|duration_ms)$/i,
  isrc: /^isrc$/i,
};

// A CSV export (Exportify, TuneMyMusic, Soundiiz and the like) or plain lines
// of "Artist - Title", one song a line.
export function parseList(text) {
  const src = String(text ?? "").replace(/^\uFEFF/, "");
  const rows = parseCsv(src);
  const head = rows[0]?.map((x) => x.trim()) ?? [];
  const col = {};
  for (const [key, re] of Object.entries(COLUMN))
    col[key] = head.findIndex((x) => re.test(x));
  if (rows.length > 1 && col.title >= 0) {
    return rows
      .slice(1)
      .map((r) => ({
        title: (r[col.title] ?? "").trim(),
        artist:
          col.artist >= 0
            ? (r[col.artist] ?? "").replace(/;\s*/g, ", ").trim()
            : "",
        album: col.album >= 0 ? (r[col.album] ?? "").trim() : "",
        duration:
          col.duration >= 0 ? seconds(r[col.duration], head[col.duration]) : 0,
        isrc: col.isrc >= 0 ? (r[col.isrc] ?? "").trim() : "",
      }))
      .filter((s) => s.title)
      .slice(0, MAX_SONGS);
  }
  return src
    .split(/\r?\n/)
    .map((line) => line.replace(/^\s*(\d+[.)]\s+|[-*•]\s+)/, "").trim())
    .filter(Boolean)
    .map((line) => {
      let duration = 0;
      line = line.replace(/\s+\(?(\d{1,2}:\d{2}(?::\d{2})?)\)?$/, (m, t) => {
        duration = seconds(t);
        return "";
      });
      let m = line.match(/^(.+?)\s+[-–—]\s+(.+)$/);
      if (m) return { artist: m[1].trim(), title: m[2].trim(), duration };
      m = line.match(/^(.+?)\s+by\s+(.+)$/i);
      if (m) return { title: m[1].trim(), artist: m[2].trim(), duration };
      m = line.split("\t");
      if (m.length >= 2)
        return { title: m[0].trim(), artist: m[1].trim(), duration };
      return { title: line, artist: "", duration };
    })
    .filter((s) => s.title)
    .slice(0, MAX_SONGS);
}

// The same list always gives the same id, so importing it twice is noticed.
function listId(songs) {
  let a = 0x811c9dc5;
  let b = 0x01000193;
  const text = songs.map((s) => `${s.title}|${s.artist}`).join("\n");
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    a = Math.imul(a ^ c, 0x01000193) >>> 0;
    b = Math.imul(b ^ c, 0x5bd1e995) >>> 0;
  }
  return `text:list:${a.toString(36)}${b.toString(36)}${songs.length}`;
}

// --- pieces --------------------------------------------------------------------------

function cover(src, cls = "") {
  return `<div class="art ${cls}">${
    src
      ? `<img src="${h(src)}" alt="" decoding="async" referrerpolicy="no-referrer" onerror="this.remove()">`
      : ""
  }${icon("music")}</div>`;
}

function songRow(s, i, state) {
  const status =
    state === "found"
      ? `<span class="st ok" title="Found">${icon("check")}</span>`
      : state === "missing"
        ? `<span class="st no" title="Not found on YouTube Music">${icon("minus")}</span>`
        : state === "busy"
          ? `<span class="st busy" aria-label="Finding"></span>`
          : `<span class="n">${i + 1}</span>`;
  return `<div class="mu-imp-row${state ? ` is-${state}` : ""}" data-i="${i}">${status}<div class="t"><b>${h(
    s.title,
  )}</b><small>${h(s.artist || "Unknown artist")}</small></div><span class="al">${h(
    s.album || "",
  )}</span><span class="d">${s.duration ? time(s.duration) : ""}</span></div>`;
}

function servicesStrip(active) {
  return `<ul class="mu-imp-services" aria-label="Services you can import from">${SERVICES.map(
    ([id, name]) =>
      `<li data-service="${id}"${active === id ? ' class="is-on"' : ""}>${h(name)}</li>`,
  ).join(
    "",
  )}<li data-service="text"${active === "text" ? ' class="is-on"' : ""}>Amazon Music &amp; others, as text</li></ul>`;
}

function providerOfSource(sourceId) {
  const p = String(sourceId ?? "").split(":")[0];
  if (p === "text") return "Pasted list";
  return serviceName(p) || (sourceId ? "Old player" : "");
}

// --- the view ------------------------------------------------------------------------

export async function importer(el, params, app) {
  let job = null; // the import running on this page
  let lib = null;
  try {
    lib = await app.library();
  } catch {}
  if (!app.current(el)) return;
  start();

  // Leaving the page stops a running import.
  const alive = () => app.current(el) && job && !job.cancelled;

  function start(prefill = "", error = "") {
    job = null;
    const recent = (lib?.playlists ?? [])
      .filter(
        (p) =>
          p.sourceId &&
          /^(spotify|apple|youtube|deezer|tidal|soundcloud|text):/.test(
            p.sourceId,
          ),
      )
      .slice(0, 6);
    el.innerHTML = `<header class="mu-imp-hero">
        <div class="kind">${icon("import")}Import</div>
        <h1>Bring your playlists over</h1>
        <p>Paste a link to a playlist or album. We find every song on YouTube Music and save it as a playlist in your library.</p>
      </header>
      <form class="mu-imp-link" novalidate>
        <label class="mu-imp-field">
          ${icon("link")}
          <input type="text" name="url" inputmode="url" autocomplete="off" spellcheck="false"
            placeholder="https://open.spotify.com/playlist/…" aria-label="Playlist or album link" value="${h(prefill)}">
          <button type="button" class="clear" data-imp="clear" aria-label="Clear"${prefill ? "" : " hidden"}>${icon("x")}</button>
        </label>
        <button type="submit" class="mu-imp-go">Continue${icon("right")}</button>
      </form>
      <p class="mu-imp-error" role="alert"${error ? "" : " hidden"}>${icon("alert")}<span>${h(error)}</span></p>
      ${servicesStrip(serviceOf(prefill))}
      <details class="mu-imp-text">
        <summary><span>${icon("fileText")}</span><div><b>Paste a list or upload a CSV</b><small>For Amazon Music, or exports from Exportify, TuneMyMusic and Soundiiz. One song a line, like “Artist - Title”.</small></div>${icon("down")}</summary>
        <form class="mu-imp-text-form" novalidate>
          <input type="text" name="name" maxlength="100" placeholder="Playlist name" aria-label="Playlist name">
          <textarea name="list" rows="7" spellcheck="false" placeholder="Daft Punk - One More Time&#10;Fleetwood Mac - Dreams&#10;Kendrick Lamar - Money Trees"></textarea>
          <div class="row">
            <label class="mu-btn file">${icon("upload")}Choose a file<input type="file" accept=".csv,.txt,.tsv,text/csv,text/plain" hidden></label>
            <span class="count"></span>
            <button type="submit" class="mu-imp-go small" disabled>Continue${icon("right")}</button>
          </div>
        </form>
      </details>
      ${
        recent.length
          ? `<section class="mu-sec mu-imp-recent"><div class="mu-sec-head"><h2>Imported playlists</h2></div><div class="mu-imp-recent-list">${recent
              .map(
                (p) =>
                  `<a href="/music/playlist/${h(p.id)}">${p.covers?.[0] ? `<div class="art"><img src="${h(p.covers[0])}" alt="" loading="lazy"></div>` : `<div class="art">${icon("music")}</div>`}<span><b>${h(
                    p.name,
                  )}</b><small>${h(providerOfSource(p.sourceId))} · ${plural(p.count, "song", "songs")}</small></span></a>`,
              )
              .join("")}</div></section>`
          : ""
      }`;

    const form = el.querySelector(".mu-imp-link");
    const input = form.url;
    const clear = form.querySelector('[data-imp="clear"]');
    const strip = el.querySelector(".mu-imp-services");
    const showError = (text) => {
      const box = el.querySelector(".mu-imp-error");
      box.hidden = !text;
      box.querySelector("span").textContent = text;
    };
    input.addEventListener("input", () => {
      const s = serviceOf(input.value);
      clear.hidden = !input.value;
      for (const li of strip.children)
        li.classList.toggle("is-on", li.dataset.service === s);
      showError("");
    });
    // Pasting a link starts at once.
    input.addEventListener("paste", () =>
      setTimeout(() => {
        if (serviceOf(input.value)) form.requestSubmit();
      }, 0),
    );
    clear.addEventListener("click", () => {
      input.value = "";
      input.dispatchEvent(new Event("input"));
      input.focus();
    });
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      const url = input.value.trim();
      if (!url) return input.focus();
      const go = form.querySelector(".mu-imp-go");
      go.disabled = true;
      go.classList.add("is-loading");
      input.readOnly = true;
      showError("");
      try {
        const found = await api("library/import/read", {
          method: "POST",
          body: { url },
        });
        if (!app.current(el)) return;
        preview(found);
      } catch (err) {
        if (!app.current(el)) return;
        go.disabled = false;
        go.classList.remove("is-loading");
        input.readOnly = false;
        showError(errorText(err));
      }
    });
    if (!prefill) input.focus({ preventScroll: true });

    const tf = el.querySelector(".mu-imp-text-form");
    const count = tf.querySelector(".count");
    const tgo = tf.querySelector(".mu-imp-go");
    let parsed = [];
    const recount = () => {
      parsed = parseList(tf.list.value);
      count.textContent = parsed.length
        ? plural(parsed.length, "song", "songs")
        : "";
      tgo.disabled = !parsed.length;
    };
    tf.list.addEventListener("input", recount);
    tf.querySelector('input[type="file"]').addEventListener(
      "change",
      async (e) => {
        const file = e.target.files?.[0];
        if (!file) return;
        if (file.size > 5 * 1024 * 1024)
          return app.toast("That file is too big");
        tf.list.value = await file.text();
        if (!tf.name.value)
          tf.name.value = file.name.replace(/\.[^.]+$/, "").slice(0, 100);
        recount();
      },
    );
    tf.addEventListener("submit", (e) => {
      e.preventDefault();
      if (!parsed.length) return;
      preview({
        provider: "text",
        providerName: "Pasted list",
        kind: "playlist",
        sourceId: listId(parsed),
        name: tf.name.value.trim() || "Imported playlist",
        owner: "",
        image: "",
        songs: parsed,
        existing:
          lib?.playlists?.find((p) => p.sourceId === listId(parsed)) ?? null,
      });
    });
  }

  function header(found, extra = "") {
    const kind = found.kind === "album" ? "Album" : "Playlist";
    const img = found.image || found.cover || "";
    const wash = img
      ? `<div class="mu-wash" aria-hidden="true"><img src="${h(img)}" alt="" referrerpolicy="no-referrer"></div>`
      : "";
    return `${wash}<div class="mu-head mu-imp-head">${cover(img)}<div class="mu-head-text"><div class="kind">${h(
      found.providerName,
    )} ${kind.toLowerCase()}</div><h1>${h(found.name)}</h1><div class="meta">${[
      found.owner ? h(found.owner) : "",
      plural(found.songs.length, "song", "songs"),
      found.songs.some((s) => s.duration) ? totalTime(found.songs) : "",
    ]
      .filter(Boolean)
      .join(" · ")}</div>${extra}</div></div>`;
  }

  function preview(found) {
    const view = el.closest(".mu-view");
    if (view) view.scrollTop = 0;
    const existing = found.existing;
    el.innerHTML = `${header(found)}
      ${
        existing
          ? `<div class="mu-imp-note">${icon("check")}<span>You've imported this before as <a href="/music/playlist/${h(
              existing.id,
            )}">${h(existing.name)}</a>.</span></div>`
          : ""
      }
      <div class="mu-actions">
        ${
          existing
            ? `<a class="mu-play" href="/music/playlist/${h(existing.id)}">${icon("play")}Open playlist</a>
               <button type="button" class="mu-btn" data-imp="go" data-replace="1">${icon("refresh")}Update it</button>`
            : `<button type="button" class="mu-play" data-imp="go">${icon("import")}Import ${plural(
                found.songs.length,
                "song",
                "songs",
              )}</button>`
        }
        <button type="button" class="mu-btn" data-imp="back">Cancel</button>
      </div>
      <label class="mu-imp-name">Save as <input type="text" maxlength="100" value="${h(found.name)}" aria-label="Playlist name"${existing ? " disabled" : ""}></label>
      <div class="mu-imp-list">${found.songs
        .slice(0, 200)
        .map((s, i) => songRow(s, i))
        .join("")}${
        found.songs.length > 200
          ? `<p class="mu-imp-more">and ${plural(found.songs.length - 200, "more song", "more songs")}</p>`
          : ""
      }</div>`;
    el.querySelector('[data-imp="back"]').addEventListener("click", () =>
      start(),
    );
    el.querySelector('[data-imp="go"]').addEventListener("click", (e) => {
      const name =
        el.querySelector(".mu-imp-name input").value.trim() || found.name;
      run(
        { ...found, name },
        { replace: Boolean(e.currentTarget.dataset.replace) },
      );
    });
  }

  async function run(found, { replace = false } = {}) {
    const songs = found.songs;
    job = { cancelled: false };
    const mine = job;
    const rows = new Array(songs.length);
    let done = 0;
    let found_ = 0;
    el.innerHTML = `${header(
      found,
      `<div class="mu-imp-progress" role="progressbar" aria-valuemin="0" aria-valuemax="${songs.length}" aria-valuenow="0"><div class="bar"><i></i></div><div class="txt"><b>Finding songs on YouTube Music…</b><span>0 of ${songs.length.toLocaleString()}</span></div></div>`,
    )}
      <div class="mu-actions"><button type="button" class="mu-btn" data-imp="stop">${icon("x")}Stop</button></div>
      <div class="mu-imp-list is-running">${songs.map((s, i) => songRow(s, i, i < CHUNK * 2 ? "busy" : "wait")).join("")}</div>`;
    const list = el.querySelector(".mu-imp-list");
    const bar = el.querySelector(".mu-imp-progress");
    el.querySelector('[data-imp="stop"]').addEventListener("click", () => {
      mine.cancelled = true;
      start();
    });

    const paint = (from, to) => {
      for (let i = from; i < to; i++) {
        const row = list.children[i];
        if (!row) continue;
        const state = rows[i]
          ? rows[i].missing
            ? "missing"
            : "found"
          : "busy";
        row.outerHTML = songRow(songs[i], i, state);
      }
    };
    const progress = () => {
      bar.setAttribute("aria-valuenow", String(done));
      bar.querySelector("i").style.width = `${(done / songs.length) * 100}%`;
      bar.querySelector(".txt span").textContent =
        `${done.toLocaleString()} of ${songs.length.toLocaleString()} · ${found_.toLocaleString()} found`;
    };

    // Two batches in flight; each retried once.
    let next = 0;
    let failure = null;
    async function worker() {
      while (next < songs.length && !failure) {
        const from = next;
        next += CHUNK;
        const to = Math.min(from + CHUNK, songs.length);
        paint(from, to);
        let answer = null;
        for (let attempt = 0; attempt < 2 && !answer; attempt++) {
          try {
            answer = await api("library/import/match", {
              method: "POST",
              body: { songs: songs.slice(from, to) },
            });
          } catch (e) {
            if ([401, 429, 503].includes(e?.status)) {
              failure = e;
              return;
            }
            if (attempt) failure = e;
          }
          if (mine.cancelled || !app.current(el)) return;
        }
        if (!answer) return;
        answer.rows.forEach((r, k) => {
          rows[from + k] = r;
          if (!r.missing) found_++;
        });
        done += to - from;
        paint(from, to);
        progress();
        // Keep the row being worked on in view, without fighting the reader.
        const view = el.closest(".mu-view");
        const row = list.children[Math.min(to, songs.length - 1)];
        if (
          view &&
          row &&
          view.scrollTop + view.clientHeight > row.offsetTop - 200
        )
          row.scrollIntoView({ block: "nearest", behavior: "smooth" });
      }
    }
    await Promise.all([worker(), worker()]);
    if (!alive() || mine !== job) return;
    if (failure) {
      app.toast(errorText(failure));
      bar.querySelector(".txt b").textContent = "Import stopped";
      el.querySelector(".mu-actions").innerHTML =
        `<button type="button" class="mu-btn" data-imp="again">${icon("refresh")}Try again</button>`;
      el.querySelector('[data-imp="again"]').addEventListener("click", () =>
        run(found, { replace }),
      );
      return;
    }
    bar.querySelector(".txt b").textContent = "Saving your playlist…";
    let saved;
    try {
      saved = await api("library/import/save", {
        method: "POST",
        body: { sourceId: found.sourceId, name: found.name, rows, replace },
      });
    } catch (e) {
      if (!app.current(el)) return;
      app.toast(
        e?.error === "too_many_playlists"
          ? "You've reached the limit of 200 playlists"
          : errorText(e),
      );
      bar.querySelector(".txt b").textContent = "Couldn't save the playlist";
      el.querySelector(".mu-actions").innerHTML =
        `<button type="button" class="mu-btn" data-imp="again">${icon("refresh")}Try again</button>`;
      el.querySelector('[data-imp="again"]').addEventListener("click", () =>
        run(found, { replace }),
      );
      return;
    }
    if (!app.current(el)) return;
    job = null;
    app.library(true).catch(() => {});
    finish(found, saved, rows);
  }

  function finish(found, saved, rows) {
    const missing = rows
      .map((r, i) => (r.missing ? i : -1))
      .filter((i) => i >= 0);
    const matched = rows.length - missing.length;
    const all = !missing.length;
    el.innerHTML = `${header(found)}
      <div class="mu-imp-done${all ? " is-all" : ""}">
        <div class="ring" style="--p:${(matched / rows.length) * 100}"><span>${Math.round((matched / rows.length) * 100)}%</span></div>
        <div><b>${saved.existed ? "Already in your library" : saved.replaced ? "Playlist updated" : "Playlist saved"}</b><p>${
          all
            ? `All ${plural(rows.length, "song was", "songs were")} found.`
            : `Found ${matched.toLocaleString()} of ${plural(rows.length, "song", "songs")}. ${
                missing.length === 1
                  ? "The one we couldn't find stays"
                  : `The ${missing.length.toLocaleString()} we couldn't find stay`
              } in the playlist, greyed out.`
        }</p></div>
      </div>
      <div class="mu-actions">
        <a class="mu-play" href="/music/playlist/${h(saved.id)}">${icon("play")}Open playlist</a>
        <button type="button" class="mu-btn" data-imp="another">${icon("import")}Import another</button>
      </div>
      ${
        missing.length
          ? `<section class="mu-sec"><div class="mu-sec-head"><h2>Not found</h2></div><div class="mu-imp-list">${missing
              .slice(0, 300)
              .map((i) => songRow(found.songs[i], i, "missing"))
              .join("")}</div></section>`
          : ""
      }`;
    el.querySelector('[data-imp="another"]').addEventListener("click", () =>
      start(),
    );
  }
}
