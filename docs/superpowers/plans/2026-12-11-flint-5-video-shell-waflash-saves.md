# Flint 5: Video, census remainder, shell and WAFlash save import — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Close every remaining census item. Build the `flint.js` loader and 55GMS shell that players see. Import existing WAFlash saves, so the 21 WAFlash games keep their progress.

**Architecture:**

- **Video:** codecs are decoded in Rust, and only the ones the census finds are built. Each codec is a cargo feature, so a codec no game uses adds no bytes.
- **`flint.js`:** a small (< 15 KB min+br) plain-JS module.
  - It reads the first bytes of the SWF to pick `flint-avm1.wasm` or `flint.wasm`, then starts compiling the WASM by stream while the SWF downloads.
  - It mounts the canvas and draws the shell around it: progress, focus, context menu, fullscreen and the error screen.
- **WAFlash importer:** runs once per game, before the engine starts. It reads WAFlash's stored SharedObjects and writes them under Flint's (Ruffle-compatible) keys.

**Tech Stack:** Rust; plain JS (ES2020 module, no bundler dependencies beyond `esbuild` for minifying); Node + Playwright for the bench.

**Spec:** `docs/superpowers/specs/2026-12-10-flint-flash-player-design.md` (55GMS), build-order stage 5 and the "Shell" and "Saves" sections. Plans 1–4 must be done.

## Global Constraints

- All earlier Global Constraints hold.
- Loader API, exactly as the spec says: `Flint.mount(container, { swf, base, gameId, params })`. It returns a `FlintHandle { destroy(), setMuted(b), setQuality(q), fullscreen() }`. `swf` resolves against `base`, which defaults to `document.baseURI`. `params` holds FlashVars.
- The shell shows no third-party branding. "About Flint" credits Ruffle as a reference, under its licence (the NOTICE file).
- WAFlash saves are only read and copied: the originals are never deleted or changed.
- The import runs at most once per game: localStorage key `flint:imported:<gameId>` = ISO date.
- A missing WebGL2 shows the error screen ("Your browser can't run Flint: WebGL2 is off or unsupported"). There's no fallback renderer.
- The bench harness still mounts Flint with `?bench=1`, which hides the shell's chrome.

## Review Focus

1. **A game that has both a WAFlash save and a Ruffle-format save** for the same key (someone who played on two players). Keep the save with more progress if the game's cloud-save progress adapter can tell, else the newer one. Never merge the two. Task 4 rules.
2. **A slow or blocked network mid-download** (a 20 MB Scooperia over school Wi-Fi). Progress keeps moving, frame 1 plays as soon as it has loaded, and a failed fetch shows the error screen with a "Try again" that resumes with a Range request. The progress UI and retry are in Task 3.
3. **Keyboard focus in the 55GMS play page frame.** The game frame sits inside `/misc/play/`, so a click on the stage must take focus inside the iframe. Arrow keys must not scroll the outer page, which `/misc/play/` handles via `gameframe.css`/`game-page.js`; check it there in Task 5.
4. **Fullscreen inside an iframe.** It works when the frame has `allow="fullscreen"`. Otherwise the menu item is hidden, never broken. Task 3.
5. **The context menu** must not stop games that use right-click (`ContextMenu` stubs, AS3 `RIGHT_CLICK`). Flint's menu appears only where the game doesn't take the event, and Shift+right-click always opens the browser's menu. Task 3.

---

## File Structure

```
crates/flint-video/src/   lib.rs (VideoBackend, Decoder trait), flv.rs (FLV/Video tags), h263.rs, screen.rs, vp6.rs (each behind a cargo feature)
crates/flint-core/src/    video.rs (Video display object, NetStream for embedded/FLV), avm1/avm2 Video + NetStream bindings
loader/                   flint.js, shell.css, shell.js (progress, menu, error, fullscreen, focus), waflash-import.js, build.mjs (esbuild)
crates/flint-web/src/     handle.rs (mute, quality, fullscreen hooks), events to the shell
census/COVERAGE.md        every census item → where it's implemented
```

