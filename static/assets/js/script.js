function script(text) {
  console.log(
    "%cScript Injection",
    "color: cyan; font-weight: 600; background: black; padding: 0 5px; border-radius: 5px",
    text,
  );
}

// Account, save, chat and billing answers under /api must come from the
// server. It sends no-store, but a Bunny pull zone (*.b-cdn.net) with a
// cache-time override ignores that and hands one visitor's /api/me or chat
// list to the next. A query string of its own makes every GET a cache miss
// there, and cache: "no-store" keeps the browser's cache out of it too.
// POSTs (login, saves, uploads) are never cached, so they pass as they are.
//
// Every /api request also carries the session the login handed back
// ("gms-session"), as Bunny pull zones strip the session cookie. A renewed
// one comes back in the same header.
(function freshApiRequests() {
  const nativeFetch = window.fetch;
  if (typeof nativeFetch !== "function") return;
  // The same for every visitor, so caching them is fine: the player's
  // metadata and covers, and the media pages' TMDB pass-through (url=).
  const shared =
    /^\/api\/(?:autocomplete(?:\/|$)|music\/(?:url=|(?:search|chart|tracks|albums|artists|recommendations|lyrics|artwork|cover|explore|playlists)(?:\/|$)))/;
  const bunny = /\.b-cdn\.net\.?$/i.test(location.hostname);
  const nonce = crypto.getRandomValues(new Uint32Array(2)).join("-");
  let count = 0;

  window.fetch = function (input, init) {
    let ours = false;
    let bunnyMusic = false;
    try {
      const method = String((init && init.method) || "GET").toUpperCase();
      if (typeof input === "string" || input instanceof URL) {
        const url = new URL(input, location.href);
        bunnyMusic = bunny && url.pathname.startsWith("/api/music/");
        ours =
          url.origin === location.origin && url.pathname.startsWith("/api/");
        if (
          ours &&
          (method === "GET" || method === "HEAD") &&
          !shared.test(url.pathname)
        ) {
          url.searchParams.set("_", nonce + "-" + count++);
          // Absolute: a page with a <base> elsewhere (the game pages under
          // /misc/) would resolve a bare path against that instead.
          input = url.href;
          init = Object.assign({}, init, { cache: "no-store" });
        }
        const session = ours && localStorage.getItem("gms-session");
        let audioOptIn = false;
        if (
          ours &&
          method === "POST" &&
          url.pathname === "/api/_ads/v/session" &&
          typeof init?.body === "string" &&
          hasPremium() &&
          adChoices().audio
        ) {
          try {
            audioOptIn = JSON.parse(init.body)?.format === "audio";
          } catch {}
        }
        if (session || audioOptIn || (ours && bunnyMusic)) {
          const headers = new Headers((init && init.headers) || undefined);
          if (bunnyMusic) headers.set("X-GMS-Bunny", "1");
          if (session && !headers.has("X-GMS-Session"))
            headers.set("X-GMS-Session", session);
          if (audioOptIn) headers.set("X-GMS-Audio-Ads", "1");
          init = Object.assign({}, init, { headers });
        }
      }
    } catch (error) {
      // Anything unexpected goes through untouched.
    }
    const request = nativeFetch.call(window, input, init);
    if (!ours || bunnyMusic) return request;
    return request.then((response) => {
      try {
        const renewed = response.headers.get("X-GMS-Session");
        if (renewed) localStorage.setItem("gms-session", renewed);
      } catch (error) {}
      return response;
    });
  };
})();

(function applySavedTheme() {
  const allowedThemes = new Set([
    "blue",
    "legacy",
    "midnight",
    "forest",
    "sunset",
    "contrast",
    "amoled",
    "crimson",
    "amethyst",
    "ocean",
    "gold",
    "rose",
  ]);
  const savedTheme = localStorage.getItem("siteTheme") || "legacy";
  const theme =
    savedTheme === "classic"
      ? "legacy"
      : allowedThemes.has(savedTheme)
        ? savedTheme
        : "legacy";
  document.documentElement.dataset.theme = theme;
})();

