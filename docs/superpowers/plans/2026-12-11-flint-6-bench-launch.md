# Flint 6: Performance bench, playthroughs and launch — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Prove Flint beats the old players on every hosted game, have every game played through by a person, then switch every 55GMS Flash page to Flint in one launch commit.

**Architecture:**

- `tools/bench` gains `perf.mjs`. It runs each game's recorded script on the old player and on Flint under the same conditions, a normal machine profile and a throttled "Chromebook" profile, and measures four things the same way for every player:
  - time to first frame
  - frames per second (average and 1% low)
  - peak memory
  - bytes before first frame

  It writes `bench/REPORT.md`, which is the launch gate.

- `tools/release.sh` builds the release files into the 55gms/assets checkout under `lib/flint/<version>/`.
- `scripts/use-flint.js` in 55GMS rewrites every Flash page to use Flint. That rewrite is the launch commit.

**Tech Stack:** Node 22, Playwright (Chromium with CDP), the plan 2–5 tools; 55GMS's Node scripts.

**Spec:** `docs/superpowers/specs/2026-12-10-flint-flash-player-design.md` (55GMS), "Definition of done" and build-order stage 6. Plans 1–5 must be done.

## Global Constraints

- All earlier Global Constraints hold.
- **Launch gate.** Every game in `corpus/manifest.json` with `status: "ok"` must do all of these:
  1. Pass every checkpoint comparison (plans 3–5).
  2. On both profiles, be no worse than its old player on time to first frame, average FPS, 1% low FPS, peak memory and bytes before first frame. "No worse" means within 5%, the measurement noise, using the median of 3 runs.
  3. Be checked off as played through by a person in `bench/PLAYTHROUGH.md`.

  On the median game, Flint must also be at least 25% better on time to first frame and on 1%-low FPS (the throttled profile). That is the spec's "clearly better", given a number here; the owner may change it in review.

- **Size gate.** `flint-avm1.wasm` must be under 0.8 MB brotli, `flint.wasm` under 1.5 MB brotli, and `flint.js` with the shell CSS under 15 KB brotli. All three must be smaller than the pinned Ruffle (`ruffle.js` plus its wasm).
- **Pinned by commit.** 55GMS pages load Flint from `https://cdn.jsdelivr.net/gh/55gms/assets@<commit>/lib/flint/<version>/flint.js`, pinned to an assets commit as `scripts/pin-game-assets.js` does. Never `@main`.
- **One commit, one revert.** The launch is a single 55GMS commit, and reverting it restores Ruffle and WAFlash exactly. Ruffle and WAFlash files stay in 55gms/assets after launch.
- **Owner approves every push.** Pushing to 55gms/flint, 55gms/assets or 55GMS `main` happens only after the owner says so. A push to 55GMS `main` deploys to production.

## Review Focus

1. **Measuring other players fairly.** Ruffle and WAFlash don't report frames. All three players are measured by the same injected probe: it wraps `requestAnimationFrame` and the canvas context's draw and present calls, and counts a frame when a rAF callback issued at least one draw. No player gets its numbers from its own stats. Task 1.
2. **Cold vs warm cache.** Every run starts with a cold browser profile and an empty HTTP cache, so jsDelivr caching doesn't favour either player. The test server serves both players' files locally, with the same compression (brotli), so CDN variance is out of the comparison. Task 1.
3. **Games whose old page differs from Flint's harness in size** (WAFlash pages use their own canvas size). All runs use an 800×600 stage container at DPR 1 (normal profile) or DPR 2 (Chromebook profile). Task 1.
4. **Pages the launch script can't parse** (hand-edited pages, `<base>` variations, Papa's pages with leftover IE scripts). `use-flint.js` refuses to write a page it can't map. It lists the page and exits 1, never writing a half-converted page. Task 4.
5. **The cloud-save game id must not change** (`flash-<swf>` for the shared page, the folder for the others). The launch keeps each document's path and query, so `gameIdFromLocation` gives the same id. Task 4 checks this for every page against `static/assets/json/saves.json`.

---

## File Structure

```
flint repo:
  tools/bench/perf.mjs           runs scripts on both players under both profiles, writes bench/perf/*.json
  tools/bench/probe.js           injected frame/draw/memory probe (identical for all players)
  tools/bench/report.mjs         bench/REPORT.md from compare + perf + playthrough
  bench/PLAYTHROUGH.md           one checkbox row per game
  tools/release.sh               build both wasm flavours + loader, wasm-opt, size gate, copy to ../assets/lib/flint/<version>/
55GMS repo:
  scripts/use-flint.js           rewrites Flash pages to Flint
  static/misc/flash/index.html   rewritten (shared ?swf= page)
  scripts/build-save-registry.js comment update
  docs/cloud-saves.md, CLAUDE.md, AGENTS.md, .claude/skills/add-game/   Flash games now use Flint
```

