import {
  createPrivateKey,
  createPublicKey,
  hkdfSync,
  randomBytes,
  sign,
} from "node:crypto";

// Every PM2 worker must produce the same verification key. Use a separate
// HKDF context from session cookies, scoped tokens and the Music service.
export function createSiteSigner(secret) {
  if (!secret) throw new Error("Site signing is disabled");
  const seed = Buffer.from(
    hkdfSync(
      "sha256",
      secret,
      "55gms:sports:v1",
      "ed25519 request signing",
      32,
    ),
  );
  // RFC 8410 PKCS#8 wrapper for an Ed25519 seed on Node 22.
  const key = createPrivateKey({
    format: "der",
    type: "pkcs8",
    key: Buffer.concat([
      Buffer.from("302e020100300506032b657004220420", "hex"),
      seed,
    ]),
  });
  seed.fill(0);
  return {
    publicKey: createPublicKey(key).export({ format: "jwk" }),
    headers(method, target, range = "") {
      const timestamp = String(Math.floor(Date.now() / 1000));
      const nonce = randomBytes(16).toString("base64url");
      const message = JSON.stringify([
        "55gms:sports:v1",
        method,
        target.pathname + target.search,
        range,
        timestamp,
        nonce,
      ]);
      return {
        "x-sports-time": timestamp,
        "x-sports-nonce": nonce,
        "x-sports-signature": sign(null, Buffer.from(message), key).toString(
          "base64url",
        ),
      };
    },
  };
}