// ====================================
// SCRIPT INJECTION
// ====================================
const newScript = document.createElement("script");
newScript.setAttribute(
  "src",
  "https://www.googletagmanager.com/gtag/js?id=G-N0LG27M8L8",
);
// Signals sent with every event, registered in GA as event-scoped custom
// dimensions, so bot traffic can be split out of reports. They only label
// traffic; nothing is filtered out. They go on config, as GA4 drops custom
// parameters given to gtag('set').
function botSignals() {
  const ua = navigator.userAgent || "";
  let automation = "none";
  if (navigator.webdriver) automation = "webdriver";
  else if (
    /headless|phantomjs|puppeteer|playwright|selenium|bot|crawl|spider/i.test(
      ua,
    )
  )
    automation = "bot_ua";
  else if (!navigator.languages || !navigator.languages.length)
    automation = "no_languages";
  let framed = "no";
  try {
    if (window.top !== window.self) framed = "yes";
  } catch {
    framed = "yes";
  }
  return {
    automation,
    signed_in: localStorage.getItem("uuid") ? "yes" : "no",
    framed,
  };
}
const inlinegascript = document.createElement("script");
inlinegascript.innerHTML = `window.dataLayer = window.dataLayer || [];
      function gtag(){dataLayer.push(arguments);}
      gtag('js', new Date());
      gtag('config', 'G-N0LG27M8L8', ${JSON.stringify(botSignals())});`;
document.head.append(newScript, inlinegascript);
script("Injected script 1/3");

// One "game_play" event per game opened, so Google Analytics can rank games by
// name. Game pages send it on load; games.js sends it for proxied games.
function trackGamePlay(name, type) {
  const gameName = String(name || "").trim();
  if (!gameName || typeof gtag !== "function") return;
  gtag("event", "game_play", {
    game_name: gameName.slice(0, 100),
    game_type: type,
  });
}

script("Injected script 2/3 (USE AN AD BLOCKER PLEASE)");

var tab = localStorage.getItem("tab");
if (tab) {
  try {
    var tabData = JSON.parse(tab);
  } catch {
    var tabData = {};
  }
} else {
  var tabData = {};
}

if (tabData.title) {
  document.title = tabData.title;
}

// Pages register cleanup here (chat closes its socket). swap.js runs the
// callbacks when it swaps the page away; on a normal load they never run.
window.GMSPage = window.GMSPage || {
  queued: [],
  onLeave(fn) {
    if (typeof fn === "function") this.queued.push(fn);
  },
};

// ====================================
// ADS (premium accounts choose theirs in settings)
// ====================================
// The flag is "true" from login or "1" from the account page.
function hasPremium() {
  const premium = localStorage.getItem("premium");
  return premium === "true" || premium === "1";
}

// True when the site is opened through a GitHub Codespace's forwarded port.
function inCodespace() {
  return /\.(app\.github\.dev|githubpreview\.dev)$/.test(
    window.location.hostname,
  );
}

// Which ad sources this visitor gets. Everyone without premium gets all of
// them; premium accounts get none until they turn ads on in settings, then
// whichever sources they picked there (stored in "adPrefs"). A Codespace
// shows none at all.
function adChoices() {
  if (inCodespace())
    return { partner: false, adsense: false, banners: false, audio: false };
  if (!hasPremium())
    return { partner: true, adsense: true, banners: true, audio: true };

  let prefs = null;
  try {
    prefs = JSON.parse(localStorage.getItem("adPrefs"));
  } catch (error) {
    prefs = null;
  }
  if (!prefs || !prefs.enabled) {
    return { partner: false, adsense: false, banners: false, audio: false };
  }
  return {
    partner: prefs.partner !== false,
    adsense: prefs.adsense !== false,
    banners: prefs.banners !== false,
    audio: prefs.audio !== false,
  };
}

function whenDomReady(callback) {
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", callback);
  } else {
    callback();
  }
}

// Removes the slots this visitor gets no ads in and loads the ads embed for
// the rest. Set by loadAds; run for every page (gmsPageReady).
let fillAdSlots = () => {};
let adsEmbed = null; // the load of ads.min.js, once per document

