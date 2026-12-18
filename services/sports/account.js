import { readSession } from "../../utils/sessionToken.js";
import { rateLimit } from "../../utils/rateLimit.js";
import { createTokenStore } from "./tokenStore.js";
import { accountPage } from "./accountPage.js";

const local = new Set(["localhost", "127.0.0.1", "[::1]"]);
const trustedTransport = (url) =>
  url && (url.protocol === "https:" || local.has(url.hostname));

// The account form and native HLS both require a first-party cookie.
// A client-supplied uuid or a localStorage-only session cannot unlock media.
function identity(req) {
  const session = readSession({ headers: { cookie: req.headers.cookie } });
  return typeof session?.uuid === "string" ? session.uuid : null;
}

function secureRequest(req) {
  return (
    req.protocol === "https" ||
    req.headers["x-forwarded-proto"] === "https" ||
    local.has(req.hostname)
  );
}

async function verifyToken(base, token) {
  const url = new URL(base);
  // Probe the authenticated endpoint. Filter out games to avoid media work.
  url.pathname = base.pathname.replace(/\/+$/, "") + "/v1/matches";
  url.searchParams.set("q", "sportsconnectionverification");
  try {
    const result = await fetch(url, {
      method: "HEAD",
      headers: { authorization: "Bearer " + token },
      redirect: "error",
      signal: AbortSignal.timeout(15000),
    });
    if (result.status === 401 || result.status === 403) return 401;
    return result.status === 200 &&
      result.headers.get("content-type")?.split(";")[0] === "application/json"
      ? 200
      : 502;
  } catch {
    return 502;
  }
}

export async function registerSportsAccounts(
  app,
  { access, base, videoBase, db, store },
) {
  const personal = access === "account";
  // Do not fall back to a site-wide bearer on invalid or incomplete settings.
  if (
    !personal ||
    !process.env.ADMIN_TOKEN_SECRET ||
    !trustedTransport(base) ||
    !trustedTransport(videoBase)
  ) {
    store = null;
  } else if (!store && db) {
    try {
      store = await createTokenStore(
        db,
        process.env.SPORTS_TOKEN_KEY,
        JSON.stringify([base.href, videoBase.href]),
      );
    } catch {
      app.log.error("Sports account storage could not be initialized.");
    }
  }

  app.get("/connection", async (req, reply) => {
    reply.header("Cache-Control", "private, no-store");
    const uuid = identity(req);
    const enabled = Boolean(store && uuid && secureRequest(req));
    return { enabled, connected: enabled && Boolean(await store.get(uuid)) };
  });
  if (access === "shared") return null;
  if (!store) {
    console.warn(
      "[sports] Check SPORTS_ACCESS, secure service URLs, Postgres accounts, ADMIN_TOKEN_SECRET and SPORTS_TOKEN_KEY.",
    );
    return {
      authorize: async (_req, reply) => {
        reply.code(503).send({ error: "Sports account access is unavailable" });
        return null;
      },
    };
  }

  const limit = rateLimit({
    max: 8,
    windowMs: 60_000,
    key: identity,
    message: "Wait a minute before trying again.",
  });
  async function protect(req, reply) {
    reply
      .header("Cache-Control", "private, no-store")
      .header(
        "Content-Security-Policy",
        "default-src 'none'; style-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
      )
      .header("X-Content-Type-Options", "nosniff")
      .header("Referrer-Policy", "same-origin");
    if (!secureRequest(req))
      return reply.code(403).send("Open Sports over HTTPS.");
    if (!identity(req))
      return reply.code(401).send("Sign in to 55GMS with cookies enabled.");
    if (req.method === "POST") {
      const origin = req.headers.origin;
      if (
        (origin !== "https://" + req.host &&
          !(local.has(req.hostname) && origin === "http://" + req.host)) ||
        (req.headers["sec-fetch-site"] &&
          req.headers["sec-fetch-site"] !== "same-origin")
      )
        return reply
          .code(403)
          .send("Open Sports on this site to manage your connection.");
      if (
        req.headers["content-type"]?.split(";")[0] !==
        "application/x-www-form-urlencoded"
      )
        return reply.code(415).send("Use the Sports connection form.");
    }
  }

  async function render(req, reply, message = "") {
    const uuid = identity(req);
    return reply.type("text/html; charset=utf-8").send(
      accountPage({
        uuid,
        host: base.host,
        connected: Boolean(await store.get(uuid)),
        message,
      }),
    );
  }
  app.get("/account", { onRequest: protect }, (req, reply) =>
    render(req, reply),
  );
  app.post(
    "/account",
    { onRequest: protect, preHandler: limit, bodyLimit: 1024 },
    async (req, reply) => {
      const uuid = identity(req);
      if (!uuid || req.body?.account !== uuid)
        return reply
          .code(403)
          .send("Account changed. Reopen Sports to continue.");
      if (req.body.action === "remove") {
        await store.remove(uuid);
        return reply.redirect("/api/sports/account", 303);
      }
      const token =
        typeof req.body.token === "string" ? req.body.token.trim() : "";
      if (req.body.action !== "save" || !/^[a-f0-9]{64}$/i.test(token))
        return render(
          req,
          reply.code(400),
          "Enter the 64-character Match API token from your server.",
        );
      let status = await verifyToken(base, token);
      if (status === 200 && base.href !== videoBase.href)
        status = await verifyToken(videoBase, token);
      if (status !== 200)
        return render(
          req,
          reply.code(status),
          status === 401
            ? "The Match API rejected that token. Check the value and try again."
            : "We couldn't reach the Match API. Try again later.",
        );
      await store.set(uuid, token);
      return reply.redirect("/sports", 303);
    },
  );

  return {
    async authorize(req, reply) {
      const uuid = secureRequest(req) && identity(req);
      const token = uuid && (await store.get(uuid));
      reply.header(
        "X-Sports-Access",
        !uuid ? "sign-in" : token ? "connected" : "connect",
      );
      if (!token) {
        reply
          .code(uuid ? 403 : 401)
          .send({ error: uuid ? "Connect Sports" : "Sign in to Sports" });
        return null;
      }
      return token;
    },
  };
}
