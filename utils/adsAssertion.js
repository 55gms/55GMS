import { createPrivateKey, randomUUID, sign } from "node:crypto";

// "Sign in to 55GMS Ads": the assertion 55GMS hands the ad server (gms-ads)
// once a signed-in player confirms. It is signed with Ed25519, so the ad
// server holds only the public key and a leak there cannot forge a login.
//
// Token: base64url(JSON payload) + "." + base64url(Ed25519 signature over
// the first part's ASCII bytes). gms-ads verifies exactly this shape.
export const ADS_ASSERTION_ISSUER = "55gms";
export const ADS_ASSERTION_AUDIENCE = "gms-ads";
export const ADS_ASSERTION_TTL_SECONDS = 60;

let cachedKey = null;

// Reads ADS_SIGNIN_PRIVATE_KEY (a PKCS8 PEM; "\n" escapes are allowed so it
// fits on one line of .env) once, and throws if it is not an Ed25519 key.
// index.js calls this at startup through createAdsSigninRouter, so a bad key
// stops the boot instead of failing the first sign-in.
export function loadAdsSigninKey(pem = process.env.ADS_SIGNIN_PRIVATE_KEY) {
  if (cachedKey) return cachedKey;
  if (typeof pem !== "string" || !pem.trim()) {
    throw new Error("ADS_SIGNIN_PRIVATE_KEY is not set");
  }
  const key = createPrivateKey({
    key: pem.replace(/\\n/g, "\n").trim(),
    format: "pem",
  });
  if (key.asymmetricKeyType !== "ed25519") {
    throw new Error("ADS_SIGNIN_PRIVATE_KEY must be an Ed25519 private key");
  }
  cachedKey = key;
  return key;
}

// `now` is in milliseconds (Date.now()); iat and exp are whole seconds.
export function signAdsAssertion({ uuid, handle, state, now = Date.now() }) {
  const iat = Math.floor(now / 1000);
  const payload = {
    iss: ADS_ASSERTION_ISSUER,
    aud: ADS_ASSERTION_AUDIENCE,
    sub: uuid,
    handle,
    state,
    iat,
    exp: iat + ADS_ASSERTION_TTL_SECONDS,
    jti: randomUUID(),
  };
  const payloadPart = Buffer.from(JSON.stringify(payload)).toString(
    "base64url",
  );
  const signature = sign(
    null,
    Buffer.from(payloadPart),
    loadAdsSigninKey(),
  ).toString("base64url");
  return `${payloadPart}.${signature}`;
}