// Loads the 55GMS Ads embed once. Resolves when the script has run, or
// rejects if it failed to load.
function loadAdsEmbed() {
  adsEmbed =
    adsEmbed ||
    new Promise((resolve, reject) => {
      const adsScript = document.createElement("script");
      adsScript.async = true;
      // TODO(audio-ads): publish the gms-ads v1.4.0 tag before this ships;
      // jsDelivr serves nothing for an unpublished tag.
      adsScript.src =
        "https://cdn.jsdelivr.net/gh/55gms/gms-ads@1.4.0/embed/dist/ads.min.js";
      adsScript.integrity =
        "sha384-3cpo4w4yAYKwDessa82cYCxYQ0VY5tj3rrKSEJeyYvrmkUguCnXTENRasTWWF38X";
      adsScript.crossOrigin = "anonymous";
      // Google is not approved on Bunny pull zones, and the server cannot tell
      // them from 55gms.com, so they ask for campaign ads only (utils/ads.js).
      if (/\.b-cdn\.net$/i.test(window.location.hostname)) {
        adsScript.setAttribute("data-endpoint", "/_ads/no-google");
      }
      // Video and rewarded calls go under /api, where the session reaches
      // the edge, so it can tell a Premium account (utils/ads.js): the
      // cookie, or on Bunny pull zones the X-GMS-Session header that
      // freshApiRequests adds to every /api fetch, video.min.js's included.
      adsScript.setAttribute("data-video-endpoint", "/api/_ads");
      adsScript.onload = () => resolve();
      adsScript.onerror = () => {
        adsEmbed = null;
        reject(new Error("ads embed failed to load"));
      };
      document.head.append(adsScript);
    });
  return adsEmbed;
}

// For the music player's audio breaks (named apart from window.GMSAds, the
// game SDK): the ads embed's video host (with audioBreak), loaded on first
// use. Null where audio ads are off (a Codespace, or a Premium account that
// left them off in Settings) or when the embed cannot load.
window.GMSAdsEmbed = window.GMSAdsEmbed || {
  ensure() {
    if (inCodespace() || !adChoices().audio) return Promise.resolve(null);
    if (!adChoices().banners) {
      // The embed fills any slot it finds; this visitor turned banners off.
      document
        .querySelectorAll("[data-55gms-ad]")
        .forEach((slot) => slot.removeAttribute("data-55gms-ad"));
    }
    return loadAdsEmbed()
      .then(() => window.__gmsAds?.video())
      .then((host) =>
        host && typeof host.audioBreak === "function" ? host : null,
      )
      .catch(() => null);
  },
};

