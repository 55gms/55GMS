import { playMatch } from "/assets/sports/js/sports-player.js?v=7";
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
const live = el("live");
const watch = el("watch");
const video = el("video");
const labels = { unknown: "On air", live: "Live", replay: "Replay" };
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
  cricket: "trophy",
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

function side(team, fallback) {
  const panel = span("sports-side");
  const color =
    /^#[\da-f]{6}$/i.test(team.color) && !/^#(?:fff|eee)/i.test(team.color)
      ? team.color
      : fallback;
  panel.style.setProperty("--club", color);
  for (const cls of ["sports-watermark", "sports-crest"]) {
    const code = () => span(cls + " sports-code", team.code);
    if (
      !/^https:\/\/(?:a\.espncdn\.com|r2\.thesportsdb\.com)\//i.test(team.logo)
    ) {
      panel.append(code());
      continue;
    }
    const img = new Image();
    img.alt = "";
    img.referrerPolicy = "no-referrer";
    img.className = cls;
    img.onerror = () => img.replaceWith(code());
    img.src = team.logo;
    panel.append(img);
  }
  return panel;
}

// Static, self-contained illustrations. No event data is inserted into the SVGs.
const illustration = (top, bottom, scene) =>
  "data:image/svg+xml," +
  encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 370 200">' +
      '<linearGradient id="bg" x2="0" y2="1"><stop stop-color="' +
      top +
      '"/><stop offset="1" stop-color="' +
      bottom +
      '"/></linearGradient>' +
      '<rect width="370" height="200" fill="url(#bg)"/>' +
      scene +
      "</svg>",
  );

const golf = illustration(
  "#47aff4",
  "#fff8b6",
  `
  <circle cx="101" cy="76" r="52" fill="#fffbd0" opacity=".32"/>
  <circle cx="101" cy="76" r="36" fill="#fffbd0"/>
  <path fill="#fff" opacity=".8" d="M-7 40h89c-6-8-13-9-24-8-7-15-25-14-31-4q-19-2-34 12M144 65h48q-7-7-15-6-9-12-20 0-9 0-13 6"/>
  <path fill="#368d99" d="M0 84 44 65l68 39 51-21 33 10 70-29 28 12 76-27v105H0Z"/>
  <path fill="#156f69" d="M0 101Q69 72 153 110T370 79v65H0Z"/>
  <g fill="#0b4852">
    <defs><path id="fir" d="m0-37-8 19h3l-7 13h4l-7 12h30L8-5h4L5-18h3Z"/></defs>
    <use href="#fir" transform="translate(12 105) scale(1.7)"/><use href="#fir" x="34" y="109"/>
    <use href="#fir" x="305" y="107"/><use href="#fir" transform="translate(328 99) scale(1.3)"/>
    <use href="#fir" transform="translate(358 102) scale(1.8)"/>
  </g>
  <path fill="#21754f" d="M0 104Q106 125 188 113T370 99V200H0Z"/>
  <path fill="#65b844" d="M0 134Q112 94 370 124V200H0Z"/>
  <path fill="#ffe0a2" d="M0 162q18-34 94-34-40 5-40 29t-54 5M292 124q42 1 78 17v17q-16-23-78-34"/>
  <path fill="#acdc55" d="M25 200q57-24 52-42c-9-33 130-48 223-25 41 10 25 36 92 46v21Z"/>
  <path fill="#d9f574" opacity=".55" d="M49 200q48-24 49-51l27-14q-4 28-33 65Zm104 0 17-74h18l8 74Zm99 0-17-77 30 3 48 74Z"/>
  <path fill="#37763d" opacity=".65" d="m214 151 111 29-2-4-73-19 22-4-14-4-34 3Z"/>
  <ellipse cx="215" cy="151" rx="12" ry="4" fill="#15383a"/>
  <path stroke="white" stroke-width="4" d="M215 151V29"/>
  <path fill="#f7413d" d="M217 31q19-9 41-1t30 0l-14 17 13 15q-14 6-31-2t-39 1Z"/>
  <path fill="#ba2345" d="M251 29q11 2 21 18l-13 14-8-3q6-14 0-29"/>
  <ellipse fill="#598242" cx="143" cy="171" rx="14" ry="4"/>
  <circle cx="137" cy="163" r="10" fill="#d3ecf6"/><circle cx="135" cy="161" r="8" fill="#fff"/>
`,
);

