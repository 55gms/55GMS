import {
  copyFile,
  readdir,
  readFile,
  rename,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { existsSync } from "node:fs";
import { base64urlXor, randomBytes, walkFiles } from "./util.js";
import { BUILT_MISC } from "./prepare.js";

const CATALOGUE_URL = "/assets/json/load/";

function catalogueDir(outStatic) {
  return path.join(outStatic, "assets", "json", "load");
}

async function catalogueFiles(outStatic) {
  return (await readdir(catalogueDir(outStatic))).filter((f) =>
    f.endsWith(".json"),
  );
}

// The files that may name a catalogue and that later stages rebuild anyway:
// top-level pages, the pages and scripts under the built misc folders, and the
// app scripts directly in assets/js.
async function referenceFiles(outStatic) {
  const files = [];
  for (const entry of await readdir(outStatic)) {
    if (entry.endsWith(".html")) files.push(path.join(outStatic, entry));
  }
  const jsDir = path.join(outStatic, "assets", "js");
  for (const entry of await readdir(jsDir, { withFileTypes: true })) {
    if (entry.isFile() && entry.name.endsWith(".js"))
      files.push(path.join(jsDir, entry.name));
  }
  for (const folder of BUILT_MISC) {
    const dir = path.join(outStatic, "misc", folder);
    if (!existsSync(dir)) continue; // no static/misc in the CI checkout
    for await (const file of walkFiles(dir)) {
      if (/\.(?:html|js)$/.test(file)) files.push(file);
    }
  }
  return files;
}

// Gives every catalogue a random file name for this build and points the pages
// and scripts at it, so `/assets/json/load/g.json` never appears in a built
// page or request. Runs before the javascript stage, while the references are
// still plain strings. Returns { "g.json": "<random>.json", ... }.
export async function renameCatalogues(outStatic) {
  const dir = catalogueDir(outStatic);
  const names = {};
  const used = new Set();
  for (const name of await catalogueFiles(outStatic)) {
    let renamed;
    do renamed = `${randomBytes(8).toString("hex")}.json`;
    while (used.has(renamed));
    used.add(renamed);
    names[name] = renamed;
  }

  const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = (name) =>
    new RegExp(`${escape(CATALOGUE_URL + name)}(?![\\w.-])`, "g");
  let rewritten = 0;
  for (const file of await referenceFiles(outStatic)) {
    const src = await readFile(file, "utf8");
    if (!src.includes(CATALOGUE_URL)) continue;
    let out = src;
    for (const [name, renamed] of Object.entries(names)) {
      out = out.replace(pattern(name), () => {
        rewritten++;
        return CATALOGUE_URL + renamed;
      });
    }
    for (const name of Object.keys(names)) {
      if (pattern(name).test(out)) {
        throw new Error(
          `[build] ${path.relative(outStatic, file)} still names ${name}`,
        );
      }
    }
    if (out !== src) await writeFile(file, out);
  }
  if (!rewritten)
    throw new Error("[build] no catalogue reference found to rename");

  for (const [name, renamed] of Object.entries(names)) {
    await rename(path.join(dir, name), path.join(dir, renamed));
  }
  return names;
}

// Copies each encoded catalogue to the name the previous build gave it, so a
// script cached from that build still finds its catalogue for one more build.
// Every file carries its own key, so the new contents read fine under the old
// name. `previous` is the last build's map, or null for a build before names
// were random (its scripts fetched the plain names).
export async function aliasPreviousCatalogues(outStatic, names, previous) {
  const dir = catalogueDir(outStatic);
  const aliases = [];
  for (const [name, renamed] of Object.entries(names)) {
    const old = previous ? previous[name] : name;
    if (!old || old === renamed || !/^[\w-]+\.json$/.test(old)) continue;
    await copyFile(path.join(dir, renamed), path.join(dir, old));
    aliases.push(old);
  }
  return aliases;
}

// The readers' decode, reproduced here so the build fails rather than ship a
// catalogue the browser cannot read.
function decodeLikeReader(b64url) {
  const raw = Buffer.from(b64url, "base64url");
  const out = Buffer.alloc(raw.length - 16);
  for (let i = 0; i < out.length; i++) out[i] = raw[i + 16] ^ raw[i % 16];
  return out;
}

export async function encodeCatalogue(outStatic, catalogueKey) {
  const dir = catalogueDir(outStatic);
  for (const entry of await catalogueFiles(outStatic)) {
    const file = path.join(dir, entry);
    const plain = await readFile(file); // Buffer
    const encoded = base64urlXor(plain, catalogueKey);
    if (!decodeLikeReader(encoded).equals(plain)) {
      throw new Error(`[build] catalogue round-trip failed for ${entry}`);
    }
    if (encoded[0] === "[" || encoded[0] === "{") {
      throw new Error(
        `[build] encoded ${entry} starts with a JSON char — readers would treat it as plaintext`,
      );
    }
    await writeFile(file, encoded); // same path, plaintext overwritten
  }
}
