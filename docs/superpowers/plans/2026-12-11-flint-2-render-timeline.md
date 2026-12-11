# Flint 2: Rendering and timeline playback — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Play the timelines of every hosted SWF (shapes, morphs, bitmaps, static text, masks, colour transforms, blend modes, filters) in a browser canvas through WebGL2, with no scripting yet, and build the capture tool that compares Flint's frames with Ruffle's.

**Architecture:** `flint-core` owns the character library, the display tree (an arena of nodes indexed by `NodeId`) and the frame loop. It never touches the browser: each frame it emits a `CommandList` that a `RenderBackend` executes. `flint-render` is that backend on WebGL2 through `glow`. It tessellates each shape once per scale bucket with `lyon` and keeps the result on the GPU. `flint-web` is the wasm-bindgen layer: canvas, `requestAnimationFrame`, fetch streaming into `StreamDecoder`, and image decoding by the browser. `tools/bench` is a Node + Playwright tool; this plan builds its capture and compare parts.

**Tech Stack:** Rust; `glow` (GL on WebGL2), `lyon_tessellation`, `wasm-bindgen`, `web-sys`, `js-sys`, `wasm-pack` (web target); `flate2` (from plan 1); Node 22 + `playwright` + `pixelmatch` + `pngjs` for `tools/bench`.

**Spec:** `docs/superpowers/specs/2026-12-10-flint-flash-player-design.md` (55GMS), build-order stage 2. Plan 1 (`2026-12-10-flint-1-swf-parser-census.md`) must be done: this plan consumes `flint-swf` and `census/CENSUS.md`.

## Global Constraints

- Everything in plan 1's Global Constraints still holds: AGPL-3.0-only, Ruffle as reference only, no unit tests, verification by running the tools on the corpus, semantic commits after each task, and no GitHub push without the owner.
- `flint-core` has no `web-sys`/`js-sys` dependency and builds for both the native target and `wasm32-unknown-unknown`.
- WebGL2 only. There is no wgpu and no canvas2D fallback. If WebGL2 is missing, the shell shows an error (plan 5).
- Size budget for the whole engine: under 1.5 MB brotli. Every release build prints its brotli size (Task 6), and growth past 1.2 MB at this stage is a stop-and-ask.
- Each shape is tessellated at most once per scale bucket (power-of-two of its on-screen scale). This must never happen per frame.
- The stage is scaled as Flash's default `showAll`: the movie fits the container, keeps its aspect ratio and centres, and the rest is filled with black.

## Review Focus

1. **Shapes with self-intersecting or open paths, and fills on both sides of an edge** (fill0/fill1) must fill the way Flash does. Each fill style's edges are gathered separately, turned into closed paths, and filled even-odd. Task 3's library contact sheets show this on every hosted shape.
2. **Very small and very large scales** (a zoomed-in preloader bar; a 1-twip hairline) must neither vanish nor tessellate every frame. Hairlines are at least 1 device pixel, and scale buckets bound re-tessellation. Task 3 renders each shape at ×0.25, ×1 and ×8 on the contact sheet.
3. **Masks nested in masks, and masks that are themselves animated sprites,** use the stencil, nesting up to 8 levels. The census lists games with `clip_depth`, and Task 4 compares their first frames with Ruffle's.
4. **A JPEG with the bogus `FF D9 FF D8` prefix,** and a DefineBits that uses JPEGTables, must decode. Task 2 strips or merges them before the browser sees the bytes.
5. **Window resize and device pixel ratio changes** keep the picture sharp and the aspect ratio right. The canvas backing store follows `devicePixelRatio`, and Task 5's viewer has a resize step.

---

## File Structure

