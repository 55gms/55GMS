import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { walkFiles } from "./util.js";

// Pinned separately: the proxy bundles carry their package version and the
// game SDKs are third-party files, so neither takes the per-build token.
const EXEMPT = /^\/assets\/(?:lib\/vendor-|js\/sdks\/)/;

// A reference to an /assets/*.js or *.css file, or one of the movie pages'
// (/misc/media/, which the build also copies), with its query string if any.
//  - the path is lazy and must end at a real extension boundary, so
//    `/assets/json/load/g.json` and `/assets/js/a.js.map` are not mistaken for
//    a `.js` reference (a greedy match would backtrack into `g.js` + `on`);
//  - `<>` end the path and the query, so a tag boundary is never swallowed;
//  - the query may not end in sentence punctuation, so a reference that ends
//    a comment sentence (`... /assets/js/x.js.`) keeps its full stop outside.
const REF =
  /(\/(?:assets|misc\/media)\/[^\s"'`()<>?#]+?\.(?:js|css))(?![\w-]|\.\w)(\?[^\s"'`()<>#]*[^\s"'`()<>#.,;:])?/g;

export async function versionAssets(outStatic, assetVersion) {
  if (!/^[\w.-]+$/.test(assetVersion ?? "")) {
    throw new Error(`[build] invalid assetVersion: ${assetVersion}`);
  }
  // Put the token in the path, not the query: Bunny pull zones (*.b-cdn.net)
  // ignore query strings in their cache key, so ?v= changes still served the
  // previous build's 1-year-cached JS/CSS.
  const marker = `/v/${assetVersion}/`;
  const jsDir = path.join(outStatic, "assets", "js");

  // Built pages anywhere in the tree, plus the app scripts directly in
  // assets/js (not the vendored SDKs below it). walkFiles does not follow the
  // misc/img symlinks.
  const targets = [];
  for await (const f of walkFiles(outStatic)) {
    if (
      f.endsWith(".html") ||
      (f.endsWith(".js") && path.dirname(f) === jsDir)
    ) {
      targets.push(f);
    }
  }

  let found = 0;
  let rewritten = 0;
  let verified = 0;
  for (const f of targets) {
    const rel = path.relative(outStatic, f);
    const src = await readFile(f, "utf8");

    for (const m of src.matchAll(REF)) {
      if (!EXEMPT.test(m[1])) found++;
    }

    // Any existing query is an old cache-buster (`?v=7`, `?betav3`); it is
    // dropped now that the version lives in the path.
    const out = src.replace(REF, (whole, url) => {
      if (EXEMPT.test(url)) return whole;
      rewritten++;
      return url.replace(
        /^\/(assets|misc\/media)\/(?:v\/[\w.-]+\/)?/,
        `/$1${marker}`,
      );
    });
    if (out !== src) await writeFile(f, out);

    // Guard: re-scan what was written. Every non-exempt reference must now
    // carry our path prefix with no leftover query string.
    for (const m of out.matchAll(REF)) {
      if (EXEMPT.test(m[1])) continue;
      if (
        !["/assets", "/misc/media"].some((dir) =>
          m[1].startsWith(dir + marker),
        ) ||
        m[2]
      ) {
        throw new Error(`[build] un-versioned asset ref in ${rel}: ${m[0]}`);
      }
      verified++;
    }
  }

  if (found !== rewritten || found !== verified) {
    throw new Error(
      `[build] asset-version count mismatch: found ${found}, rewrote ${rewritten}, verified ${verified}`,
    );
  }
  console.log(
    `[build] versioned ${rewritten} asset references with ${marker} in ${targets.length} files`,
  );
}
