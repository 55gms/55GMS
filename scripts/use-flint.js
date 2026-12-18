// Switches every Flash game page from Ruffle or WAFlash to Flint, 55GMS's own
// Flash player (https://github.com/55gms/flint):
//
//   node scripts/use-flint.js <55gms/assets commit> [--check]
//
// Flint's release files are in 55gms/assets under lib/flint/<version>/, and
// pages load them pinned to <commit>. Each page keeps its <head> (the save
// agent, the ads SDK, <base>, title, icons, game-parts) without the old
// player's script, stylesheet and setup, and its body becomes one Flint mount
// of the SWF the page played before. The SWF URL is unchanged, so Flint finds
// the saves Ruffle made (same localStorage keys) and imports WAFlash's once.
//
// The shared page, misc/flash/index.html (?swf=), is written from the
// template at the end of this file.
//
// --check writes nothing: it prints each page's old player, SWF and game id.
// A page it cannot map is listed and the script exits 1 without writing any.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gameIdFromLocation } from "../utils/saveRegistry.js";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const MISC = path.join(root, "static/misc");
const VERSION = "1.0.4";

const [commit, flag] = process.argv.slice(2);
if (!/^[0-9a-f]{40}$/.test(commit || "") || (flag && flag !== "--check")) {
  console.error(
    "usage: node scripts/use-flint.js <55gms/assets commit> [--check]",
  );
  process.exit(2);
}
const check = flag === "--check";
const FLINT = `https://cdn.jsdelivr.net/gh/55gms/assets@${commit}/lib/flint/${VERSION}/flint.js`;

// Hollow Knight's pages say "ruffled" but are no Flash game.
const NOT_FLASH = new Set(["hollow-night", "hollow-night-silksong"]);

function pages(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) pages(p, out);
    else if (e.name === "index.html") out.push(p);
  }
  return out;
}

const OLD_PLAYER = /ruffle|waflash/i;

// The page's top-level <head> items, in order. Anything else fails the map.
const TOKEN =
  /\s*(<!--[\s\S]*?-->|<script\b[^>]*>[\s\S]*?<\/script>|<style\b[^>]*>[\s\S]*?<\/style>|<title\b[^>]*>[\s\S]*?<\/title>|<(?:link|meta|base)\b[^>]*>)/y;

function headItems(head) {
  const items = [];
  TOKEN.lastIndex = 0;
  let at = 0;
  while (at < head.length) {
    TOKEN.lastIndex = at;
    const m = TOKEN.exec(head);
    if (!m) {
      if (head.slice(at).trim() === "") break;
      throw new Error(
        `unknown <head> content: ${head.slice(at).trim().slice(0, 60)}`,
      );
    }
    items.push(m[1]);
    at = TOKEN.lastIndex;
  }
  return items;
}

