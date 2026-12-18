// The shared loading screen (loader-ui.js) for Construct 2 and 3 games, which
// draw nothing until their engine is in and WebGL is up. Loaded in <head>
// before the page's <base>, after loader-ui.js. The game's own code is
// untouched. `data-title` names the game and `data-bytes` is its download;
// without it the screen shows no progress, as for a game whose engine runs in a
// worker, where the page cannot see its downloads.
// scripts/add-construct-loader.js writes the tags and measures the bytes.
(() => {
  const tag = document.currentScript;
  const total = Number(tag?.dataset.bytes) || 0;
  // A start these hooks never see must not trap the player: the screen goes
  // once nothing has arrived for this long.
  const IDLE_MS = 45000;
  const ENGINE = /\/(?:main|c3runtime|c2runtime|data)\.js(?:\?|$)/;

  // Construct waits on the GPU to compile its shaders. Animations compete for
  // it and hold the game back on weak machines, so this screen has none.
  const style = document.createElement("style");
  style.textContent =
    "#game-loading,#game-loading *,#game-loading *::after" +
    "{animation:none!important;transition:none!important}" +
    '#game-loading[data-state="loading"] .loader-progress{display:none}';
  document.head.appendChild(style);

  const overlay = document.createElement("div");
  overlay.id = "game-loading";
  if (tag?.dataset.title) overlay.dataset.title = tag.dataset.title;
  document.documentElement.appendChild(overlay);
  const ui = LoaderUI.mount(overlay);
  if (!total) ui.busy();

  let loaded = 0;
  let over = false;
  let idle = setTimeout(finish, IDLE_MS);
  let observer = null;

  function close() {
    over = true;
    clearTimeout(idle);
    observer?.disconnect();
  }

  function finish() {
    if (over) return;
    close();
    overlay.dataset.loaded = loaded;
    overlay.hidden = true;
  }

  function fail(error) {
    if (over) return;
    close();
    ui.fail();
    console.error(error);
  }

  // Finished downloads, from the browser's own timings: they cover scripts,
  // images and fetches alike, and leave the game's requests alone.
  try {
    observer = new PerformanceObserver((list) => {
      if (over) return;
      const base = new URL(".", document.baseURI).href;
      const before = loaded;
      for (const entry of list.getEntries())
        if (entry.name.startsWith(base)) loaded += entry.encodedBodySize || 0;
      if (loaded === before) return;
      clearTimeout(idle);
      idle = setTimeout(finish, IDLE_MS);
      if (total) ui.set(loaded, total, loaded >= total);
    });
    observer.observe({ type: "resource", buffered: true });
  } catch {}

  // Construct 3 sends the page "runtime-ready" when the first layout is up, in
  // every version and build, whether or not it runs in a worker.
  const Channel = window.MessageChannel;
  window.MessageChannel = class MessageChannel extends Channel {
    constructor() {
      super();
      if (over) return;
      this.port1.addEventListener("message", (event) => {
        if (event.data?.type === "runtime-ready") finish();
      });
    }
  };

  // Construct 2 hides Cordova's splash screen, when there is one, as its first
  // layout starts, which can be a loading layout of the game's own. Construct 3
  // hides it long before that, so only a Construct 2 page may end the screen.
  if (!navigator.splashscreen)
    navigator.splashscreen = {
      hide() {
        if (document.getElementById("c2canvas")) finish();
      },
    };

  // Construct 2 builds without that call this global, when there is one, as
  // loading finishes. The pages may declare their own, so it is wrapped once
  // they are parsed; the engine starts later.
  document.addEventListener("DOMContentLoaded", () => {
    const register = window.C2_RegisterSW;
    window.C2_RegisterSW = function (...args) {
      finish();
      return register?.apply(this, args);
    };
  });

  // supportcheck.js has put its own message up in a browser Construct 3
  // cannot run in.
  window.addEventListener("load", () => {
    if (document.getElementById("notSupportedWrap")) finish();
  });

  // An engine script that fails to load is reported on its tag only.
  window.addEventListener(
    "error",
    (event) => {
      const script = event.target;
      if (
        script?.tagName === "SCRIPT" &&
        script.src.startsWith(new URL(".", document.baseURI).href) &&
        ENGINE.test(script.src)
      )
        fail(new Error(`Failed to load ${script.src}`));
    },
    true,
  );
})();
