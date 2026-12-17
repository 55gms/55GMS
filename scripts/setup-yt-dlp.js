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

function checkVersion(binPath) {
  const result = spawnSync(binPath, ["--version"], {
    encoding: "utf8",
    timeout: 15_000,
    killSignal: "SIGKILL",
  });
  if (result.error || result.status !== 0) return null;
  return result.stdout.trim() || "unknown";
}

if (fs.existsSync(BUNDLED_YTDLP)) {
  if (checkVersion(BUNDLED_YTDLP)) {
    const stageDir = fs.mkdtempSync(
      path.join(path.dirname(BUNDLED_YTDLP), ".yt-dlp-update-"),
    );
    const staged = path.join(stageDir, "yt-dlp");
    try {
      fs.copyFileSync(BUNDLED_YTDLP, staged);
      fs.chmodSync(staged, 0o755);
      const result = spawnSync(staged, ["-U"], {
        stdio: "inherit",
        timeout: 120_000,
        killSignal: "SIGKILL",
      });
      if (result.error || result.status !== 0) {
        console.error(
          "yt-dlp update failed or timed out; keeping existing copy",
        );
        process.exitCode = result.status ?? 1;
      } else if (!checkVersion(staged)) {
        console.error(
          "yt-dlp update produced a binary that does not run; keeping existing copy",
        );
        process.exitCode = 1;
      } else {
        fs.chmodSync(staged, 0o755);
        fs.renameSync(staged, BUNDLED_YTDLP);
        process.exitCode = 0;
      }
    } finally {
      fs.rmSync(stageDir, { recursive: true, force: true });
    }
    process.exit(process.exitCode ?? 1);
  }
  console.warn("existing yt-dlp does not run; reinstalling");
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
const temp = `${BUNDLED_YTDLP}.download.${process.pid}`;
try {
  fs.writeFileSync(temp, Buffer.from(await response.arrayBuffer()), {
    mode: 0o755,
  });
  fs.chmodSync(temp, 0o755);
  const version = checkVersion(temp);
  if (!version) {
    console.error("yt-dlp was downloaded but does not run");
    fs.rmSync(temp, { force: true });
    process.exit(1);
  }
  fs.renameSync(temp, BUNDLED_YTDLP);
  console.log(`yt-dlp ${version} installed at ${BUNDLED_YTDLP}`);
} catch (error) {
  fs.rmSync(temp, { force: true });
  throw error;
}
