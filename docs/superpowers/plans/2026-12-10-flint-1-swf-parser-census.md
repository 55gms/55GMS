# Flint 1: SWF parser and feature census — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Create the `flint` repo with `flint-swf`, a streaming parser for every SWF tag, AVM1 action and ABC file our games use, and `flint-census`, which runs it over all ~66 hosted SWFs and writes the feature checklist that later Flint plans build against.

**Architecture:** A Cargo workspace at `~/code/flint`. `flint-swf` is a `no-std-io` library (no files, no network, builds for `wasm32-unknown-unknown`): bytes are pushed in chunks, and it yields the header and then raw tag records as they complete; separate functions parse a record into a typed `Tag`, an action buffer into `Action`s, and a DoABC body into an `AbcFile`. `flint-census` is a native CLI that reads the corpus fetched by a Node script and writes `census/census.json` and `census/CENSUS.md`.

**Tech Stack:** Rust (stable, edition 2024), `flate2` (zlib, rust backend), `lzma-rs` (ZWS), `encoding_rs` (pre-SWF6 strings), `serde`/`serde_json` (census only), Node 22 for the corpus fetcher.

**Spec:** `docs/superpowers/specs/2026-12-10-flint-flash-player-design.md` (55GMS repo). This is stage 1 of its build order; stages 2–6 get their own plans, written after this census exists.

This is plan 1 of 6. Later plans: 2 render + timeline, 3 AVM1/audio/input/text/saves, 4 AVM2, 5 video/census remainder/shell/WAFlash import, 6 bench + launch.

## Global Constraints

- Repo `55gms/flint`, local path `~/code/flint`; license AGPL-3.0-only (as 55GMS). Any code adapted from Ruffle keeps its MIT/Apache-2.0 notice in a `NOTICE` file and a comment at the top of the file.
- Ruffle is a reference only; no Ruffle crate is a dependency.
- `flint-swf` has no `std::fs`, `std::net`, threads or panics on bad input: every malformed input is an `Err(SwfError)`. It must build with `cargo build -p flint-swf --target wasm32-unknown-unknown --release`.
- Owner's standing rule: no unit/integration tests are written or run unless asked. Verification in this plan is running the tools on the real corpus (`flint-census run` and `flint-census check`), which are product features.
- Commit after each task, semantic messages (`feat:`, `chore:`, `docs:`, `fix:`).
- The corpus (SWF files) is git-ignored; `corpus/manifest.json` (ids, URLs, sha256) is committed.
- Creating the GitHub repo and pushing are done only after the owner says so.

## Review Focus