```
crates/flint-core/src/
  lib.rs              Player, PlayerConfig
  library.rs          Library, Character, CharacterId, SpriteDef, FrameRange, Timeline
  timeline.rs         precomputed per-depth placement spans; goto
  display.rs          DisplayTree, NodeId, Node, NodeKind
  render.rs           CommandList, Command, RenderBackend trait, ShapeHandle, BitmapHandle
  bitmap.rs           BitmapSource, ImageDecoder trait, lossless decode, JPEG fixups, alpha merge
  morph.rs            morph interpolation and ratio cache
  bounds.rs           bounds of shapes and subtrees
crates/flint-render/src/
  lib.rs              GlBackend: RenderBackend
  tess.rs             lyon fill/stroke tessellation, scale buckets
  shaders/*.glsl      solid, gradient (linear/radial/focal), bitmap, filter passes
  mask.rs             stencil mask stack
  blend.rs            blend modes (GL blend equations + shader fallback)
  filters.rs          blur, drop shadow, glow, bevel, colour matrix, convolution (render-to-texture)
  cache.rs            GPU caches: shapes by (id, bucket), bitmaps, filter/cacheAsBitmap textures
crates/flint-web/src/
  lib.rs              #[wasm_bindgen] FlintPlayer
  fetch.rs            streaming fetch → StreamDecoder
  images.rs           ImageDecoder via createImageBitmap
web/
  dev.html  dev.js    dev viewer: pick a corpus game, play, step, show stats
tools/bench/
  package.json  serve.mjs  capture.mjs  compare.mjs  harness/{flint,ruffle,waflash}.html
```

---

### Task 1: Check against the census

- [ ] **Step 1:** Read `census/CENSUS.md`. If any of these appear, add each one to the matching task below as a named step:
  - a fill, filter, blend mode or bitmap kind that this plan doesn't name
  - a lossless format other than 3, 4 or 5 (this plan covers 3, 4 and 5)
  - `DefineShape4` edge bounds, or DefineMorphShape2 strokes

  Commit the plan change as `docs: fit plan 2 to the census`.

**Census check (Task 1, 2026-12-11).** Every fill (solid; linear, radial and focal gradients with pad, reflect and repeat; clipped and repeating bitmaps, smoothed or not), filter (all eight) and blend mode the census lists is named below, and the lossless formats are 3 and 5 only. Added as named steps: gradient-filled strokes and DefineShape4 stroke/winding flags (Task 3 Step 1), DefineMorphShape2 strokes and morph bitmap fills (Task 2 Step 3a), the undefined fill type in Stickmin: Stealing the Diamond (Task 2 Step 3b), and edge bounds (Task 2 Step 3c). Not in this plan's categories and left for plan 5: DefineScalingGrid (13 games), drawn unsliced until then.

### Task 2: Library, display tree and timeline

**Files:** Create `crates/flint-core/src/{lib,library,timeline,display,bitmap,morph,bounds}.rs`

**Interfaces:**

