# Flint 3: AVM1, audio, input, text and saves — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every AS1/2 game we host (about 50, listed `avm: "avm1"` in `census/census.json`) plays correctly on Flint: scripts, buttons, keyboard and mouse, sound, dynamic and input text, and SharedObject saves that Ruffle wrote before.

**Architecture:**

- **Heap (`flint-heap`, shared with AVM2 in plan 4):** an arena of objects addressed by `ObjRef(u32)`. A mark-sweep collector runs between frames when the heap has grown by half since the last collection. Its roots are the display tree, globals, timers, listeners and the sound registry.
- **Object model:** objects keep their properties in a slot vector shaped by a hidden class (`ShapeId`). Shapes are shared, and transitions are cached.
- **AVM1 (`flint-avm1`):** each action block is compiled once into `Vec<Instr>`, with the constant pool resolved, jumps turned into instruction indices, and an inline-cache slot on each property access. Compiled blocks are cached by byte range.
- **Built-ins:** written in Rust.
- **Audio (`flint-audio`):** each sound instance is a WebAudio source node driven from Rust through a small `AudioBackend` trait.
- **Text:** layout lives in `flint-core::text`. It draws device fonts from bundled Noto subsets, read with `ttf-parser` into the same `ShapeDef` glyph path as embedded fonts.

**Tech Stack:** Rust; `ttf-parser`, `regress` (not needed by AVM1, added in plan 4), WebAudio (`web-sys`); Node + Playwright for the bench.

**Spec:** `docs/superpowers/specs/2026-12-10-flint-flash-player-design.md` (55GMS), build-order stage 3. Plans 1 and 2 must be done.

## Global Constraints

- All of plan 1's and plan 2's Global Constraints hold.
- AVM1 name lookup ignores case for SWF version ≤ 6 and respects it for ≥ 7, decided per SWF (embedded SWFs keep their own version). Atoms intern names, and each atom has a case-folded twin.
- Execution order matches Flash Player's (cross-check Ruffle's notes): within a frame, clip events (`onClipEvent(load/enterFrame)`) and `onEnterFrame` run first, then frame actions, then DoInitAction ahead of the frame's DoAction. The goal is per-frame order that matches Ruffle on the bench.
- Every `SharedObject` is stored in the exact localStorage key format and encoding Ruffle's web storage backend uses. Read Ruffle's `web/src/storage.rs` and its SharedObject flush path, and match them byte for byte. Existing saves then load, and `save-agent.js` keeps tracking the same keys.
- A script may not hang the page. Each action-block run has a 15 s timeout, or the SWF's ScriptLimits value. On timeout the block aborts, `flint:error` fires with `detail.kind = "script-timeout"`, and playback continues, matching Flash's "abort scripts".
- In bench mode (`?bench=1`), `Math.random` is a seeded xorshift and `getTimer`/`Date` advance by exactly `1000 / frame_rate` per frame.
- `getURL` opens only `http:` and `https:` targets, in a new tab. `javascript:` and `fscommand` are no-ops, except `fscommand("fullscreen")` and `fscommand("quit")`, which go to the shell.

## Review Focus

1. **Case-insensitive names in SWF6 and older** (Hobo, Impossible Quiz, Whack Your… are v6): `_root.Score` and `_root.score` are the same property. Task 3's atom folding handles it, and these games are in Task 8's bench set.
2. **`attachMovie`, `duplicateMovieClip` and `removeMovieClip` alongside timeline placements at the same depth:** script-placed nodes survive timeline updates, and script depths (≥ 0) never collide with timeline depths (< 0, offset by −16384). See the depth rule in Task 4.
3. **Focus and keys:** arrow keys and space must reach the game without scrolling the page, and `Key.isDown` must work after the player clicks the stage. Task 6 handles the keyboard. Task 8's scripts use arrows (Duck Life, Fancy Pants, Gun Mayhem).
4. **Saves from the current Ruffle pages** (Riddle School, Duck Life, Hobo …) must load on first run under Flint. Task 7 imports a save captured from real Ruffle and checks the game shows it.
5. **Long-running and recursive scripts:** the timeout and a recursion limit (256 frames deep, or ScriptLimits) abort cleanly. They must not freeze the tab or crash the wasm with a stack overflow, so the interpreter uses an explicit call stack and no Rust recursion. Task 3 holds this rule.

