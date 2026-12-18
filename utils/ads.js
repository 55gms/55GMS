import path from "node:path";
import { fileURLToPath } from "node:url";
import { createAdsRouter } from "./ads-edge/index.js";
import { readSession } from "./sessionToken.js";

const rootDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

// Serves 55GMS Ads (the gms-ads server) from this origin under /_ads, so the
// same embed works on every domain the site is reached through. Mounted ahead
// of the body parsers because the router reads request bodies itself.
//
// The same router also answers under /api/_ads, where the session cookie
// (path /api) reaches it: play pages send video and rewarded calls there, so
// the edge knows who is Premium. Premium may skip a rewarded ad after 5 s and
// keep the reward; the ad server decides that from what resolveViewer says.
export function mountAds(app, { accounts = false } = {}) {
  const adServerUrl = process.env.ADS_SERVER_URL;
  const apiKey = process.env.ADS_API_KEY;
  if (!adServerUrl || !apiKey) {
    console.warn(
      "ADS_SERVER_URL or ADS_API_KEY is not set. 55GMS Ads are disabled.",
    );
    return null;
  }

  const router = createAdsRouter({
    adServerUrl,
    apiKey,
    secret: process.env.ADS_EDGE_SECRET,
    // Unsent stats survive restarts here. Each pm2 cluster worker keeps its
    // own folder, because a spool holds one process's counters and instance ID.
    spoolDir: path.join(
      process.env.ADS_SPOOL_DIR || path.join(rootDir, ".ads-spool"),
      `worker-${process.env.NODE_APP_INSTANCE || 0}`,
    ),
    resolveViewer: accounts ? resolveViewer : null,
  });
  // Keep the stream untouched for the bundled edge, which reads JSON itself.
  app.register(async function adsRoutes(ads) {
    ads.removeAllContentTypeParsers();
    ads.addContentTypeParser("*", (req, stream, done) => done(null, stream));
    for (const prefix of ["/_ads", "/api/_ads"]) {
      ads.all(prefix + "/*", { config: { cors: false } }, (req, res) => {
        const raw = req.raw;
        raw.url = raw.url.slice(prefix.length);
        res.hijack();
        const pathname = raw.url.split("?", 1)[0];
        if (isLocalhost(raw)) {
          if (pathname === "/i") return res.raw.writeHead(204).end();
          if (pathname === "/serve") raw.headers.host = LOCAL_AD_DOMAIN;
        }
        if (skipGoogle(raw, res.raw)) return;
        router(raw, res.raw);
      });
    }
  });
  return router;
}

const PREMIUM_TTL_MS = 60 * 1000;
const PREMIUM_CACHE_MAX = 10000;
const premiumCache = new Map(); // uuid -> { premium, at }

// The viewer for the edge: the signed-in account and whether it is Premium,
// or null for a signed-out visitor. Only the session (cookie or
// X-GMS-Session header) counts, never anything the page claims. A Premium
// account that turned Audio ads on in Settings voluntarily gives up its
// ad-free exemption for that audio session request (X-GMS-Audio-Ads: 1).
// A lookup that fails is treated as signed out and not cached.
async function resolveViewer(req) {
  const uuid = readSession(req)?.uuid;
  if (!uuid) return null;
  if (
    req.headers["x-gms-audio-ads"] === "1" &&
    String(req.url || "").split("?", 1)[0] === "/v/session"
  ) {
    return { userId: uuid, premium: false };
  }
  const now = Date.now();
  const cached = premiumCache.get(uuid);
  if (cached && now - cached.at < PREMIUM_TTL_MS) {
    return { userId: uuid, premium: cached.premium };
  }
  try {
    // Loaded on the first signed-in request, as the account routes load it
    // only when accounts are on.
    const accounts = (await import("../services/accounts.js")).default;
    const found = await accounts.isPremium(uuid);
    const premium = Boolean(found?.premium);
    if (premiumCache.size >= PREMIUM_CACHE_MAX) premiumCache.clear();
    premiumCache.set(uuid, { premium, at: now });
    return { userId: uuid, premium };
  } catch (error) {
    console.warn("[ads] premium check failed:", error.message);
    return null;
  }
}

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

// The edge only serves to a DNS name with a dot, so a local run shows no ads.
// A request made to this machine by a loopback name is served as this stand-in
// domain instead. Nothing it does is counted: its impressions are dropped
// here, and its clicks still redirect but fail the edge's same-domain check,
// so local testing never reaches the ad server's stats or budgets.
const LOCAL_AD_DOMAIN = "dev.localhost";

function isLocalhost(req) {
  const host = String(req.headers.host || "")
    .toLowerCase()
    .replace(/:\d+$/, "");
  return LOCAL_HOSTS.has(host);
}

// Bunny pull zones (*.b-cdn.net) reach this server with Host: 55gms.com, so
// the edge would give them Google ads, which are not approved there. script.js
// points the embed at /_ads/no-google on those hosts instead. That prefix is
// stripped here, and every /serve under it is answered as a fallback, which
// the edge fills with campaigns only.
const NO_GOOGLE = "/no-google";

function skipGoogle(req, res) {
  if (req.url !== NO_GOOGLE && !req.url.startsWith(`${NO_GOOGLE}/`)) {
    return false;
  }
  req.url = req.url.slice(NO_GOOGLE.length) || "/";
  const url = new URL(req.url, "http://edge.local");
  if (url.pathname === "/site") {
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ google: false }));
    return true;
  }
  if (url.pathname === "/serve") {
    url.searchParams.set("fallback", "1");
    req.url = url.pathname + url.search;
  }
  return false;
}