---

### Task 1: Census coverage

**Files:** Create `census/COVERAGE.md` and a `coverage` subcommand in `tools/flint-census`

**Interfaces:**

- Produces: `flint-census coverage` reads `census.json` and the engine's registry of supported features. It writes `COVERAGE.md` with a ✓/✗ for every tag, AVM1 action, AVM2 op, AS2 built-in name, AS3 class/member, fill, filter, blend mode, bitmap kind, sound format, video codec and device font, and exits 1 if any is ✗.
  - The registry is `flint_core::features() -> Features`. It is a list built from the actual match arms and native tables, using const arrays that each crate exports next to its dispatchers, and is never typed out by hand.

- [ ] **Step 1:** Implement `features()` and the `coverage` subcommand.
- [ ] **Step 2:** Run `cargo run --release -p flint-census -- coverage`. The ✗ list is this plan's remaining work beyond Tasks 2–4. Add each ✗ as a step under the task it belongs to, or under Task 5 if none.
- [ ] **Step 3:** Commit: `feat(census): add coverage report against engine features`

### Task 2: Video (only if the census lists any)

**Files:** Create `crates/flint-video/` and `crates/flint-core/src/video.rs`

**Interfaces:**

- Produces:
  - `pub trait Decoder { fn decode(&mut self, frame: &[u8], keyframe: bool) -> Result<Rgba8Image, VideoError>; }`
  - `fn decoder_for(codec: u8) -> Option<Box<dyn Decoder>>`, with codecs 2 (Sorenson H.263), 3 (Screen video), 4 (VP6), 5 (VP6 with alpha) and 6 (Screen video v2)
  - The `Video` display object, drawn as a bitmap that updates each frame
  - `NetStream` for embedded `DefineVideoStream`/`VideoFrame` playback, and for progressive FLV over HTTP if the census shows `NetStream.play` with a URL

- [ ] **Step 1:** If `video_codecs` is empty in the census, write "No hosted game uses video" in `COVERAGE.md` and skip to Task 3.
- [ ] **Step 2:** Implement only the codecs listed, written from the published specs (H.263 Annex, the Sorenson Spark differences, On2 VP6). Ruffle's video crates and `nihav` are references; any adapted code keeps its licence notice in `NOTICE`.
- [ ] **Step 3:** In the dev viewer, play the games that use video. Each video must play, synced to its timeline.
- [ ] **Step 4:** Commit: `feat(video): add <codecs> decoding and the Video display object`

### Task 3: `flint.js` and the shell

**Files:** Create `loader/*` and `crates/flint-web/src/handle.rs`

**Interfaces:**

- Consumes: `FlintPlayer` (plan 2), with `stats()` and the `flint:*` events
- Produces:
  - `loader/dist/flint.js`, an ES module that exports `mount`, and also sets `window.Flint = { mount, version }`
  - `FlintHandle`, as in Global Constraints
  - DOM events bubbled from the container: `flint:firstframe`, `flint:loaded` and `flint:error` (`detail { kind, message }`)

- [ ] **Step 1:** Engine selection.
  - `mount` starts `fetch(swf)` and reads the stream. It inflates the first tag if needed (FWS/CWS through `DecompressionStream('deflate')`; ZWS defaults to `flint.wasm`) to read FileAttributes. It picks `flint-avm1.wasm` when the AS3 flag is clear, else `flint.wasm`, and starts `WebAssembly.compileStreaming` at once.
  - The SWF bytes already read are handed to the engine, so they are not fetched twice.
  - The WASM, JS glue and fonts resolve relative to `import.meta.url`.