- Consumes: `flint_swf::{StreamDecoder, TagRecord, parse_tag, Tag, tag_records, Header}`
- Produces:
  - `pub type CharacterId = u16`
  - `pub enum Character { Shape(Rc<ShapeDef>), Morph(Rc<MorphDef>), Bitmap(Rc<BitmapSource>), Sprite(Rc<SpriteDef>), Text(Rc<TextDef>), Font(Rc<FontDef>), Button(Rc<ButtonDef>), EditText(Rc<EditTextDef>), Sound(Rc<SoundDef>), Video(Rc<VideoDef>), Binary(Rc<[u8]>) }`. The button, edit text, sound and video defs are parsed and stored here; they are first used in plans 3 and 5.
  - `pub struct Library { pub fn get(&self, id) -> Option<&Character>; pub fn exported(&self, name: &str) -> Option<CharacterId> }`
  - `pub struct SpriteDef { pub id, pub frame_count: u16, pub timeline: Timeline, pub labels: Vec<(u16, String)>, pub frame_actions: Vec<Vec<ActionRef>> }`. `ActionRef` is a byte range into the movie's data, for plan 3.
  - `pub struct Timeline` holds, for each depth, a sorted `Vec<Span>`, where `Span { start: u16, end: u16, character: CharacterId, place: PlaceState /* matrix, cxform, ratio, name, clip_depth, filters, blend, visible, cache_as_bitmap */, keyframes: Vec<(u16, PlaceDelta)> }`. It is built once from the frame tags.
    - `pub fn state_at(&self, frame: u16) -> impl Iterator<Item = (Depth, Placement)>` gives the display list that frame N should have, without replaying frames 1..N.
    - This is the speed call for `gotoAndStop` backwards.
  - `pub struct DisplayTree` is an arena. `NodeId` is `{ index: u32, generation: u32 }`. Methods: `pub fn root(&self) -> NodeId`, `children(id) -> impl Iterator<NodeId>` in depth order, `insert(parent, depth, Node)`, `remove(id)`, `get(id) -> Option<&Node>`, `get_mut`.
  - `pub struct Node { kind: NodeKind, depth: i32, matrix: Matrix, cxform: ColorTransform, ratio: u16, name: Option<String>, clip_depth: Option<i32>, filters: Vec<Filter>, blend: BlendMode, visible: bool, cache_as_bitmap: bool, placed_by_timeline: bool, parent: Option<NodeId>, children: BTreeMap<i32, NodeId> }`
  - `pub enum NodeKind { Shape(CharacterId), Morph(CharacterId), Bitmap(CharacterId), Text(CharacterId), Clip(ClipState { sprite: CharacterId, frame: u16, playing: bool }) }`
  - `pub struct Player`:
    - `new(config: PlayerConfig) -> Self`
    - `push_bytes(&mut self, chunk: &[u8]) -> Result<(), SwfError>`
    - `finish_bytes()`
    - `header() -> Option<&Header>`
    - `frames_loaded(&self) -> u16`
    - `tick(&mut self, dt_ms: f64)`, which advances whole frames at `header.frame_rate`, never more than 4 per call
    - `render(&mut self, viewport: Viewport) -> &CommandList`
    - `stats(&self) -> Stats { frame, nodes, draw_commands }`
  - `pub struct PlayerConfig { pub image_decoder: Box<dyn ImageDecoder>, pub quality: Quality /* Low|Medium|High */ }`
  - `pub trait ImageDecoder { fn decode_jpeg(&mut self, id: CharacterId, jpeg: Vec<u8>, alpha: Option<Vec<u8>>); fn poll(&mut self) -> Vec<(CharacterId, Rgba8Image)>; }`
  - `pub struct Rgba8Image { pub width: u32, pub height: u32, pub premultiplied: Vec<u8> }`

- [ ] **Step 1:** Implement the library and the timeline builder.
  - The root timeline is built while bytes stream in. A frame plays only once its tags have arrived (`frames_loaded`), as Flash's streaming did.
  - DefineSprite bodies are built eagerly from `tag_records`.
  - A RemoveObject or a Place of a new character at the same depth ends the current span.
  - A Modify (`PlaceAction::Modify`) adds a keyframe delta.
- [ ] **Step 2:** Implement `bitmap.rs`.
  - Lossless format 3 (8-bit palette, rows padded to 4 bytes), 4 (15-bit) and 5 (32-bit ARGB, already premultiplied in Lossless2) are decoded in Rust with `flate2`. Plain Lossless (v1) is opaque.
  - JPEG: strip a leading `FF D9 FF D8`. For DefineBits, splice JPEGTables in front of the image data, removing the tables' trailing EOI and the image's leading SOI. Hand the result to `ImageDecoder`.
  - JPEG3/4 alpha: inflate it, then multiply RGB by alpha after decoding (premultiplied storage).