// What the old player brought into <head>; the rest stays.
function oldPlayerItem(item) {
  if (/^<script\b[^>]*\bsrc=/i.test(item))
    return OLD_PLAYER.test(item.match(/\bsrc=("[^"]*"|'[^']*')/i)[1]);
  if (/^<link\b/i.test(item)) return OLD_PLAYER.test(item);
  if (/^<(script|style)\b/i.test(item))
    return /RufflePlayer|ruffle-embed|gameConfig|waflash/i.test(item);
  return false;
}

// The SWF the page played, as the page wrote it (resolved against <base>).
function swfOf(html) {
  const waflash = html.match(/gameConfig\s*=\s*\{\s*swfUrl\s*:\s*"([^"]+)"/);
  if (waflash) return { player: "WAFlash", swf: waflash[1] };
  const waflashBase = html.match(
    /gameConfig\s*=\s*\{\s*swfUrl\s*:\s*new URL\(\s*"([^"]+)"\s*,\s*document\.baseURI\s*\)\.href/,
  );
  if (waflashBase) return { player: "WAFlash", swf: waflashBase[1] };
  const ruffle = [
    ...html.matchAll(
      /player\.load\(\s*new URL\(\s*"([^"]+)"\s*,\s*document\.baseURI\s*\)\.href\s*\)/g,
    ),
  ];
  if (ruffle.length === 1) return { player: "Ruffle", swf: ruffle[0][1] };
  const embed = [...html.matchAll(/<embed\b[^>]*\bsrc="([^"]+\.swf)"/gi)];
  if (embed.length === 1 && /ruffle/i.test(html))
    return { player: "Ruffle", swf: embed[0][1] };
  throw new Error("no single SWF found");
}

// The body must hold only the old player: its container, scripts and embed.
function checkBody(body) {
  const rest = body
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, (s) =>
      /ruffle|waflash|createWaflash|scrollToSubject/i.test(s) ? "" : s,
    )
    .replace(/<\/?(div|canvas|embed)\b[^>]*>/gi, (t) =>
      /^<\/|ruffle|waflash|<embed/i.test(t) ? "" : t,
    )
    .replace(/Playing\.\.\./, "");
  if (rest.trim())
    throw new Error(`unknown <body> content: ${rest.trim().slice(0, 60)}`);
}

function indent(item) {
  return item
    .trim()
    .split("\n")
    .map((l, i) => (i === 0 ? "    " + l.trim() : "  " + l))
    .join("\n");
}

function convert(file) {
  const rel = path.relative(MISC, file);
  const html = fs.readFileSync(file, "utf8");
  const head = html.match(/<head\b[^>]*>([\s\S]*?)<\/head>/i);
  const body = html.match(/<body\b[^>]*>([\s\S]*?)<\/body>/i);
  if (!head || !body) throw new Error("no <head> or <body>");
  const { player, swf } = swfOf(html);
  checkBody(body[1]);
  const kept = headItems(head[1]).filter((i) => !oldPlayerItem(i));
  if (!kept.some((i) => i.includes("/assets/js/save-agent.js")))
    throw new Error("no save agent");
  const gameId = gameIdFromLocation("/misc/" + rel.split(path.sep).join("/"));
  if (!gameId) throw new Error("no game id");
  const page = `<!doctype html>
<html>
  <head>
${kept.map(indent).join("\n")}
    <style>
      html,
      body {
        margin: 0;
        height: 100%;
        background: #000;
        overflow: hidden;
      }
    </style>
  </head>
  <body>
    <div id="flint" style="position: fixed; inset: 0"></div>
    <script type="module">
      import { mount } from "${FLINT}";
      mount(document.getElementById("flint"), {
        swf: ${JSON.stringify(swf)},
        gameId: ${JSON.stringify(gameId)},
      });
    </script>
  </body>
</html>
`;
  return { rel, player, swf, gameId, page };
}

const saves = JSON.parse(
  fs.readFileSync(path.join(root, "static/assets/json/saves.json"), "utf8"),
).games;
const results = [];
const refused = [];
let shared = null;
for (const file of pages(MISC).sort()) {
  const rel = path.relative(MISC, file);
  if (NOT_FLASH.has(rel.split(path.sep)[0])) continue;
  const html = fs.readFileSync(file, "utf8");
  if (
    !/<script\b[^>]*\bsrc="[^"]*(ruffle|waflash)/i.test(html) &&
    !/waflash-player/i.test(html)
  )
    continue;
  if (rel === path.join("flash", "index.html")) {
    shared = {
      rel,
      player: "Ruffle",
      swf: "?swf=",
      gameId: "flash-<swf>",
      page: sharedPage(),
    };
    continue;
  }
  try {
    const r = convert(file);
    if (!saves[r.gameId])
      throw new Error(`game id ${r.gameId} is not in saves.json`);
    results.push(r);
  } catch (err) {
    refused.push({ rel, why: err.message });
  }
}
if (!shared)
  refused.push({
    rel: "flash/index.html",
    why: "not found, or already on Flint (this script runs once)",
  });

const rows = [...results, ...(shared ? [shared] : [])];
for (const r of rows)
  console.log(
    `${r.rel.padEnd(52)} ${r.player.padEnd(8)} ${r.gameId.padEnd(40)} ${r.swf}`,
  );
for (const r of refused) console.log(`REFUSED ${r.rel}: ${r.why}`);
console.log(`${rows.length} pages map, ${refused.length} refused`);
if (refused.length) process.exit(1);
if (!check) {
  for (const r of rows) fs.writeFileSync(path.join(MISC, r.rel), r.page);
  console.log(`wrote ${rows.length} pages`);
}

