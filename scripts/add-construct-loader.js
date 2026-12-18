// Puts the shared loading screen on the Construct 2 and 3 games' pages.
//
//   node scripts/add-construct-loader.js [<folder> ...]
//   node scripts/add-construct-loader.js --measure http://localhost:8080 [<folder> ...]
//
// The first form writes the tags and keeps the sizes already there. The second
// also opens each game on a running copy of the site (STATIC_ROOT=static
// node .), and writes what it downloaded before it started as data-bytes.
// Safe to re-run.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const misc = path.join(root, "static/misc");
// Bump when assets/js/construct-loader.js changes.
const VERSION = 1;
const CONSTRUCT = /scripts\/supportcheck\.js|c2runtime\.js/;
const TAGS =
  /[ \t]*<script src="\/assets\/js\/loader-ui\.js[^>]*><\/script>\n[ \t]*<script src="\/assets\/js\/construct-loader\.js[^>]*><\/script>\n/;

const args = process.argv.slice(2);
const at = args.indexOf("--measure");
const site = at < 0 ? null : args.splice(at, 2)[1];
if (at >= 0 && !site) throw new Error("--measure needs the site's address");

const uiVersion = fs
  .readFileSync(path.join(root, "static/assets/js/loader-ui.js"), "utf8")
  .match(/const VERSION = "(\w+)"/)[1];
const catalogue = JSON.parse(
  fs.readFileSync(path.join(root, "static/assets/json/load/g.json"), "utf8"),
);
const escape = (text) =>
  text.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");

function titleOf(folder) {
  return catalogue.find((game) => game.image?.includes(`/misc/${folder}/`))
    ?.name;
}

function write(file, folder, bytes) {
  const html = fs.readFileSync(file, "utf8");
  const size = bytes ?? html.match(TAGS)?.[0].match(/data-bytes="(\d+)"/)?.[1];
  const title = titleOf(folder);
  const tags =
    `  <script src="/assets/js/loader-ui.js?v=${uiVersion}"></script>\n` +
    `  <script src="/assets/js/construct-loader.js?v=${VERSION}"` +
    (title ? ` data-title="${escape(title)}"` : "") +
    (Number(size) ? ` data-bytes="${size}"` : "") +
    `></script>\n`;
  let next;
  if (TAGS.test(html)) next = html.replace(TAGS, () => tags);
  else {
    // After the ads SDK, the last of the site's own tags, and before <base>.
    const sdk = html.match(/<script\b[^>]*\/gms-ads@[^>]*>\s*<\/script>\n?/);
    if (!sdk) throw new Error("no ads SDK tag: run add-ads-sdk.js first");
    const end = sdk.index + sdk[0].length;
    if (html.slice(0, end).includes("<base"))
      throw new Error("<base> comes before the site's tags");
    next = html.slice(0, end).replace(/\n?$/, "\n") + tags + html.slice(end);
  }
  if (next !== html) fs.writeFileSync(file, next);
}

const folders = (args.length ? args : fs.readdirSync(misc)).filter((folder) => {
  const file = path.join(misc, folder, "index.html");
  return fs.existsSync(file) && CONSTRUCT.test(fs.readFileSync(file, "utf8"));
});

let browser = null;
if (site) {
  const { chromium } = await import("playwright-core");
  const { browserTarget } = await import("./lib/browser.js");
  browser = await chromium.launch(browserTarget());
}

async function measure(folder) {
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    // An engine in a worker downloads out of the page's sight, so a size
    // would count only a sliver of the game: 0 leaves data-bytes out.
    let worker = false;
    page.on("worker", (w) => (worker ||= w.url().includes("workermain")));
    await page.goto(new URL(`/misc/${folder}/index.html`, site).href, {
      waitUntil: "commit",
    });
    const overlay = await page.waitForSelector("#game-loading[data-loaded]", {
      state: "attached",
      timeout: 120000,
    });
    if (worker) return 0;
    return Number(await overlay.getAttribute("data-loaded"));
  } finally {
    await context.close();
  }
}

for (const folder of folders) {
  const file = path.join(misc, folder, "index.html");
  try {
    write(file, folder);
    const bytes = browser ? await measure(folder) : undefined;
    if (bytes !== undefined) write(file, folder, bytes);
    console.log(folder, bytes === undefined ? "" : `${bytes} bytes`);
  } catch (error) {
    process.exitCode = 1;
    console.error(`${folder}: ${error.message.split("\n")[0]}`);
  }
}
await browser?.close();