- [ ] **Step 3:** Implement `morph.rs`. `morph_at(def, ratio: u16) -> Rc<ShapeDef>` linearly blends the start and end records, styles and gradients, and caches 64 ratios in an LRU per morph.
- [ ] **Step 3a (census):** DefineMorphShape2 strokes (24 games) blend LINESTYLE2 widths and their fills (solid, gradient or bitmap), keeping caps, joins, miter and flags from the pair. Morph bitmap fills (Learn to Fly 2) blend the bitmap matrix.
- [ ] **Step 3b (census):** A DefineShape that fails to parse is left undefined, as Ruffle does (its reader rejects an unknown fill style type, so the character never enters the library). Placing it draws nothing and the rest of the movie plays. This covers Stickmin: Stealing the Diamond, ids 616–620, fill type 0x08.
- [ ] **Step 3c (census):** `bounds.rs` keeps DefineShape4's and DefineMorphShape2's edge bounds (43 and 24 games) next to the stroked bounds. Rendering and layer sizes use the stroked bounds; the edge bounds are for hit tests in plan 3.
- [ ] **Step 4:** Run `cargo build -p flint-core` and `cargo build -p flint-core --target wasm32-unknown-unknown`. Both must succeed.
- [ ] **Step 5:** Commit: `feat(core): add library, display tree and precomputed timelines`

### Task 3: WebGL2 backend

**Files:** Create everything under `crates/flint-render/`, and `crates/flint-core/src/render.rs`

**Interfaces:**

- Produces, in `flint-core::render`:
  - `pub enum Command`:
    - `DrawShape { shape: ShapeHandle, bucket: u8, transform: Matrix, cxform: ColorTransform }`
    - `DrawBitmap { bitmap: BitmapHandle, transform, cxform, smoothed: bool }`
    - `PushMask`, `ActivateMask`, `DeactivateMask`, `PopMask`
    - `PushBlend(BlendMode)`, `PopBlend`
    - `PushLayer { filters: Vec<Filter>, bounds: Rect, cache_key: Option<NodeId> }`, `PopLayer`
  - `pub struct CommandList { pub background: Rgb, pub viewport: Viewport, pub commands: Vec<Command> }`
  - `pub trait RenderBackend { fn register_shape(&mut self, shape: &ShapeDef, library: &dyn BitmapLookup) -> ShapeHandle; fn register_bitmap(&mut self, image: &Rgba8Image) -> BitmapHandle; fn submit(&mut self, list: &CommandList); fn resize(&mut self, width_px: u32, height_px: u32); }`
  - `pub struct Viewport { pub width_px: u32, pub height_px: u32, pub dpr: f32 }`
- In `flint-render`: `pub struct GlBackend; impl GlBackend { pub fn new(gl: glow::Context) -> Self }`, which implements `RenderBackend`.

- [ ] **Step 1:** Implement `tess.rs`.
  - Per fill style, collect the edges where it is fill0 (reversed) or fill1, chain them into closed contours and fill even-odd with lyon. Curves are flattened at tolerance `0.25 / scale` px, where `scale = 2^bucket`.
  - Lines are stroked per line style with lyon's stroker, using the style's caps, joins and miter limit. A width under 1 device px becomes a 1 px hairline, matching Flash.
  - The output is a vertex buffer `(x, y)` in twips, an index buffer, and a draw range per style.
  - (census) A LINESTYLE2 with a fill (gradient strokes: linear in 4 games, radial in 3, reflect in 1) is stroked the same way and its range is drawn with that fill's shader, not a solid colour.
  - (census) DefineShape4 flags: a style with NoHScale/NoVScale keeps its width in device pixels whatever the scale (non-scaling strokes), and `SHAPE_FLAG_FILL_WINDING_RULE` fills non-zero instead of even-odd.
- [ ] **Step 2:** Implement the shaders.
  - Fill types: solid, gradient (linear, radial and focal, through a 256×1 ramp texture per gradient, with pad, reflect and repeat in the shader and linear-RGB interpolation when `interpolation == 1`), and bitmap (with repeat or clamp, and smoothed or nearest).
  - Every fill shader applies the colour transform. Draw in premultiplied alpha.
- [ ] **Step 3:** Implement `mask.rs`: a stencil-buffer mask stack, increment-on-push. `blend.rs`:
  - Normal, Layer, Multiply, Screen, Add, Subtract, Lighten and Darken use GL blend equations.
  - Difference, Invert, Alpha, Erase, Overlay and HardLight render to a texture and composite in a shader.
