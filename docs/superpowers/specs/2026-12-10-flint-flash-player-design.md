# Flint: 55GMS's own Flash player

Status: design, awaiting approval. Date: 2026-12-10.

## Intent

55GMS runs about 66 Flash games on two third-party players: Ruffle (17 game
pages and the shared `/misc/flash/?swf=` page) and WAFlash (21 pages, mostly
the Papa's games). Both have problems: games that break or run wrongly, slow
or heavy loads, an inconsistent look and feel, and the risk of being blocked.
Flint replaces both with one engine of our own, written in Rust and compiled to
WebAssembly. It has to be faster and lighter than either player, run every game
we host correctly, and be clearly ours.

## Decisions made with the owner

- **Our own engine, written from scratch.** We considered forking Ruffle and
  rejected it, along with "fork now, rewrite later". The owner chose a new
  engine.
- **Ruffle may be read as a reference.** Its source, its tests and its notes on
  how Flash really behaves are fair game. Code we copy keeps Ruffle's
  MIT/Apache-2.0 notice. The engine's design is our own.
- **Faster is the point.** Where we'd simply match Ruffle, we look for the
  faster design (see Performance).
- **It ships complete, all at once.** No game switches to Flint until every
  game in the catalogue passes. Players never see a partial engine, and there
  is no per-game switch in production.
- **Name: Flint.**

## Goals

1. It runs all ~66 Flash games we host correctly, both AS1/2 and AS3.
2. For every game, it's faster than the player the game uses today. That means
   time to first frame, frame rate under load, and memory.
3. The first download is smaller than Ruffle's.
4. Players keep their progress. Existing Ruffle and WAFlash saves are picked up
   automatically, and cloud saves keep working.
5. One loader and one shell (loading, focus, fullscreen, errors) on every Flash
   page.

## Non-goals

- Features no game we host uses: RTMP/streaming video, NetConnection to media
  servers, camera and microphone, P2P (RTMFP), AIR APIs, printing. The feature
  census (below) settles this, and anything a hosted game uses is in scope.
- A desktop app or a browser extension.
- Running SWFs from other sites outside 55GMS (we don't stop it, but we don't
  design for it).

## Anti-goals (a failure even if it "works")

- Any hosted game that is worse on Flint than it is today.
- Any player losing a save.
- A first download bigger than Ruffle's, or a load slower than the player it
  replaces.
- Shipping before everything passes.

## What we're replacing (survey, 2026-12-10)

From the SWF headers (the FileAttributes AS3 flag):

| Kind                    | Games | Examples                                                                                                                                                        |
| ----------------------- | ----: | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| AS1/2 (SWF v6–v15)      |   ~50 | Riddle School 1–5, Riddle Transfer 1–2, Henry Stickmin, Impossible Quiz 1–2, Hobo 1–7, Duck Life 1–4, Fancy Pants 1–2, Gun Mayhem 2–3, Papa's Pizzeria, Bloxorz |
| AS3 (SWF v10–v35)       |    15 | 11 Papa's games, Plants vs. Zombies, Learn to Fly 3, Bloons TD 3, Happy Wheels                                                                                  |
| Broken today (separate) |     2 | Infiltrating the Airship (jsDelivr 403), Fleeing the Complex (404)                                                                                              |

Hollow Knight's two pages match "ruffle" only by text. They are not Flash and
are out of scope. Files run from 0.1 to 20 MB. The large ones (Scooperia,
Learn to Fly 3, Riddle Transfer 2) are where streaming matters.

How pages load Flash today:

- Ruffle pages: `<base>` points at the game's 55gms/assets folder, and an
  inline script calls `RufflePlayer.newest().createPlayer()` then
  `player.load(new URL("x.swf", document.baseURI))`.
- WAFlash pages: `gameConfig.swfUrl`, then
  `createWaflash(swfUrl, opts)` from `misc/flash/waflash/waflash-player.min.js`.
- `/misc/flash/index.html?swf=<file>` loads the SWF from
  `55gms/assets@…/misc/flash/swf/` (or a full URL) into Ruffle from unpkg.
- Every game document loads `save-agent.js` first. Its game id is
  `flash-<swf>` for the shared page and the folder name for the others.

## Architecture

### Repos and delivery

- New repo `55gms/flint`: a Rust workspace plus a small TypeScript loader.
- A release build is committed to 55gms/assets under `lib/flint/`. Pages pin it
  by commit on jsDelivr, the same way the proxy bundles are pinned.
- 55GMS gets `scripts/use-flint.js`. It rewrites every Flash page in one commit
  to load Flint instead of Ruffle or WAFlash, and that commit is the launch.
  Rolling back means reverting it.

### Crates

| Crate          | Job                                                                                                     |
| -------------- | ------------------------------------------------------------------------------------------------------- |
| `flint-swf`    | Streaming SWF parser: header, zlib and LZMA, every tag, AVM1 actions, ABC (AS3 bytecode)                |
| `flint-core`   | Display list, timeline, MovieClip, Sprite, Shape, text, buttons, events, frame loop, the stage, loaders |
| `flint-avm1`   | AS1/2 virtual machine and its built-in objects                                                          |
| `flint-avm2`   | AS3 virtual machine: verifier, compiler to Flint's IR, interpreter, and the `flash.*` class library     |
| `flint-render` | Shape tessellation, bitmaps, text glyphs, blend modes, filters, color transforms, masks: WebGL2         |
| `flint-audio`  | Event and streaming sounds, the mixer and SoundTransform, on WebAudio                                   |
| `flint-video`  | FLV and the codecs the census finds (Sorenson H.263, VP6, Screen Video)                                 |
| `flint-web`    | wasm-bindgen glue: the canvas, input, timing, fetch, storage, the browser's MP3 decoder, fonts          |

Rust crates from outside are allowed where they don't decide how the engine
works, for example `lyon` for tessellation and `flate2`/`lzma-rs` for
decompression. Each one is weighed against the size budget.

### Performance (where Flint must beat Ruffle)

These are design calls, not tuning for later:

1. **AS3 uses its static types.** The verifier works out the types of locals,
   slots and stack entries, and the compiler turns typed code into
   register-based IR. That IR has unboxed `int`/`Number`/`Boolean` and direct
   slot access, so no name lookup happens at run time. Untyped code falls back
   to dynamic lookup through per-instruction inline caches over hidden-class
   object shapes.
2. **A native class library.** The `flash.*` and top-level AS3 classes
   (`Array`, `Vector`, `Dictionary`, `ByteArray`, `flash.display`,
   `flash.geom`, `flash.events`, etc.) are written in Rust. No AS3 library is
   compiled and interpreted at start-up, and `Vector.<int>` and `ByteArray` are
   plain Rust buffers.
3. **AVM1 gets the same shape and inline-cache treatment** for the property
   lookups that dominate AS2 games.
4. **Streaming load.** Parsing and playback start while the SWF downloads, so
   frame 1 runs before a 20 MB file has finished, as Flash Player did.
   Compressed SWFs are inflated in a stream, and assets decode lazily the first
   time they are shown.
5. **The GPU does the drawing, and it is cached.** Each shape is tessellated
   once per scale bucket and kept on the GPU. Draws are batched by state,
   filters and `cacheAsBitmap` render to cached textures, and unchanged
   subtrees aren't redrawn. WebGL2 only (no wgpu), to keep the download small.
6. **Small download.** We aim for under 1.5 MB brotli for the engine. The AVM2
   crate is a second WASM module, fetched only when the SWF is AS3. Release
   builds use `opt-level="z"` and `wasm-opt`, and the WASM compiles in a stream
   while the SWF downloads.
7. **Off the main thread where the browser allows.** SWF inflate and parse run
   in a Worker, with a main-thread fallback. The game runs on the main thread
   with the canvas.

A JIT (AS3 to WASM or JS) is left open for later. Nothing in the IR should rule
it out.

### Saves

- SharedObjects live in localStorage under Ruffle's key scheme and AMF
  encoding. Existing Ruffle saves then load with no migration, and
  `save-agent.js` keeps seeing the same keys, so cloud saves are untouched.
- WAFlash saves: the builder works out where and how WAFlash stores
  SharedObjects (localStorage or IndexedDB, and in what format). On a game's
  first run under Flint, a one-time import converts them into Flint's keys.
  The originals stay where they are.
- `scripts/build-save-registry.js` and `docs/cloud-saves.md` change their
  wording from "Ruffle page" to Flint. Game ids don't change.

### The shell (what players see)

A loader script, `flint.js`, has one call:
`Flint.mount(container, { swf, base, gameId, params })`. Around the canvas it
draws:

- loading: a progress bar of bytes received, then the first frame as soon as it
  can run
- focus: clicking the stage gives it keyboard focus, and the game's keys don't
  scroll the page (replacing the per-page WAFlash hacks)
- a right-click menu: quality, mute, fullscreen, "About Flint"
- an error screen naming the game and the failure, with a "report" link
- 55GMS styling, and no third-party branding

The page markup stays as it is today (save agent, then the ads SDK, then the
game), with Flint in place of the old player.

### Fonts

Device fonts (`_sans`, `_serif`, `_typewriter`, and named fonts that aren't
embedded) map to bundled open fonts such as Noto Sans/Serif/Mono, subset and
fetched only when a SWF asks for them.

## Definition of done: the test bench

It lives in the `flint` repo and runs Playwright in Chromium:

1. **The feature census runs first.** A tool walks every hosted SWF and lists
   each tag, AVM1 action, AS3 opcode and `flash.*` API it uses. That list is
   Flint's real feature checklist and is kept in the repo.
2. **A script for each game.** Each game gets a recorded input sequence
   (clicks and keys at set frames) that gets well past the menu, played
   against both the old player and Flint.
3. **Correctness:** screenshots at set frames compared with the old player
   within a tolerance, the same script run with no errors, and save, reload
   and continue.
4. **Speed:** time to first frame, average and 1%-low frame rate over the
   script, peak JS and WASM memory, and bytes downloaded before the first
   frame. Flint must not be worse than the old player on any of them, and on
   the median game it should be clearly better.
5. **People:** each game played through by hand before launch.

Flint ships when every game passes 3–5.

## Build order (inside the team; nothing ships in between)

1. `flint-swf` and the feature census
2. `flint-render` and `flint-core` timeline playback (games with no scripts,
   and the first frames)
3. AVM1, audio, input, text, saves: every AS1/2 game passes the bench
4. AVM2, its verifier, IR and class library: every AS3 game passes
5. Video and remaining census items, shell polish, the WAFlash save import
6. The full bench run, hand playthroughs, then the `use-flint.js` launch commit

## Left to the builder

- WAFlash's save format (above)
- whether any hosted game uses video, Stage3D or `loadMovie` from other hosts
  (the census answers this)
- crate choices inside the size budget
- the bench's screenshot tolerance for each game, chosen so the old player
  passes against itself

### Census results

`flint-census run` over the 62 SWFs the site hosts (2026-12-11; full tables in
`census/CENSUS.md` in the flint repo): 47 AVM1 games and 15 AVM2, SWF versions 6
to 35. Every tag parses except five DefineShape tags in Stickmin: Stealing the
Diamond with an undefined fill type; 22 tags in 7 games carry extra bytes the
SWF itself wrote (DefineFont3 layout without its flag, zero padding).
`flint-census check` passes on 62/62.

- **Video:** none. No DefineVideoStream, and no AS3 `Video` or `NetStream`.
  Video moves out of stage 5 unless a new game needs it.
- **Stage3D:** none. No `flash.display3D` class in any ABC.
- **External SWFs:** no game needs another hosted SWF to play. AS3 games load
  portal APIs by URL (Kongregate `API_AS3_Local.swf` in 9, Mochi
  `MochiLC.swf`/`services.swf`/`linkping.swf` in 11, Armor Games `AGI.swf` in
  6); Gunblood names `gunblood.com/gbads4-6.swf`. `loadMovie` appears in 8 AVM1
  games (Duck Life 1-4, two Stickmins, Impossible Quiz 2, Papa's Pizzeria) and
  `MovieClipLoader` in 4; these should load nothing from other hosts, so a
  failed load must fail quietly. No DefineBinaryData holds a plain SWF.
- **Sound:** event sounds are MP3 (56 games), ADPCM (15) and Nellymoser (3:
  Learn to Fly, Learn to Fly 2, Riddle Transfer 2), plus one uncompressed
  sound (Learn to Fly); stream sounds are MP3 (26), ADPCM (7) and Nellymoser
  (1). No Speex.
- **Device fonts:** mostly Arial (22 games), Arial Black (20), Arial Bold,
  Verdana, Times New Roman, `_sans`, plus about 50 names used by one or two
  games (full list in the census); the shell needs a fallback mapping, not
  the fonts.
- **Most-used AS3 classes** (all 15 AS3 games, by references): `EventDispatcher`,
  `DisplayObject`, `InteractiveObject`, `DisplayObjectContainer`, `Sprite`;
  then `MouseEvent`, `Event`, `URLRequest`, `Bitmap`, `getTimer`. Every AS3
  game also uses `Loader` and 13 use `SharedObject`.
- **Most-used AS2 built-ins** (by games): `_root` (43), `gotoAndStop` (42),
  `stop` (40), `gotoAndPlay` (39), `getBytesLoaded`/`getBytesTotal` (38);
  then `_parent`, `play`, `Math`, `hitTest`, `Key.isDown`. `SharedObject.getLocal`
  is used by 17 AVM1 games.
- **Obfuscation:** Learn to Fly 2's AVM1 hides junk behind constant-condition
  branches and With blocks that run past their function; the interpreter must
  follow control flow and not validate whole blocks up front.

## Separate work

Fixing the two broken Stickmin SWFs (403, 404) is a 55GMS asset fix, not part
of Flint.
