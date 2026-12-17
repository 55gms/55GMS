// Installs yt-dlp at bin/yt-dlp for the music player, or updates the copy
// already there. The server then keeps it current itself (once a day).
//
//   node scripts/setup-yt-dlp.js
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { BUNDLED_YTDLP } from "../services/music/streams.js";

// The standalone builds need no Python.
const ASSETS = {
  "linux-x64": "yt-dlp_linux",
  "linux-arm64": "yt-dlp_linux_aarch64",
  "darwin-x64": "yt-dlp_macos",
  "darwin-arm64": "yt-dlp_macos",
};

if (fs.existsSync(BUNDLED_YTDLP)) {
  const result = spawnSync(BUNDLED_YTDLP, ["-U"], {
    stdio: "inherit",
    timeout: 120_000,
    killSignal: "SIGKILL",
  });
  process.exit(result.status ?? 1);
}

const asset = ASSETS[`${process.platform}-${process.arch}`];
if (!asset) {
  console.error(
    `No yt-dlp build for ${process.platform}-${process.arch}; install yt-dlp yourself and set YTDLP_PATH.`,
  );
  process.exit(1);
}

const url = `https://github.com/yt-dlp/yt-dlp/releases/latest/download/${asset}`;
const response = await fetch(url, { signal: AbortSignal.timeout(120_000) });
if (!response.ok) {
  console.error(`Download failed: ${response.status} ${url}`);
  process.exit(1);
}
fs.mkdirSync(path.dirname(BUNDLED_YTDLP), { recursive: true });
const temp = `${BUNDLED_YTDLP}.download`;
fs.writeFileSync(temp, Buffer.from(await response.arrayBuffer()), {
  mode: 0o755,
});
fs.renameSync(temp, BUNDLED_YTDLP);

const version = spawnSync(BUNDLED_YTDLP, ["--version"], {
  encoding: "utf8",
  timeout: 15_000,
  killSignal: "SIGKILL",
});
if (version.status !== 0) {
  console.error("yt-dlp was downloaded but does not run");
  process.exit(1);
}
console.log(`yt-dlp ${version.stdout.trim()} installed at ${BUNDLED_YTDLP}`);