- [ ] **Step 4:** Implement `filters.rs`, done in passes on render targets at device resolution:
  - Blur is a separable box blur repeated `quality` times, like Flash's.
  - DropShadow, Glow and Bevel are built from the blurred alpha plus a colour and knockout/inner flags.
  - ColorMatrix is a 4×5 matrix. Convolution follows its matrix, divisor, bias, clamp and preserve-alpha settings.
  - GradientGlow and GradientBevel use the gradient ramp.
  - `cacheAsBitmap` and filter layers stay cached by `cache_key` until the subtree changes (Task 4 marks it dirty).
- [ ] **Step 5:** Draws are batched by (shader, texture, blend, mask level). Anti-aliasing is 4× MSAA on a multisample renderbuffer for Quality High and Medium, and none for Low.
- [ ] **Step 6:** Run `cargo build -p flint-render --target wasm32-unknown-unknown --release`. It must succeed.
- [ ] **Step 7:** Commit: `feat(render): add WebGL2 backend with tessellation cache, masks, blends and filters`

### Task 4: Frame loop, render traversal and the browser player

**Files:** Modify `crates/flint-core/src/lib.rs`; create `crates/flint-web/src/{lib,fetch,images}.rs`, `web/dev.html` and `web/dev.js`

**Interfaces:**

- Produces:
  - `#[wasm_bindgen] pub struct FlintPlayer` (JS name `FlintPlayer`), with:
    - `new(canvas: HtmlCanvasElement) -> FlintPlayer`
    - `load(url: String)`, which streams with fetch and `ReadableStream`, pushing chunks as they arrive
    - `play()`, `pause()`, `step()`, which advances one frame
    - `set_quality(q: u8)`
    - `stats() -> JsValue` (`{ frame, framesLoaded, nodes, draws, bytesIn, firstFrameMs }`)
    - `destroy()`
  - It dispatches DOM events on the canvas: `flint:firstframe` (`detail { ms }`), `flint:loaded` and `flint:error` (`detail { message }`).

- [ ] **Step 1:** In `Player::tick`, each frame:
  1. For each playing clip, depth-first, advance the frame. A playing clip loops at its end. The root stops only at an End tag or a `stop()` in a later plan.
  2. Apply the timeline: the root's frame comes from `state_at`. Nodes whose span ended are removed, new spans are inserted, and modified spans are updated. Nodes with `placed_by_timeline == false` (from scripts later) are never removed by the timeline.
  3. Mark any `cacheAsBitmap` or filtered subtree that changed as dirty.
- [ ] **Step 2:** Rendering is a depth-ordered traversal that multiplies matrices and colour transforms down the tree.
  - A node with `clip_depth` emits `PushMask` (drawing the node), then `ActivateMask`. Siblings up to `clip_depth` draw under it, then `DeactivateMask` (redrawing the mask) and `PopMask`.
  - Filters and non-Normal blends emit layers.
  - Shapes register lazily with the backend the first time they are drawn, at bucket `clamp(round(log2(scale)), -4, 6)`.
  - Static text (`DefineText`) draws its glyphs as shapes through the font's glyph `ShapeDef`s, transformed by the text matrix and the record offsets.
- [ ] **Step 3:** In `flint-web`, `ImageDecoder` uses `createImageBitmap(new Blob([jpeg]))`. Results are drawn to an `OffscreenCanvas`, read back as RGBA and premultiplied. A frame that needs an image still being decoded waits for it, and `tick` does not advance until it arrives (at most 500 ms, then it draws without the image).
- [ ] **Step 4:** In `web/dev.html` and `dev.js`, add a game picker filled from `corpus/manifest.json`, plus play/pause/step, a quality select, a stats panel and a resize-to-container behaviour. Serve the repo root with `node tools/bench/serve.mjs` (Task 5).
- [ ] **Step 5:** Run `wasm-pack build crates/flint-web --target web --release`, then open `http://localhost:8787/web/dev.html`. Load `flash-cubefield`, `riddleschool` and `papas-papas-scooperia`. Each must show its first frame, and `stats().firstFrameMs` must come back.
- [ ] **Step 6:** Commit: `feat(web): add browser player, streaming load and dev viewer`

