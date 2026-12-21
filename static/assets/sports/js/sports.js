import { createTV } from "/assets/sports/js/sports-tv.js?v=2";
import { playMatch } from "/assets/sports/js/sports-player.js?v=9";
import { watchMotion } from "/assets/sports/js/sports-motion.js?v=4";

const el = (id) => document.getElementById("sports-" + id);
const signin = el("signin");
const list = el("list");
const results = el("results");
const status = el("status");
const reset = status.querySelector("button");
const query = el("query");
const league = el("league");
const tabs = el("categories");
const modes = el("modes");
const tvRoot = el("tv");
const sourceControl = el("source-control");
const sourceSelect = el("source");
let mode = "all",
  tv;
const watch = el("watch");
const video = el("video");
const playbackStatus = el("playback-status");
const labels = {
  unknown: "On air",
  live: "Live",
  replay: "Replay",
  recent: "Recently listed",
  starting: "Awaiting live",
  upcoming: "Upcoming",
  unconfirmed: "Time TBA",
  tv: "24/7 TV",
};
const groupOrder = { recent: 1, starting: 2, upcoming: 3, unconfirmed: 4 };
const scheduled = (game) =>
  ["upcoming", "starting", "unconfirmed"].includes(game.kind);
const snapshots = new Map();
const refreshGrace = 75000;
const icons = {
  all: "layer-group",
  soccer: "futbol",
  basketball: "basketball",
  football: "football",
  hockey: "hockey-puck",
  baseball: "baseball",
  mma: "hand-fist",
  combat: "hand-fist",
  tennis: "table-tennis-paddle-ball",
  motorsports: "flag-checkered",
  cricket: "baseball-bat-ball",
  college: "graduation-cap",
  softball: "baseball",
  golf: "golf-ball-tee",
  volleyball: "volleyball",
  bowling: "bowling-ball",
  pickleball: "table-tennis-paddle-ball",
  cornhole: "bullseye",
  billiards: "circle-dot",
  boxing: "hand-fist",
  rugby: "football",
  cycling: "bicycle",
  swimming: "person-swimming",
};
const priority = { basketball: 0, hockey: 1, soccer: 2 };
const bySport = (a, b) => (priority[a] ?? 3) - (priority[b] ?? 3);
const liveFirst = (a, b) =>
  Number(b.kind === "live") - Number(a.kind === "live");
const nameOf = (sport) =>
  ({ all: "All sports", mma: "MMA" })[sport] ||
  sport[0].toUpperCase() + sport.slice(1);
const searchKey = (text) =>
  text
    .normalize("NFKD")
    .replace(/\p{Mark}/gu, "")
    .toLowerCase()
    .replace(/[^\p{Letter}\d]+/gu, "");
function searchable(game) {
  const college =
    /\b(?:ncaa\w*|college|collegiate|naia|njcaa|acc|sec|big (?:ten|12|east)|pac-?12|hbcu|swac|meac)\b/i.test(
      game.league,
    );
  return searchKey(
    [
      game.title,
      game.sourceTitle,
      game.league,
      game.leagueId,
      game.sport,
      game.home?.name,
      game.away?.name,
      game.home?.code,
      game.away?.code,
      college ? "college" : "",
    ].join(" "),
  );
}
let games = [],
  sport = "all",
  sessionVersion = 0,
  selected,
  stop,
  loading,
  disposed = false,
  failed = false;
let lastSignature = "",
  notice = "";
const span = (cls, value) => {
  const node = document.createElement("span");
  node.className = cls;
  if (value) node.textContent = value;
  return node;
};

const validCrest = (url) =>
  /^https:\/\/(?:a\.espncdn\.com|r2\.thesportsdb\.com)\//i.test(url);