const court = (floor, markings, ball) =>
  illustration(
    "#0d295e",
    floor,
    `
  <path d="M0 0h370L0 90Z" fill="#080f39" opacity=".35"/>
  <path d="M0 173V84L126 0h179L98 200H0Z" fill="#69dbff" opacity=".14"/>
  <path fill="${markings}" d="M89 44H281L420 200H-50Z"/>
  <path fill="none" stroke="white" stroke-width="3" opacity=".85" d="M-50 200 89 44H281L420 200M-12 200 106 44M382 200 264 44M89 65H281M13 167H357M185 65V167"/>
  <pattern id="net" width="6" height="6" patternUnits="userSpaceOnUse">
    <path fill="#0a1c39" fill-opacity=".18" stroke="#102137" d="M0 0H6V6H0Z"/>
  </pattern>
  <path d="M6 67Q185 78 364 67V109H6Z" fill="url(#net)"/>
  <path d="M6 67Q185 78 364 67" fill="none" stroke="#fff" stroke-width="4"/>
  <path stroke="#162139" stroke-width="6" d="M6 64V112M364 64V112"/>
  <ellipse cx="202" cy="176" rx="52" ry="10" fill="#081737" opacity=".42"/>
  <g transform="translate(185 92) rotate(-24)">
    ${ball}
    <path d="M-46 11Q-6 49 45-16A48 48 0 0 1-46 11" fill="#15274d" opacity=".16"/>
    <path d="M-38-14Q-30-36-8-40" fill="none" stroke="#fff" stroke-width="6" stroke-linecap="round" opacity=".45"/>
  </g>
`,
  );
