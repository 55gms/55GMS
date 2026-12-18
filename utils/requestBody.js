import { pipeline } from "node:stream";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";

const DECODERS = {
  gzip: createGunzip,
  "x-gzip": createGunzip,
  deflate: createInflate,
  br: createBrotliDecompress,
};

// A Fastify preParsing hook: replaces a compressed JSON request body with its
// decompressed stream. Fastify checks Content-Length against
// receivedEncodedLength (the bytes on the wire) and bodyLimit against both
// sizes, so a small body cannot expand without limit.
export function decompressBody(req, res, payload, done) {
  const encoding = String(req.headers["content-encoding"] || "identity")
    .trim()
    .toLowerCase();
  if (
    encoding === "identity" ||
    !/^application\/json\b/i.test(req.headers["content-type"] || "")
  )
    return done(null, payload);
  const decoder = DECODERS[encoding];
  if (!decoder) {
    const error = new Error("Unsupported Content-Encoding");
    error.statusCode = 415;
    return done(error);
  }
  const body = decoder();
  body.receivedEncodedLength = 0;
  payload.on("data", (chunk) => {
    body.receivedEncodedLength += chunk.length;
  });
  pipeline(payload, body, () => {});
  done(null, body);
}