function side(team, fallback, failed) {
  const panel = span("sports-side");
  const color =
    /^#[\da-f]{6}$/i.test(team.color) && !/^#(?:fff|eee)/i.test(team.color)
      ? team.color
      : fallback;
  panel.style.setProperty("--club", color);
  for (const cls of ["sports-watermark", "sports-crest"]) {
    const img = new Image();
    img.alt = "";
    img.loading = "lazy";
    img.decoding = "async";
    img.referrerPolicy = "no-referrer";
    img.className = cls;
    img.onerror = failed;
    img.src = team.logo;
    panel.append(img);
  }
  return panel;
}

// Fixed local choices only. The feed describes the event, never the asset path.
const photoChoices = [
  [/\b(?:khl|mhl)\b/i, ["hockey-goal", "hockey-ice"]],
  [/\bnhl\b/i, ["hockey-faceoff", "hockey"]],
  [
    /\b(?:hockey|pwhl)\b/i,
    ["hockey", "hockey-goal", "hockey-ice", "hockey-faceoff"],
  ],
  [/\b(?:rodeo|bull riding|pbr)\b/i, ["rodeo"]],
  [/\b(?:snocross|snowmobile)\b/i, ["snocross"]],
  [/\b(?:wwe|aew|wrestling)\b/i, ["wrestling", "wrestling2"]],
  [
    /\b(?:soccer|epl|uefa|fifa|futsal|hmnl|espn fc|champions league|laliga|premier league|mls)\b/i,
    ["soccer", "soccer-field"],
  ],
  [
    /\b(?:basketball|wnba|nba|ncaab|euroleague|nbb)\b/i,
    ["basketball", "basketball-ball", "basketball-hoop"],
  ],
  [/\b(?:nfl|football|ncaaf|the insiders)\b/i, ["football", "football-line"]],
  [/\b(?:baseball|mlb)\b/i, ["baseball", "baseball-field"]],
  [/\b(?:boxing|mayweather|combat)\b/i, ["boxing"]],
  [/\b(?:mma|ufc|pfl)\b/i, ["mma"]],
  [/\b(?:table tennis|ping pong)\b/i, ["tabletennis"]],
  [/\b(?:tennis|atp|wta)\b/i, ["tennis"]],
  [/\b(?:billiards|pool|snooker)\b/i, ["billiards"]],
  [/\b(?:pickleball|ppa)\b/i, ["pickleball2", "pickleball"]],
  [/\b(?:golf|pga|lpga)\b/i, ["golf2", "golf"]],
  [
    /\b(?:motorsports?|motors? racing|racing|nascar|formula 1|f1)\b/i,
    ["motorsports"],
  ],
  [/\b(?:cricket|wncl|ipl)\b/i, ["cricket"]],
  ...[
    "badminton",
    "bowling",
    "cornhole",
    "cycling",
    "darts",
    "esports",
    "handball",
    "lacrosse",
    "rugby",
    "softball",
    "swimming",
    "volleyball",
  ].map((name) => [new RegExp("\\b" + name + "\\b", "i"), [name]]),
];
function choosePhoto(game, used) {
  const text = [game.sport, game.league, game.title].join(" ");
  const choices = photoChoices.find(([pattern]) => pattern.test(text))?.[1] || [
    "arena",
    "broadcast",
    "stadium",
    "night",
  ];
  const index = used.get(choices[0]) || 0;
  used.set(choices[0], index + 1);
  return choices[index % choices.length];
}
function artwork(game, photo) {
  const frame = span("sports-cover");
  let replaced = false;
  function usePhoto() {
    if (replaced) return;
    replaced = true;
    const poster = new Image();
    poster.className = "sports-poster";
    poster.alt = "";
    poster.loading = "lazy";
    poster.decoding = "async";
    poster.onerror = () => {
      poster.onerror = null;
      poster.src = "/assets/sports/photos/arena.jpg";
    };
    poster.src = "/assets/sports/photos/" + photo + ".jpg";
    frame.replaceChildren(poster);
    if (validCrest(game.leagueLogo)) {
      const crest = new Image();
      crest.alt = "";
      crest.loading = "lazy";
      crest.referrerPolicy = "no-referrer";
      crest.className = "sports-league-logo";
      crest.onerror = () => crest.remove();
      crest.src = game.leagueLogo;
      frame.append(crest);
    }
  }
  if (validCrest(game.home?.logo) && validCrest(game.away?.logo)) {
    frame.append(
      side(game.home, "#334a83", usePhoto),
      side(game.away, "#94323f", usePhoto),
      span("sports-vs", "VS"),
    );
  } else usePhoto();
  return frame;
}