(function loadAds() {
  const ads = adChoices();

  if (!ads.banners) {
    // The slots are in the page markup, so hide them here. (Game pages make
    // theirs in game-page.js, which leaves them out.) Kept across page swaps.
    const hideAds = document.createElement("style");
    hideAds.dataset.gmsKeep = "";
    hideAds.textContent =
      "#adleft, #adright, .bottom-addisplay, .ad-box, .site-ad, .site-ad-rail { display: none !important; }";
    document.head.append(hideAds);
  }

  // Play pages (/misc/play/) also load ads.js for the rewarded ads a game
  // asks for through its frame (iframe[data-gms-game]). Those are the
  // player's choice, so they stay on for everyone, Premium included, and
  // the banners stay off for whoever turned them off. A Codespace gets none.
  const onPlayPage = window.location.pathname.startsWith("/misc/play/");
  const rewarded = onPlayPage && !inCodespace();

  if (ads.banners || rewarded) {
    fillAdSlots = () => {
      // 55GMS Ads are served from this origin (/_ads), so they work on every
      // domain. Game pages get their slots from game-page.js. The other pages
      // carry theirs in the markup (.site-ad and .site-ad-rail). One the
      // stylesheet hides at this screen size is removed, so no ad is
      // requested for a slot nobody can see.
      document.querySelectorAll(".site-ad, .site-ad-rail").forEach((ad) => {
        if (getComputedStyle(ad).display === "none") ad.remove();
      });
      if (!ads.banners) {
        // ads.js fills whatever carries the attribute, hidden or not.
        document
          .querySelectorAll("[data-55gms-ad]")
          .forEach((slot) => slot.removeAttribute("data-55gms-ad"));
      }
      if (!rewarded && !document.querySelector("[data-55gms-ad]")) return;
      // Loaded once per document: it watches for slots added later (a page
      // swap.js brings in) and fills them itself.
      loadAdsEmbed().catch(() => {});
    };
  }

  // The partner script runs only on the main pages (home, games, apps, media,
  // settings, profile) and the game pages (/misc/play/). The game inside them
  // (/misc/<game>/), the proxy pages (/b, /embed) and the rest of the site
  // load this file too but don't get it.
  const partnerPages = [
    "/",
    "/index",
    "/g",
    "/games",
    "/a",
    "/apps",
    "/-",
    "/m",
    "/media",
    "/s",
    "/settings",
    "/profile",
    "/account",
  ];
  const pagePath =
    window.location.pathname.replace(/\.html$/, "").replace(/(.)\/+$/, "$1") ||
    "/";
  const onPartnerPage =
    partnerPages.includes(pagePath) ||
    window.location.pathname.startsWith("/misc/play/");

  if (ads.partner && onPartnerPage) {
    whenDomReady(() => {
      const partnerScript = document.createElement("script");
      partnerScript.src =
        "https://cdn.jsdelivr.net/gh/docklib/partners@master/partner-7a44b4ab.js?v=1";
      document.body.append(partnerScript);
    });
  }

  if (ads.adsense) {
    fetch("/assets/json/ads.json")
      .then((response) => response.json())
      .then((data) => {
        if (data.domains.includes(window.location.hostname)) {
          const adscipterz92 = document.createElement("script");
          adscipterz92.setAttribute("async", "");
          adscipterz92.setAttribute(
            "src",
            "https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js?client=ca-pub-6700774525685317",
          );
          adscipterz92.setAttribute("crossorigin", "anonymous");
          document.head.append(adscipterz92);
          script("Injected script 3/3 (Adsense)");
        } else {
          console.log("Skipping Adsense Injection for this domain.");
        }
      });
  }

  if (!ads.partner && !ads.adsense && !ads.banners && !ads.audio) {
    script(
      inCodespace()
        ? "Codespace, skipping ads"
        : "Premium account, skipping ads",
    );
  }
})();

// What every page needs once its content is in place: on a normal load at
// DOMContentLoaded, and again after swap.js brings in another page. Safe to
// run twice on one page.
function gmsPageReady() {
  const mediaLink = document.querySelector('.navbar a[href="/-"]');
  if (mediaLink && !mediaLink.parentNode.querySelector('a[href="/sports"]')) {
    const sports = document.createElement("a");
    sports.href = "/sports";
    const icon = document.createElement("i");
    icon.className = "fa-solid fa-trophy";
    icon.textContent = "\u00a0";
    sports.append(icon, "Sports");
    mediaLink.after(sports);
  }
  if (tabData.title) document.title = tabData.title;
  if (tabData.icon) {
    const iconLink = document.querySelector('link[rel="icon"]');
    if (iconLink) iconLink.href = tabData.icon;
  }
  if (location.pathname.startsWith("/misc/play/")) {
    const title = document.querySelector("#gameframe .titletext");
    const name = title && title.textContent;
    if (name && gmsPageReady.tracked !== location.href) {
      gmsPageReady.tracked = location.href;
      trackGamePlay(name, "hosted");
    }
  }
  fillAdSlots();
  startChatNotify();
}

// Chat notifications, the unread count and online status (chat-notify.js), for
// signed-in visitors on pages with the navbar's Chat link and on the proxy's
// page: not game documents, nor a server with chat off, whose pages have no
// such link. The file
// follows page swaps itself once loaded.
function startChatNotify() {
  if (startChatNotify.started || !localStorage.getItem("uuid")) return;
  if (
    location.pathname !== "/b" &&
    !document.querySelector('.navbar a[href="/chat"]')
  ) {
    return;
  }
  startChatNotify.started = true;
  setTimeout(() => {
    const script = document.createElement("script");
    script.src =
      window.GMSSwap?.assetUrl?.("/assets/js/chat-notify.js?v=1") ||
      "/assets/js/chat-notify.js?v=1";
    script.async = true;
    document.head.appendChild(script);
  }, 1500);
}
whenDomReady(gmsPageReady);