---

## File Structure

```
crates/flint-heap/src/        lib.rs (Heap, ObjRef, Trace trait, collect), shape.rs (ShapeId, transitions), atom.rs (Atom, interner, folding)
crates/flint-avm1/src/
  value.rs                    Value, conversions (ToNumber/ToString/ToPrimitive per SWF version)
  compile.rs                  Action → Instr, constant pool, jump targets, IC slots, BlockCache
  interp.rs                   explicit-stack interpreter, scope chain, with/try, registers, timeouts
  object.rs                   Object, property flags, prototypes, __proto__, watch, addProperty getters
  globals.rs                  global object, _global, _root/_level/_parent resolution, target paths
  builtins/{object,function,array,string,number,boolean,math,date,error}.rs
  builtins/globals.rs         escape unescape parseInt parseFloat isNaN isFinite ASSetPropFlags getVersion updateAfterEvent getURL loadMovie unloadMovie NaN Infinity
  builtins/{movieclip,button,textfield,textformat,key,mouse,stage,sound,color,shared_object,load_vars,xml,system,timers,as_broadcaster,selection,context_menu,movie_clip_loader,local_connection}.rs
  builtins/geom.rs            flash.geom.Rectangle and flash.geom.Matrix (murder, riddletransfer2)
  builtins/filters.rs         flash.filters.BlurFilter (flash-cubefield)
  builtins/bitmap_data.rs     flash.display.BitmapData: new, width, height, transparent, getPixel, setPixel, getPixel32, setPixel32, draw, dispose, loadBitmap (+ MovieClip.attachBitmap)
crates/flint-core/src/
  text.rs                     layout, HTML subset, fonts, input editing, selection
  drawing.rs                  Drawing API → dynamic ShapeDef
  hit.rs                      hit testing on shapes, buttons, text
  input.rs                    InputEvent, key code map, focus, tab order
  events.rs                   per-frame event ordering, clip events, button state machine
  storage.rs                  Storage trait (get/set/remove)
crates/flint-audio/src/       lib.rs (AudioBackend trait, SoundHandle, InstanceId, mixer state, envelopes), decode.rs (ADPCM, PCM, Nellymoser), stream.rs (timeline sound streams)
crates/flint-web/src/         audio.rs (WebAudio backend), input.rs (DOM events, hidden textarea), storage.rs (localStorage)
assets/fonts/                 Noto Sans/Serif/Mono subsets (Latin, Latin-1 Supplement, General Punctuation)
tools/bench/                  record.mjs, play.mjs, scripts/<id>.json
```

---

### Task 1: Check against the census

