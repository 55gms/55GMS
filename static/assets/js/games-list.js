// The game list, kept in memory so the Games page can show it at once: it
// outlives page swaps (docs/page-swap.md). The homepage loads it, the Games
// page and its first covers ahead of the click.
(function () {
  const LIST_TTL = 10 * 60_000;
  const LIST_TIMEOUT = 30_000;
  const COVERS = 24;

  function createStore() {
    let held = null; // { games, at }
    let pending = null;
    let covers = null; // held so the browser keeps the decoded images

    async function readCatalogue(response) {
      const text = (await response.text()).trim();
      if (text[0] === "[" || text[0] === "{") return JSON.parse(text);
      const raw = atob(text.replace(/-/g, "+").replace(/_/g, "/"));
      const bytes = new Uint8Array(raw.length - 16);
      for (let i = 0; i < bytes.length; i++) {
        bytes[i] = raw.charCodeAt(i + 16) ^ raw.charCodeAt(i % 16);
      }
      return JSON.parse(new TextDecoder().decode(bytes));
    }

    async function fetchList() {
      // A stalled request must end, so the Games page can offer Try Again.
      const response = await fetch("/assets/json/load/g.json", {
        signal: AbortSignal.timeout?.(LIST_TIMEOUT),
      });
      if (!response.ok) {
        throw new Error(`Request failed with status ${response.status}`);
      }
      const games = await readCatalogue(response);
      games.sort((a, b) => a.name.localeCompare(b.name));
      held = { games, at: Date.now() };
      return games;
    }

    // The list if it is here and recent, else null.
    function ready() {
      return held && Date.now() - held.at < LIST_TTL ? held.games : null;
    }

    function list() {
      const games = ready();
      if (games) return Promise.resolve(games);
      pending ??= fetchList().finally(() => {
        pending = null;
      });
      return pending;
    }

    // Data saver, or a connection too slow to spend on a guess.
    function lean() {
      const connection = navigator.connection;
      return Boolean(
        connection?.saveData ||
        /^(slow-)?2g$/.test(connection?.effectiveType || ""),
      );
    }

    function warm() {
      window.GMSSwap?.prefetch?.(`${location.origin}/g`);
      list()
        .then((games) => {
          if (covers || lean()) return;
          // Already left: Games loads its own covers, at high priority.
          if (location.pathname !== "/") return;
          covers = games.slice(0, COVERS).map((game) => {
            const image = new Image();
            image.fetchPriority = "low";
            image.src = game.image;
            return image;
          });
        })
        .catch(() => {}); // the Games page asks again and reports it
    }

    return { COVERS, ready, list, lean, warm };
  }

  window.GMSGames ??= createStore();

  // Runs on every visit to the homepage: leaving it clears these listeners.
  if (location.pathname !== "/") return;
  const { warm, lean } = window.GMSGames;

  window.addEventListener("load", () => {
    if (lean()) return;
    const start = () => {
      if (location.pathname === "/") warm();
    };
    if (window.requestIdleCallback) {
      requestIdleCallback(start, { timeout: 3000 });
    } else {
      setTimeout(start, 1000);
    }
  });

  const onIntent = (event) => {
    const link = event.target?.closest?.("a[href]");
    if (link?.origin === location.origin && link.pathname === "/g") warm();
  };
  for (const type of ["pointerover", "focusin", "touchstart"]) {
    document.addEventListener(type, onIntent, { passive: true });
  }
})();