1. **A chunk boundary anywhere** (inside the 8-byte header, inside a long tag header, inside zlib/LZMA blocks) must give the same header and tag records as pushing the whole file. → `flint-census check` chunk-equality pass (Task 9).
2. **Truncated or corrupt files** (a download cut off, a tag length past the end) must return errors, never panic or loop. → `check` truncation and byte-flip pass (Task 9); `StreamDecoder::finish` clamps and marks `truncated` (Task 3).
3. **Tags whose declared length is wrong** (real SWFs ship them) are recorded, not fatal: the census lists every tag whose parser left bytes unread or ran past its end. → `unconsumed` in census (Task 9).
4. **Pre-SWF6 strings** (Hobo, Impossible Quiz, Whack Your… are SWF v6/v7; older embedded clips may be v4/v5) decode as Windows-1252, never fail on invalid UTF-8. → `SwfStr::decode` (Task 2), exercised by every v6- file in `run`.
5. **SWFs inside SWFs** (DefineBinaryData holding a SWF, common in AS3 packers and Papa's preloaders) must be found and censused too, or the checklist misses features. → recursion in Task 9.

---

## File Structure

```
~/code/flint/
  Cargo.toml                    workspace: crates/flint-swf, tools/flint-census
  LICENSE  NOTICE  README.md  .gitignore (target/, corpus/*.swf)
  rust-toolchain.toml           stable + wasm32-unknown-unknown target
  crates/flint-swf/src/
    lib.rs                      re-exports; pub mod list
    error.rs                    SwfError
    read.rs                     Reader, BitReader, SwfStr
    types.rs                    Twips, Rect, Matrix, ColorTransform, Rgb, Rgba, Gradient, Filter, BlendMode
    stream.rs                   StreamDecoder, Header, Compression, TagRecord, tag_records()
    tag.rs                      Tag enum, TagCode, parse_tag()
    tags/control.rs             metadata/control tags
    tags/display.rs             PlaceObject*, RemoveObject*, ClipActions
    tags/shape.rs               DefineShape1-4, DefineMorphShape1-2, styles, shape records
    tags/bitmap.rs              DefineBits*, JPEGTables, DefineBitsLossless*
    tags/text.rs                DefineFont*, DefineText*, DefineEditText, CSMTextSettings, font info/zones/name
    tags/media.rs               DefineSound, StartSound*, SoundStream*, DefineVideoStream, VideoFrame
    tags/button.rs              DefineButton*, DefineButtonCxform, DefineButtonSound
    avm1.rs                     Action enum, decode_actions()
    abc/mod.rs                  AbcFile + parse_abc()
    abc/ops.rs                  Op enum, decode_ops()
  tools/fetch-corpus.mjs        builds corpus/ from a 55GMS checkout
  tools/flint-census/src/
    main.rs                     CLI: run | check
    collect.rs                  walks one SWF (and nested SWFs) into GameCensus
    report.rs                   census.json + CENSUS.md
    check.rs                    chunk-equality, truncation, byte-flip passes
  corpus/manifest.json
  census/census.json  census/CENSUS.md
```

---

### Task 1: Repo, workspace and corpus

**Files:**

- Create: everything at the top level of the tree above, `crates/flint-swf/Cargo.toml`, `crates/flint-swf/src/lib.rs` (empty modules), `tools/flint-census/Cargo.toml`, `tools/flint-census/src/main.rs` (prints usage), `tools/fetch-corpus.mjs`

**Interfaces:**

- Produces: `corpus/manifest.json`: `[{ "id": string, "player": "ruffle"|"waflash"|"flash-page", "page": string|null, "url": string, "file": "corpus/<id>.swf", "sha256": string, "bytes": number, "status": "ok"|"http-<code>"|"no-url" }]`. Ids: the 55GMS game id (`papas-papas-pizzaria`, `riddleschool`, `flash-duck-life`).

- [ ] **Step 1:** `mkdir ~/code/flint && git init`; write the workspace `Cargo.toml` (`members = ["crates/flint-swf", "tools/flint-census"]`, `[profile.release] opt-level = "z", lto = true, codegen-units = 1`), `rust-toolchain.toml` (`channel = "stable"`, `targets = ["wasm32-unknown-unknown"]`), AGPL `LICENSE`, `NOTICE` (Ruffle attribution header, empty list), `README.md` (one paragraph: what Flint is, link to the spec), `.gitignore`.
- [ ] **Step 2:** `flint-swf` deps: `flate2 = { version = "1", default-features = false, features = ["rust_backend"] }`, `lzma-rs = "0.3"`, `encoding_rs = "0.8"`. `flint-census` deps: `flint-swf = { path = … }`, `serde = { features = ["derive"] }`, `serde_json`, `sha2`.
- [ ] **Step 3:** Write `tools/fetch-corpus.mjs <path-to-55GMS>`. It finds every `static/misc/**/index.html` matching `/ruffle|waflash/i` and skips pages with no `.swf` reference (the Hollow Knight pages). It resolves the SWF URL in this order: `gameConfig.swfUrl` (WAFlash); then `new URL("x.swf", document.baseURI)` against the page's `<base href>` (Ruffle); then any quoted `*.swf`. It adds every `swf=` value under `static/assets/json/load/*.json`, resolved against `https://cdn.jsdelivr.net/gh/55gms/assets@28f2cc395f1ef1e4b81711e0e99ceab58ce29bb1/misc/flash/swf/` as `flash-<name without .swf>`. It downloads with 8 in flight, writes the files and `manifest.json`, and records failures in `status` instead of aborting.
- [ ] **Step 4:** Run `node tools/fetch-corpus.mjs ~/code/55GMS`. Expected: about 66 entries with `status: "ok"`. Two Stickmin entries will be `http-403` or `http-404`, which the spec lists as separate work.
- [ ] **Step 5:** Run `cargo build --workspace` and `cargo build -p flint-swf --target wasm32-unknown-unknown --release`. Both must succeed.
- [ ] **Step 6:** Commit: `chore: scaffold flint workspace and corpus fetcher`

### Task 2: Readers, strings and shared types

**Files:** Create `error.rs`, `read.rs`, `types.rs`

**Interfaces:**

- Produces:
  - `pub enum SwfError { Eof, BadSignature([u8;3]), Zlib(String), Lzma(String), Invalid(&'static str), Unknown { what: &'static str, value: u32 } }` (impl `Display`, `std::error::Error`)
  - `pub struct Reader<'a> { data: &'a [u8], pos: usize, pub version: u8 }`, with:
    - `new(data, version)`
    - `u8`/`u16`/`u32`/`i8`/`i16`/`i32`/`f32`/`f64` (little-endian)
    - `fixed8() -> f32` (8.8) and `fixed16() -> f32` (16.16)
    - `encoded_u32()` (ABC-style varint, at most 5 bytes)
    - `str() -> SwfStr<'a>` (NUL-terminated)
    - `bytes(n) -> &'a [u8]`, `rest() -> &'a [u8]`, `remaining() -> usize`, `pos() -> usize`
    - `bits() -> BitReader<'_, 'a>`

    Every read returns `Result<_, SwfError>`.

  - `pub struct BitReader` with `ubits(n: u32) -> Result<u32>`, `sbits(n)` (sign-extended), `fbits(n) -> f32` (16.16), `flag() -> bool`. Dropping it byte-aligns the parent `Reader`.
  - `pub struct SwfStr<'a>(pub &'a [u8])` with `decode(&self, version: u8) -> Cow<'a, str>`: version ≥ 6 is lossy UTF-8, otherwise Windows-1252 via `encoding_rs`.
  - `types.rs`:
    - `pub type Twips = i32`, `pub struct Rect { x_min, x_max, y_min, y_max: Twips }`, `Rgb`, `Rgba`
    - `Matrix { a, b, c, d: f32, tx, ty: Twips }` (identity when its flags are absent)
    - `ColorTransform { mult: [i16; 4], add: [i16; 4] }` (8.8 raw, RGBA order, defaults 256/0)
    - `Gradient { spread: u8, interpolation: u8, records: Vec<(u8, Rgba)>, focal: Option<f32> }`
    - `BlendMode` (Normal…HardLight, 0–14)
    - `Filter` enum (DropShadow, Blur, Glow, Bevel, GradientGlow, Convolution, ColorMatrix, GradientBevel, every field per the SWF 19 spec)
    - readers `Rect::read`, `Matrix::read`, `ColorTransform::read(r, with_alpha: bool)`, `Filter::read_list`

- [ ] **Step 1:** Implement the three files. `Matrix::read` follows the SWF MATRIX record: a HasScale bit with nbits and two FB values, a HasRotate bit the same, then translate nbits and SB tx/ty. A reader never reads past `data.len()`; that is `Err(Eof)`.
- [ ] **Step 2:** Run `cargo build -p flint-swf --target wasm32-unknown-unknown --release`. It must succeed.
- [ ] **Step 3:** Commit: `feat(swf): add byte and bit readers and shared SWF types`

### Task 3: Streaming decoder

**Files:** Create `stream.rs`

**Interfaces:**

- Consumes: `Reader`, `Rect`, `SwfError`
- Produces:
  - `pub enum Compression { None, Zlib, Lzma }`
  - `pub struct Header { compression, version: u8, uncompressed_len: u32, stage: Rect, frame_rate: f32, frame_count: u16 }`
  - `pub struct TagRecord { pub code: u16, pub offset: usize, pub data: Vec<u8>, pub truncated: bool }`. `offset` is where the tag header starts in the uncompressed stream, counted from the start of the file.
  - `pub struct StreamDecoder` with:
    - `new() -> Self`
    - `push(&mut self, chunk: &[u8]) -> Result<(), SwfError>`
    - `header(&self) -> Option<&Header>`
    - `next_tag(&mut self) -> Option<TagRecord>`: a complete record, or `None` until more bytes come
    - `finish(&mut self) -> Result<(), SwfError>`
    - `bytes_in(&self) -> usize`
  - `pub fn tag_records(data: &[u8], base_offset: usize) -> impl Iterator<Item = Result<TagRecord, SwfError>> + '_`: tags from a complete buffer, used for DefineSprite bodies.
  - The decoder stops yielding at the End tag (code 0) at depth 0.

- [ ] **Step 1:** Implement it.
  - The 8-byte prefix is `FWS|CWS|ZWS`, version, then a u32 length.
  - CWS feeds the rest to `flate2::Decompress` one chunk at a time.
  - ZWS: after the 8 bytes come a u32 compressed length and 5 LZMA property bytes. Build the 13-byte standard LZMA header (props plus `uncompressed_len - 8` as u64 LE) and feed `lzma_rs::decompress::Stream`.
  - The uncompressed body goes into an internal `Vec<u8>` with a read cursor, and consumed bytes are drained once past 64 KiB.
  - The stage rect, frame rate (`fixed8`) and frame count parse as soon as they're buffered.
  - A tag header is a u16 `code << 6 | len`. `len == 0x3f` means a u32 follows.
  - `finish`: a pending tag whose length runs past the end is emitted with the bytes that exist and `truncated = true`. A broken compressed stream is `Err`.
- [ ] **Step 2:** Run `cargo build --workspace`. It must succeed.
- [ ] **Step 3:** Commit: `feat(swf): add streaming SWF decoder for FWS, CWS and ZWS`

### Task 4: Tag catalogue and control tags

**Files:** Create `tag.rs` and `tags/control.rs`

**Interfaces:**

- Produces:
  - `pub fn parse_tag<'a>(rec: &'a TagRecord, version: u8) -> Result<(Tag<'a>, usize /*bytes left unread*/), SwfError>`
  - `pub fn tag_name(code: u16) -> &'static str`, using the SWF 19 names (`"DefineShape4"`, `"DoABC2"`, …). An unknown code gives `"Unknown"`.
  - `pub enum Tag<'a>`, with one variant per tag in Tasks 4–7, plus `Unknown { code: u16, data: &'a [u8] }`.
  - Control variants added in this task:
    - `End`, `ShowFrame`
    - `SetBackgroundColor(Rgb)`
    - `FrameLabel { name: SwfStr, anchor: bool }`
    - `Protect`, `EnableDebugger`, `EnableDebugger2`
    - `ScriptLimits { max_recursion: u16, timeout_secs: u16 }`
    - `SetTabIndex { depth: u16, index: u16 }`
    - `FileAttributes { use_direct_blit, use_gpu, has_metadata, is_as3, use_network: bool }`
    - `ExportAssets(Vec<(u16, SwfStr)>)`
    - `ImportAssets { url: SwfStr, assets: Vec<(u16, SwfStr)> }` (covers ImportAssets and ImportAssets2)
    - `SymbolClass(Vec<(u16, SwfStr)>)`, `Metadata(SwfStr)`
    - `DefineScalingGrid { id: u16, rect: Rect }`
    - `DefineSceneAndFrameLabelData { scenes: Vec<(u32, SwfStr)>, labels: Vec<(u32, SwfStr)> }`
    - `DefineBinaryData { id: u16, data: &[u8] }`
    - `ProductInfo`, `DebugId(&[u8])`, `EnableTelemetry`
    - `DoAction(&[u8])`
    - `DoInitAction { sprite_id: u16, actions: &[u8] }`
    - `DoAbc { lazy: bool, name: SwfStr, data: &[u8] }` (covers DoABC 72 and DoABC2 82)
    - `DefineSprite { id: u16, frame_count: u16, tags: &[u8] }` (its body goes to `tag_records`)

- [ ] **Step 1:** Implement the dispatcher. Codes not yet handled return `Tag::Unknown`, so later tasks only add match arms.
- [ ] **Step 2:** Run `cargo build --workspace`. It must succeed.
- [ ] **Step 3:** Commit: `feat(swf): add tag dispatcher and control tags`

### Task 5: Display list and button tags

**Files:** Create `tags/display.rs` and `tags/button.rs`

**Interfaces:**

- Produces these `Tag` variants:
  - `PlaceObject(PlaceObject)`, for v1, v2, v3 and v4. `pub struct PlaceObject { version: u8, depth: u16, action: PlaceAction /* Place(id) | Modify | Replace(id) */, matrix: Option<Matrix>, color_transform: Option<ColorTransform>, ratio: Option<u16>, name: Option<SwfStr>, clip_depth: Option<u16>, class_name: Option<SwfStr>, filters: Option<Vec<Filter>>, blend_mode: Option<BlendMode>, cache_as_bitmap: Option<bool>, visible: Option<bool>, background: Option<Rgba>, clip_actions: Option<Vec<ClipAction>>, amf_data: Option<&[u8]> }`
  - `pub struct ClipAction { events: u32, key_code: Option<u8>, actions: &[u8] }`. Its event flags are 16 bits for SWF ≤ 5 and 32 bits otherwise.
  - `RemoveObject { depth: u16, id: Option<u16> }`
  - `DefineButton(Button)` for v1 and v2: `pub struct Button { id: u16, track_as_menu: bool, records: Vec<ButtonRecord>, actions: Vec<ButtonAction> }`. `ButtonRecord` holds the state flags, id, depth, matrix, an optional color transform, an optional filter list and an optional blend mode. `ButtonAction { conditions: u16, actions: &[u8] }` comes from v2 action records; a v1 button's single action block has `conditions = 0x08` (OverDownToOverUp).
  - `DefineButtonCxform { id, transform }`
  - `DefineButtonSound { id, sounds: [Option<(u16, SoundInfo)>; 4] }`. `SoundInfo` is defined in Task 7; until then a stub type sits in `types.rs`.

- [ ] **Step 1:** Implement both files. The fields follow the SWF 19 spec for PlaceObject3; v4 adds `amf_data`. The flags gate which fields are present.
- [ ] **Step 2:** Run `cargo build --workspace`. It must succeed.
- [ ] **Step 3:** Commit: `feat(swf): parse display list and button tags`

### Task 6: Shapes, morph shapes and bitmaps

**Files:** Create `tags/shape.rs` and `tags/bitmap.rs`

**Interfaces:**

- Produces these `Tag` variants:
  - `DefineShape(Shape)`: `pub struct Shape { version: u8 /*1-4*/, id: u16, bounds: Rect, edge_bounds: Option<Rect>, flags: u8, styles: ShapeStyles, records: Vec<ShapeRecord> }`
  - `ShapeStyles { fills: Vec<FillStyle>, lines: Vec<LineStyle> }`
  - `FillStyle`: `Solid(Rgba)`, `Linear(Matrix, Gradient)`, `Radial(Matrix, Gradient)`, `Focal(Matrix, Gradient)` or `Bitmap { id, matrix, smoothed, repeating }`
  - `LineStyle { width: u16, color: Rgba, start_cap, end_cap, join: u8, miter: Option<f32>, fill: Option<FillStyle>, flags: u16 }`
  - `ShapeRecord`: `StyleChange { move_to: Option<(Twips, Twips)>, fill0, fill1, line: Option<u32>, new_styles: Option<ShapeStyles> }`, `StraightEdge { dx, dy }` or `CurvedEdge { cx, cy, ax, ay }`
  - `DefineMorphShape(MorphShape)` (v1, v2): start and end bounds, morph fill and line styles as start/end pairs, `start: Vec<ShapeRecord>`, `end: Vec<ShapeRecord>`
  - `DefineBits { id, jpeg: &[u8] }`, `JpegTables(&[u8])`
  - `DefineBitsJpeg2 { id, data: &[u8] }`
  - `DefineBitsJpeg3 { id, data: &[u8], alpha_zlib: &[u8], deblock: Option<f32> }` (3 and 4)
  - `DefineBitsLossless { version: u8, id, format: u8, width: u16, height: u16, palette_size: Option<u16>, zlib_data: &[u8] }`
  - Bitmap bytes are not decoded here; that is stage 2.

- [ ] **Step 1:** Implement both files.
  - `FillStyleCount` and `LineStyleCount` read `0xFF` as an extended u16 for v2 and up.
  - Shape style indices are relative to the current style list, and `new_styles` resets them. Record that raw; don't resolve it.
  - DefineShape3 and up read RGBA colours; v1 and v2 read RGB. DefineShape4 reads LINESTYLE2.
  - In StyleChange, the `new_styles` flag is only honoured for v2 and up.
- [ ] **Step 2:** Run `cargo build --workspace`. It must succeed.
- [ ] **Step 3:** Commit: `feat(swf): parse shapes, morph shapes and bitmap tags`

### Task 7: Text, fonts, sound and video tags

**Files:** Create `tags/text.rs` and `tags/media.rs`

**Interfaces:**

- Produces these `Tag` variants:
  - `DefineFont(Font)` for v1, v2, v3 and v4. `pub struct Font { version, id, name: Option<SwfStr>, flags: u8, language: u8, glyphs: Vec<Glyph /* shape records, code: u16, advance: Option<i16>, bounds: Option<Rect> */>, ascent/descent/leading: Option<i16>, kerning: Vec<(u16, u16, i16)>, cff: Option<&[u8]> /* v4 */ }`
  - `DefineFontInfo { version, id, name, flags, language: Option<u8>, codes: Vec<u16> }`
  - `DefineFontAlignZones { id, thickness: u8, zones: Vec<[(f32, f32); 2]> }`
  - `DefineFontName { id, name, copyright }`
  - `DefineText(Text)` for v1 and v2: id, bounds, matrix, and records with font, colour, x/y offset, height and glyph (index, advance) entries
  - `DefineEditText(EditText)`: every field in DefineEditText, with `font_class: Option<SwfStr>`, `variable_name: SwfStr` and `initial_text: Option<SwfStr>`
  - `CsmTextSettings { id, use_flash_type: u8, grid_fit: u8, thickness: f32, sharpness: f32 }`
  - `DefineSound { id, format: u8, rate: u8, is_16bit: bool, stereo: bool, sample_count: u32, data: &[u8] }`
  - `StartSound { id, info: SoundInfo }`, `StartSound2 { class_name, info }`
  - `SoundInfo { stop, no_multiple: bool, in_point, out_point: Option<u32>, loops: Option<u16>, envelope: Vec<(u32, u16, u16)> }`, which replaces the Task 5 stub
  - `SoundStreamHead { version, playback_rate, playback_16bit, playback_stereo, format: u8, rate: u8, is_16bit, stereo: bool, samples_per_block: u16, latency_seek: Option<i16> }`
  - `SoundStreamBlock(&[u8])`
  - `DefineVideoStream { id, frames: u16, width: u16, height: u16, deblocking: u8, smoothing: bool, codec: u8 }`
  - `VideoFrame { stream_id: u16, frame: u16, data: &[u8] }`

- [ ] **Step 1:** Implement both files.
  - Fonts: the offset table is u16 unless the WideOffsets flag (v2/v3) is set. Glyph shapes reuse `ShapeRecord` parsing with 1 fill bit and 0 line bits.
  - Font code tables use u16 when the WideCodes flag is set, else u8 (v1 info).
  - DefineFont3 glyph coordinates are in 1/20 units. Store them raw and note that in a doc comment.
  - DefineText records use the GlyphBits and AdvanceBits from the tag header.
  - MP3 `DefineSound` data keeps its 2-byte seek prefix in `data`. Strip nothing.
- [ ] **Step 2:** Run `cargo build --workspace`. It must succeed.
- [ ] **Step 3:** Commit: `feat(swf): parse text, font, sound and video tags`

### Task 8: AVM1 actions and ABC

**Files:** Create `avm1.rs`, `abc/mod.rs` and `abc/ops.rs`

**Interfaces:**

- Produces:
  - `pub fn decode_actions<'a>(data: &'a [u8], version: u8) -> impl Iterator<Item = Result<(usize, Action<'a>), SwfError>>`, which stops at `End` (0x00) or the end of the data.
  - `pub enum Action<'a>`: one variant for every action code in SWF 19, from SWF 3 to 10. That covers:
    - `0x04`–`0x0B`: NextFrame…StopSounds
    - `0x0A`–`0x37`: arithmetic, string, property and conversion ops
    - `0x3A`–`0x55`: Delete…Enumerate2
    - `0x60`–`0x69`
    - `0x81` GotoFrame, `0x83` GetUrl, `0x87` StoreRegister, `0x88` ConstantPool, `0x8A` WaitForFrame, `0x8B` SetTarget, `0x8C` GotoLabel, `0x8D` WaitForFrame2, `0x8E` DefineFunction2, `0x8F` Try, `0x94` With, `0x96` Push, `0x99` Jump, `0x9A` GetUrl2, `0x9B` DefineFunction, `0x9D` If, `0x9E` Call, `0x9F` GotoFrame2

    Data-carrying ops hold their decoded fields:
    - `Push(Vec<PushValue>)`, where `PushValue` is `Str(SwfStr)`, `F32`, `Null`, `Undefined`, `Register(u8)`, `Bool`, `F64`, `I32` or `Constant(u16)`
    - `ConstantPool(Vec<SwfStr>)`
    - `DefineFunction { name, params, body: &[u8] }`
    - `DefineFunction2 { name, register_count, flags: u16, params: Vec<(u8, SwfStr)>, body: &[u8] }`
    - `Try { catch_var: CatchVar, try_body, catch_body, finally_body: Option<&[u8]> }`
    - `With { body: &[u8] }`
    - `Unknown { code: u8, data: &[u8] }`

    F64 in Push is stored as two swapped u32 halves, high word first; decode it that way. A function body's length comes from its code size, and the iterator skips over the body. Callers recurse into `body` themselves.

  - `pub fn action_name(&Action) -> &'static str`
  - `pub fn parse_abc(data: &[u8]) -> Result<AbcFile, SwfError>`. `AbcFile` holds:
    - `minor: u16, major: u16`
    - `pool: ConstantPool { ints: Vec<i32>, uints: Vec<u32>, doubles: Vec<f64>, strings: Vec<SwfStr>, namespaces: Vec<Namespace { kind: u8, name: u32 }>, ns_sets: Vec<Vec<u32>>, multinames: Vec<Multiname> }`. `Multiname` is `QName { ns, name }`, `RtQName`, `RtQNameL`, `Multiname { name, ns_set }`, `MultinameL`, `TypeName { base, params }`, plus `A` attribute variants that carry a flag. Index 0 of every pool is implicit.
    - `methods: Vec<MethodInfo>`, `metadata`, `instances: Vec<InstanceInfo>`, `classes: Vec<ClassInfo>`, `scripts: Vec<ScriptInfo>`
    - `bodies: Vec<MethodBody { method: u32, max_stack, locals, init_scope, max_scope: u32, code: &[u8], exceptions: Vec<Exception>, traits: Vec<Trait> }>`
    - `Trait { name: u32, kind: TraitKind /* Slot|Const|Method|Getter|Setter|Class|Function */, metadata: Vec<u32> }`

    `SwfStr` borrows from `data`.

  - `pub fn decode_ops(code: &[u8]) -> impl Iterator<Item = Result<(usize, Op), SwfError>>`. `Op` has a variant for every AVM2 opcode in the AVM2 Overview, including `lookupswitch` (its case offsets go in a `Vec<i32>`) and the Alchemy domain-memory ops `0x35`–`0x3E` and `0x50`–`0x52`. Operands are u30, s24, u8 or s8 as each op defines. An undefined opcode is `Err(Unknown { what: "avm2 opcode", .. })`.
  - `pub fn op_name(&Op) -> &'static str`

- [ ] **Step 1:** Implement the three files. ABC integers are variable-length (`encoded_u32`); s32 sign-extends from the bits it read.
- [ ] **Step 2:** Run `cargo build -p flint-swf --target wasm32-unknown-unknown --release`. It must succeed.
- [ ] **Step 3:** Commit: `feat(swf): decode AVM1 actions and ABC files`

### Task 9: Feature census

**Files:** Create `tools/flint-census/src/{main,collect,report,check}.rs`, `census/census.json` and `census/CENSUS.md`

**Interfaces:**

- Consumes: everything in `flint-swf` and `corpus/manifest.json`
- Produces:
  - CLI `flint-census run [--corpus corpus] [--out census]` and `flint-census check [--corpus corpus]`. Both exit non-zero on failure.
  - Per game, `GameCensus` (serde):
    - `id`, `player`, `swf_version: u8`, `avm: "avm1"|"avm2"`, `bytes`, `compression`, `stage: [w, h]`, `frame_rate`
    - `tags: BTreeMap<String, u32>`
    - `avm1_actions: BTreeMap<String, u32>`, `avm1_names: BTreeMap<String, u32>`
    - `avm2_ops: BTreeMap<String, u32>`, `avm2_classes: BTreeMap<String, u32>`, `avm2_members: BTreeMap<String, u32>`
    - `fills`, `filters`, `blend_modes`, `bitmap_kinds`, `sound_formats`, `stream_formats`, `video_codecs: BTreeMap<String, u32>`
    - `device_fonts: BTreeSet<String>`, `external_swfs: BTreeSet<String>`
    - `nested: Vec<GameCensus>`
    - `errors: Vec<String>`
    - `unconsumed: Vec<{ tag: String, offset: usize, left: isize }>`
  - `census.json`: `{ generated: ISO date, games: [GameCensus] }`
  - `CENSUS.md`: one section per category. Each item is a row giving how many games use it and which ones, sorted by count. The top section lists every game with errors or unconsumed tags.

- [ ] **Step 1:** Implement `collect.rs`. It walks every tag, recursing into DefineSprite bodies through `tag_records`. It counts tags by `tag_name`, and decodes every action block (DoAction, DoInitAction, clip actions, button actions) recursively into function, try and with bodies.
  - `avm1_names` counts string operands: the last `Push` value (resolving `Constant(i)` through the active ConstantPool) before `GetVariable`, `GetMember`, `CallFunction`, `CallMethod`, `NewObject` and `NewMethod`. This is how the census finds the AS2 built-ins in use (`MovieClip.attachMovie`, `Key.isDown`, `SharedObject.getLocal` …).
  - For DoAbc, it parses the ABC and counts `op_name` over every body.
  - `avm2_classes` counts every QName multiname whose namespace is a package namespace (kind 0x16) named `flash.*` or `""`. They are written `flash.display::MovieClip`.
  - `avm2_members` counts the names used by `getproperty`, `setproperty`, `initproperty`, `callproperty`, `callpropvoid`, `callproplex`, `callsuper`, `constructprop`, `getlex` and `findpropstrict`.
  - The category maps come from the parsed tags:
    - fill kinds and gradient spread modes
    - filter names and blend mode names
    - bitmap tag kind and lossless format
    - sound format names (0 uncompressed native, 1 ADPCM, 2 MP3, 3 uncompressed LE, 4/5/6 Nellymoser, 11 Speex) with their rates
    - video codec names (2 Sorenson H.263, 3 Screen, 4 VP6, 5 VP6 alpha, 6 Screen v2)
  - `device_fonts` lists the font names in DefineEditText and DefineFont tags that have no glyphs.
  - `external_swfs` lists every string constant ending in `.swf`, from AVM1 push values and the ABC string pool.
  - A DefineBinaryData body starting `FWS`, `CWS` or `ZWS` becomes a `nested` entry.
  - Each `parse_tag` that leaves bytes unread or returns `Err` adds to `unconsumed` or `errors`. Collection never stops at the first error.
- [ ] **Step 2:** Implement `report.rs`, which writes both files.
- [ ] **Step 3:** Implement `check.rs`. For every corpus file:
  - **Chunk equality.** Push the file in chunks of 1 byte (first 256 KiB only, then 4 KiB), 13 bytes and 4096 bytes. The header and the `(code, offset, len, truncated)` of every tag record must equal those from pushing the whole file.
  - **Truncation.** Cut the file at 16 evenly spaced lengths, decode, and parse every tag under `std::panic::catch_unwind`. Each run must end in `Ok` or `Err`, never a panic, within 10 s.
  - **Byte flips.** Flip 64 pseudo-random bytes in the uncompressed body (seeded by the sha256), parse every tag and decode every action and ABC block. No panics allowed.

  It prints one line per file and a summary.

- [ ] **Step 4:** Run `cargo run --release -p flint-census -- check`. Expected: every corpus file passes, and the summary reads `66/66 ok`, or N/N where N is the `ok` count in the manifest. Fix any panic or mismatch in `flint-swf`, then rerun.
- [ ] **Step 5:** Run `cargo run --release -p flint-census -- run`. Expected:
  - `census/census.json` and `census/CENSUS.md` exist.
  - The avm column shows about 15 `avm2` and about 50 `avm1`, matching the spec's survey.
  - `errors` is empty for every game.

  Investigate each `unconsumed` entry. Either fix the parser, or confirm against the SWF spec (or Ruffle's notes) that the SWF itself carries extra bytes. In that case, list it under a "Known malformed tags" heading in `CENSUS.md`, with the reason.

- [ ] **Step 6:** Commit: `feat(census): add feature census and check over the hosted SWF corpus`. The commit includes `census/`.

### Task 10: Hand-off into the next plan

**Files:** Modify `README.md` (flint repo) and `docs/superpowers/specs/2026-12-10-flint-flash-player-design.md` (55GMS)

- [ ] **Step 1:** In the 55GMS spec, add a short "Census results" section under "Left to the builder". It answers the open questions from `CENSUS.md`:
  - Does any game use video? Which codecs?
  - Stage3D (`flash.display3D` in `avm2_classes`)?
  - Which external SWF loads exist?
  - Which sound formats are used?
  - Which device fonts?
  - The five most-used AS3 classes and AS2 built-ins.
- [ ] **Step 2:** In the flint README, add how to fetch the corpus and run the census.
- [ ] **Step 3:** Commit in both repos: `docs: record SWF census results` (55GMS) and `docs: document corpus and census commands` (flint).