---

### Task 1: Performance measurement

**Files:** Create `tools/bench/{perf.mjs,probe.js}`

**Interfaces:**

- Produces:
  - `node tools/bench/perf.mjs --game <id|all> --player flint|ref --profile normal|chromebook --runs 3`. It writes `bench/perf/<profile>/<player>/<id>.json` = `{ ttff_ms, fps_avg, fps_p1, mem_peak_mb, bytes_before_ff, runs: [...] }` (medians at the top level).
  - Profiles:
    - `normal`: no throttling, DPR 1
    - `chromebook`: CDP `Emulation.setCPUThrottlingRate { rate: 4 }`, DPR 2, and `Network.emulateNetworkConditions` at 20 Mbit/s down with 40 ms latency

- [ ] **Step 1:** Implement `probe.js`. It is injected with `page.addInitScript` before any page script, identically for all players.
  - **Frames:** it wraps `HTMLCanvasElement.prototype.getContext` to wrap `drawArrays`/`drawElements`/`drawImage`/`putImageData` with a per-rAF "drew" flag. It wraps `requestAnimationFrame` to time callbacks, and records `{ t, drew }` per rAF.
  - **First frame:** the first rAF with `drew` after 50 ms of the canvas not being a single solid colour, read back from one 32×32 sample through a 2D copy each rAF until it's found.
  - **Memory:** `performance.memory.usedJSHeapSize` (Chromium with `--enable-precise-memory-info`) plus the total `byteLength` of every `WebAssembly.Memory`, tracked by wrapping `WebAssembly.Memory` and `instantiate*`. It is sampled once a second, and the peak is kept.
- [ ] **Step 2:** Implement `perf.mjs`.
  - Each run gets a fresh persistent context in a temp dir. It replays the game's script and measures from navigation to the end of the script.
  - Bytes before the first frame: the sum of CDP `Network.loadingFinished.encodedDataLength` for requests finished before the first frame.
  - FPS: average and 1% low over frames that drew, after the first frame.
  - The serve step brotli-compresses `.wasm`, `.js` and `.swf` on the fly for every player.
- [ ] **Step 3:** Run `perf.mjs --game riddleschool,papas-papas-scooperia --player flint,ref --profile normal,chromebook --runs 3`. Each output JSON must exist with plausible numbers: a first frame under 20 s and FPS between 1 and 120.
- [ ] **Step 4:** Commit: `feat(bench): add performance measurement with a shared probe`

### Task 2: Full run, report and fixes

**Files:** Create `tools/bench/report.mjs` and `bench/PLAYTHROUGH.md`; create `bench/REPORT.md` (generated)

**Interfaces:**

- Produces: `node tools/bench/report.mjs` writes `bench/REPORT.md`.
  - A summary at the top: games passing, median improvement per metric for each profile, engine sizes against the size gate, and Ruffle's size.
  - A table with one row per game: correctness (all checkpoints pass), each metric as Flint vs old with Δ% per profile, and the playthrough checkbox state.
  - It exits 1 if any launch-gate condition fails.