// The shared ?swf= page. Ruffle loaded these SWFs from their bytes, as
// "movie.swf" next to this page, and named their saves after that address:
// Flint is given the same one as movieUrl.
function sharedPage() {
  // Fancy Pants Adventure's play page, as the catalogue (g.json) links it.
  const fancyPants1 =
    "/misc/play/?title=FancyPants%20Adventure&author=Brad%20Borne&link=flash/index.html%3Fswf%3Dfancypantsadventure.swf";
  return `<!doctype html>
<html>
  <head>
    <script src="/assets/js/save-agent.js?v=4"></script>
    <script
      src="https://cdn.jsdelivr.net/gh/55gms/gms-ads@b995962daa60e71ea2ab3bdaf6e10f8c6853a7fe/embed/dist/sdk.min.js"
      integrity="sha384-TshTwF2bDJgpoZFNenR6Wn1Ldh7BMyNG42LqxG2OTTuBEUk0+Nabn9pIPCWz5AIT"
      crossorigin="anonymous"
      data-game-id="flash"
      data-compat=""
    ></script>
    <!-- Google tag (gtag.js) -->
    <script async src="https://www.googletagmanager.com/gtag/js?id=G-N0LG27M8L8"></script>
    <script>
      window.dataLayer = window.dataLayer || [];
      function gtag() {
        dataLayer.push(arguments);
      }
      gtag("js", new Date());

      gtag("config", "G-N0LG27M8L8");
    </script>

    <title>Flash Player</title>
    <link rel="icon" type="image/x-icon" href="/img/canvas.ico" />
    <style>
      html,
      body {
        margin: 0;
        height: 100%;
        background: #000;
        overflow: hidden;
        font-family: sans-serif;
      }

      #ffd {
        height: 200px;
        width: 400px;
        position: absolute;
        background-color: #dddddd;
        top: 50%;
        left: 50%;
        transform: translate(-50%, -50%);
        text-align: center;
        border-radius: 2px;
        overflow: auto;
        z-index: 5;
      }

      #ffd::before {
        opacity: 0;
        width: 100%;
        height: 0px;
        background-color: #333333;
        content: "Drop File Here";
        position: absolute;
        top: 0px;
        left: 0px;
        z-index: 10;
        display: flex;
        align-items: center;
        justify-content: center;
        font-size: 30px;
        font-weight: bold;
        color: white;
      }

      #ffd.filehover::before {
        opacity: 1;
        height: 100%;
      }

      #ffd.filehover {
        border: 2px dashed #dddddd;
        background-color: #333333;
      }

      input[type="file"] {
        display: none;
      }

      #upload + label {
        border: 1px solid rgb(118, 118, 118);
        border-radius: 2px;
        padding: 4px;
        margin: 10px;
        font-size: 13px;
        background-color: white;
        display: inline-block;
        transition: ease 0.1s;
        user-select: none;
      }

      #upload + label:hover {
        background-color: #eee;
      }
    </style>
  </head>

  <body>
    <div id="flint" style="position: fixed; inset: 0"></div>
    <div id="ffd" style="display: none">
      <input id="upload" type="file" accept=".swf" />
      <label for="upload">Click to open SWF file</label>
      <div>Or Drag and Drop file here</div>
    </div>
    <script type="module">
      import { mount } from "${FLINT}";

      const cdn = "https://cdn.jsdelivr.net/gh/55gms/assets@28f2cc395f1ef1e4b81711e0e99ceab58ce29bb1/misc/flash/swf/";
      // Where Ruffle said these movies came from, so their saves keep their keys.
      const movieUrl = new URL("movie.swf", location.href).href;
      // Links a game opens that should stay on 55GMS.
      const LINKS = {
        "fancy-pants-adventure2.swf": {
          "http://armorgames.com/play/301/fancy-pants-adventures": ${JSON.stringify(fancyPants1)},
        },
      };
      const container = document.getElementById("flint");
      const ffd = document.getElementById("ffd");
      const upload = document.getElementById("upload");

      let handle = null;
      let fileUrl = null; // the blob: URL of an opened file, while it plays

      function stop() {
        if (handle) handle.destroy();
        handle = null;
        if (fileUrl) URL.revokeObjectURL(fileUrl);
        fileUrl = null;
      }

      // A movie that cannot start (a bad address, one that will not download,
      // or not a SWF) gives the file picker back, as the Ruffle page did.
      function start(swf, name, gameId) {
        ffd.style.display = "none";
        ffd.classList.remove("filehover");
        try {
          const mine = mount(container, { swf, movieUrl, gameId, links: LINKS[name] });
          handle = mine;
          mine.ready.catch(() => {
            if (handle !== mine) return;
            stop();
            ffd.style.display = "block";
          });
        } catch {
          stop();
          ffd.style.display = "block";
        }
      }

      function startFile(file) {
        if (!file) return;
        stop();
        fileUrl = URL.createObjectURL(file);
        start(fileUrl, file.name, "");
      }

      upload.onchange = () => {
        const file = upload.files[0];
        // Cleared, so choosing the same file again after a failure starts it.
        upload.value = "";
        startFile(file);
      };
      document.ondragenter = (e) => {
        if (e.dataTransfer.types.includes("Files")) ffd.classList.add("filehover");
      };
      ffd.ondragover = (e) => e.preventDefault();
      ffd.ondrop = (e) => {
        if (!e.dataTransfer.types.includes("Files")) return;
        e.preventDefault();
        startFile(e.dataTransfer.files[0]);
      };

      const name = new URLSearchParams(location.search).get("swf");
      if (name) {
        const swf = /^(https?:)?\\/\\//i.test(name) ? name : cdn + name;
        const gameId = "flash-" + name.replace(/\\.[a-z0-9]+$/i, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
        start(swf, name, gameId);
      } else {
        ffd.style.display = "block";
      }
    </script>
  </body>
</html>
`;
}