const startTime = new Intl.DateTimeFormat(undefined, {
  weekday: "short",
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
});
function card(game, used) {
  const playable = !scheduled(game);
  const showTime = game.kind === "upcoming";
  const button = document.createElement(playable ? "button" : "article");
  if (playable) button.type = "button";
  button.className = "sports-card";
  button.dataset.match = game.id;
  const art = span("sports-art");
  art.setAttribute("aria-hidden", "true");
  const label = labels[game.kind] || "On air";
  art.append(artwork(game, choosePhoto(game, used)));
  if (playable) art.append(span("sports-play", "▶"));
  art.append(
    span(
      "sports-state " + game.kind,
      showTime
        ? new Date(game.start).toLocaleTimeString([], {
            hour: "numeric",
            minute: "2-digit",
          })
        : label,
    ),
  );
  const caption = showTime
    ? game.league + " · " + startTime.format(new Date(game.start))
    : !playable || game.kind === "recent" || sport === "all"
      ? game.league
      : game.kind === "live"
        ? "Live now"
        : "On air until " +
          new Date(game.end).toLocaleTimeString([], {
            hour: "numeric",
            minute: "2-digit",
          });
  button.setAttribute(
    "aria-label",
    (playable ? "Watch " : "") + game.title + ", " + caption + ", " + label,
  );
  button.append(
    art,
    span("sports-name", game.title),
    span("sports-meta", caption),
  );
  if (playable) button.addEventListener("click", () => openGame(game));
  return button;
}

function setSport(next) {
  sport = next;
  league.value = "";
  render();
}

function controls() {
  const visible =
    mode === "live" ? games.filter((g) => g.kind === "live") : games;
  const sports = [...new Set(visible.map((g) => g.sport))].sort(bySport);
  sports.unshift("all");
  if (!sports.includes(sport)) sport = "all";
  const sportKey = JSON.stringify(sports);
  if (tabs.dataset.values !== sportKey) {
    tabs.dataset.values = sportKey;
    tabs.replaceChildren(
      ...sports.map((value) => {
        const b = document.createElement("button");
        b.type = "button";
        b.dataset.sport = value;
        const i = document.createElement("i");
        i.className = "fa-solid fa-" + (icons[value] || "tower-broadcast");
        i.setAttribute("aria-hidden", "true");
        b.append(i, nameOf(value));
        b.addEventListener("click", () => setSport(value));
        return b;
      }),
    );
  }
  for (const b of tabs.children)
    b.setAttribute("aria-pressed", String(b.dataset.sport === sport));
  const leagues = [
    ...new Set(
      visible
        .filter((g) => sport === "all" || g.sport === sport)
        .map((g) => g.league),
    ),
  ].sort();
  const leagueKey = JSON.stringify(leagues);
  if (league.dataset.values !== leagueKey) {
    const prev = league.value;
    league.dataset.values = leagueKey;
    league.replaceChildren(
      new Option("All leagues", ""),
      ...leagues.map((name) => new Option(name, name)),
    );
    league.value = leagues.includes(prev) ? prev : "";
  }
}

function groupHeading(game) {
  if (game.kind === "recent") return labels.recent;
  if (game.kind === "starting") return "Awaiting live confirmation";
  if (game.kind === "unconfirmed") return "Time unconfirmed";
  if (game.kind === "upcoming")
    return new Date(game.start).toLocaleDateString(undefined, {
      weekday: "long",
      month: "short",
      day: "numeric",
    });
  return sport === "all" ? nameOf(game.sport) : game.league;
}