- [ ] **Step 1:** Implement `report.mjs`. Create `PLAYTHROUGH.md` with a row per game: `- [ ] <id>: <title>, played by ___, date ___, notes`.
- [ ] **Step 2:** Run the whole bench: `play.mjs --game all` and `compare.mjs --checkpoints` (correctness), `perf.mjs --game all --player flint,ref --profile normal,chromebook --runs 3`, then `report.mjs`.
- [ ] **Step 3:** For every failing row, profile it in the dev viewer (plan 4's profiler, plus Chrome DevTools performance traces for rendering), fix it in the engine and rerun that game. Then rerun everything once, so a fix for one game doesn't break another. Repeat until `report.mjs` fails only on unchecked playthrough rows.
- [ ] **Step 4:** Commit: `feat(bench): full bench report; every game passes correctness and speed`

### Task 3: Release build and playthroughs

**Files:** Create `tools/release.sh`; modify `README.md`

**Interfaces:**

- Produces: `tools/release.sh <version>` does all of this:
  - builds both WASM flavours with `opt-level="z"` and LTO
  - runs `wasm-opt -Oz`, then `wasm-bindgen --target web`
  - builds `loader/dist`
  - runs `tools/size.mjs` with the size gate (fail means stop)
  - copies everything to `../assets/lib/flint/<version>/`, along with the fonts, `NOTICE` and `LICENSE`
  - prints the assets commit command for the owner to run after review

- [ ] **Step 1:** Implement it and run `tools/release.sh 1.0.0`. It must pass the size gate.
- [ ] **Step 2:** Hand playthroughs: on a local 55GMS (Task 4, before it's committed), a person plays each game through Flint for at least 10 minutes or to its end, including a save and reload. Results go in `PLAYTHROUGH.md`, and any problem found goes back to Task 2 Step 3. Ask the owner who plays which games.
  - Owner decision, 2026-12-12: the owner's hand playtest passed the AS1/2 games that have no bench recording, so the replay in this step must cover every one of them on the release build.
- [ ] **Step 3:** Run `report.mjs`. It must exit 0, and the owner reviews `bench/REPORT.md`.
- [ ] **Step 4:** Commit (flint): `chore: release 1.0.0 and record playthroughs`. With the owner's OK, push 55gms/flint and commit plus push `lib/flint/1.0.0/` to 55gms/assets. Note the assets commit.

### Task 4: Launch commit in 55GMS

**Files:**

- Create: `scripts/use-flint.js`
- Modify: every Ruffle/WAFlash page under `static/misc/`, `static/misc/flash/index.html`, `scripts/build-save-registry.js:179-181`, `docs/cloud-saves.md:159`, `CLAUDE.md` (Commands and Frontend), `AGENTS.md`, `.claude/skills/add-game/` (its Flash section)

**Interfaces:**

- Consumes: the assets commit from Task 3 Step 4
- Produces: `node scripts/use-flint.js <assets-commit> [--check]`. It rewrites each page whose `<script>` loads Ruffle or WAFlash.
  - It keeps, in order: `save-agent.js`, the ads SDK tag, `cdn-compat.js`/`script.js` if present, `<base>`, title and icons.
  - It removes: the Ruffle or WAFlash script and CSS, their inline setup scripts, the WAFlash IE and focus scripts, and the container markup.
  - It adds `<div id="flint" style="position:fixed;inset:0"></div>` and `<script type="module">import { mount } from "https://cdn.jsdelivr.net/gh/55gms/assets@<commit>/lib/flint/1.0.0/flint.js"; mount(document.getElementById("flint"), { swf: "<same SWF URL the page used>", gameId: "<id>" });</script>`. The SWF URL resolves exactly as the old page did: `<base>`-relative for Ruffle pages, `gameConfig.swfUrl` for WAFlash.
  - The shared `/misc/flash/index.html` keeps its `?swf=` handling and drop-a-file UI, but mounts Flint instead of creating a Ruffle player.
  - `--check` writes nothing. It prints a table of page, old player, SWF URL and game id, and exits 1 on any page it can't map (Review Focus 4).

- [ ] **Step 1:** Implement it. Then run `node scripts/use-flint.js <commit> --check`: every Flash page must map, with none refused. For every page, the game id it prints must match `static/assets/json/saves.json` (Review Focus 5).
- [ ] **Step 2:** Run `node scripts/use-flint.js <commit>`, then `STATIC_ROOT=static node .`. Open five games through `/misc/play/` covering both players and the shared page: `riddleschool`, `papas-papas-scooperia`, `pvz`, `flash-duck-life` and `henry-stickmin-escaping-the-prison`. Each must load in Flint inside the play page, with saves from the old player shown. Use the play-page frame here, unlike the bench harness.
- [ ] **Step 3:** Update the docs:
  - the `build-save-registry.js` comment ("Every Flash game runs on Flint, whose SharedObjects …")
  - `cloud-saves.md`
  - `CLAUDE.md`'s frontend notes, which say Flash games load Flint from `lib/flint/<version>/` on 55gms/assets pinned by commit
  - `AGENTS.md`
  - the add-game skill's Flash instructions: a new Flash game page uses the Flint mount snippet

  Then run `node scripts/build-save-registry.js`. Its output must be unchanged except for the comment.

- [ ] **Step 4:** Commit (55GMS, a single commit): `feat: switch every Flash game to Flint`. Open a PR from this branch. Merging it deploys, so merging waits for the owner. After the merge, run the "Game sweep" workflow (`gh workflow run "Game sweep"`) and check that no Flash game is reported broken. Rolling back means reverting this one commit.
