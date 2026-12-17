import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { brotliCompress, constants, gzip } from "node:zlib";
import accepts from "accepts";

const gzipAsync = promisify(gzip);
const brotliAsync = promisify(brotliCompress);
const MAX_FILES = 64;
const MAX_BYTES = 128 * 1024;
const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
};

// Only fixed page names and single filenames in the public JS/CSS folders
// are eligible. Leave all other paths and HTTP preconditions to sendFile.
const PUBLIC_FILE = /^(?:[\w-]+\.html|(?:js|css)\/[\w-][\w.-]*\.(?:js|css))$/;

function sameFile(a, b) {
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.mtimeMs === b.mtimeMs &&
    a.ctimeMs === b.ctimeMs
  );
}

async function load(file, info) {
  const data = await readFile(file);
  // A deploy may have swapped dist/current between stat and readFile.
  if (!sameFile(info, await stat(file))) return null;
  return {
    data,
    headers: {
      "Content-Type": TYPES[path.extname(file)],
      "Accept-Ranges": "bytes",
      "Last-Modified": info.mtime.toUTCString(),
      // Match @fastify/send so conditional requests use the same validator.
      ETag: `W/"${info.size.toString(16)}-${info.mtime.getTime().toString(16)}"`,
    },
  };
}

async function representation(cached, req) {
  const { data } = cached;
  if (data.length >= 1024 && req.headers["accept-encoding"]) {
    const encoding = accepts(req.raw).encodings(
      "br",
      "gzip",
      "deflate",
      "identity",
    );
    if (encoding === "gzip") {
      cached.gzip ??= gzipAsync(data);
      return { body: await cached.gzip, encoding };
    }
    if (encoding === "br") {
      cached.br ??= brotliAsync(data, {
        params: { [constants.BROTLI_PARAM_QUALITY]: 4 },
      });
      return { body: await cached.br, encoding };
    }
  }
  // The existing compression middleware still handles deflate.
  return { body: data };
}

// Cache public bytes only. Recheck the lexical path on every request and
// compute Cache-Control separately for each request's asset version.
export function createPublicFileSender(setHeaders) {
  const files = new Map();
  return async function sendPublicFile(req, reply, file, root) {
    const h = req.headers;
    if (
      req.method !== "GET" ||
      h.range ||
      h["if-match"] ||
      h["if-none-match"] ||
      h["if-modified-since"] ||
      h["if-unmodified-since"] ||
      !PUBLIC_FILE.test(file)
    ) {
      return reply.sendFile(file, root);
    }

    const filename = path.join(root, file);
    let entry;
    let cached;
    let result;
    try {
      const info = await stat(filename);
      if (!info.isFile() || info.size > MAX_BYTES)
        return reply.sendFile(file, root);

      entry = files.get(filename);
      files.delete(filename);
      if (!entry || !sameFile(info, entry.info)) {
        // Concurrent requests share the same read and compression promises.
        entry = { info, ready: load(filename, info) };
      }
      if (files.size >= MAX_FILES) files.delete(files.keys().next().value);
      files.set(filename, entry);
      cached = await entry.ready;
      if (!cached) {
        if (files.get(filename) === entry) files.delete(filename);
        return reply.sendFile(file, root);
      }
      result = await representation(cached, req);
    } catch {
      if (files.get(filename) === entry) files.delete(filename);
      return reply.sendFile(file, root);
    }

    reply.headers(cached.headers);
    if (result.encoding) reply.header("Content-Encoding", result.encoding);
    setHeaders(reply, filename);
    return reply.send(result.body);
  };
}