function render() {
  controls();
  const terms = query.value.split(/\s+/).map(searchKey).filter(Boolean);
  const onlyLive = mode === "live";
  const groups = new Map();
  for (const g of games) {
    if (sport !== "all" && g.sport !== sport) continue;
    if (league.value && league.value !== g.league) continue;
    if (onlyLive && g.kind !== "live") continue;
    if (terms.length) {
      const text = searchable(g);
      if (!terms.every((term) => text.includes(term))) continue;
    }
    const key = groupHeading(g);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(g);
  }
  const sections = [],
    used = new Map();
  for (const matches of groups.values()) matches.sort(liveFirst);
  const ordered = [...groups].sort(([, a], [, b]) => {
    const order = (groupOrder[a[0].kind] || 0) - (groupOrder[b[0].kind] || 0);
    if (order) return order;
    if (a[0].kind === "upcoming")
      return Date.parse(a[0].start) - Date.parse(b[0].start);
    return liveFirst(a[0], b[0]) || bySport(a[0].sport, b[0].sport);
  });
  for (const [heading, matches] of ordered) {
    const section = document.createElement("section");
    const title = document.createElement("h2");
    title.textContent = heading;
    const grid = document.createElement("div");
    grid.className = "sports-grid";
    grid.append(...matches.map((game) => card(game, used)));
    section.append(title, grid);
    sections.push(section);
  }
  const active = results.contains(document.activeElement)
    ? document.activeElement.dataset.match
    : null;
  results.replaceChildren(...sections);
  if (active)
    results
      .querySelector('[data-match="' + active + '"]')
      ?.focus({ preventScroll: true });
  results.setAttribute("aria-busy", "false");
  const filtered = Boolean(terms.length || league.value || sport !== "all");
  status.hidden = sections.length > 0 && !notice;
  status.querySelector("p").textContent =
    notice ||
    (failed
      ? "Matches are temporarily unavailable."
      : filtered
        ? "No matches found."
        : onlyLive
          ? "No confirmed live matches right now."
          : mode === "upcoming"
            ? "No upcoming events right now."
            : "No games are on air right now.");
  reset.hidden = Boolean(notice && sections.length);
  reset.textContent = failed || !filtered ? "Refresh" : "Clear filters";
}

function clearSession() {
  const wasWatching = Boolean(selected);
  selected = null;
  stop?.();
  stop = null;
  loading?.abort();
  loading = null;
  snapshots.clear();
  games = [];
  lastSignature = notice = "";
  tv?.dispose();
  tv = undefined;
  mode = "all";
  sport = "all";
  query.value = league.value = "";
  el("heading").textContent = "Sports";
  for (const b of modes.children)
    b.setAttribute("aria-pressed", String(b.dataset.mode === mode));
  modes.hidden = watch.hidden = list.hidden = true;
  el("title").textContent = el("subtitle").textContent = "";
  video.removeAttribute("aria-label");
  results.replaceChildren();
  controls();
  const link = signin.querySelector("a");
  // Bunny strips cookies, and native HLS cannot send the session header.
  if (/\.b-cdn\.net\.?$/i.test(location.hostname)) {
    el("signin-title").textContent =
      "This mirror can’t keep you signed in to Sports";
    link.href = "https://55gms.com/sports";
    link.textContent = "Open Sports on 55gms.com";
    link.rel = "noreferrer";
  }
  signin.hidden = false;
  if (wasWatching) link.focus();
}

const modeTitles = { all: "Sports", live: "Live now", upcoming: "Upcoming" };
function showMode(next) {
  if (disposed || selected || !signin.hidden || next === mode) return;
  loading?.abort();
  loading = null;
  snapshots.clear();
  tv?.hide();
  mode = next;
  for (const button of modes.children)
    button.setAttribute("aria-pressed", String(mode === button.dataset.mode));
  list.hidden = mode === "tv";
  if (mode === "tv") {
    tv ??= createTV({
      root: tvRoot,
      onWatch: openChannel,
      onSignOut: clearSession,
    });
    tv.show();
    return;
  }
  el("heading").textContent = modeTitles[mode];
  results.setAttribute("aria-busy", "true");
  results.replaceChildren();
  games = [];
  lastSignature = notice = query.value = league.value = "";
  failed = false;
  sport = "all";
  controls();
  status.hidden = false;
  status.querySelector("p").textContent =
    mode === "upcoming" ? "Checking upcoming events…" : "Checking matches…";
  reset.hidden = true;
  refresh();
}