- [ ] **Step 2:** Shell UI, in `shell.css` and `shell.js`, styled like the 55GMS site (dark background, accent colour from `static/assets/css/style.css`'s variables, rounded 8px):
  - **Progress:** a thin bar at the bottom of the stage, showing bytes received out of `Content-Length` (or of the SWF header's length). It hides at `flint:firstframe`. A failed fetch shows the error screen with "Try again", which retries from the last byte with `Range` where the server supports it, else from the start.
  - **Focus:**
    - Clicking the stage focuses the canvas.
    - While the canvas has focus, arrow, space, Tab and page keys are kept from the page.
    - A small "Click to play" overlay appears only when the AudioContext needs a gesture and the game has started sound.
  - **Menu:** right-click opens the menu when the game doesn't take the event (Review Focus 5). Items: Quality (Low, Medium, High), Mute, Fullscreen (only when `document.fullscreenEnabled`), About Flint. Shift+right-click always opens the browser's menu.
  - **Error screen:** the game id, a short message for each `kind` (`network`, `unsupported-swf`, `webgl2`, `script-timeout` → "This game's script stopped responding"), and a "Report" link to `/?report=flint&game=<id>`.
  - **Link replacements (owner, 2026-12-12):** `mount` also takes `links`, a map from a URL a game opens to the page to open instead. In Fancy Pants 2 the Play World 1 door opens `http://armorgames.com/play/301/fancy-pants-adventures`; its page must map that to 55GMS's own Fancy Pants 1 play page. URLs not in the map follow plan 3's rules. Plan 6's launch commit passes the map from the game's page.
- [ ] **Step 3:** Run `node loader/build.mjs`, which uses esbuild to minify and prints the sizes. `flint.js` plus `shell.css` must be under 15 KB brotli.
- [ ] **Step 4:** Update `tools/bench/harness/flint.html` to mount through `flint.js` with `?bench=1`, so the bench measures the real loading path. Rerun `play.mjs --game all --player flint` and `compare.mjs --checkpoints`. Every row must still pass.
- [ ] **Step 5:** Commit: `feat(loader): add flint.js loader and 55GMS shell`

### Task 4: WAFlash save import

**Files:** Create `loader/waflash-import.js`

**Interfaces:**

- Produces: `async function importWaflashSaves(gameId: string, movieUrl: string): Promise<{ imported: number, skipped: number }>`. `mount` calls it before starting the engine, and only when `flint:imported:<gameId>` is absent.

- [ ] **Step 1:** Work out the storage format by reading `waflash-player.min.js` (pinned at `55gms/assets@28f2cc395f1ef1e4b81711e0e99ceab58ce29bb1/misc/flash/waflash/`) and by playing two WAFlash games (`papas-papas-freezeria`, `pvz`) on a local 55GMS until each saves, then inspecting localStorage and IndexedDB in DevTools. Write the format into `loader/WAFLASH-SAVES.md`: where it is stored, the key scheme, the encoding (AMF0/AMF3/JSON/other) and how it maps to a Flint SharedObject (name, path, data).
- [ ] **Step 2:** Implement the importer to that format. It converts each WAFlash SharedObject into Flint's `shared_object_key` and `encode_sol` format, exposed to JS from the engine as `FlintPlayer.encode_shared_object(name, path, json)`. Existing Flint keys are handled by Review Focus 1: compare with the game's progress adapter from 55GMS `utils/saveProgress.js` logic, mirrored in a small table for the WAFlash games. If the adapter can't decide, the newer save wins.
- [ ] **Step 3:** Check it with real saves:
  1. Copy the WAFlash keys captured in Step 1 into the bench origin with the `?seed=` option.
  2. Load each game in Flint.
  3. The game must show the saved progress (the Papa's day number; PvZ's unlocked level).
  4. `flint:imported:<gameId>` must be set.
  5. A second load must not import again.
- [ ] **Step 4:** Commit: `feat(loader): import WAFlash saves on first run`

### Task 5: Census remainder

- [ ] **Step 1:** Implement every ✗ left in `COVERAGE.md` from Task 1 that Tasks 2–4 did not cover. Rerun `flint-census coverage` until it exits 0.
- [ ] **Step 2:** Rerun the full bench comparison (`play.mjs --game all` for both players, then `compare.mjs --checkpoints`). Every row must pass.
- [ ] **Step 3:** Commit: `feat: close remaining census items; coverage complete`
