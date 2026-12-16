import { createRequire } from "node:module";
import { basename, dirname, join } from "node:path";
import { getStaticCacheControl } from "./httpPerformance.js";

const require = createRequire(import.meta.url);
const packageDir = (name) => dirname(require.resolve(name));

// The transport bundle is published under a neutral URL: the browser never
// requests a path that names the package it came from, and nothing else in
// that package directory is reachable. The other proxy bundles load from
// jsDelivr; see scripts/build-proxy-cdn.js.
export const proxyAssetFiles = {
  "/assets/lib/vendor-net.js": join(
    packageDir("@mercuryworkshop/epoxy-transport"),
    "index.js",
  ),
};

export function mountProxyAssets(app) {
  for (const [route, file] of Object.entries(proxyAssetFiles)) {
    app.get(route, (req, res) =>
      res
        .header("Cache-Control", getStaticCacheControl(file))
        .sendFile(basename(file), dirname(file)),
    );
  }
}