const tennis = court(
  "#5cac87",
  "#307cce",
  `
  <circle r="48" fill="#dafa42"/>
  <path fill="none" stroke="#fff" stroke-width="5" d="M-25-39Q22-6-37 28M33-32Q-15-1 26 38"/>
`,
);
const pickleball = court(
  "#2641c2",
  "#00ab9b",
  `
  <circle r="48" fill="#fbff39"/>
  <g fill="#577614">
    <circle r="7"/><circle cx="-27" r="6"/><circle cx="27" r="6"/>
    <circle cx="14" cy="-23" r="6"/><circle cx="-14" cy="-23" r="6"/>
    <circle cx="14" cy="23" r="6"/><circle cx="-14" cy="23" r="6"/>
    <ellipse cy="-40" rx="5" ry="3"/><ellipse cy="40" rx="5" ry="3"/>
    <ellipse cx="-36" cy="20" rx="3" ry="5"/><ellipse cx="36" cy="-20" rx="3" ry="5"/>
    <ellipse cx="-36" cy="-20" rx="3" ry="5"/><ellipse cx="36" cy="20" rx="3" ry="5"/>
  </g>
`,
);
const volleyball = court(
  "#24b6d1",
  "#e9804b",
  `
  <circle r="48" fill="#ffde48"/>
  <path fill="#3150af" d="M-1 2Q-9-31 25-41A48 48 0 0 1 48-5Q25-17-1 2M-1 2Q-26-5-19-44A48 48 0 0 0-48 1Q-31 18-1 2M-1 2Q-7 30-37 30A48 48 0 0 0 10 47Q26 21-1 2"/>
  <path stroke="#fff" stroke-width="4" fill="none" d="M-47 3Q-21 17 0 2Q-2-30 25-40M0 2Q25 19 10 46"/>
`,
);
const billiards = illustration(
  "#139778",
  "#073f41",
  `
  <path fill="#572d34" d="M0 0h370v26L0 110Z"/><path fill="#113033" d="M0 91 370 8v34L0 124Z"/>
  <path fill="#ddb48b" d="M0 181 128 130l2 5-130 59Z"/>
  <ellipse cx="202" cy="157" rx="65" ry="13" fill="#042527"/>
  <circle cx="275" cy="89" r="33" fill="#e4edf4"/><circle cx="271" cy="84" r="29" fill="white"/>
  <circle cx="113" cy="89" r="32" fill="#d08a1b"/><circle cx="110" cy="84" r="28" fill="#ffc937"/>
  <circle cx="123" cy="90" r="13" fill="white"/>
  <g transform="translate(185 104) rotate(-20)">
    <circle r="56" fill="#0a1120"/><circle cy="-5" r="49" fill="#1d2739"/>
    <ellipse cx="-18" cy="-37" rx="16" ry="6" fill="#65758d"/>
    <circle cx="6" cy="5" r="29" fill="#fff"/>
    <g fill="none" stroke="#101c30" stroke-width="6"><circle cx="6" cy="-4" r="8"/><ellipse cx="6" cy="13" rx="10" ry="9"/></g>
  </g>
`,
);
const bowling = illustration(
  "#361c83",
  "#fe778f",
  `
  <path fill="#ed9761" d="M116 68H254L392 200H-22Z"/>
  <path stroke="#ffda78" stroke-width="6" d="M13 200 128 68M357 200 242 68M185 68V200M93 200 155 68M277 200 215 68"/>
  <defs><g id="pin">
    <path fill="#fff" d="M-10 0C-28-27 1-40-9-59S9-78 9-59-1-45 10-29Q19-14 10 0Z"/>
    <path stroke="#ff3459" stroke-width="4" d="M-7-48H7M-7-41H7"/>
  </g></defs>
  <use href="#pin" transform="translate(99 104) rotate(-32)"/><use href="#pin" transform="translate(139 97) rotate(-10)"/>
  <use href="#pin" transform="translate(257 102) rotate(31)"/><use href="#pin" transform="translate(221 101) rotate(13)"/>
  <use href="#pin" transform="translate(185 96)"/>
  <ellipse cx="185" cy="172" rx="51" ry="10" fill="#9c4838"/>
  <circle cx="185" cy="124" r="49" fill="#28154f"/><circle cx="182" cy="117" r="41" fill="#5829a9"/>
  <g fill="#170b35"><circle cx="172" cy="97" r="7"/><circle cx="193" cy="102" r="7"/><circle cx="175" cy="122" r="8"/></g>
`,
);
const cornhole = illustration(
  "#005373",
  "#00aab1",
  `
  <path fill="#092c45" d="M77 173 130 36h110l53 137-4 11H80Z"/>
  <path fill="#ffae54" d="M77 173 130 29h110l53 144Z"/>
  <path fill="#fff8d0" d="M86 167 135 35h100l49 132Z"/>
  <path fill="#f74145" d="M86 167 127 53l58 83 57-83 42 114Z"/>
  <path fill="#16305a" d="M119 167 185 94l66 73Z"/>
  <ellipse cx="185" cy="64" rx="23" ry="17" fill="#112d48"/>
  <path fill="#ffe350" stroke="#c77832" stroke-width="4" d="M194 111q-4-6 2-10l30-18q6-4 10 2l24 27-45 27Z"/>
  <path fill="#379aff" stroke="#164a94" stroke-width="4" d="m104 76 50 9-8 40-51-7Z"/>
`,
);
const racing = illustration(
  "#cc3157",
  "#431444",
  `
  <pattern id="check" width="52" height="52" patternUnits="userSpaceOnUse">
    <rect width="52" height="52" fill="#fbf8eb"/><path fill="#0d152a" d="M0 0h26v26H0ZM26 26h26v26H26Z"/>
  </pattern>
  <g transform="rotate(-12 185 100)">
    <path fill="#f5993c" d="M-55 43h285L-55 32ZM390 155H120l270 11Z"/>
    <path fill="url(#check)" d="M-50 50H420V150H-50Z"/>
  </g>
`,
);
const trophy = illustration(
  "#2954b4",
  "#1e123f",
  `
  <path fill="#86acff" opacity=".15" d="M0 0h77l108 166L317 0h53v64L185 178 0 73Z"/>
  <circle cx="185" cy="97" r="79" fill="#a6daff" opacity=".12"/>
  <path fill="none" stroke="#ffaf3b" stroke-width="10" d="M151 54h-31q0 45 43 45M219 54h31q0 45-43 45"/>
  <path fill="#ffbf42" d="M142 38h86q-1 71-36 78v23l24 10v9h-62v-9l24-10v-23q-35-7-36-78"/>
  <path fill="#ffe487" d="M142 38h43v81q-42-6-43-81M148 158h74v7h-74Z"/>
  <path fill="#fffbe0" d="m185 52 6 13 14 2-10 10 2 14-12-7-12 7 2-14-10-10 14-2ZM86 78l4 10 10 4-10 4-4 10-4-10-10-4 10-4Zm185 39 4 10 10 4-10 4-4 10-4-10-10-4 10-4Z"/>
`,
);
const posters = new Map(
  Object.entries({
    golf,
    tennis,
    pickleball,
    volleyball,
    billiards,
    bowling,
    cornhole,
    motorsports: racing,
  }),
);