### Task 5: Capture and compare (bench, part 1)

**Files:** Create `tools/bench/{package.json,serve.mjs,capture.mjs,compare.mjs}` and `tools/bench/harness/{flint,ruffle,waflash}.html`

**Interfaces:**

- Produces:
  - `node tools/bench/serve.mjs [--port 8787]` is a static server over the repo root. It also serves `/corpus/<id>.swf`, with correct MIME types and `Cross-Origin-*` headers off.
  - Harness pages take `?swf=<url>&w=<w>&h=<h>`. Each mounts one player at a fixed size (default 800×600, DPR 1) and exposes `window.__bench = { ready: Promise, frame(): number }`.
    - `flint.html` uses `web/pkg`.
    - `ruffle.html` uses the same Ruffle build 55GMS pins: `https://cdn.jsdelivr.net/gh/55gms/assets@28f2cc395f1ef1e4b81711e0e99ceab58ce29bb1/misc/flash/ruffle.js`.
    - `waflash.html` uses the pinned `waflash-player.min.js` and `waflash-style.css` from the same commit.
  - `node tools/bench/capture.mjs --game <id|all> --player flint|ref --at <ms,...> [--out bench/out]` writes `bench/out/<player>/<id>/<ms>.png`. `ref` means the player the manifest's `player` field names (`flash-page` → ruffle).
  - `node tools/bench/compare.mjs --at <ms> [--game …]` runs pixelmatch (threshold 0.1) between the Flint and reference PNGs. It writes `bench/out/compare.md`, a table of game, mismatched-pixel percentage and pass/fail at a tolerance (default 2%). It also writes diff PNGs.

- [ ] **Step 1:** Implement the five files and three harnesses.
  - Capture waits for `__bench.ready`, then screenshots the canvas element at each `--at` time from ready.
  - The Flint harness passes `?bench=1`. That makes `Math.random` seeded in later plans and turns off the shell UI.
- [ ] **Step 2:** Run `node tools/bench/capture.mjs --game all --player ref --at 1500` and the same with `--player flint`, then `compare.mjs --at 1500`. Expected: `bench/out/compare.md` exists, with a row for every corpus game.
- [ ] **Step 3:** Commit: `feat(bench): add capture and compare against Ruffle and WAFlash`

### Task 6: Contact sheets, fixes and size check

**Files:** Create `tools/flint-census/src/sheet.rs` (a `sheet` subcommand) and `tools/size.mjs`

**Interfaces:**

- Produces:
  - `web/sheet.html?game=<id>` renders every shape, morph (at ratios 0, 32768 and 65535), bitmap and static text in the game's library on a grid, each at ×0.25, ×1 and ×8 with its character id. This is a script-free check of rendering alone.
  - `node tools/size.mjs` prints the raw, gzip and brotli size of `web/pkg/*.wasm` and the JS glue, and exits 1 above 1.5 MB brotli.

- [ ] **Step 1:** Implement `sheet.html`, using a `FlintPlayer.render_library(id)` export added to `flint-web`, and `tools/size.mjs`.
- [ ] **Step 2:** Run `capture.mjs` against `sheet.html` for every corpus game, at one shot per page. View each sheet and list each wrongly drawn character in `bench/RENDER-ISSUES.md` as game, character id and what's wrong, comparing with Ruffle where in doubt. Fix every issue in `flint-render` or `flint-core`, then re-capture until the list is empty.
- [ ] **Step 3:** Rerun Task 5 Step 2. Games whose frame at 1500 ms depends on scripts will still differ, which is expected until plan 3. Record in `compare.md` which ones those are (any game whose `avm1_actions` or `avm2_ops` run on frame 1). Every other game must pass.
- [ ] **Step 4:** Run `node tools/size.mjs`. It must print under 1.5 MB brotli; above 1.2 MB, stop and ask.
- [ ] **Step 5:** Commit: `feat: add library contact sheets and size check; fix rendering issues`
