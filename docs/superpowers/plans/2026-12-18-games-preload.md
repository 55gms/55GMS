# Games Page Preload Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Clicking Games on the homepage shows the grid and its first covers at once.

**Architecture:** A new script, `games-list.js`, owns fetching, decoding and holding the list as `window.GMSGames`, which survives page swaps. The homepage uses it to preload, and `games.js` uses it to render. `swap.js` exposes its page prefetch and also warms scripts.

**Tech Stack:** Plain browser JavaScript, the existing `static/` build.

**Spec:** `docs/superpowers/specs/2026-12-18-games-preload-design.md`

## Global Constraints

- No tests are written or run: the user's standing rule. Tasks end with a syntax check, and Task 2 with a build.
- List lifetime 10 minutes; 24 covers; no idle preload on `saveData`, `slow-2g` or `2g`.
- Name the catalogue only as the plain string `/assets/json/load/g.json`, so the build can rename it.

## Review Focus

- Click while the list is still downloading: share that request, never start a second one.
- Preload failed or went offline: Games fetches again and Try Again works.
- Direct visit to `/g`: works with no homepage visit first, and uses the page's existing preload link.
- Back to the homepage, then Games again: no duplicate downloads or lost listeners.
- An older cached `swap.js` without `prefetch`: the list and covers still preload.

### Task 1: List module and Games page

**Files:**

- Create: `static/assets/js/games-list.js`
- Modify: `static/assets/js/games.js`, `static/games.html`, `static/assets/css/games.css`

**Interfaces:**

- Produces: `window.GMSGames = { COVERS: 24, ready(): Game[] | null, list(): Promise<Game[]>, warm(): void }`. Lists are sorted by name. `ready()` is synchronous and returns null when there is no list or it is over 10 minutes old.

- [ ] **Step 1:** Write `games-list.js` as an IIFE that keeps an existing `window.GMSGames`. Move `readCatalogue` and the sort here from `games.js`. `list()` returns the fresh list or the pending request; a failure clears the pending request and rejects.
- [ ] **Step 2:** Add `warm()`: calls `GMSSwap?.prefetch?.("/g")` with an absolute URL, then `list()`, then loads the first `COVERS` images with `fetchPriority = "low"`, holding references to them. Skip covers on a lean connection. Swallow failures. Covers load once per document.
- [ ] **Step 3:** In `games.js` `loadGames()`, if `GMSGames.ready()` returns a list, hide the loader and render without awaiting anything or calling `animateFirstScreen`, and set `decoding = "sync"` on the first 24 images. Otherwise keep the current flow using `await GMSGames.list()`. Share the card-building code between both paths.
- [ ] **Step 4:** In `games.html`, load `games-list.js?v=1` before `games.js`, and move the `games.css` link from the body to the head after `nav.css`, so a swap waits for it.
- [ ] **Step 5:** In `games.css`, fade `.loading-container` in after a 150ms delay (`animation-fill-mode: backwards`), so it does not flash before an instant render.
- [ ] **Step 6:** Run `node --check` on both scripts. Expected: no output. Commit: `feat(games): keep the game list in memory and show it at once`.

### Task 2: Preload from the homepage

**Files:**

- Modify: `static/assets/js/swap.js`, `static/assets/js/games-list.js`, `static/index.html`, `docs/page-swap.md`

**Interfaces:**

- Consumes: `GMSGames.warm()` from Task 1.
- Produces: `GMSSwap.prefetch(url: string): void`.

- [ ] **Step 1:** In `swap.js`, expose `prefetch`, and have it also add `rel=preload as=script` links for the page's scripts that are same-origin, not shared and not modules.
- [ ] **Step 2:** In `games-list.js`, on path `/` only and on every run of the script: after `load`, call `warm()` from `requestIdleCallback` (timeout 3000ms; `setTimeout` 1000ms where missing) unless the connection is lean. Call it at once on `pointerover`, `focusin` or `touchstart` over a link to `/g`.
- [ ] **Step 3:** Load `games-list.js?v=1` with `defer` in `index.html`, and document `prefetch` and the preload in `docs/page-swap.md`.
- [ ] **Step 4:** Run `node --check` on both scripts, then `npm run build && node scripts/build/check-output.js`. Expected: both exit 0, and no built file names `g.json`. Commit: `feat(games): preload the games page from the homepage`.