function card(game) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "sports-card";
  button.dataset.match = game.id;
  const art = span("sports-art");
  art.setAttribute("aria-hidden", "true");
  const label = labels[game.kind] || "On air";
  if (game.home && game.away) {
    art.append(
      side(game.home, "#334a83"),
      side(game.away, "#94323f"),
      span("sports-vs", "VS"),
    );
  } else {
    const poster = new Image();
    poster.className = "sports-poster";
    poster.alt = "";
    poster.src = posters.get(game.sport) || trophy;
    art.append(poster);
  }
  art.append(
    span("sports-play", "▶"),
    span("sports-state " + game.kind, label),
  );
  const caption =
    sport === "all"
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
    "Watch " + game.title + ", " + game.league + ", " + label,
  );
  button.append(
    art,
    span("sports-name", game.title),
    span("sports-meta", caption),
  );
  button.addEventListener("click", () => openGame(game));
  return button;
}

function setSport(next) {
  sport = next;
  league.value = "";
  render();
}

function controls() {
  const sports = [...new Set(games.map((g) => g.sport))].sort(bySport);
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
        i.className = "fa-solid fa-" + (icons[value] || "trophy");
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
      games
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

function render() {
  controls();
  const terms = query.value.split(/\s+/).map(searchKey).filter(Boolean);
  const onlyLive = live.getAttribute("aria-pressed") === "true";
  const groups = new Map();
  for (const g of games) {
    if (sport !== "all" && g.sport !== sport) continue;
    if (league.value && league.value !== g.league) continue;
    if (onlyLive && g.kind !== "live") continue;
    if (terms.length) {
      const text = searchable(g);
      if (!terms.every((term) => text.includes(term))) continue;
    }
    const key = sport === "all" ? nameOf(g.sport) : g.league;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(g);
  }
  const sections = [];
  for (const matches of groups.values()) matches.sort(liveFirst);
  const ordered = [...groups].sort(
    ([, a], [, b]) => liveFirst(a[0], b[0]) || bySport(a[0].sport, b[0].sport),
  );
  for (const [heading, matches] of ordered) {
    const section = document.createElement("section");
    const title = document.createElement("h2");
    title.textContent = heading;
    const grid = document.createElement("div");
    grid.className = "sports-grid";
    grid.append(...matches.map(card));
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
  const filtered = Boolean(
    terms.length || league.value || sport !== "all" || onlyLive,
  );
  status.hidden = sections.length > 0 && !notice;
  status.querySelector("p").textContent =
    notice ||
    (failed
      ? "Matches are temporarily unavailable."
      : onlyLive
        ? "No confirmed live matches right now."
        : filtered
          ? "No matches found."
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
  games = [];
  lastSignature = notice = "";
  watch.hidden = list.hidden = true;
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

async function refresh() {
  if (disposed || loading || selected || !signin.hidden) return;
  const request = new AbortController();
  loading = request;
  try {
    const version = sessionVersion;
    const fetchMatches = () =>
      fetch("/api/sports/v1/matches", {
        cache: "no-store",
        signal: AbortSignal.any([request.signal, AbortSignal.timeout(35000)]),
      });
    let r = await fetchMatches();
    if (disposed || request.signal.aborted) return;
    // A same-account sign-in may have replaced the cookie while this
    // request was pending. Recheck once, even if storage changes again.
    if (r.status === 401 && version !== sessionVersion) {
      r = await fetchMatches();
      if (disposed || request.signal.aborted) return;
    }
    if (r.status === 401) return clearSession();
    if (!r.ok) throw Error("Match service returned HTTP " + r.status);
    const { matches } = await r.json();
    if (disposed || selected || request.signal.aborted) return;
    games = matches.filter(
      (g) =>
        /^[0-9a-f]{16}$/.test(g.id) &&
        Date.parse(g.end) > Date.now() &&
        Date.parse(g.start) <= Date.now(),
    );
    const signature = JSON.stringify(games);
    if (signature !== lastSignature || failed || notice) {
      failed = false;
      notice = "";
      lastSignature = signature;
      render();
    }
  } catch (err) {
    if (disposed || selected || request.signal.aborted) return;
    console.warn("[sports] Could not list games", err.message);
    failed = true;
    games = [];
    render();
  } finally {
    if (loading === request) loading = null;
  }
}

function openGame(game) {
  if (disposed || selected || !signin.hidden) return;
  selected = game.id;
  list.hidden = true;
  watch.hidden = false;
  el("title").textContent = game.title;
  el("subtitle").textContent = game.league + " · " + labels[game.kind];
  video.setAttribute("aria-label", game.title);
  el("title").focus({ preventScroll: true });
  window.scrollTo(0, 0);
  const caption = game.league + " · " + labels[game.kind];
  let deadline = game.end;
  let expiry, reconnect, release;
  let attempts = 0;
  const started = () => {
    attempts = 0;
    el("subtitle").textContent = caption;
  };
  const retrying = () => {
    el("subtitle").textContent = caption + " · Reconnecting…";
  };
  // Player timers stop when a source fails. Keep the watch view's earliest
  // deadline running throughout the delay before the next connection.
  function checkExpiry() {
    if (disposed || selected !== game.id) return;
    const left = Date.parse(deadline) - Date.now();
    if (left <= 0) return closeGame("This broadcast has ended.");
    expiry = setTimeout(checkExpiry, Math.min(left, 2_147_483_647));
  }
  function connect() {
    if (disposed || selected !== game.id) return;
    if (Date.parse(deadline) <= Date.now())
      return closeGame("This broadcast has ended.");
    video.addEventListener("playing", started);
    release = playMatch(
      video,
      "/api/sports/v1/matches/" + game.id + "/playback",
      {
        mediaRoot: new URL("/api/sports/v1/media/", location.origin),
        endsAt: deadline,
        onDeadline: (iso) => {
          if (Date.parse(iso) >= Date.parse(deadline)) return;
          deadline = iso;
          clearTimeout(expiry);
          checkExpiry();
        },
        watchMotion,
        onSwitch: retrying,
        onUnavailable(error) {
          if (disposed || selected !== game.id) return;
          if (error?.status === 401) return clearSession();
          retrying();
          clearTimeout(reconnect);
          reconnect = setTimeout(
            connect,
            Math.min(30000, 2000 * 2 ** Math.min(4, attempts++)),
          );
        },
        onEnded: () => closeGame("This broadcast has ended."),
      },
    );
  }
  stop = () => {
    clearTimeout(expiry);
    clearTimeout(reconnect);
    video.removeEventListener("playing", started);
    release?.();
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
  live.setAttribute("aria-pressed", "false");
  setSport("all");
  refresh();
});
query.addEventListener("input", render);
league.addEventListener("change", render);
live.addEventListener("click", () => {
  live.setAttribute(
    "aria-pressed",
    String(live.getAttribute("aria-pressed") !== "true"),
  );
  render();
});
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
      list.hidden = false;
      refresh();
    }
    return;
  }
  if (event.key !== "uuid" && event.key !== null) return;
  clearSession();
  if (event.key === "uuid" && event.newValue) {
    signin.hidden = true;
    list.hidden = false;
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
  loading?.abort();
  stop?.();
});
controls();
refresh();