function validListing(game, schedule) {
  if (
    typeof game?.id !== "string" ||
    !/^[0-9a-f]{16}$/.test(game.id) ||
    typeof game.title !== "string" ||
    !game.title.trim()
  )
    return false;
  // The server classifies current and future windows. Do not hide a valid
  // kickoff because the browser and server clocks disagree.
  if (schedule) {
    if (mode === "upcoming" && game.kind !== "upcoming") return false;
    return (
      scheduled(game) &&
      (game.kind === "unconfirmed" || Number.isFinite(Date.parse(game.start)))
    );
  }
  return (
    ["live", "replay", "unknown", "recent"].includes(game.kind) &&
    Date.parse(game.end) > Date.parse(game.start)
  );
}

// Match timestamps use the API clock. Only trust a fresh, same-origin HTTP
// date close enough to be a plausible clock difference.
function clockOffset(response) {
  const date = response.headers?.get("Date");
  if (
    !date ||
    !response.url ||
    new URL(response.url).origin !== location.origin
  )
    return 0;
  const stamp = Date.parse(date);
  const offset = stamp - Date.now();
  return Math.abs(offset) <= 86400000 && new Date(stamp).toUTCString() === date
    ? offset
    : 0;
}

function retainRecent(section) {
  const previous = snapshots.get(section);
  if (
    !previous ||
    previous.version !== sessionVersion ||
    Date.now() - previous.received >= refreshGrace
  ) {
    snapshots.delete(section);
    return;
  }
  const now = Date.now() + previous.offset;
  previous.rows = previous.rows.filter((game) => {
    if (game.kind === "unconfirmed") return true;
    if (game.kind === "upcoming") return Date.parse(game.start) > now;
    if (game.kind === "starting") return Date.parse(game.start) + 600000 > now;
    return Date.parse(game.end) > now;
  });
}

function mergeSections() {
  // Keep the two snapshots separate so a kickoff has only one card,
  // regardless of which endpoint finishes first.
  const air = snapshots.get("matches")?.rows || [];
  const later = snapshots.get("upcoming")?.rows || [];
  const ids = new Set(air.map((game) => game.id));
  games = air.concat(later.filter((game) => !ids.has(game.id)));
}

async function refresh() {
  if (disposed || loading || selected || !signin.hidden || mode === "tv")
    return;
  const request = new AbortController();
  loading = request;
  const active = () => !disposed && !selected && !request.signal.aborted;
  // A slow schedule must not hold up live games. Replace each catalog separately.
  const sections =
    mode === "all"
      ? ["matches", "upcoming"]
      : [mode === "live" ? "matches" : "upcoming"];
  const errors = [];
  let pending = sections.length;
  async function fetchSection(section) {
    const schedule = section === "upcoming";
    const version = sessionVersion;
    const get = () =>
      fetch("/api/sports/v1/" + section, {
        cache: "no-store",
        signal: AbortSignal.any([request.signal, AbortSignal.timeout(35000)]),
      });
    try {
      let r = await get();
      if (!active()) return;
      if (r.status === 401 && version !== sessionVersion) r = await get();
      if (!active()) return;
      if (r.status === 401) return clearSession();
      if (!r.ok) {
        if (r.status < 500 && ![408, 429].includes(r.status))
          snapshots.delete(section);
        throw Error("Match service returned HTTP " + r.status);
      }
      const offset = clockOffset(r);
      const { matches } = await r.json();
      if (!active()) return;
      const rows = matches
        .filter((game) => validListing(game, schedule))
        .map((g) => ({
          ...g,
          sport: g.sport || "other",
          league: g.league || nameOf(g.sport || "other"),
        }));
      snapshots.set(section, {
        rows,
        offset,
        received: Date.now(),
        version: sessionVersion,
      });
    } catch (err) {
      if (!active()) return;
      console.warn("[sports] Could not load " + section, err.message);
      errors.push(schedule ? "Scheduled events" : "Current games");
      retainRecent(section);
    } finally {
      pending--;
      // A game can move between endpoints at kickoff. Avoid resetting a
      // selected sport or league in the gap between the two responses.
      const publish =
        active() && (!pending || (sport === "all" && !league.value));
      if (publish) mergeSections();
      if (publish && (!pending || games.length)) {
        const signature = JSON.stringify(games);
        const warning = pending
          ? notice
          : errors.length === sections.length && games.length
            ? "Couldn’t refresh. Showing recent listings."
            : errors.length === 1 && sections.length > 1
              ? "Couldn’t refresh " + errors[0].toLowerCase() + "."
              : "";
        const wasFailed = failed;
        failed = errors.length === sections.length;
        if (
          signature !== lastSignature ||
          failed !== wasFailed ||
          notice !== warning
        ) {
          lastSignature = signature;
          notice = warning;
          render();
        }
      }
    }
  }
  try {
    await Promise.all(sections.map(fetchSection));
  } finally {
    if (loading === request) loading = null;
  }
}