**Census check (Task 1, 2026-12-11).** `avm1_names` over the 47 AVM1 games, read for built-in classes, members and global functions (a name counts when it appears as a constant in any game's actions).

- Before: `builtins/{object,function,array,string,number,boolean,math,date,error}.rs`, `builtins/{movieclip,button,textfield,textformat,key,mouse,stage,sound,color,transform,shared_object,load_vars,xml,xml_node,system,timers,as_broadcaster,selection,context_menu,externals}.rs`, `geom/*` (Point, Rectangle, Matrix, ColorTransform, Transform), `filters/*`, `bitmap_data.rs`.
- After: the list in File Structure above.
  - Added: `movie_clip_loader.rs` (MovieClipLoader in 4 games: loadClip, unloadClip, getProgress, addListener, onLoadComplete), `local_connection.rs` (6 games: connect, send, close, allowDomain; portal and site-lock code, which must fail quietly), `globals.rs` for the global functions (escape 8, unescape 7, parseInt 8, parseFloat 2, isNaN 10, isFinite 3, ASSetPropFlags 11, getVersion 3, updateAfterEvent 6, getURL 4, loadMovie 8, unloadMovie 2).
  - `xml_node.rs` folds into `xml.rs` (XMLNode is never named; the games use firstChild, childNodes, nodeName, nodeValue, attributes, appendChild, hasChildNodes, createElement, load, sendAndLoad, status, loaded).
  - Dropped: `transform.rs` (flash.geom.Transform, ColorTransform and Point are never named; Color's setTransform/getTransform stay in `color.rs`) and `externals.rs` (ExternalInterface is never named).
  - geom is Rectangle (murder) and Matrix (murder, riddletransfer2) only; filters is BlurFilter only (flash-cubefield); BitmapData (stickmin-stealing-the-diamond, murder, riddletransfer2) needs only the methods listed.
  - Members the games name, per class: Key (isDown 27, getCode 6, getAscii 4, addListener), Mouse (hide 12, show 5, addListener), Stage (scaleMode 5, align, width, height, onResize 2, addListener), Sound (attachSound 15, start 18, stop, setVolume 22, getVolume, setTransform, getTransform, position 3, duration 1), Color (setRGB 5, setTransform 9, getTransform 5), SharedObject (getLocal 17, flush 13, data 19, clear), System (security.allowDomain 10, allowInsecureDomain 8, sandboxType 6, capabilities.version/os/language/screenResolutionX, setClipboard), ContextMenu (hideBuiltInItems 13, customItems 10) and ContextMenuItem, Selection (setFocus 5, getFocus, setSelection 4, getBeginIndex 3, getEndIndex), TextField (createTextField 3, setTextFormat 3, setNewTextFormat 3, getTextFormat, embedFonts, htmlText, restrict, maxChars, password, type, selectable, background, textColor, maxscroll, maxhscroll, bottomScroll, onKillFocus, onSetFocus), TextFormat (font, size, color, bold, italic, underline, url, align, leftMargin, rightMargin, indent, bullet).
  - Everything in Task 3's core list stays: Object (registerClass 9, addProperty 8, watch 3, unwatch, hasOwnProperty), Function (apply 7, call 5), Array (sortOn 5, sort 4 and the rest), String, Number, Boolean, Math, Date, Error.

- [ ] **Step 1:** Rewrite the `builtins/` list above to match `census/CENSUS.md`'s `avm1_names`. Every built-in class or global function that any AVM1 game uses gets its own file or a line under an existing one. Names no game uses are dropped from the list. Record the before/after in the plan. Commit as `docs: fit plan 3 to the census`.

### Task 2: Heap, atoms and shapes

**Files:** Create `crates/flint-heap/`

**Interfaces:**

- Produces:
  - `pub struct ObjRef(u32)`, which is `Copy + Eq + Hash`
  - `pub trait Trace { fn trace(&self, out: &mut Vec<ObjRef>); }`
  - `pub struct Heap<T: Trace>` with:
    - `alloc(&mut self, v: T) -> ObjRef`
    - `get(&self, r) -> &T`, `get_mut(&mut self, r) -> &mut T`
    - `collect(&mut self, roots: &[ObjRef])`
    - `should_collect(&self) -> bool`, which is true once live count is 1.5× what the last collection left
    - `len(&self) -> usize`
  - `pub struct Atom(u32)` and `pub struct Atoms` with:
    - `intern(&mut self, s: &str) -> Atom`
    - `fold(&self, a: Atom) -> Atom`, which gives the lowercase twin
    - `str(&self, a) -> &str`
  - `pub struct ShapeId(u32)` and `pub struct Shapes` with:
    - `root() -> ShapeId`
    - `with_added(&mut self, s: ShapeId, key: Atom) -> ShapeId`, with cached transitions
    - `slot_of(&self, s, key) -> Option<u32>`
    - `keys(&self, s) -> &[Atom]`, in insertion order (for-in order)
  - Objects with more than 64 properties, or with properties deleted, switch to a dictionary mode with no shape.

- [ ] **Step 1:** Implement it. Freed slots go on a free list, and a generation check catches a stale `ObjRef` in debug builds.
- [ ] **Step 2:** Run `cargo build -p flint-heap --target wasm32-unknown-unknown`. It must succeed.
- [ ] **Step 3:** Commit: `feat(heap): add arena heap, atoms and hidden-class shapes`

### Task 3: AVM1 core

**Files:** Create `crates/flint-avm1/src/{lib,value,compile,interp,object,globals}.rs` and `builtins/{object,function,array,string,number,boolean,math,date,error}.rs`

**Interfaces:**

- Consumes: `flint_swf::decode_actions`, `Action`, `flint_heap::*`
- Produces:
  - `pub enum Value { Undefined, Null, Bool(bool), Number(f64), String(AvmStr), Object(ObjRef) }`, where `AvmStr` is `Rc<str>` with small-string interning for atoms
  - `pub struct Avm1` with:
    - `new(host: &mut dyn Avm1Host) -> Self`
    - `run_block(&mut self, host, block: BlockRef, this: ObjRef, version: u8) -> Result<(), Avm1Error>`
    - `call(&mut self, host, f: Value, this: Value, args: &[Value]) -> Result<Value, Avm1Error>`
    - `get(&mut self, host, obj: ObjRef, name: Atom) -> Value`, `set(..)`
    - `roots(&self) -> Vec<ObjRef>`
  - `pub struct BlockRef { pub swf: SwfId, pub start: u32, pub len: u32 }`
  - `pub trait Avm1Host`, the boundary to flint-core:
    - display-object lookup by target path
    - `clip_object(NodeId) -> ObjRef`, which creates the clip's object on first use
    - clip properties `_x _y _xscale _yscale _rotation _alpha _visible _width _height _currentframe _totalframes _framesloaded _name _target _droptarget _url _xmouse _ymouse _quality _focusrect _soundbuftime _highquality`, through `get_clip_prop`/`set_clip_prop(NodeId, ClipProp, f64|String)`
    - `goto(NodeId, Frame, play: bool)`, `play`/`stop`/`next_frame`/`prev_frame`
    - `now_ms()`, `random()`
    - `navigate(url, target)`, `fscommand(cmd, args)`
    - `trace(msg)`
  - `pub enum Avm1Error { Timeout, RecursionLimit, Thrown(Value) }`. A `Thrown` value that nothing catches is reported through `host.trace` and does not stop playback.

- [ ] **Step 1:** Implement `compile.rs`.
  - `ConstantPool` sets the active pool for the rest of the block, and `Push(Constant(i))` resolves through it.
  - `Jump`/`If` offsets become instruction indices. An offset that lands mid-instruction is a compile error, and the block becomes a single `Trap` that reports it.
  - `DefineFunction`/`DefineFunction2` bodies compile lazily on first call.
  - Each `GetMember`/`SetMember`/`GetVariable`/`SetVariable`/`CallMethod` gets an IC slot `{ shape: ShapeId, slot: u32 }`.
- [ ] **Step 2:** Implement `interp.rs`.
  - Calls use an explicit frame stack. The recursion limit is 256 frames, or ScriptLimits.
  - Scope chain: `with` objects, then the function's captured scope, then the clip's timeline object, then `_global`.
  - DefineFunction2 preload flags (this, arguments, super, _root, _parent, _global) are honoured, with registers for each.
  - Try/catch/finally works across nested calls, `throw` included.
  - Every 4096 instructions the interpreter checks `now_ms()` against the deadline.
- [ ] **Step 3:** Implement the core built-ins with every method ECMA-262 3rd edition and the AS2 language reference define for Object, Function, Array, String, Number, Boolean, Math, Date and Error. That includes `Function.apply`/`call`, `Object.registerClass`, `addProperty` and `watch`, `ASSetPropFlags`, `Array.sort` with flags and `sortOn`, and `String` methods with SWF5 vs SWF6+ differences. Number-to-string follows Flash's 15-digit rule.
- [ ] **Step 4:** Run `cargo build -p flint-avm1 --target wasm32-unknown-unknown --release`. It must succeed.
- [ ] **Step 5:** Commit: `feat(avm1): add compiler, interpreter and core built-ins`

### Task 4: MovieClip, Button and event ordering

**Files:** Create `builtins/{movieclip,button,stage,color,transform,as_broadcaster,timers,system,externals}.rs`, `geom/*`, `filters/*`, `bitmap_data.rs`, and `crates/flint-core/src/{events,drawing,hit}.rs`. Modify `crates/flint-core/src/lib.rs` so `Player` hosts AVM1.

**Interfaces:**

- Produces:
  - `impl Avm1Host for PlayerContext`, in flint-core behind cargo feature `avm1`, which is on by default.
  - Depth rule: timeline depth `d` is stored as `d - 16384`, and scripts use `getNextHighestDepth()` ≥ 0.
  - `swapDepths` and `removeMovieClip` work only on depths ≥ −16384. `removeMovieClip` does nothing below 0, matching Flash.

- [ ] **Step 1:** Wire the AVM1 frame cycle into `Player::tick`. For each frame:
  1. Run `onClipEvent(enterFrame)` and `onEnterFrame`, from the bottom of the tree up as Flash does.
  2. Advance timelines.
  3. Run DoInitAction, once per sprite id.
  4. Run the frame's DoAction blocks.
  5. Run `onClipEvent(load)` for newly placed clips.
  6. Then `onLoad`, then `setInterval` callbacks that are due.
  7. Garbage-collect if `should_collect`.
- [ ] **Step 2:** MovieClip gets all of these:
  - Methods: `play stop gotoAndPlay gotoAndStop nextFrame prevFrame attachMovie duplicateMovieClip createEmptyMovieClip createTextField removeMovieClip swapDepths getDepth getNextHighestDepth getInstanceAtDepth hitTest getBounds getRect localToGlobal globalToLocal startDrag stopDrag setMask loadMovie unloadMovie loadVariables getBytesLoaded getBytesTotal attachBitmap getURL`.
  - The drawing API: `beginFill beginGradientFill beginBitmapFill lineStyle lineGradientStyle moveTo lineTo curveTo clear endFill`. It builds a `ShapeDef` that is re-registered with the backend whenever it changes.
  - Event properties: `onPress onRelease onReleaseOutside onRollOver onRollOut onDragOver onDragOut onMouseDown onMouseUp onMouseMove onKeyDown onKeyUp onEnterFrame onLoad onUnload`, plus `enabled useHandCursor _lockroot`.

  Button: the up/over/down/hit state machine, and DefineButton2 condition actions, key-press conditions included. Hit testing (`hit.rs`) uses the original curves: point-in-polygon on the flattened fill per style, plus stroke distance, with the shape's bounds checked first.

- [ ] **Step 3:** Implement `timers.rs` (setInterval, clearInterval, setTimeout, getTimer), `as_broadcaster.rs`, `stage.rs` (scaleMode, align, width, height, `onResize`) and `system.rs` (`System.capabilities` reports `WIN 32,0,0,0`, version `PlugIn`, OS `Windows`). Then add the census-listed `externals`, geom, filters and BitmapData methods.
- [ ] **Step 4:** Rebuild with `wasm-pack`. In the dev viewer, play `riddleschool`, `flash-cubefield` and `bloxrz` past their menus with the mouse. All three must reach gameplay.
- [ ] **Step 5:** Commit: `feat(avm1): add MovieClip, Button, timers and the AVM1 frame cycle`

### Task 5: Text

**Files:** Create `crates/flint-core/src/text.rs`, `builtins/{textfield,textformat,selection}.rs` and `assets/fonts/*`

**Interfaces:**

- Produces:
  - `pub struct TextLayout` built from `EditTextDef` plus runtime state: `set_text(&str)`, `set_html(&str)`, `layout(&mut self, fonts: &FontSet) -> &[LineBox]`, `glyph_draws(&self) -> impl Iterator<Item = (ShapeHandleKey, Matrix, Rgba)>`, `hit_char(x, y) -> usize`, `caret_rect(index) -> Rect`.
  - `pub struct FontSet`: embedded fonts by id and name, plus device fonts `_sans` and Arial/Helvetica/Verdana/Tahoma/Trebuchet → Noto Sans, `_serif` and Times → Noto Serif, `_typewriter` and Courier → Noto Mono.
  - Device fonts load only on first use, as a separate fetch of `fonts/<name>.ttf`, and text that needs them waits one frame.

- [ ] **Step 1:** Implement layout:
  - word wrap, multiline, align left/right/center/justify, leading, indent, block indent, margins, letter spacing, kerning (from the font's kerning table), autoSize, scroll/maxscroll/hscroll, password, maxChars, restrict
  - the HTML subset `<p align> <br> <b> <i> <u> <font face size color> <a href target> <li> <textformat> <span class>`
  - `TextFormat` get/set over a range
  - `variable` binding to a timeline variable, refreshed each frame
- [ ] **Step 2:** Input text: caret, selection with mouse and shift+arrows, typing and backspace/delete, copy and paste through the hidden textarea (Task 6), `onChanged`, `onSetFocus`, `onKillFocus`, and `Selection.*`.
- [ ] **Step 3:** Subset the Noto fonts with `pyftsubset` to the three ranges above, and commit them under `assets/fonts/`. Check the size: under 150 KB per font as woff2-free TTF, brotli'd in transfer.
- [ ] **Step 4:** In the dev viewer, play `deal-or-no-deal` and `flash-tetris`. Their score and text fields must render and update.
- [ ] **Step 5:** Commit: `feat(text): add text layout, HTML text, input fields and device fonts`

### Task 6: Input and audio

**Files:** Create `crates/flint-core/src/input.rs`, `builtins/{key,mouse,sound,context_menu}.rs`, `crates/flint-audio/` and `crates/flint-web/src/{input,audio}.rs`

**Interfaces:**

- Produces:
  - `pub enum InputEvent { MouseMove { x, y }, MouseDown { x, y, button }, MouseUp { x, y, button }, Wheel { delta }, KeyDown { code: u8, char: Option<char> }, KeyUp { code: u8 }, TextInput(String), FocusLost }`, in stage coordinates (twips)
  - `Player::input(&mut self, ev: InputEvent)`
  - The key code map from DOM `KeyboardEvent.code` to Flash key codes (A–Z 65–90, digits 48–57, F1–F12 112–123, arrows 37–40, space 32, enter 13, shift 16, ctrl 17, …), plus `Key.getAscii` from `char`
  - `pub trait AudioBackend`:
    - `register_sound(&mut self, id: SoundKey, format: SoundFormat, data: &[u8]) -> SoundHandle`. This is async in the browser; a sound started before it's ready starts late from the right offset.
    - `start(&mut self, h, opts: StartOpts { in_ms, out_ms, loops, envelope, volume, pan }) -> InstanceId`, `stop(id)`, `stop_all()`
    - `set_volume_pan(id, vol: f32, pan: f32)`, `position_ms(id) -> f64`
    - `start_stream(&mut self, stream: StreamKey, from_ms: f64) -> InstanceId`
  - `flint-audio` decodes ADPCM (2–5 bit), PCM (8/16-bit, native and little-endian) and Nellymoser in Rust. MP3 goes to the browser's `decodeAudioData`, with the 2-byte seek prefix stripped.

- [ ] **Step 1:** Input in `flint-web`:
  - Pointer events on the canvas map through the `showAll` transform to stage twips.
  - Keyboard listeners sit on the canvas, which has `tabindex=0`. Arrows, space, page keys and Tab get `preventDefault` while the stage has focus.
  - A hidden, off-screen `<textarea>` takes focus while an input text field is focused, so mobile keyboards and IME work.
  - Touch maps to the mouse.
- [ ] **Step 2:** Timeline sound streams (`SoundStreamHead` and `SoundStreamBlock`): when a sprite's frames finish loading, its blocks are concatenated into one buffer per stream and decoded as a whole. Playback starts at `frame × samples_per_frame` and follows `gotoAndPlay`/`stop`. Event sounds use one `AudioBufferSourceNode` plus `GainNode` and `StereoPannerNode` per instance, with envelopes as gain automation.
- [ ] **Step 3:** The `Sound` class gets `attachSound start stop setVolume getVolume setPan getPan setTransform getTransform loadSound position duration onSoundComplete`. A global mute flag will be exposed to the shell in plan 5. The AudioContext resumes on the first user gesture.
- [ ] **Step 4:** In the dev viewer, play `flash-duck-life` and `gunblood`. Music and effects must play, and arrow keys must move the player without scrolling the page.
- [ ] **Step 5:** Commit: `feat: add keyboard, mouse and touch input and WebAudio sound`

### Task 7: SharedObject, LoadVars, XML and loading

**Files:** Create `builtins/{shared_object,load_vars,xml,xml_node}.rs`, `crates/flint-core/src/storage.rs` and `crates/flint-web/src/storage.rs`

**Interfaces:**

- Produces:
  - `pub trait Storage { fn get(&self, key: &str) -> Option<String>; fn set(&mut self, key: &str, value: &str) -> bool; fn remove(&mut self, key: &str); }`, backed by `localStorage` on the web
  - `pub fn shared_object_key(movie_url: &Url, name: &str, local_path: Option<&str>) -> String` and `encode_sol(data) -> String` / `decode_sol(&str) -> Option<Data>`, matching Ruffle's scheme exactly (see Global Constraints)
  - `PlayerConfig.movie_url`, the URL the SharedObject key is computed from. It's set to the URL Ruffle was given on the old page, so keys match.

- [ ] **Step 1:** Implement SharedObject: `getLocal(name, localPath, secure)`, `data`, `flush`, `clear` and `getSize`. Flush also happens automatically on page hide, as Ruffle does.
- [ ] **Step 2:** Implement LoadVars and XML (with `XMLNode`): load, send and sendAndLoad by fetch relative to the movie URL; `onLoad`/`onData`; the XML parser and `toString`; and `ignoreWhite`.
- [ ] **Step 3:** `loadMovie`/`loadMovieNum` and `MovieClipLoader` fetch child SWFs, resolved against the movie URL. They stream in a new `SwfId` and keep `_level` semantics. Cross-domain loads are allowed (no policy files).
- [ ] **Step 4:** Check the save path:
  1. On the current 55GMS site (`STATIC_ROOT=static node .` in a 55GMS checkout), play `riddleschool` and `flash-duck-life` under Ruffle until each writes a save.
  2. Copy their localStorage keys and values out of the browser.
  3. Put them into the Flint dev viewer's origin with a `?seed=<json>` dev option, which writes them before load.
  4. Load both games in Flint. Both must show the saved progress.
- [ ] **Step 5:** Commit: `feat(avm1): add SharedObject compatible with Ruffle saves, LoadVars, XML and loadMovie`

### Task 8: Bench scripts and the AS1/2 gate (bench, part 2)

**Files:** Create `tools/bench/{record.mjs,play.mjs}` and `tools/bench/scripts/<id>.json` for every avm1 game

**Interfaces:**

- Produces:
  - `node tools/bench/record.mjs --game <id>` opens the reference harness in a headed browser. A person plays it; mouse and key events are recorded with their time from `ready`; pressing F9 marks a checkpoint, and F10 ends the session. It writes `scripts/<id>.json` `{ id, events: [{ t, type, x, y, code }], checkpoints: [t, …] }`.
  - `node tools/bench/play.mjs --game <id|avm1|all> --player flint|ref` replays the events and captures the canvas at each checkpoint into `bench/out/<player>/<id>/cp<n>.png`. It records `flint:error` events and console errors into `bench/out/<player>/<id>/errors.json`.
  - `compare.mjs --checkpoints` compares every checkpoint, then writes `compare.md` (plan 2) with one row per (game, checkpoint).

- [ ] **Step 1:** Implement `record.mjs` and `play.mjs`. Replay happens against wall-clock time on both players. Flint runs in bench mode. A row passes when it is within the game's tolerance, which is set in `scripts/<id>.json` (default 2%), and the Flint run has no errors.
- [ ] **Step 2:** Record a script for every avm1 game. Each one reaches gameplay, plays at least 30 seconds and has at least 3 checkpoints, one of them after saving where the game saves.
- [ ] **Step 3:** Run `play.mjs --game avm1` for both players, then `compare.mjs --checkpoints`. Fix every failure in the engine. Change a tolerance only when the difference is non-determinism in the reference (Ruffle's unseeded random), and note why in the script's `notes` field. Rerun until every avm1 row passes.
- [ ] **Step 4:** Commit: `feat(bench): add recorded input scripts; all AS1/2 games pass`
