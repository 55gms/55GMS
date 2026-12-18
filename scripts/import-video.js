// Convert one local source file to the same layout used by the CDN relay.
import "dotenv/config";
import { titlePath } from "../utils/videoTitle.js";
import { spawn } from "node:child_process";
import { link, mkdir, mkdtemp, realpath, rm, stat } from "node:fs/promises";
import path from "node:path";

const [source, title, ...extra] = process.argv.slice(2);
const directory = process.env.VIDEO_LIBRARY_DIR;
if (!directory || extra.length || !titlePath.test(title)) {
  throw new Error(
    "Set VIDEO_LIBRARY_DIR and pass a local input file followed by movie/ID or tv/ID/SEASON/EPISODE",
  );
}
const input = await realpath(source);
if (!(await stat(input)).isFile())
  throw new Error("Expected a local video file");
const output = path.resolve(directory, title + ".mp4");
const parent = path.dirname(output);
await mkdir(parent, { recursive: true });
const temp = await mkdtemp(path.join(parent, ".import-"));
const encoded = path.join(temp, "video.mp4");
try {
  await new Promise((resolve, reject) => {
    const child = spawn(
      "ffmpeg",
      [
        "-nostdin",
        "-v",
        "error",
        "-protocol_whitelist",
        "file",
        "-i",
        input,
        "-map",
        "0:V:0",
        "-map",
        "0:a:0?",
        "-c:v",
        "libx264",
        "-pix_fmt",
        "yuv420p",
        "-vf",
        "pad=ceil(iw/2)*2:ceil(ih/2)*2",
        "-c:a",
        "aac",
        "-movflags",
        "+faststart",
        encoded,
      ],
      { stdio: "inherit" },
    );
    child.once("error", reject);
    child.once("exit", (code) =>
      code === 0 ? resolve() : reject(new Error("Video conversion failed")),
    );
  });
  // Publish only completed files, without overwriting an existing title.
  await link(encoded, output);
  console.log(output);
} finally {
  await rm(temp, { recursive: true, force: true });
}
