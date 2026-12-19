// DisplayNames also knows non-country regions. Only send ISO 3166-1 alpha-2 codes.
const codes =
  `AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ
CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR
GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP
KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ
NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW
SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ
UA UG UM US UY UZ VA VC VE VG VI VN VU WF WS YE YT ZA ZM ZW`.split(/\s+/);

function safeLogo(raw) {
  if (typeof raw !== "string" || !URL.canParse(raw)) return;
  const url = new URL(raw);
  if (
    url.username ||
    url.password ||
    url.protocol !== "https:" ||
    url.port ||
    url.search ||
    url.hash ||
    !/\.(?:png|webp|jpe?g)$/i.test(url.pathname) ||
    /%2f|%5c/i.test(url.pathname)
  )
    return;
  if (
    url.hostname === "a.espncdn.com" ||
    url.hostname === "r2.thesportsdb.com" ||
    (url.hostname === "cdn.jsdelivr.net" &&
      url.pathname.startsWith("/gh/tv-logo/tv-logos@main/"))
  )
    return url.href;
}

export function createTV({ root, onWatch, onSignOut }) {
  const doc = root.ownerDocument;
  const win = doc.defaultView;
  root.hidden = true;
  root.innerHTML = `
    <header class="sports-tv-head">
      <h1>TV channels</h1>
      <div class="sports-tv-filters">
        <label class="sports-search">
          <svg aria-hidden="true" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <circle cx="10" cy="10" r="7"/><path d="m15 15 6 6"/>
          </svg>
          <input id="sports-tv-query" type="search" class="searchbar" placeholder="Search channels" aria-label="Search channels" maxlength="100" autocomplete="off"/>
        </label>
        <select id="sports-tv-genre" aria-label="Filter by category"><option value="">All categories</option></select>
        <select id="sports-tv-country" aria-label="Filter by country"><option value="">All countries</option></select>
      </div>
    </header>
    <div class="sports-tv-grid"></div>
    <div class="sports-tv-footer">
      <p role="status"></p>
      <button id="sports-tv-more" type="button" hidden>Load more</button>
    </div>`;
  const query = root.querySelector("#sports-tv-query");
  const genre = root.querySelector("#sports-tv-genre");
  const country = root.querySelector("#sports-tv-country");
  const grid = root.querySelector(".sports-tv-grid");
  const status = root.querySelector('[role="status"]');
  const more = root.querySelector("#sports-tv-more");
  const names =
    Intl.DisplayNames && new Intl.DisplayNames("en", { type: "region" });
  country.append(
    ...codes
      .map((code) => new win.Option(names?.of(code) || code, code))
      .sort((a, b) => a.text.localeCompare(b.text, "en")),
  );

  let pending,
    timer,
    next = 0,
    scroll,
    focused,
    disposed = false;
  const seen = new Set();
  function channelButton(channel) {
    const button = doc.createElement("button");
    button.type = "button";
    button.className = "sports-tv-card";
    button.dataset.channel = channel.id;
    button.setAttribute("aria-label", "Watch " + channel.name);
    const art = doc.createElement("span");
    art.className = "sports-tv-art";
    art.setAttribute("aria-hidden", "true");
    const words = channel.name.match(/[\p{L}\p{N}]+/gu) || ["TV"];
    art.textContent = (
      words.length > 1
        ? words
            .slice(0, 3)
            .map((word) => Array.from(word)[0])
            .join("")
        : Array.from(words[0]).slice(0, 3).join("")
    ).toUpperCase();
    const url = safeLogo(channel.logo);
    if (url) {
      const logo = doc.createElement("img");
      logo.loading = "lazy";
      logo.decoding = "async";
      logo.referrerPolicy = "no-referrer";
      logo.alt = "";
      logo.onload = () => art.classList.add("has-logo");
      logo.onerror = () => logo.remove();
      logo.src = url;
      art.append(logo);
    }
    const title = doc.createElement("span");
    title.className = "sports-name";
    title.textContent = channel.name;
    button.append(art, title);
    if (channel.description) {
      const info = doc.createElement("span");
      info.className = "sports-meta";
      info.textContent = channel.description;
      button.append(info);
    }
    button.addEventListener("click", () => {
      scroll = win.scrollY;
      focused = button;
      onWatch(channel);
    });
    return button;
  }

  function cancel() {
    clearTimeout(timer);
    pending?.abort();
    pending = null;
    grid.setAttribute("aria-busy", "false");
  }
  async function load() {
    if (disposed || root.hidden || pending || next === null) return;
    const request = new AbortController();
    pending = request;
    // Keep keyboard focus until the next cards arrive. The pending guard
    // above prevents repeated activations while this request is in flight.
    more.setAttribute("aria-disabled", "true");
    grid.setAttribute("aria-busy", "true");
    status.textContent = "Loading channels…";
    const params = new URLSearchParams();
    if (query.value.trim()) params.set("q", query.value.trim());
    if (genre.value) params.set("genre", genre.value);
    if (country.value) params.set("country", country.value);
    params.set("offset", next);
    try {
      const response = await win.fetch("/api/sports/v1/tv?" + params, {
        cache: "no-store",
        signal: AbortSignal.any([request.signal, AbortSignal.timeout(35000)]),
      });
      if (request !== pending) return;
      if (response.status === 401) return onSignOut();
      if (!response.ok) throw new Error("Channel service unavailable");
      const data = await response.json();
      if (request !== pending) return;
      if (!Array.isArray(data.channels)) throw new Error("Missing channels");
      if (Array.isArray(data.genres) && genre.options.length === 1) {
        const options = [
          ...new Set(
            data.genres.filter(
              (item) => typeof item === "string" && item.trim(),
            ),
          ),
        ].sort();
        genre.replaceChildren(
          new win.Option("All categories", ""),
          ...options.map((item) => new win.Option(item, item)),
        );
      }
      const cards = [];
      for (const item of data.channels) {
        if (
          !/^[0-9a-f]{16}$/.test(item?.id) ||
          typeof item.name !== "string" ||
          !item.name.trim() ||
          seen.has(item.id)
        )
          continue;
        seen.add(item.id);
        cards.push(channelButton(item));
      }
      grid.append(...cards);
      if (next && doc.activeElement === more) cards[0]?.focus();
      next =
        Number.isSafeInteger(data.nextOffset) && data.nextOffset > next
          ? data.nextOffset
          : null;
      more.hidden = next === null;
      more.textContent = "Load more";
      status.textContent = seen.size ? "" : "No channels found.";
    } catch {
      if (request !== pending) return;
      status.textContent = "Channels are temporarily unavailable.";
      more.textContent = "Try again";
      more.hidden = false;
    } finally {
      if (request === pending) {
        pending = null;
        grid.setAttribute("aria-busy", "false");
        more.removeAttribute("aria-disabled");
      }
    }
  }
  function reset(delay) {
    cancel();
    seen.clear();
    next = 0;
    focused = scroll = undefined;
    grid.replaceChildren();
    more.hidden = true;
    status.textContent = "";
    if (delay) timer = setTimeout(load, delay);
    else load();
  }
  query.addEventListener("input", () => reset(300));
  genre.addEventListener("change", () => reset(0));
  country.addEventListener("change", () => reset(0));
  more.addEventListener("click", load);

  function hide() {
    if (root.hidden) return;
    if (scroll === undefined) scroll = win.scrollY;
    root.hidden = true;
    cancel();
    more.removeAttribute("aria-disabled");
    if (seen.size) status.textContent = "";
  }
  return {
    show() {
      if (disposed || !root.hidden) return;
      root.hidden = false;
      if (!seen.size && next === 0) load();
      focused?.focus({ preventScroll: true });
      if (scroll !== undefined) win.scrollTo(0, scroll);
      focused = scroll = undefined;
    },
    hide,
    dispose() {
      disposed = true;
      hide();
      root.replaceChildren();
      seen.clear();
    },
  };
}