function openChannel(channel) {
  openGame({
    id: channel.id,
    title: channel.name,
    league: channel.description || "Live TV",
    kind: "tv",
    end: new Date(Date.now() + 86400000).toISOString(),
  });
}
async function listSources(id, signal) {
  try {
    const response = await fetch("/api/sports/v1/tv/" + id + "/sources", {
      cache: "no-store",
      signal: AbortSignal.any([signal, AbortSignal.timeout(35000)]),
    });
    if (signal.aborted) return;
    if (response.status === 401) return clearSession();
    if (!response.ok) return;
    const { sources } = await response.json();
    if (signal.aborted) return;
    for (const source of sources) {
      if (/^[0-9a-f]{16}$/.test(source.id) && typeof source.label === "string")
        sourceSelect.append(new Option(source.label, source.id));
    }
  } catch {
    /* Automatic playback runs independently of the menu. */
  }
}

function openGame(game) {
  if (disposed || selected || !signin.hidden) return;
  selected = game.id;
  loading?.abort();
  loading = null;
  const isTV = game.kind === "tv";
  const sources = new AbortController();
  tv?.hide();
  modes.hidden = list.hidden = true;
  el("back").textContent = isTV ? "← All channels" : "← All matches";
  sourceControl.hidden = !isTV;
  if (isTV) {
    sourceSelect.replaceChildren(new Option("Automatic", ""));
    listSources(game.id, sources.signal);
  }
  watch.hidden = false;
  el("title").textContent = game.title;
  el("subtitle").textContent =
    game.league + " · " + (labels[game.kind] || "On air");
  video.setAttribute("aria-label", game.title);
  el("title").focus({ preventScroll: true });
  window.scrollTo(0, 0);
  let deadline = game.end;
  const offset = isTV ? 0 : snapshots.get("matches")?.offset || 0;
  const now = () => Date.now() + offset;
  let expiry, reconnect, release;
  let attempts = 0;
  function showStatus(message) {
    if (playbackStatus.textContent === message) return;
    playbackStatus.hidden = !message;
    playbackStatus.textContent = message;
    video.controls = !message;
  }
  showStatus("Checking streams…");
  // Player timers stop when a source fails. Keep the watch view's earliest
  // deadline running throughout the delay before the next connection.
  function checkExpiry() {
    if (disposed || selected !== game.id) return;
    const left = Date.parse(deadline) - now();
    if (left <= 0) return closeGame("This broadcast has ended.");
    expiry = setTimeout(checkExpiry, Math.min(left, 2_147_483_647));
  }
  function connect() {
    if (disposed || selected !== game.id) return;
    if (Date.parse(deadline) <= now())
      return closeGame("This broadcast has ended.");
    release = playMatch(
      video,
      "/api/sports/v1/" +
        (isTV ? "tv/" : "matches/") +
        game.id +
        "/playback" +
        (isTV && sourceSelect.value
          ? "?source=" + encodeURIComponent(sourceSelect.value)
          : ""),
      {
        mediaRoot: new URL("/api/sports/v1/media/", location.origin),
        maxAttempts: 24,
        now,
        endsAt: deadline,
        onDeadline: (iso) => {
          if (Date.parse(iso) >= Date.parse(deadline)) return;
          deadline = iso;
          clearTimeout(expiry);
          checkExpiry();
        },
        watchMotion,
        onReady() {
          attempts = 0;
          showStatus("");
        },
        onSwitch() {
          if (playbackStatus.hidden) showStatus("Reconnecting…");
        },
        onUnavailable(error) {
          if (disposed || selected !== game.id) return;
          if (error?.status === 401) return clearSession();
          if (error?.code === "unsupported_hls")
            return showStatus(
              "This browser can’t play HLS video. Try another browser.",
            );
          // Keep the match open. A late feed can appear on the next check.
          // Leave the message in place while a new lookup is in flight.
          const exhausted = error?.code === "no_streams";
          showStatus(exhausted ? "No available streams" : "Reconnecting…");
          clearTimeout(reconnect);
          reconnect = setTimeout(
            connect,
            exhausted
              ? 25000
              : Math.min(30000, 2000 * 2 ** Math.min(4, attempts++)),
          );
        },
        onEnded: () => closeGame("This broadcast has ended."),
      },
    );
  }
  if (isTV)
    sourceSelect.onchange = () => {
      release?.();
      clearTimeout(reconnect);
      attempts = 0;
      showStatus("Checking streams…");
      connect();
    };
  stop = () => {
    sources.abort();
    sourceSelect.onchange = null;
    sourceControl.hidden = true;
    sourceSelect.replaceChildren();
    clearTimeout(expiry);
    clearTimeout(reconnect);
    release?.();
    showStatus("");
  };
  checkExpiry();
  connect();
}

