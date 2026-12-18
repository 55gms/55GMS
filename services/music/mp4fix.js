// Remuxes raw YouTube DASH fragmented MP4 audio (ftyp=dash / moov+mvex+moof,
// such as itag 140) into a standard faststart MP4 container using ffmpeg.
// Raw DASH m4a files carry duration in moov alongside moof fragments, which
// makes browsers (especially WebKit/Safari and some HTML5 <audio> paths) report
// roughly double the track length and play silence after the song ends.
import { spawn } from "node:child_process";
import fsp from "node:fs/promises";

const REMUX_TIMEOUT_MS = 30_000;
const DASH_BRANDS = new Set(["dash", "msdh", "msix"]);

let ffmpegMissing = false;

export function ffmpegPath() {
  return process.env.FFMPEG_PATH || "ffmpeg";
}

async function readBoxHeader(handle, offset, fileSize) {
  if (offset + 8 > fileSize) return null;
  const header = Buffer.alloc(16);
  const { bytesRead } = await handle.read(header, 0, 8, offset);
  if (bytesRead < 8) return null;
  let size = header.readUInt32BE(0);
  const type = header.subarray(4, 8).toString("ascii");
  let headerSize = 8;
  if (size === 1) {
    if (offset + 16 > fileSize) return null;
    const ext = await handle.read(header, 8, 8, offset + 8);
    if (ext.bytesRead < 8) return null;
    size = Number(header.readBigUInt64BE(8));
    headerSize = 16;
  } else if (size === 0) {
    size = fileSize - offset;
  }
  if (!Number.isFinite(size) || size < headerSize || offset + size > fileSize) {
    return null;
  }
  return { size, type, headerSize, end: offset + size };
}

async function ftypIsDash(handle, offset, box) {
  const payloadLen = Math.min(box.size - box.headerSize, 512);
  if (payloadLen < 4) return false;
  const buf = Buffer.alloc(payloadLen);
  const { bytesRead } = await handle.read(
    buf,
    0,
    payloadLen,
    offset + box.headerSize,
  );
  if (bytesRead < 4) return false;
  const major = buf.subarray(0, 4).toString("ascii");
  if (DASH_BRANDS.has(major)) return true;
  // Compatible brands start after major_brand (4) + minor_version (4).
  for (let i = 8; i + 4 <= bytesRead; i += 4) {
    if (DASH_BRANDS.has(buf.subarray(i, i + 4).toString("ascii"))) return true;
  }
  return false;
}

async function moovHasMvex(handle, start, end) {
  let off = start;
  for (let i = 0; i < 64 && off + 8 <= end; i++) {
    const child = await readBoxHeader(handle, off, end);
    if (!child) return false;
    if (child.type === "mvex") return true;
    off = child.end;
  }
  return false;
}

// True when `filePath` is a fragmented / DASH MP4 container (ftyp=dash, sidx,
// moof, or moov containing mvex). Reads only small box headers.
export async function isFragmentedMp4(filePath) {
  let handle;
  try {
    handle = await fsp.open(filePath, "r");
    const { size: fileSize } = await handle.stat();
    if (fileSize < 16) return false;
    let offset = 0;
    let sawMoov = false;
    let sawMdat = false;
    for (let i = 0; i < 32 && offset + 8 <= fileSize; i++) {
      const box = await readBoxHeader(handle, offset, fileSize);
      if (!box) return false;
      if (box.type === "ftyp" && (await ftypIsDash(handle, offset, box))) {
        return true;
      }
      if (box.type === "sidx" || box.type === "moof") return true;
      if (box.type === "moov") {
        if (await moovHasMvex(handle, offset + box.headerSize, box.end)) {
          return true;
        }
        sawMoov = true;
      } else if (box.type === "mdat") {
        sawMdat = true;
      }
      if (sawMoov && sawMdat) return false;
      offset = box.end;
    }
    return false;
  } catch {
    return false;
  } finally {
    await handle?.close().catch(() => {});
  }
}

// Stream-copies `inputPath` into a clean, non-fragmented faststart MP4 at
// `outputPath` (no re-encoding). Returns `{ ok: true, size }` or `{ ok: false }`.
export async function remuxMp4(inputPath, outputPath, maxBytes = Infinity) {
  if (ffmpegMissing) return { ok: false };
  const bin = ffmpegPath();
  const args = [
    "-y",
    "-v",
    "error",
    "-i",
    inputPath,
    "-vn",
    "-c:a",
    "copy",
    "-movflags",
    "+faststart",
    "-f",
    "mp4",
    outputPath,
  ];
  try {
    await new Promise((resolve, reject) => {
      const child = spawn(bin, args, { stdio: ["ignore", "ignore", "pipe"] });
      let err = "";
      const timer = setTimeout(() => child.kill("SIGKILL"), REMUX_TIMEOUT_MS);
      child.stderr.on("data", (d) => (err += d));
      child.on("error", (e) => {
        clearTimeout(timer);
        reject(e);
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        if (code === 0) resolve();
        else
          reject(
            new Error(err.trim().split("\n").pop() || `ffmpeg exited ${code}`),
          );
      });
    });
    const { size } = await fsp.stat(outputPath);
    if (!size || size > maxBytes) {
      await fsp.rm(outputPath, { force: true }).catch(() => {});
      return { ok: false };
    }
    return { ok: true, size };
  } catch (error) {
    await fsp.rm(outputPath, { force: true }).catch(() => {});
    if (error?.code === "ENOENT") {
      if (!ffmpegMissing) {
        ffmpegMissing = true;
        console.warn(
          "music: ffmpeg not found; skipping DASH m4a container fixup",
        );
      }
    } else {
      console.warn(`music: m4a remux failed: ${error.message}`);
    }
    return { ok: false };
  }
}
