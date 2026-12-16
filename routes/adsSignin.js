import express from "express";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import defaultAccounts from "../services/accounts.js";
import { loadAdsSigninKey, signAdsAssertion } from "../utils/adsAssertion.js";
import { readSession } from "../utils/sessionToken.js";

// "Sign in to 55GMS Ads" (gms-ads, the ad server). The ad server sends the
// player to /ads/authorize?state=…&return=<its callback>; a signed-in player
// confirms on a consent page, and is sent back to the callback with a
// one-minute Ed25519 assertion (utils/adsAssertion.js).
//
// The session cookie is scoped to /api and SameSite=Strict
// (utils/sessionToken.js), so it is never sent to /ads/authorize, nor on a
// navigation that another site started. /ads/authorize therefore only checks
// its parameters and hands over, from a page on this site, to
// /api/ads/authorize, which receives the cookie and does the real work: the
// consent page (GET) and the confirm (POST, a same-origin form).

const STATE_PATTERN = /^[A-Za-z0-9_-]{16,128}$/;
const CONFIRM_TTL_MINUTES = 5;
const ENTRY_PATH = "/ads/authorize";
const API_PATH = "/api/ads/authorize";

// ADS_ADVERTISER_CALLBACKS: comma-separated absolute http(s) URLs. A `return`
// must equal one entry exactly, as written.
function parseCallbacks(value = process.env.ADS_ADVERTISER_CALLBACKS) {
  const callbacks = new Set();
  for (const entry of String(value || "").split(",")) {
    const callback = entry.trim();
    if (!callback) continue;
    let url;
    try {
      url = new URL(callback);
    } catch {
      url = null;
    }
    if (!url || (url.protocol !== "https:" && url.protocol !== "http:")) {
      console.warn(
        `[ads-signin] ignoring callback that is not an http(s) URL: ${callback}`,
      );
      continue;
    }
    callbacks.add(callback);
  }
  return callbacks;
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

// The allowlisted callback with these query parameters set. Built from the
// allowlist entry itself, never from anything else in the request.
function callbackUrl(callback, params) {
  const url = new URL(callback);
  for (const [name, value] of Object.entries(params)) {
    url.searchParams.set(name, value);
  }
  return url.href;
}

function confirmSignature(uuid, state, callback, expMinute, secret) {
  return createHmac("sha256", secret)
    .update(`${uuid}|${state}|${callback}|${expMinute}`)
    .digest("base64url");
}

// The consent form's proof that this page was shown to this account for this
// state and callback. The expiry minute is carried in the token and covered
// by the HMAC: "<expMinute>.<hmac>", good until the end of that minute, so
// from five to six minutes after the page was shown.
function createConfirmToken(uuid, state, callback, secret, now = Date.now()) {
  const expMinute = Math.floor(now / 60000) + CONFIRM_TTL_MINUTES;
  return `${expMinute}.${confirmSignature(uuid, state, callback, expMinute, secret)}`;
}

function verifyConfirmToken(
  token,
  uuid,
  state,
  callback,
  secret,
  now = Date.now(),
) {
  if (typeof token !== "string" || token.length > 128) return false;
  const match = /^(\d{1,12})\.([A-Za-z0-9_-]{43})$/.exec(token);
  if (!match) return false;

  const expMinute = Number(match[1]);
  const minute = Math.floor(now / 60000);
  if (expMinute < minute || expMinute > minute + CONFIRM_TTL_MINUTES) {
    return false;
  }

  const expected = Buffer.from(
    confirmSignature(uuid, state, callback, expMinute, secret),
  );
  const received = Buffer.from(match[2]);
  return (
    expected.length === received.length && timingSafeEqual(expected, received)
  );
}

// Headers for every answer here: never framed (the consent click must be the
// player's own), never cached, no scripts but our own nonce, and no referrer
// carrying the state elsewhere.
function setPageHeaders(res, nonce) {
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader(
    "Content-Security-Policy",
    `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; img-src 'self'; frame-ancestors 'none'; base-uri 'none'`,
  );
}

function page(res, status, nonce, title, body) {
  res.status(status).type("html").send(`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="robots" content="noindex" />
<title>${escapeHtml(title)} | 55GMS</title>
<link rel="icon" type="image/x-icon" href="/img/favicon.ico" />
<style nonce="${nonce}">
  body { margin: 0; min-height: 100vh; display: grid; place-items: center;
    background: #0d0d10; color: #f2f2f5;
    font: 16px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; }
  main { width: min(420px, calc(100vw - 32px)); padding: 28px;
    border-radius: 16px; background: #17171c; border: 1px solid #2a2a33; }
  h1 { margin: 0 0 8px; font-size: 1.3rem; }
  p { margin: 0 0 20px; color: #b4b4c0; }
  .handle { color: #f2f2f5; font-weight: 600; }
  .actions { display: flex; gap: 12px; }
  button, .button { flex: 1; padding: 10px 16px; border-radius: 10px;
    font: inherit; font-weight: 600; text-align: center; cursor: pointer;
    text-decoration: none; border: 1px solid #2a2a33; }
  button { background: #f2f2f5; color: #0d0d10; border-color: #f2f2f5; }
  .button { background: transparent; color: #f2f2f5; }
</style>
</head>
<body>
<main>
${body}
</main>
</body>
</html>`);
}

function errorPage(res, status, message) {
  page(
    res,
    status,
    res.locals.adsNonce,
    "Sign in to 55GMS Ads",
    `<h1>Can't sign in to 55GMS Ads</h1>
<p>${escapeHtml(message)}</p>
<div class="actions"><a class="button" href="/">Back to 55GMS</a></div>`,
  );
}

export function createAdsSigninRouter({ accounts = defaultAccounts } = {}) {
  // Parsed once, at startup: a bad key fails the boot.
  loadAdsSigninKey();
  const callbacks = parseCallbacks();
  if (callbacks.size === 0) {
    console.warn(
      "[ads-signin] ADS_ADVERTISER_CALLBACKS is empty; every sign-in is refused",
    );
  }

  const router = express.Router();

  router.use([ENTRY_PATH, API_PATH], (req, res, next) => {
    res.locals.adsNonce = randomBytes(16).toString("base64");
    setPageHeaders(res, res.locals.adsNonce);
    next();
  });

  // The state and return of a request, if both are acceptable; else answers
  // with the 400 page and returns null.
  function readRequest(req, res, source) {
    const state = source?.state;
    const callback = source?.return;
    if (typeof callback !== "string" || !callbacks.has(callback)) {
      errorPage(res, 400, "This sign-in link is not for 55GMS Ads.");
      return null;
    }
    if (typeof state !== "string" || !STATE_PATTERN.test(state)) {
      errorPage(
        res,
        400,
        "This sign-in link is broken. Start again from 55GMS Ads.",
      );
      return null;
    }
    return { state, callback };
  }

  // Where this request comes back to after login or choosing a handle.
  function apiPathFor({ state, callback }) {
    return `${API_PATH}?${new URLSearchParams({ state, return: callback })}`;
  }

  // The signed-in account, or null after sending the player where they must
  // go first: the login page, or the handle chooser.
  async function signedInUser(req, res, request) {
    const session = readSession(req);
    const user =
      session && typeof session.uuid === "string"
        ? await accounts.getUserByUuid(session.uuid)
        : null;
    if (!user) {
      res.redirect(
        302,
        `/login?next=${encodeURIComponent(apiPathFor(request))}`,
      );
      return null;
    }
    if (user.handlePending) {
      res.redirect(
        302,
        `/choose-handle?next=${encodeURIComponent(apiPathFor(request))}`,
      );
      return null;
    }
    return user;
  }

  // Entry point named in gms-ads' GMS_SIGNIN_URL. It cannot see the session
  // (see the top of this file), so a page on this site moves on to the API
  // path, where the cookie is sent.
  router.get(ENTRY_PATH, (req, res) => {
    const request = readRequest(req, res, req.query);
    if (!request) return;

    const nonce = res.locals.adsNonce;
    const target = apiPathFor(request);
    page(
      res,
      200,
      nonce,
      "Sign in to 55GMS Ads",
      `<h1>Sign in to 55GMS Ads</h1>
<p>Taking you to 55GMS…</p>
<div class="actions"><a class="button" href="${escapeHtml(target)}">Continue</a></div>
<script nonce="${nonce}">location.replace(${JSON.stringify(target).replace(/</g, "\\u003c")});</script>`,
    );
  });

  router.get(API_PATH, async (req, res) => {
    const request = readRequest(req, res, req.query);
    if (!request) return;

    try {
      const user = await signedInUser(req, res, request);
      if (!user) return;

      const secret = process.env.ADMIN_TOKEN_SECRET;
      const confirm = createConfirmToken(
        String(user.uuid),
        request.state,
        request.callback,
        secret,
      );
      const cancel = callbackUrl(request.callback, {
        error: "access_denied",
        state: request.state,
      });

      const nonce = res.locals.adsNonce;
      page(
        res,
        200,
        nonce,
        "Sign in to 55GMS Ads",
        `<h1>Sign in to 55GMS Ads as <span class="handle">@${escapeHtml(user.username)}</span>?</h1>
<p>55GMS Ads will learn your handle and account ID. It never sees your password.</p>
<form method="post" action="${escapeHtml(API_PATH)}">
<input type="hidden" name="state" value="${escapeHtml(request.state)}" />
<input type="hidden" name="return" value="${escapeHtml(request.callback)}" />
<input type="hidden" name="confirm" value="${escapeHtml(confirm)}" />
<div class="actions">
<a class="button" href="${escapeHtml(cancel)}">Cancel</a>
<button type="submit">Continue</button>
</div>
</form>`,
      );
    } catch (error) {
      console.error("[ads-signin] consent failed:", error);
      errorPage(res, 500, "Something went wrong. Try again in a moment.");
    }
  });

  // The consent form. The session cookie is SameSite=Strict and the confirm
  // token is bound to this account, state and callback, so another site
  // cannot submit it for the player.
  router.post(API_PATH, async (req, res) => {
    const request = readRequest(req, res, req.body);
    if (!request) return;

    try {
      const user = await signedInUser(req, res, request);
      if (!user) return;

      const uuid = String(user.uuid);
      if (
        !verifyConfirmToken(
          req.body.confirm,
          uuid,
          request.state,
          request.callback,
          process.env.ADMIN_TOKEN_SECRET,
        )
      ) {
        errorPage(
          res,
          400,
          "This sign-in page expired. Start again from 55GMS Ads.",
        );
        return;
      }

      const code = signAdsAssertion({
        uuid,
        handle: user.username,
        state: request.state,
      });
      res.redirect(
        302,
        callbackUrl(request.callback, { code, state: request.state }),
      );
    } catch (error) {
      console.error("[ads-signin] sign-in failed:", error);
      errorPage(res, 500, "Something went wrong. Try again in a moment.");
    }
  });

  return router;
}