// Per-game cloud saves: on site pages, a signed-in browser syncs saves that
// were waiting (a closed tab, a lost connection) in the background, once the
// page has settled. Play pages and the profile page load the engine
// themselves, and game documents have their own agent.
(function startCloudSaves() {
  if (window.GMSSaves || window.__gmsSaveAgent) return;
  if (location.pathname.startsWith("/misc/")) return;
  if (!localStorage.getItem("uuid")) return;
  window.addEventListener("load", () => {
    setTimeout(() => {
      if (window.GMSSaves) return window.GMSSaves.background();
      const script = document.createElement("script");
      script.src =
        window.GMSSwap?.assetUrl?.("/assets/js/cloud-saves.js?v=13") ||
        "/assets/js/cloud-saves.js?v=13";
      script.async = true;
      script.onload = () => window.GMSSaves?.background();
      document.head.appendChild(script);
    }, 2000);
  });
})();

// Keep the stored flag in step with the server, so a grant or revoke from
// /admin applies on the next page load.
(function refreshPremium() {
  const uuid = localStorage.getItem("uuid");
  if (!uuid) return;

  fetch("/api/checkPremium", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ uuid }),
  })
    .then((response) => (response.ok ? response.json() : null))
    .then((data) => {
      if (data) localStorage.setItem("premium", Boolean(data.premium));
    })
    .catch(() => {});
})();

var panicKey = localStorage.getItem("panicKey") || "`";
var panicLink = localStorage.getItem("PanicLink") || "https://google.com";

document.addEventListener("keydown", function (e) {
  if (
    localStorage.getItem("gms-panic-enabled") !== "false" &&
    e.key === panicKey
  ) {
    window.top.location.href = panicLink;
  }
});

// Leave warning (off unless turned on in settings): the browser asks before
// the tab is closed or sent elsewhere without the visitor doing it, such as
// by an extension. Leaving right after a click or key press in the page (a
// link, a game card, the panic key) never asks.
var leaveGuardLastInput = 0;
["pointerdown", "keydown", "submit"].forEach(function (type) {
  window.addEventListener(
    type,
    function () {
      leaveGuardLastInput = Date.now();
    },
    true,
  );
});
window.addEventListener("beforeunload", function (e) {
  if (localStorage.getItem("gms-leave-guard") !== "true") return;
  if (Date.now() - leaveGuardLastInput < 1500) return;
  e.preventDefault();
  e.returnValue = "";
});

var blankerCheck = localStorage.getItem("aboutBlank");
if (blankerCheck === "true") {
  let inFrame;
  try {
    inFrame = window !== top;
  } catch (e) {
    inFrame = true;
  }
  if (!inFrame && !navigator.userAgent.includes("Firefox")) {
    const popup = open("about:blank", "_blank");
    if (!popup || popup.closed) {
      alert("Please allow popups and redirects for about:blank mode to work.");
    } else {
      popup.document.title = "My Drive - Google Drive";
      const link = popup.document.createElement("link");
      link.rel = "icon";
      link.href =
        "https://ssl.gstatic.com/images/branding/product/1x/drive_2020q4_32dp.png";
      popup.document.head.appendChild(link);
      const iframe = popup.document.createElement("iframe");
      iframe.style.position = "fixed";
      iframe.style.top =
        iframe.style.bottom =
        iframe.style.left =
        iframe.style.right =
          "0";
      iframe.style.width = iframe.style.height = "100%";
      iframe.style.margin = "0";
      iframe.style.border = iframe.style.outline = "none";
      iframe.src = location.href;
      popup.document.body.appendChild(iframe);
      location.replace("https://www.google.com");
    }
  }
}

// Notification functions
function formatTime(date) {
  return date.toLocaleTimeString("en-US", {
    hour: "2-digit",
    minute: "2-digit",
    hour12: true,
  });
}
