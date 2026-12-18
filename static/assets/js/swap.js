// Page swap: in-site links swap the page in place instead of loading a new
// document, so what lives outside the page (the music player) keeps running.
// Loaded first in <head> of every swap page. A page it cannot handle loads
// normally. See docs/page-swap.md.
(function () {
  if (window.GMSSwap) return;

  // --- constants --------------------------------------------------------------

  const SWAP_PATHS = [
    "/",
    "/g",
    "/a",
    "/s",
    "/-",
    "/m",
    "/sports",
    "/chat",
    "/c",
    "/profile",
    "/premium",
    "/login",
    "/signup",
    "/handles",
    "/choose-handle",
    "/d",
    "/privacy",
  ];
  const SWAP_PREFIXES = ["/music/", "/chat/", "/misc/play/"];
  const SHARED_SCRIPTS = [
    "/assets/js/script.js",
    "/assets/js/swap.js",
    "/assets/js/font.js",
    "/assets/js/easteregg.min.js",
    "/assets/sj/hiring.js",
    "/socket.io/socket.io.js",
    "cdn.jsdelivr.net/npm/sweetalert2",
    "/assets/js/cloud-saves.js",
    "/assets/js/chat-notify.js",
    "/assets/js/music-",
  ];
  const SHARED_STYLES = [
    "/assets/css/style.css",
    "/assets/css/nav.css",
    "/assets/css/music-player.css",
    "fontawesome",
    "font-awesome",
    "fonts.googleapis.com",
  ];
  const PREFETCH_DELAY = 65;
  const CACHE_MAX = 8;
  const CACHE_TTL = 60_000;
  const STYLE_TIMEOUT = 3000;
  const INLINE_BASE = location.origin + "/__gms_page__/inline-";

  // --- the browser's own functions ------------------------------------------------

  const proto = EventTarget.prototype;
  const rawAdd = proto.addEventListener;
  const rawRemove = proto.removeEventListener;
  const rawSetTimeout = window.setTimeout;
  const rawSetInterval = window.setInterval;
  const rawClearTimeout = window.clearTimeout;
  const rawClearInterval = window.clearInterval;
  const rawRaf = window.requestAnimationFrame;
  const rawCancelRaf = window.cancelAnimationFrame;

  const native = {
    setTimeout: (...a) => rawSetTimeout.apply(window, a),
    setInterval: (...a) => rawSetInterval.apply(window, a),
    clearTimeout: (id) => rawClearTimeout.call(window, id),
    clearInterval: (id) => rawClearInterval.call(window, id),
    requestAnimationFrame: (fn) => rawRaf.call(window, fn),
    cancelAnimationFrame: (id) => rawCancelRaf.call(window, id),
    addEventListener: (target, type, fn, opts) =>
      rawAdd.call(target, type, fn, opts),
    removeEventListener: (target, type, fn, opts) =>
      rawRemove.call(target, type, fn, opts),
  };

  // --- which code belongs to the page ----------------------------------------------

  const VERSIONED_ASSETS = /^\/(assets|misc\/media)\/v\/[\w.-]+\//;

  function urlPath(url, base = location.href) {
    try {
      return new URL(url, base);
    } catch {
      return null;
    }
  }

  function canonicalPath(pathname) {
    return pathname.replace(VERSIONED_ASSETS, "/$1/");
  }

  // Built pages serve assets under /assets/v/<token>/... so query-stripping
  // CDNs (*.b-cdn.net) cache each deploy separately. Pick up the same prefix
  // from our own <script src> for runtime imports and injected stylesheets.
  const ASSET_PREFIX =
    (document.currentScript?.src &&
      urlPath(document.currentScript.src)?.pathname.match(
        /^\/assets\/v\/[\w.-]+/,
      )?.[0]) ||
    "/assets";

  function assetUrl(path) {
    if (ASSET_PREFIX === "/assets") return path;
    const u = urlPath(path);
    if (!u || u.origin !== location.origin) return path;
    const p = canonicalPath(u.pathname);
    if (!p.startsWith("/assets/")) return path;
    return ASSET_PREFIX + p.slice("/assets".length);
  }

  function isShared(list, url) {
    const u = urlPath(url);
    if (!u) return false;
    const pathname = canonicalPath(u.pathname);
    const where = u.origin === location.origin ? pathname : u.host + pathname;
    return list.some((s) => where.includes(s));
  }

  // Code from this site that is not shared: the page's own scripts, inline
  // ones included (they report the document's URL, or INLINE_BASE when
  // swap.js ran them). Third-party scripts (ads, analytics) are not.
  const pageFile = new Map();
  function isPageCode(url) {
    let page = pageFile.get(url);
    if (page !== undefined) return page;
    const u = urlPath(url);
    page = Boolean(
      u &&
      u.origin === location.origin &&
      !canonicalPath(u.pathname).endsWith("/assets/js/swap.js") &&
      !isShared(SHARED_SCRIPTS, u.href),
    );
    if (pageFile.size > 500) pageFile.clear();
    pageFile.set(url, page);
    return page;
  }

  const FRAME = /(https?:\/\/[^\s)]+?):\d+:\d+/g;
  // Whether the code calling right now came from the page: any frame of the
  // stack in one of its files.
  function calledByPage() {
    const stack = new Error().stack || "";
    FRAME.lastIndex = 0;
    let match;
    while ((match = FRAME.exec(stack))) {
      if (isPageCode(match[1])) return true;
    }
    return false;
  }

  // --- the page scope -------------------------------------------------------------

  function newScope() {
    return {
      timeouts: new Set(),
      intervals: new Set(),
      frames: new Set(),
      listeners: [],
      observers: new Set(),
      leave: [],
      ready: null,
    };
  }
  let scope = newScope();

  window.setTimeout = function (fn, ...rest) {
    const id = rawSetTimeout.call(window, fn, ...rest);
    if (calledByPage()) scope.timeouts.add(id);
    return id;
  };
  window.setInterval = function (fn, ...rest) {
    const id = rawSetInterval.call(window, fn, ...rest);
    if (calledByPage()) scope.intervals.add(id);
    return id;
  };
  window.requestAnimationFrame = function (fn) {
    const id = rawRaf.call(window, fn);
    if (calledByPage()) scope.frames.add(id);
    return id;
  };

  proto.addEventListener = function (type, fn, opts) {
    if ((this === window || this === document) && fn && calledByPage()) {
      // Scripts of a swapped-in page run after the document has loaded:
      // their ready listeners run once they all have (see runReady).
      if (
        scope.ready &&
        (type === "DOMContentLoaded" || type === "load") &&
        (type === "load" ? this === window : true)
      ) {
        scope.ready.push({ target: this, type, fn });
        return;
      }
      scope.listeners.push({ target: this, type, fn, opts });
    }
    return rawAdd.call(this, type, fn, opts);
  };

  for (const name of [
    "MutationObserver",
    "ResizeObserver",
    "IntersectionObserver",
  ]) {
    const Native = window[name];
    if (typeof Native !== "function") continue;
    const Scoped = class extends Native {
      constructor(...args) {
        super(...args);
        if (calledByPage()) scope.observers.add(this);
      }
    };
    Object.defineProperty(Scoped, "name", { value: name });
    window[name] = Scoped;
  }

  // Pages register what swap.js cannot see (chat's socket). script.js's stub
  // may already hold some.
  const stub = window.GMSPage;
  window.GMSPage = {
    onLeave(fn) {
      if (typeof fn === "function") scope.leave.push(fn);
    },
  };
  if (stub && Array.isArray(stub.queued)) {
    stub.queued.forEach((fn) => window.GMSPage.onLeave(fn));
  }

  function leavePage() {
    const old = scope;
    scope = newScope();
    for (const fn of old.leave) {
      try {
        fn();
      } catch (error) {
        console.error("[swap] leave", error);
      }
    }
    old.timeouts.forEach((id) => rawClearTimeout.call(window, id));
    old.intervals.forEach((id) => rawClearInterval.call(window, id));
    old.frames.forEach((id) => rawCancelRaf.call(window, id));
    old.listeners.forEach(({ target, type, fn, opts }) =>
      rawRemove.call(target, type, fn, opts),
    );
    old.observers.forEach((o) => {
      try {
        o.disconnect();
      } catch {}
    });
  }

  // --- which links it takes ---------------------------------------------------------

  function isSwapPage(url) {
    const u = urlPath(url);
    if (!u || u.origin !== location.origin) return false;
    const p = u.pathname.replace(/\.html$/, "").replace(/(.)\/+$/, "$1") || "/";
    if (SWAP_PATHS.includes(p) || p === "/music") return true;
    if (SWAP_PREFIXES.some((prefix) => u.pathname.startsWith(prefix))) {
      return true;
    }
    return /^\/misc\/media\/[\w-]+\.html$/.test(u.pathname);
  }

  // Which document a URL shows. Moving within one (chat's rooms, the Music
  // page's views, a TV show's episodes) is the page's own business.
  function pageKey(url) {
    const u = urlPath(url);
    if (!u) return "";
    const p = u.pathname.replace(/\.html$/, "").replace(/(.)\/+$/, "$1") || "/";
    if (p === "/c" || p === "/chat" || p.startsWith("/chat/")) return "chat";
    if (p === "/music" || p.startsWith("/music/")) return "music";
    if (p === "/-" || p === "/m") return "media";
    if (p.startsWith("/misc/play")) return "play" + u.search;
    if (p.startsWith("/misc/media/")) {
      return p + "?" + (u.searchParams.get("id") || "");
    }
    return p;
  }

  function linkFor(event) {
    if (
      event.defaultPrevented ||
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey
    ) {
      return null;
    }
    const a = event.target?.closest?.("a[href]");
    if (!a || a.hasAttribute("download")) return null;
    const target = a.getAttribute("target");
    if (target && target !== "_self") return null;
    const u = urlPath(a.href);
    if (!u || !isSwapPage(u.href)) return null;
    // A link to a spot on this same page.
    if (
      u.hash &&
      u.pathname === location.pathname &&
      u.search === location.search
    ) {
      return null;
    }
    return u.href;
  }

  // --- fetching ---------------------------------------------------------------------

  const fetched = new Map();

  function getPage(url) {
    const key = url.split("#")[0];
    const hit = fetched.get(key);
    if (hit && Date.now() - hit.at < CACHE_TTL) return hit.page;
    const page = fetch(key, {
      credentials: "same-origin",
      headers: { Accept: "text/html" },
    }).then(async (response) => {
      const type = response.headers.get("content-type") || "";
      if (!response.ok || !type.includes("text/html")) {
        throw new Error(`page answered ${response.status}`);
      }
      return { html: await response.text(), url: response.url || key };
    });
    fetched.delete(key);
    fetched.set(key, { page, at: Date.now() });
    page.catch(() => fetched.delete(key));
    while (fetched.size > CACHE_MAX) {
      fetched.delete(fetched.keys().next().value);
    }
    return page;
  }

  // Hovering a link also warms its page's stylesheets and own scripts, so the
  // swap seldom waits for them.
  const warmed = new Set();
  function prefetch(url) {
    getPage(url)
      .then((page) => {
        const doc = new DOMParser().parseFromString(page.html, "text/html");
        const warm = (address, as) => {
          const href = urlPath(address, page.url)?.href;
          if (!href || warmed.has(href)) return;
          warmed.add(href);
          const link = document.createElement("link");
          link.rel = "preload";
          link.as = as;
          link.href = href;
          link.dataset.gmsKeep = "";
          document.head.appendChild(link);
        };
        for (const el of doc.querySelectorAll("link[rel~=stylesheet]")) {
          warm(el.getAttribute("href"), "style");
        }
        for (const el of doc.querySelectorAll("script[src]:not([type])")) {
          const u = urlPath(el.getAttribute("src"), page.url);
          if (
            u?.origin === location.origin &&
            !isShared(SHARED_SCRIPTS, u.href)
          ) {
            warm(u.href, "script");
          }
        }
      })
      .catch(() => {});
  }

  // --- swapping ---------------------------------------------------------------------

  let inlineCount = 0;
  let navigation = 0;
  const loadedShared = new Set();
  // The stylesheets and <style> elements the current page brought.
  let pageStyles = null;

  function rememberLoadedShared() {
    document.querySelectorAll("script[src]").forEach((s) => {
      if (isShared(SHARED_SCRIPTS, s.src)) loadedShared.add(sharedKey(s.src));
    });
  }

  function sharedKey(src) {
    const u = urlPath(src);
    return u ? u.host + canonicalPath(u.pathname) : src;
  }

  // The <style> elements in <head> when this script runs: only the page's
  // markup has run by then. Styles scripts add later (Font Awesome's kit,
  // SweetAlert, the ads embed) are not the page's and must outlive it.
  const markupStyles = new Set(document.head.querySelectorAll("style"));

  // On the first swap: the styles of the page that loaded normally, the ones
  // in its markup that are not shared. Styles scripts added (data-gms-keep,
  // or from other sites) stay.
  function firstPageStyles() {
    return [...document.head.querySelectorAll("link[rel~=stylesheet], style")]
      .filter((el) => !el.hasAttribute("data-gms-keep"))
      .filter((el) =>
        el.tagName === "LINK"
          ? !isShared(SHARED_STYLES, el.href) &&
            urlPath(el.href)?.origin === location.origin
          : markupStyles.has(el),
      );
  }

  function loadStyle(link) {
    return new Promise((resolve) => {
      const done = () => resolve();
      link.addEventListener("load", done, { once: true });
      link.addEventListener("error", done, { once: true });
      rawSetTimeout.call(window, done, STYLE_TIMEOUT);
    });
  }

  function copyAttributes(from, to) {
    for (const attr of [...to.attributes]) to.removeAttribute(attr.name);
    for (const attr of from.attributes) to.setAttribute(attr.name, attr.value);
  }

  function runScript(old) {
    return new Promise((resolve, reject) => {
      const type = (old.getAttribute("type") || "").trim().toLowerCase();
      const runnable =
        !type ||
        type === "module" ||
        /^(text|application)\/(javascript|ecmascript)$/.test(type);
      const el = document.createElement("script");
      for (const attr of old.attributes) el.setAttribute(attr.name, attr.value);
      if (!runnable) {
        el.textContent = old.textContent;
        document.body.appendChild(el);
        return resolve();
      }
      if (old.src) {
        el.async = false;
        if (isShared(SHARED_SCRIPTS, old.src)) {
          const key = sharedKey(old.src);
          if (loadedShared.has(key)) return resolve();
          loadedShared.add(key);
        } else if (type === "module") {
          // A module runs once per URL: a new one runs it again.
          const u = urlPath(old.src);
          u.searchParams.set("gmsswap", String(++inlineCount));
          el.src = u.href;
        }
        el.addEventListener("load", () => resolve(), { once: true });
        el.addEventListener("error", () => resolve(), { once: true });
        document.body.appendChild(el);
        return;
      }
      const name = `${INLINE_BASE}${++inlineCount}.js`;
      // A block, so the page's const and let can be declared again on a
      // later visit; functions still become globals.
      el.textContent =
        type === "module"
          ? `${old.textContent}\n//# sourceURL=${name}`
          : `{\n${old.textContent}\n}\n//# sourceURL=${name}`;
      let failed = null;
      const onError = (event) => {
        if (event.filename === name)
          failed = event.error || new Error(event.message);
      };
      rawAdd.call(window, "error", onError);
      document.body.appendChild(el);
      rawRemove.call(window, "error", onError);
      if (failed) return reject(failed);
      resolve();
    });
  }

  function runReady(list) {
    for (const type of ["DOMContentLoaded", "load"]) {
      for (const entry of list) {
        if (entry.type !== type) continue;
        try {
          const event = new Event(type);
          if (typeof entry.fn === "function")
            entry.fn.call(entry.target, event);
          else entry.fn?.handleEvent?.(event);
        } catch (error) {
          console.error("[swap] ready", error);
        }
      }
    }
  }

  function saveScroll() {
    try {
      const state =
        history.state && typeof history.state === "object" ? history.state : {};
      history.replaceState(
        { ...state, gmsSwap: true, scroll: window.scrollY },
        "",
      );
    } catch {}
  }

  async function go(url, { replace = false, pop = false, scroll = 0 } = {}) {
    const target = urlPath(url)?.href;
    if (!target) return;
    const mine = ++navigation;
    try {
      const page = await getPage(target);
      if (mine !== navigation) return;
      const finalUrl = urlPath(page.url)?.href || target;
      const doc = new DOMParser().parseFromString(page.html, "text/html");
      if (
        doc.querySelector('meta[name="gms-swap"][content="off"]') ||
        !isSwapPage(finalUrl) ||
        !doc.body
      ) {
        location.assign(target);
        return;
      }
      // The URL as asked, with its hash; the server's when it redirected.
      const shownUrl =
        sharedKey(finalUrl) === sharedKey(target) ? target : finalUrl;

      // Capture the initial document's own styles before appending the next
      // page's links to <head>, so firstPageStyles() never sweeps them up.
      pageStyles ??= firstPageStyles();

      // The new page's stylesheets load first, switched off, so nothing
      // shows unstyled.
      const newStyles = [];
      const waits = [];
      for (const el of doc.head.querySelectorAll(
        "link[rel~=stylesheet], style",
      )) {
        if (el.tagName === "LINK") {
          const href =
            urlPath(el.getAttribute("href"), finalUrl)?.href || el.href;
          if (isShared(SHARED_STYLES, href)) {
            if (
              ![...document.querySelectorAll("link[rel~=stylesheet]")].some(
                (l) => sharedKey(l.href) === sharedKey(href),
              )
            ) {
              const link = document.createElement("link");
              copyAttributes(el, link);
              link.href = href;
              link.dataset.gmsKeep = "";
              link.fetchPriority = "high";
              document.head.appendChild(link);
              waits.push(loadStyle(link));
            }
            continue;
          }
          const link = document.createElement("link");
          copyAttributes(el, link);
          link.href = href;
          const media = link.media || "all";
          link.media = "not all";
          // Chrome fetches a stylesheet whose media does not match at its
          // lowest priority, behind every image and clip the page is still
          // loading, so it could miss STYLE_TIMEOUT and the page showed
          // unstyled. Ask for it at the priority of a normal stylesheet.
          link.fetchPriority = "high";
          document.head.appendChild(link);
          newStyles.push({ el: link, media });
          waits.push(loadStyle(link));
        } else {
          const style = document.createElement("style");
          copyAttributes(el, style);
          style.textContent = el.textContent;
          newStyles.push({ el: style, media: null });
        }
      }
      await Promise.all(waits);
      if (mine !== navigation) {
        newStyles.forEach(({ el }) => el.remove());
        return;
      }

      const scripts = [
        ...doc.head.querySelectorAll("script"),
        ...doc.body.querySelectorAll("script"),
      ].filter(
        (s) =>
          !(
            s.src &&
            canonicalPath(urlPath(s.src)?.pathname || "").endsWith(
              "/assets/js/swap.js",
            )
          ),
      );
      scripts.forEach((s) => s.remove());

      if (!pop) saveScroll();
      leavePage();

      const apply = () => {
        pageStyles.forEach((el) => el.remove());
        pageStyles = newStyles.map(({ el, media }) => {
          if (el.tagName === "STYLE") document.head.appendChild(el);
          else el.media = media;
          return el;
        });
        document.title = doc.title;
        const description = doc.querySelector('meta[name="description"]');
        const current = document.querySelector('meta[name="description"]');
        if (description && current) current.content = description.content;

        const keep = [...document.body.children].filter((el) =>
          el.hasAttribute("data-gms-keep"),
        );
        for (const el of [...document.body.childNodes]) {
          if (!keep.includes(el)) el.remove();
        }
        copyAttributes(doc.body, document.body);
        const fragment = document.createDocumentFragment();
        for (const node of [...doc.body.childNodes]) {
          fragment.appendChild(document.adoptNode(node));
        }
        document.body.insertBefore(fragment, keep[0] || null);

        const state = { gmsSwap: true, scroll: 0 };
        if (pop) {
          // The entry is already there.
        } else if (replace) history.replaceState(state, "", shownUrl);
        else history.pushState(state, "", shownUrl);
        window.scrollTo(0, pop ? scroll : 0);
      };

      const reduced = window.matchMedia?.(
        "(prefers-reduced-motion: reduce)",
      ).matches;
      if (document.startViewTransition && !reduced) {
        await document.startViewTransition(apply).updateCallbackDone;
      } else {
        apply();
      }

      // A later click may start its own swap while these scripts load: stop
      // here then, so this page's code never runs on the next page.
      const myScope = scope;
      myScope.ready = [];
      for (const s of scripts) {
        if (mine !== navigation) return;
        await runScript(s);
      }
      if (mine !== navigation) return;
      const ready = myScope.ready;
      myScope.ready = null;
      runReady(ready);
      if (pop) window.scrollTo(0, scroll);
      if (typeof window.gmsPageReady === "function") window.gmsPageReady();
      window.dispatchEvent(
        new CustomEvent("gms:swap", { detail: { url: location.href } }),
      );
    } catch (error) {
      console.error("[swap]", error);
      // A newer swap owns the page now; this one has nothing left to save.
      if (mine !== navigation) return;
      if (pop) location.replace(target);
      else location.assign(target);
    }
  }

  // --- wiring -----------------------------------------------------------------------

  try {
    history.scrollRestoration = "manual";
  } catch {}
  if (
    !history.state ||
    typeof history.state !== "object" ||
    !history.state.gmsSwap
  ) {
    try {
      history.replaceState(
        {
          ...(history.state && typeof history.state === "object"
            ? history.state
            : {}),
          gmsSwap: true,
          scroll: 0,
        },
        "",
      );
    } catch {}
  }
  let shownKey = pageKey(location.href);

  rawAdd.call(window, "click", (event) => {
    const url = linkFor(event);
    if (!url) return;
    event.preventDefault();
    go(url);
  });

  let hoverTimer = 0;
  rawAdd.call(
    document,
    "pointerover",
    (event) => {
      const a = event.target?.closest?.("a[href]");
      if (!a) return;
      rawClearTimeout.call(window, hoverTimer);
      const u = urlPath(a.href);
      if (
        !u ||
        !isSwapPage(u.href) ||
        pageKey(u.href) === pageKey(location.href)
      )
        return;
      hoverTimer = rawSetTimeout.call(
        window,
        () => prefetch(u.href),
        PREFETCH_DELAY,
      );
    },
    { passive: true },
  );
  rawAdd.call(
    document,
    "pointerout",
    () => rawClearTimeout.call(window, hoverTimer),
    { passive: true },
  );
  for (const type of ["pointerdown", "touchstart"]) {
    rawAdd.call(
      document,
      type,
      (event) => {
        const a = event.target?.closest?.("a[href]");
        if (!a) return;
        const u = urlPath(a.href);
        if (
          u &&
          isSwapPage(u.href) &&
          pageKey(u.href) !== pageKey(location.href)
        ) {
          prefetch(u.href);
        }
      },
      { passive: true, capture: true },
    );
  }

  rawAdd.call(window, "popstate", (event) => {
    const key = pageKey(location.href);
    if (key === shownKey) return;
    if (!isSwapPage(location.href)) {
      location.reload();
      return;
    }
    const scroll =
      event.state && typeof event.state === "object"
        ? event.state.scroll || 0
        : 0;
    go(location.href, { pop: true, scroll });
  });
  rawAdd.call(window, "gms:swap", () => {
    shownKey = pageKey(location.href);
  });
  // A page that changes its own URL (chat rooms) stays the same page.
  for (const name of ["pushState", "replaceState"]) {
    const raw = history[name];
    history[name] = function (...args) {
      const result = raw.apply(this, args);
      shownKey = pageKey(location.href);
      return result;
    };
  }

  if (document.readyState === "loading") {
    rawAdd.call(document, "DOMContentLoaded", rememberLoadedShared, {
      once: true,
    });
  } else {
    rememberLoadedShared();
  }

  // --- the music player ------------------------------------------------------------

  let musicModule = null;
  function music() {
    musicModule ??= import(assetUrl("/assets/js/music-player.js?v=4")).then(
      async (m) => {
        const player = m.default ?? window.GMSMusic;
        // The floating player, for signed-in listeners only.
        if (player.signedIn) {
          try {
            const mini = await import(assetUrl("/assets/js/music-mini.js?v=4"));
            mini.mountMini(player);
          } catch (error) {
            console.error("[swap] music player:", error);
          }
        }
        return player;
      },
    );
    musicModule.catch(() => {
      musicModule = null;
    });
    return musicModule;
  }

  window.GMSSwap = {
    go,
    prefetch,
    native,
    music,
    isSwapPage,
    pageKey,
    assetUrl,
  };

  try {
    if (sessionStorage.getItem("gms-music-session")) music().catch(() => {});
  } catch {}
})();