function closeGame(message) {
  const previous = selected;
  selected = null;
  stop?.();
  stop = null;
  watch.hidden = true;
  modes.hidden = false;
  if (mode === "tv") return tv.show();
  list.hidden = false;
  notice = message || "";
  if (message) {
    games = games.filter((g) => g.id !== previous);
    lastSignature = "";
    render();
  } else {
    refresh();
  }
  (results.querySelector('[data-match="' + previous + '"]') || query).focus();
}

reset.addEventListener("click", () => {
  notice = "";
  query.value = "";
  setSport("all");
  refresh();
});
query.addEventListener("input", render);
league.addEventListener("change", render);
for (const button of modes.children)
  button.addEventListener("click", () => showMode(button.dataset.mode));
el("back").addEventListener("click", () => closeGame());
// Profile changes invalidate the previous tab's view. Only a fresh API
// response can populate the schedule for a different signed-in user.
window.addEventListener("storage", (event) => {
  if (disposed) return;
  if (event.key === "gms-session") {
    // The storage change is a hint only. The API must verify the cookie.
    if (!event.newValue || event.newValue === event.oldValue) return;
    sessionVersion++;
    if (!signin.hidden) {
      signin.hidden = true;
      modes.hidden = list.hidden = false;
      refresh();
    }
    return;
  }
  if (event.key !== "uuid" && event.key !== null) return;
  clearSession();
  if (event.key === "uuid" && event.newValue) {
    signin.hidden = true;
    modes.hidden = list.hidden = false;
    refresh();
  }
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && selected && !document.fullscreenElement)
    closeGame();
});
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) refresh();
});
const poll = setInterval(() => {
  if (!document.hidden) refresh();
}, 25000);
window.GMSPage?.onLeave(() => {
  disposed = true;
  clearInterval(poll);
  tv?.dispose();
  loading?.abort();
  stop?.();
});
controls();
refresh();
