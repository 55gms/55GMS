// Loaded first on every Krillion page under /misc/krillion/ (the daily game,
// Unlimited, Puffer Party and its rooms), before the <base> tag that points
// the page's files at jsDelivr, from a plain <script> so it runs at once. The pages are snapshots of krillion.io's Next.js app; this
// makes their navigation and API calls work on 55GMS:
// - Next paths map to this site's copies: "/" is /misc/krillion/, "/party"
//   is /misc/krillion/party/, "/party/ABCD" is /misc/krillion/party/ABCD and
//   "/unlimited/..." is /misc/krillion/unlimited/. GMS panels handle accounts, friends, archive
//   and packs. Other external pages open in the proxy.
// - Next renders by path, so until it has hydrated the address looks like
//   the path the snapshot was taken at (data-rendered on this script).
// - API calls go to this site rather than the <base>, and the account
//   request carries the 55GMS session where the cookie is stripped.
// - A room page is one snapshot (taken at room ZZZZ) for every room; the
//   code from the address replaces ZZZZ in Next's payload.
(function () {
  var BASE = "/misc/krillion";
  var script = document.currentScript;
  var rendered = (script && script.getAttribute("data-rendered")) || "/";
  var leaving = false;
  var internal = false;
  var nativeReplace = history.replaceState;
  var real = location.pathname + location.search + location.hash;
  var realPath = location.pathname;
  // "/misc/krillion/index.html" (how the play page frames it) is "/misc/krillion/".
  var trim = function (p) {
    return p.replace(/\/index\.html?$/, "/").replace(/\/+$/, "") || "/";
  };
  var page = trim(location.pathname);

  var room = location.pathname.match(/\/party\/([A-Za-z]{4})\/?$/);
  if (rendered.indexOf(":code") !== -1) {
    var code = room ? room[1].toUpperCase() : "ZZZZ";
    rendered = rendered.replace(":code", code);
    var queue = (self.__next_f = self.__next_f || []);
    var push = Array.prototype.push;
    var fix = function (args) {
      for (var i = 0; i < args.length; i++) {
        var entry = args[i];
        if (entry && typeof entry[1] === "string")
          entry[1] = entry[1].split("ZZZZ").join(code);
      }
    };
    // Next swaps in its own push once it has loaded; keep fixing what goes
    // through either one.
    Object.defineProperty(queue, "push", {
      configurable: true,
      get: function () {
        return function () {
          fix(arguments);
          return push.apply(queue, arguments);
        };
      },
      set: function (next) {
        push = function () {
          return next.apply(queue, arguments);
        };
      },
    });
  }

  // Unlimited is free here; the page shows its paywall without this.
  try {
    if (!localStorage.getItem("krillion-unlock"))
      localStorage.setItem("krillion-unlock", "55gms");
  } catch (e) {}

  // This site's address for a Next path, or null for krillion.io's own pages.
  function panel(path) {
    var name = trim(new URL(path, location.origin).pathname).slice(1);
    return ["friends", "account", "archive", "packs", "faq"].includes(name)
      ? name
      : null;
  }
  function showPanel(name) {
    import(location.origin + "/assets/js/krillion-menu.js").then((menu) =>
      menu.show(name),
    );
  }
  var initialPanel = new URL(location.href).searchParams.get("gmsPanel");
  if (initialPanel && panel("/" + initialPanel) === initialPanel)
    window.addEventListener("load", () => showPanel(initialPanel));
  function target(path) {
    var u = new URL(path, location.origin);
    var p = trim(u.pathname);
    var m;
    if (panel(path)) return BASE + "/?gmsPanel=" + panel(path);
    if (p === "/") return BASE + "/" + u.search;
    if (p === "/party") return BASE + "/party/" + u.search;
    if ((m = p.match(/^\/party\/([A-Za-z]{4})$/)))
      return BASE + "/party/" + m[1].toUpperCase() + u.search;
    if (/^\/unlimited(\/|$)/.test(p)) return BASE + "/unlimited/" + u.search;
    if (p === BASE || p.indexOf(BASE + "/") === 0) return u.pathname + u.search;
    return null;
  }
  function samePage(to) {
    return trim(new URL(to, location.origin).pathname) === page;
  }
  function go(to) {
    if (leaving) return;
    leaving = true;
    location.assign(location.origin + to);
  }
  function proxy(path) {
    if (leaving) return;
    leaving = true;
    try {
      sessionStorage.setItem("encodedUrl", "https://krillion.io" + path);
      (window.top || window).location.href = location.origin + "/b";
    } catch (e) {
      window.open("https://krillion.io" + path, "_blank", "noopener");
      leaving = false;
    }
  }
  function open(path) {
    if (panel(path)) return showPanel(panel(path));
    var to = target(path);
    if (to === null) return proxy(path);
    if (!samePage(to)) go(to);
  }

  if (trim(location.pathname) !== trim(rendered)) {
    internal = true;
    nativeReplace.call(
      history,
      history.state,
      "",
      location.origin + rendered + location.search,
    );
    internal = false;
  }
  // Put the real address back once the app is up. Next's own replaceState
  // after hydrating usually does it first, through the wrapper below; the
  // server's HTML already has the app's markup, so the DOM cannot tell.
  window.addEventListener("load", function () {
    setTimeout(function () {
      if (
        trim(location.pathname) === trim(rendered) &&
        trim(rendered) !== page
      ) {
        internal = true;
        nativeReplace.call(history, history.state, "", location.origin + real);
        internal = false;
      }
    }, 1500);
  });

  // If React ever rebuilds the head, the <base> must survive it.
  var baseTag = null;
  new MutationObserver(function () {
    baseTag = baseTag || document.querySelector("base");
    if (baseTag && !document.querySelector("base") && document.head)
      document.head.prepend(baseTag);
  }).observe(document.documentElement, { childList: true, subtree: true });

  ["pushState", "replaceState"].forEach(function (m) {
    var original = history[m];
    history[m] = function (state, title, url) {
      if (internal || url == null) return original.apply(this, arguments);
      // (The <base> is another origin, so resolve against this one.)
      var u = new URL(String(url), location.origin + "/");
      if (u.origin !== location.origin)
        return original.call(this, state, title);
      if (panel(u.pathname)) return showPanel(panel(u.pathname));
      var to = target(u.pathname + u.search);
      if (to === null) return proxy(u.pathname + u.search);
      // This page: keep its own address, with Next's query and hash.
      if (samePage(to))
        return original.call(
          this,
          state,
          title,
          location.origin + realPath + u.search + u.hash,
        );
      go(to);
    };
  });

  // A link's Next path, after giving the link this site's full address, so
  // that opening it in a new tab (ctrl-click, middle click, the context menu)
  // does not resolve it against the <base>. The Next path is kept on the link
  // for ordinary clicks.
  function localize(a) {
    var href = a.getAttribute("href");
    if (href && href.charAt(0) === "/" && href.charAt(1) !== "/") {
      a.setAttribute("data-krillion-href", href);
      var to = target(href);
      if (to !== null) a.setAttribute("href", location.origin + to);
      return href;
    }
    return a.getAttribute("data-krillion-href");
  }
  ["mouseover", "focusin", "mousedown", "touchstart", "contextmenu"].forEach(
    function (type) {
      document.addEventListener(
        type,
        function (e) {
          var a = e.target && e.target.closest && e.target.closest("a[href]");
          if (a) localize(a);
        },
        { capture: true, passive: true },
      );
    },
  );

  document.addEventListener(
    "click",
    function (e) {
      var a = e.target && e.target.closest && e.target.closest("a[href]");
      if (!a) return;
      var href = localize(a);
      if (
        e.defaultPrevented ||
        e.button !== 0 ||
        e.metaKey ||
        e.ctrlKey ||
        e.shiftKey
      )
        return;
      if (!href) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      open(href);
    },
    true,
  );
  if (window.navigation) {
    navigation.addEventListener("navigate", function (e) {
      if (
        leaving ||
        internal ||
        !e.cancelable ||
        e.navigationType === "reload" ||
        e.navigationType === "traverse"
      )
        return;
      var u = new URL(e.destination.url);
      if (
        u.origin !== location.origin ||
        ["/login", "/profile"].includes(u.pathname)
      )
        return;
      var to = target(u.pathname + u.search);
      if (!panel(u.pathname) && to !== null && samePage(to)) return;
      e.preventDefault();
      open(u.pathname + u.search);
    });
  }

  var realFetch = window.fetch;
  window.fetch = function (input, init) {
    // fetch() resolves a relative URL against the <base> too, so /api/...
    // would go to the CDN. Point it at this site.
    if (
      typeof input === "string" &&
      input.charAt(0) === "/" &&
      input.charAt(1) !== "/"
    ) {
      input = location.origin + input;
    }
    var url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input && input.url;
    if (url && url.indexOf("_rsc=") !== -1) {
      // Next fetches a page's payload before going to it. Prefetches get
      // nothing; a real navigation becomes a page load here.
      var headers = new Headers(
        (init && init.headers) || (input && input.headers) || undefined,
      );
      if (headers.get("next-router-prefetch"))
        return Promise.resolve(new Response("", { status: 404 }));
      var u = new URL(url);
      u.searchParams.delete("_rsc");
      open(u.pathname + u.search);
      return new Promise(function () {});
    }
    if (
      url &&
      url.startsWith(location.origin + "/api/krillion/") &&
      /\/(party\/token|account|today\/complete|unlimited\/\d+\/complete|library\/[^/]+)$/.test(
        new URL(url).pathname,
      )
    ) {
      try {
        var session = localStorage.getItem("gms-session");
        if (session) {
          var h = new Headers((init && init.headers) || undefined);
          h.set("X-GMS-Session", session);
          init = Object.assign({}, init, {
            headers: h,
            credentials: "same-origin",
          });
        }
      } catch (e) {}
    }
    return realFetch.call(this, input, init);
  };
})();
