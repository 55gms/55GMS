import Fastify from "fastify";
import cookie from "@fastify/cookie";
import cors from "@fastify/cors";
import formbody from "@fastify/formbody";
import fastifyStatic from "@fastify/static";
import qs from "qs";
import { Server as SocketIO } from "socket.io";
import { createAdapter } from "@socket.io/redis-adapter";
import { createClient } from "redis";
import path from "path";
import { existsSync, createReadStream } from "fs";
import { fileURLToPath } from "url";
import { dirname } from "path";
import "dotenv/config";
import { Op } from "sequelize";
import {
  createCompression,
  NO_STORE_HEADERS,
  createStaticOptions,
} from "./utils/httpPerformance.js";

import { createPublicFileSender } from "./utils/publicFiles.js";
import { decompressBody } from "./utils/requestBody.js";
import { mountProxyAssets } from "./utils/proxyAssets.js";
import { mountAds } from "./utils/ads.js";
import { createGameAssetFallback } from "./utils/gameAssets.js";
import { mountLegacyPlayRedirects } from "./utils/legacyPlayPages.js";
import {
  CHAT_SOCKET_SCOPE,
  renewSessionCookie,
  SESSION_HEADER,
  verifyScopedToken,
} from "./utils/sessionToken.js";
import { createChatRoomAdmission } from "./utils/chatRooms.js";
import { cleanActivity, createPresence } from "./services/presence.js";

// Production runs the Rust Wisp server (epoxy-server) beside this one, and
// Caddy sends /api/live/ and /wisp/ to it (docs/proxy-stack.md). Everywhere
// else (Codespaces, forks, a local copy) this process serves Wisp itself.
const wispExternal = process.env.WISP_SERVER === "external";
let wisp = null;
if (!wispExternal) {
  const { server, logging } = await import("@mercuryworkshop/wisp-js/server");
  logging.set_level(logging.ERROR);
  wisp = server;
}

import searchRoutes from "./routes/search.js";
import proxyRoutes from "./routes/music.js";
import videoRoutes from "./routes/video.js";
import sportsRoutes from "./routes/sports.js";
import krillionRoutes, { enableKrillionParty } from "./routes/krillion.js";
import { warmKrillion } from "./services/krillion.js";
import { warmKrillionPool } from "./services/krillionPool.js";
import {
  disabledPageRedirect,
  inCodespaces,
  loadFeatures,
} from "./utils/features.js";

try {
  const __filename = fileURLToPath(import.meta.url);
  const __dirname = dirname(__filename);

  // Production serves the built site (npm run build, see docs/deploy.md).
  // Precedence: explicit STATIC_ROOT env > built tree if present > static/.
  // The path stays lexical (no realpath) so a dist/current symlink swap is
  // served on the next request without a restart.
  const builtStatic = path.resolve(__dirname, "dist/current/static");
  const staticRoot = path.resolve(
    __dirname,
    process.env.STATIC_ROOT ||
      (existsSync(builtStatic) ? builtStatic : "static"),
  );
  if (!existsSync(staticRoot)) {
    throw new Error(`STATIC_ROOT ${staticRoot} does not exist`);
  }

  const manifestPath = path.join(path.dirname(staticRoot), "manifest.json");

  // Chat and accounts load only when their env is set, so a server with no
  // .env (a fresh Codespace, say) still serves games, apps and the proxy.
  const features = await loadFeatures();
  const { UserStatus, ChatMember } = features.models ?? {};
  // Loaded only with chat, like the models: it reaches the account store.
  const userCache = features.chat
    ? (await import("./utils/userCache.js")).default
    : null;
  const port = process.env.PORT || 8080;

  const app = Fastify({
    bodyLimit: 50 * 1024 * 1024,
    routerOptions: {
      caseSensitive: false,
      ignoreTrailingSlash: true,
      maxParamLength: 2048,
    },
    // Build 4.46 puts the version on the first segment of the function name.
    rewriteUrl: (req) =>
      req.url.replace(/^\/api\/1v1\/fn\/v446_/i, "/api/1v1/fn/v446/"),
  });
  const server = app.server;
  const compress = createCompression();
  app.addHook("onRequest", (req, res, done) => {
    if (req.routeOptions.url?.startsWith("/api/sports/")) return done();
    compress(req.raw, res.raw, done);
  });
  app.register(cookie);
  app.register(cors, {
    methods: ["GET", "HEAD", "PUT", "PATCH", "POST", "DELETE"],
    strictPreflight: false,
  });
  app.register(formbody, { parser: qs.parse });
  // Cloud saves gzip their larger uploads (cloud-saves.js). Fastify does not
  // decompress request bodies itself, and bodyLimit counts the result.
  app.addHook("preParsing", decompressBody);
  // Some clients post an empty JSON body for actions with no arguments.
  const parseJson = app.getDefaultJsonParser("error", "error");
  app.addContentTypeParser(
    "application/json",
    { parseAs: "string" },
    (req, body, done) => {
      if (!body.length) return done(null, {});
      // Preserve the previous JSON parser's object/array-only contract.
      if (!/^\s*[{\[]/.test(body)) {
        const error = new Error("Expected a JSON object or array");
        error.statusCode = 400;
        return done(error);
      }
      parseJson(req, body, done);
    },
  );
  app.addHook("preValidation", (req, res, done) => {
    req.body ??= {};
    done();
  });

  const staticOptions = createStaticOptions(manifestPath);
  const sendPublicFile = createPublicFileSender(staticOptions.setHeaders);
  app.register(fastifyStatic, {
    root: staticRoot,
    dotfiles: "ignore",
    extensions: ["html"],
    redirect: true,
    ...staticOptions,
  });
  // Both trees are entirely public. Give sendFile a fixed root for each
  // so serving a single file doesn't enumerate every game or asset in
  // its parent directories. More specific routes still take precedence.
  for (const tree of ["assets", "misc"]) {
    const root = path.join(staticRoot, tree);
    app.get(`/${tree}/*`, (req, res) => {
      // The router strips a trailing slash, but directory indexes need it.
      const directory = req.url.split("?", 1)[0].endsWith("/");
      let file = req.params["*"] + (directory ? "/" : "");
      if (tree === "assets") {
        // Built pages put the per-build asset version in the path
        // (/assets/v/<token>/...) so query-stripping CDNs (*.b-cdn.net) give
        // each deploy its own cache key; map back to the file under assets/.
        const versioned = /^v\/[\w.-]+\/(.+)$/.exec(file);
        return sendPublicFile(req, res, versioned ? versioned[1] : file, root);
      }
      // The movie pages' own files carry it too: /misc/media/v/<token>/...
      file = file.replace(/^media\/v\/[\w.-]+\//, "media/");
      return res.sendFile(file, root);
    });
  }
  mountProxyAssets(app);
  const hlsDist = dirname(fileURLToPath(import.meta.resolve("hls.js")));
  const sendHls = (req, res) => res.sendFile("hls.light.min.js", hlsDist);
  app.get("/assets/lib/hls.light.min.js", sendHls);
  app.get("/assets/v/:version/lib/hls.light.min.js", sendHls);
  // The Sports relay can supply separate HLS audio renditions.
  const sendFullHls = (req, res) => res.sendFile("hls.min.js", hlsDist);
  app.get("/assets/lib/hls.min.js", sendFullHls);
  app.get("/assets/v/:version/lib/hls.min.js", sendFullHls);
  mountAds(app, { accounts: features.accounts });

  const io = new SocketIO({
    cors: {
      origin: "*",
      methods: ["GET", "POST"],
    },
  });

  io.attach(server);

  let redisPubClient;
  let redisSubClient;

  async function configureSocketAdapter() {
    if (!process.env.REDIS_URL) {
      console.warn(
        "REDIS_URL is not set. Socket.IO will only coordinate within this Node process.",
      );
      return;
    }

    redisPubClient = createClient({ url: process.env.REDIS_URL });
    redisSubClient = redisPubClient.duplicate();

    redisPubClient.on("error", (error) => {
      console.error("Redis pub client error:", error);
    });
    redisSubClient.on("error", (error) => {
      console.error("Redis sub client error:", error);
    });

    await Promise.all([redisPubClient.connect(), redisSubClient.connect()]);
    io.adapter(
      createAdapter(redisPubClient, redisSubClient, {
        publishOnSpecificResponseChannel: true,
      }),
    );
    console.log("✅ Socket.IO Redis adapter connected.");
  }

  function leaveAuthenticatedRooms(socket) {
    for (const room of socket.rooms) {
      if (
        room !== socket.id &&
        (room.startsWith("user_") || room.startsWith("chat_"))
      ) {
        socket.leave(room);
      }
    }
  }

  const presence = features.chat ? createPresence(io, features.models) : null;

  if (features.billing) {
    const { stripeWebhook } = await import("./routes/billing.js");
    app.register(async function stripe(app) {
      app.removeContentTypeParser("application/json");
      app.addContentTypeParser(
        "application/json",
        { parseAs: "buffer" },
        (req, body, done) => done(null, body),
      );
      app.post("/api/stripe/webhook", { bodyLimit: 100 * 1024 }, stripeWebhook);
    });
  }

  // Bunny can replace Host with the origin host. The player also marks
  // those requests explicitly. This flag can only suppress renewal.
  function bunnyMusicRequest(req) {
    return (
      req.headers["x-gms-bunny"] === "1" ||
      /\.b-cdn\.net\.?(?::\d+)?$/i.test(req.hostname) ||
      /^https?:\/\/[^/]+\.b-cdn\.net\.?(?::\d+)?(?:\/|$)/i.test(
        req.headers.origin || req.headers.referer,
      )
    );
  }

  // The CDN must never share accounts, saves or chats between visitors.
  // Public routes such as music can override these defaults.
  app.addHook("onRequest", (req, res, done) => {
    const route = req.routeOptions.url;
    if (route?.startsWith("/api/") && !route.startsWith("/api/_ads/")) {
      res.headers(NO_STORE_HEADERS);
      if (
        features.accounts &&
        route !== "/api/logout" &&
        route !== "/api/stripe/webhook" &&
        !route.startsWith("/api/krillion/") &&
        // Sports renews only after checking the cookie and the current account.
        !route.startsWith("/api/sports/") &&
        !(route.startsWith("/api/music/") && bunnyMusicRequest(req)) &&
        !route.startsWith("/api/music/cover/")
      ) {
        renewSessionCookie(req, res);
      }
    }
    done();
  });

  // Music handlers may opt into public caching after the renewal hook.
  app.addHook("onSend", async (req, res, payload) => {
    if (req.url.startsWith("/music/s/")) {
      res.headers(NO_STORE_HEADERS);
      res.header("X-Robots-Tag", "noindex, nofollow");
      res.header("Referrer-Policy", "no-referrer");
    }
    if (
      req.routeOptions.url?.startsWith("/api/music/") &&
      (res.hasHeader(SESSION_HEADER) || res.hasHeader("set-cookie"))
    ) {
      res.headers(NO_STORE_HEADERS);
    }
    return payload;
  });

  const api = { prefix: "/api" };
  app.register(krillionRoutes, { prefix: "/api/krillion" });
  warmKrillion();
  warmKrillionPool();

  if (features.accounts) {
    const [auth, users, admin] = await Promise.all([
      import("./routes/auth.js"),
      import("./routes/users.js"),
      import("./routes/admin.js"),
    ]);
    app.register(auth.default, api);
    app.register(users.default, { ...api, perGameSaves: features.saves });
    if (features.saves) {
      const saves = await import("./routes/saves.js");
      app.register(saves.default, { ...api, io });
    }
    if (features.billing) {
      const [billing, { recomputePremium }] = await Promise.all([
        import("./routes/billing.js"),
        import("./services/billing.js"),
      ]);
      app.register(billing.default, api);
      app.register(admin.default, { ...api, recomputePremium });
    } else {
      app.register(admin.default, api);
    }
    // "Sign in to 55GMS Ads" (routes/adsSignin.js): its page /ads/authorize
    // and /api/ads/authorize, which needs the /api session cookie. Mounted
    // here, ahead of the /api feature switches and the static pages.
    if (process.env.ADS_SIGNIN_PRIVATE_KEY) {
      if (process.env.ADMIN_TOKEN_SECRET) {
        const { default: adsSigninRoutes } =
          await import("./routes/adsSignin.js");
        app.register(adsSigninRoutes);
      } else {
        console.warn(
          "ADS_SIGNIN_PRIVATE_KEY is set but ADMIN_TOKEN_SECRET is not; sign in to 55GMS Ads is off.",
        );
      }
    }
    if (features.onev1) {
      const [{ default: onev1Routes }, game, game446, coins] =
        await Promise.all([
          import("./routes/onev1.js"),
          import("./services/onev1.js"),
          import("./services/onev1Game446.js"),
          import("./services/onev1Coins.js"),
        ]);
      app.register(onev1Routes, {
        ...api,
        game,
        game446,
        coins,
        billing: features.billing,
      });
    }
    if (features.digdig) {
      const [{ default: digdigRoutes }, { ensureDigdigSchema }] =
        await Promise.all([
          import("./routes/digdig.js"),
          import("./services/digdigSchema.js"),
        ]);
      // Its tables come with the deploy; a failure leaves digdig.io's
      // accounts unusable (players are guests) but the site up.
      await ensureDigdigSchema(features.models.sequelize).catch((error) =>
        console.error("[digdig] creating its tables failed:", error),
      );
      app.register(digdigRoutes, api);
    }
    if (features.blackjack) {
      const [{ default: blackjackRoutes }, { ensureBlackjackSchema }] =
        await Promise.all([
          import("./routes/blackjack.js"),
          import("./services/blackjackSchema.js"),
        ]);
      // Its tables come with the deploy; a failure leaves Last Stop
      // Blackjack's accounts unusable (players are guests) but the site up.
      await ensureBlackjackSchema(features.models.sequelize).catch((error) =>
        console.error("[blackjack] creating its tables failed:", error),
      );
      app.register(blackjackRoutes, api);
    }
    if (features.pool) {
      const [{ default: poolRoutes }, { ensurePoolSchema }] = await Promise.all(
        [import("./routes/pool.js"), import("./services/poolSchema.js")],
      );
      // Its tables come with the deploy; a failure leaves 8 Ball Pool's
      // accounts unusable (players are guests) but the site up.
      await ensurePoolSchema(features.models.sequelize).catch((error) =>
        console.error("[pool] creating its tables failed:", error),
      );
      app.register(poolRoutes, api);
    }
    if (features.music) {
      const [{ default: musicLibraryRoutes }, { ensureMusicLibrarySchema }] =
        await Promise.all([
          import("./routes/musicLibrary.js"),
          import("./services/music/librarySchema.js"),
        ]);
      // Its tables come with the deploy; a failure leaves the library
      // unusable but the site and the player up.
      await ensureMusicLibrarySchema(features.models.sequelize).catch((error) =>
        console.error("[music] creating the library tables failed:", error),
      );
      app.register(musicLibraryRoutes, { prefix: "/api/music/library" });
    }
    // Solo history also works without a multiplayer server.
    if (features.saves) {
      const [party, { ensureKrillionPartySchema }] = await Promise.all([
        import("./services/krillionParty.js"),
        import("./services/krillionPartySchema.js"),
      ]);
      await ensureKrillionPartySchema(features.models.sequelize)
        .then(() => enableKrillionParty(party, features.onev1))
        .catch((error) =>
          console.error("[krillion] creating the party tables failed:", error),
        );
    }
  }
  let getUnreadCounts;
  if (features.chat) {
    const messaging = await import("./routes/messaging.js");
    getUnreadCounts = messaging.getUnreadCounts;
    await features.models.sequelize.query(
      'ALTER TABLE messages ADD COLUMN IF NOT EXISTS "playlistToken" VARCHAR(32)',
    );
    await features.models.sequelize.query(
      "ALTER TABLE user_status ADD COLUMN IF NOT EXISTS activity JSONB",
    );
    app.register(messaging.default, {
      ...api,
      deliverPlaylist: async (message) => {
        const members = await ChatMember.findAll({
          where: { chatId: message.chatId },
          attributes: ["userUuid"],
          raw: true,
        });
        await deliverMessage(io, members, message);
      },
    });
  }
  app.register(searchRoutes, api);
  if (!features.music) {
    // Answered in JSON rather than by the pass-through proxy below.
    app.all("/api/music/library/*", (req, res) =>
      res.status(503).send({ error: "unavailable" }),
    );
  }
  app.register(proxyRoutes, { prefix: "/api/music" });
  app.register(videoRoutes, { prefix: "/api/video" });
  app.register(sportsRoutes, {
    prefix: "/api/sports",
    accounts: features.accounts,
    accountExists: features.accounts
      ? (await import("./services/accounts.js")).default.getUserByUuid
      : null,
  });

  // Calls to a feature that is off are answered in JSON, which is what its
  // callers parse, instead of the 404 page.
  const disabledApis = new Set([
    ...(features.billing ? [] : ["billing", "stripe"]),
    ...(features.onev1 ? [] : ["1v1"]),
    ...(features.digdig ? [] : ["digdig"]),
    ...(features.blackjack ? [] : ["blackjack"]),
    ...(features.pool ? [] : ["pool"]),
    ...(features.saves
      ? []
      : ["saves", "saves-sync", "saves-socket-token", "saves-keys"]),
  ]);
  const missingApi = (req, res) => {
    const feature = req.params["*"]?.split("/", 1)[0].toLowerCase();
    if (!features.accounts || !features.chat || disabledApis.has(feature)) {
      return res
        .status(503)
        .send({ error: "This feature is off on this server" });
    }
    return res.callNotFound();
  };
  app.all("/api", missingApi);
  app.all("/api/*", missingApi);
  if (
    !features.accounts ||
    !features.chat ||
    !features.billing ||
    !features.music
  ) {
    app.addHook("onRequest", disabledPageRedirect(features));
  }

  // Chat's composer relays from its socket. Music sends attachments through
  // REST, so deliver the stored message to the same rooms from the server.
  async function deliverMessage(source, chatMembers, message) {
    const { chatId, senderUuid } = message;
    source.to(`chat_${chatId}`).emit("new_message", message);
    const recipients = chatMembers
      .map((member) => member.userUuid)
      .filter((uuid) => uuid !== senderUuid);
    const recipientRooms = recipients.map((uuid) => `user_${uuid}`);
    if (!recipientRooms.length) return;

    // A user viewing this chat in any tab suppresses notifications in
    // all of their tabs. Fetch the room union across workers in one call.
    const recipientSockets = await io.in(recipientRooms).fetchSockets();
    const viewingRooms = new Set(
      recipientSockets
        .filter(
          (recipient) => String(recipient.data.activeChat) === String(chatId),
        )
        .map((recipient) => `user_${recipient.data.userUuid}`),
    );
    const notifyRooms = recipientRooms.filter(
      (room) => !viewingRooms.has(room),
    );
    if (notifyRooms.length) {
      source.to(notifyRooms).emit("new_message_notification", {
        chatId,
        content: message.content || "Shared a playlist",
        id: message.id,
        senderUuid,
        senderUsername: message.senderUsername,
        timestamp: new Date(),
        isSystem: false,
      });
    }

    // Pop-ups on the other pages (assets/js/chat-notify.js). They can cover
    // a game, so nobody gets one from an account they blocked.
    const alerted = recipients.filter(
      (uuid) => !viewingRooms.has(`user_${uuid}`),
    );
    if (!alerted.length) return;
    const blocks = await features.models.Friend.findAll({
      where: {
        requesterUuid: alerted,
        addresseeUuid: senderUuid,
        status: "blocked",
      },
      attributes: ["requesterUuid"],
      raw: true,
    }).catch((error) => {
      console.error("Error checking blocks for a chat alert:", error);
      return [];
    });
    const blockedBy = new Set(blocks.map((block) => block.requesterUuid));
    const alertRooms = alerted
      .filter((uuid) => !blockedBy.has(uuid))
      .map((uuid) => `notify_${uuid}`);
    if (alertRooms.length) {
      io.to(alertRooms).emit("chat_alert", {
        chatId,
        content: String(message.content || "Shared a playlist").slice(0, 200),
        senderUsername: message.senderUsername,
      });
    }
  }

  // The account a chat socket speaks for: the one its token names
  // (/api/chat-socket-token). Chat payloads carry uuids, so a uuid alone
  // proves nothing; it is taken only where the server has no sessions.
  function chatSocketAccount(data) {
    if (!process.env.ADMIN_TOKEN_SECRET) {
      return typeof data?.uuid === "string" ? data.uuid : null;
    }
    return verifyScopedToken(data?.token, CHAT_SOCKET_SCOPE);
  }

  io.on("connection", (socket) => {
    // Cloud save notices: a device joins its account's room with a token
    // from /api/saves-socket-token, since the handshake carries no session
    // cookie. The room only ever hears which game changed, never a save.
    if (features.saves) {
      socket.on("saves_subscribe", (data) => {
        const uuid = verifyScopedToken(data?.token, "saves");
        if (!uuid) return socket.emit("saves_error", "sign_in_again");
        for (const room of socket.rooms) {
          if (room.startsWith("saves_")) socket.leave(room);
        }
        socket.join(`saves_${uuid}`);
        socket.emit("saves_subscribed");
      });
    }

    // Every handler below is chat or presence, and all of them use the database.
    if (!features.chat) return;

    // Only members may join a chat's room: everything sent to the room
    // (messages, typing, read receipts) would otherwise reach anyone who
    // knows the chat's id.
    async function isChatMember(chatId, userUuid) {
      if (!chatId || !userUuid) return false;
      try {
        const membership = await ChatMember.findOne({
          where: { chatId, userUuid },
          attributes: ["id"],
          raw: true,
        });
        return Boolean(membership);
      } catch {
        // A chat id that is not a UUID makes the query fail.
        return false;
      }
    }

    const roomAdmission = createChatRoomAdmission(socket, isChatMember);

    socket.on("authenticate", async (data, ack) => {
      const reply = typeof ack === "function" ? ack : () => {};
      try {
        const uuid = chatSocketAccount(data);
        const { joinChatRooms = false } = data ?? {};
        if (!uuid) return reply({ ok: false });

        const authGen = roomAdmission.invalidateAll();
        const previousUuid = socket.data.userUuid;
        if (previousUuid && previousUuid !== uuid) {
          socket.data.userUuid = null;
          socket.data.activeChat = null;
          leaveAuthenticatedRooms(socket);

          presence.left(previousUuid);
        }

        if (
          !socket.connected ||
          roomAdmission.getSessionGeneration() !== authGen
        ) {
          return reply({ ok: false });
        }

        socket.data.userUuid = uuid;
        socket.data.activeChat = null;
        await socket.join(`user_${uuid}`);
        if (
          !socket.connected ||
          roomAdmission.getSessionGeneration() !== authGen
        ) {
          await socket.leave(`user_${uuid}`);
          return reply({ ok: false });
        }

        if (joinChatRooms) {
          const joinedAll = await roomAdmission.joinAllChats(uuid, async () => {
            const userChats = await ChatMember.findAll({
              where: { userUuid: uuid },
              attributes: ["chatId"],
              raw: true,
            });
            return userChats.map((chatMember) => chatMember.chatId);
          });
          if (!joinedAll) return reply({ ok: false });
        }

        presence.refresh(uuid);
        reply({ ok: true });
      } catch (error) {
        console.error("Error during authentication:", error);
        reply({ ok: false });
      }
    });

    // Every page's own connection (assets/js/chat-notify.js): it hears of new
    // messages, shows the account as online and reports what it is doing.
    socket.on("chat_alerts_subscribe", async (data, ack) => {
      const reply = typeof ack === "function" ? ack : () => {};
      try {
        const uuid = chatSocketAccount(data);
        if (!uuid) return reply({ ok: false });
        for (const room of socket.rooms) {
          if (room.startsWith("notify_")) socket.leave(room);
        }
        socket.data.siteUuid = uuid;
        setActivity(data?.activity);
        await socket.join(`notify_${uuid}`);
        presence.refresh(uuid);
        reply({ ok: true, unread: await getUnreadCounts(uuid) });
      } catch (error) {
        console.error("Error subscribing to chat alerts:", error);
        reply({ ok: false });
      }
    });

    function setActivity(items) {
      socket.data.activity = { items: cleanActivity(items), at: Date.now() };
    }

    socket.on("activity", (items) => {
      if (!socket.data.siteUuid) return;
      setActivity(items);
      presence.refresh(socket.data.siteUuid);
    });

    socket.on("join_chat", async (chatId, ack) => {
      const reply = typeof ack === "function" ? ack : () => {};
      try {
        const joined = await roomAdmission.joinChat(chatId);
        reply({ ok: joined });
      } catch (error) {
        console.error("Error joining chat room:", error);
        reply({ ok: false });
      }
    });

    socket.on("leave_chat", (chatId) => {
      roomAdmission.leaveChat(chatId);
    });

    socket.on("viewing_chat", (chatId) => {
      if (!socket.data.userUuid) return;
      socket.data.activeChat = chatId;
    });

    socket.on("stop_viewing_chat", () => {
      socket.data.activeChat = null;
    });

    socket.on("send_message", async (data) => {
      try {
        const { chatId, content, senderUuid } = data ?? {};

        // System notices are written by the server, never relayed for a
        // client, so a socket always speaks for the account it signed in as.
        const authenticatedUuid = socket.data.userUuid;
        if (!authenticatedUuid || authenticatedUuid !== senderUuid) {
          return socket.emit("error", "Authentication mismatch");
        }

        // lastActivity is already updated by the REST call that stored the message
        let chatMembers;
        try {
          chatMembers = await ChatMember.findAll({
            where: { chatId },
            attributes: ["userUuid"],
            raw: true,
          });
        } catch {
          chatMembers = [];
        }
        if (!chatMembers.some((member) => member.userUuid === senderUuid)) {
          return socket.emit("error", "Not a member of this chat");
        }

        // The name shown to the room comes from the account, never from the
        // client, so nobody can post under another handle.
        let finalSenderUsername = "Unknown User";
        let senderAvatar = null;
        let senderPremium = false;
        try {
          let sender = await userCache.getUserByUuid(senderUuid);
          if (sender.handlePending) {
            // The cache can be minutes behind a handle chosen on another
            // worker, so the account is read again before refusing.
            userCache.invalidateUser(senderUuid);
            sender = await userCache.getUserByUuid(senderUuid);
            if (sender.handlePending) {
              return socket.emit(
                "error",
                "Choose your handle to send messages",
              );
            }
          }
          finalSenderUsername = sender.username;
          senderAvatar = sender.avatar || null;
          senderPremium = Boolean(sender.premium);
        } catch (error) {
          // Unknown sender: the message is still relayed, unnamed.
        }

        await deliverMessage(socket, chatMembers, {
          chatId,
          content,
          senderUuid,
          senderUsername: finalSenderUsername,
          senderAvatar,
          senderPremium,
          timestamp: new Date(),
          isSystem: false,
        });
      } catch (error) {
        console.error("Error handling message:", error);
        socket.emit("error", "Failed to send message");
      }
    });

    // Typing is shown under the socket's own account, and only in a chat
    // whose room it joined (join_chat checks membership).
    function relayTyping(data, isTyping) {
      const userUuid = socket.data.userUuid;
      const chatId = data?.chatId;
      const room = `chat_${chatId}`;
      if (!userUuid || !socket.rooms.has(room)) return;
      socket.to(room).emit("user_typing", { chatId, userUuid, isTyping });
    }

    socket.on("typing_start", (data) => relayTyping(data, true));
    socket.on("typing_stop", (data) => relayTyping(data, false));

    socket.on("mark_read", async (data) => {
      try {
        const { chatId } = data;
        const userUuid = socket.data.userUuid;

        if (!userUuid) return;

        const [updated] = await ChatMember.update(
          { lastReadAt: new Date() },
          { where: { chatId, userUuid } },
        );
        if (!updated) return;
        io.to(`notify_${userUuid}`).emit("chat_read", { chatId });

        socket.to(`chat_${chatId}`).emit("messages_read", {
          chatId,
          userUuid,
          readAt: new Date(),
        });
      } catch (error) {
        console.error("Error marking messages as read:", error);
      }
    });

    // Sent every few minutes by an open page, so the cleanup below does not
    // take someone in a long game for gone.
    socket.on("heartbeat", async () => {
      try {
        const userUuid = socket.data.userUuid || socket.data.siteUuid;
        if (!userUuid) return;
        await UserStatus.update(
          { isOnline: true, lastSeen: new Date() },
          { where: { userUuid } },
        );
      } catch (error) {
        console.error("Error handling heartbeat:", error);
      }
    });

    socket.on("disconnecting", () => {
      roomAdmission.invalidateAll();
      presence.left(socket.data.userUuid || socket.data.siteUuid);
    });
  });

  setInterval(async () => {
    if (!features.chat) return;
    try {
      // 1. Clean up stale users in database
      const thirtyMinutesAgo = new Date(Date.now() - 30 * 60 * 1000);

      const [, staleUsers] = await UserStatus.update(
        { isOnline: false, socketId: null, activity: [] },
        {
          where: {
            isOnline: true,
            lastSeen: { [Op.lt]: thirtyMinutesAgo },
          },
          returning: true,
        },
      );

      for (const user of staleUsers) {
        await presence.announce({
          userUuid: user.userUuid,
          isOnline: false,
          lastSeen: user.lastSeen,
        });
      }
    } catch (error) {
      console.error("Error in periodic cleanup:", error);
    }
  }, 60000).unref?.();

  // Saved tab icons from before the folder was renamed still point at the old path.
  const redirectCloak = (req, res) =>
    res.redirect(
      req.url.replace(/^\/assets\/cloaks/i, "/assets/harry-potter"),
      301,
    );
  app.get("/assets/cloaks", redirectCloak);
  app.get("/assets/cloaks/*", redirectCloak);
  mountLegacyPlayRedirects(app);

  const routes = [
    { path: "/a", file: "apps.html" },
    { path: "/g", file: "games.html" },
    { path: "/s", file: "settings.html" },
    { path: "/b", file: "browser.html" },
    { path: "/", file: "index.html" },
    { path: "/d", file: "dashboard.html" },
    { path: "/-", file: "media.html" },
    { path: "/m", file: "media.html" },
    { path: "/sports", file: "sports.html" },
    { path: "/profile", file: "account.html" },
    { path: "/admin", file: "admin.html" },
    { path: "/premium", file: "premium.html" },
    { path: "/login", file: "login.html" },
    { path: "/signup", file: "signup.html" },
    { path: "/l", file: "assets/404/loading.html" },
    { path: "/c", file: "chat.html" },
    { path: "/chat", file: "chat.html" },
    { path: "/music", file: "music.html" },
  ];

  // Old address of the browser page; keep existing bookmarks working.
  app.get("/!", (req, res) => res.redirect("/b"));

  for (const { path, file } of routes) {
    app.get(path, (req, res) => sendPublicFile(req, res, file, staticRoot));
  }

  app.get("/chat/:chatId", (req, res) =>
    sendPublicFile(req, res, "chat.html", staticRoot),
  );
  // The Music page's views are client-side routes (docs/music.md).
  app.get("/music/*", (req, res) =>
    sendPublicFile(req, res, "music.html", staticRoot),
  );
  app.get("/misc/krillion/party/:code(^[A-Za-z]{4}$)", (req, res) =>
    res.sendFile("misc/krillion/party/room.html"),
  );

  // Try the mirror only after local static files. A deploy-time miss must
  // never stick at the CDN. Stream the error page directly to avoid a
  // recursive not-found lookup if that file is itself missing.
  const gameAsset = createGameAssetFallback(staticRoot);
  app.setNotFoundHandler(async (req, res) => {
    if (await gameAsset(req, res)) return res;
    return res
      .status(404)
      .headers(NO_STORE_HEADERS)
      .type("text/html; charset=utf-8")
      .send(createReadStream(path.join(staticRoot, "404.html")));
  });

  server.removeAllListeners("upgrade");

  const upgradedSockets = new Set();

  server.on("upgrade", (req, socket, head) => {
    upgradedSockets.add(socket);
    socket.once("close", () => upgradedSockets.delete(socket));
    if (req.url.startsWith("/api/live/") || req.url.startsWith("/wisp/")) {
      // With WISP_SERVER=external these should never reach this process.
      if (wisp) wisp.routeRequest(req, socket, head);
      else socket.destroy();
    } else {
      io.engine.handleUpgrade(req, socket, head);
    }
  });

  server.on("listening", () => {
    console.log(`\n------------------------------------`);
    console.log(`🔗 URL: http://localhost:${port}`);
    if (inCodespaces && process.env.CODESPACE_NAME) {
      const domain =
        process.env.GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN ||
        "app.github.dev";
      console.log(
        `🌐 Codespace: https://${process.env.CODESPACE_NAME}-${port}.${domain}`,
      );
    }
    console.log(`📁 Static: ${staticRoot}`);
    console.log(`👤 Accounts: ${features.accounts ? "on" : "off"}`);
    console.log(`💬 Chat: ${features.chat ? "on" : "off"}`);
    console.log(`🎯 1v1.lol accounts: ${features.onev1 ? "on" : "off"}`);
    console.log(`⛏️  digdig.io accounts: ${features.digdig ? "on" : "off"}`);
    console.log(`🃏 Blackjack accounts: ${features.blackjack ? "on" : "off"}`);
    console.log(`🎱 Pool accounts: ${features.pool ? "on" : "off"}`);
    console.log(`🎵 Music library: ${features.music ? "on" : "off"}`);
    console.log(`💾 Cloud saves: ${features.saves ? "per game" : "legacy"}`);
    console.log(`🔌 Wisp: ${wisp ? "built in" : "external"}`);
    console.log(`------------------------------------\n`);
    // Tells pm2 (wait_ready) this worker can take traffic. No-op otherwise.
    process.send?.("ready");
  });

  let shuttingDown = false;

  function shutdown(signal) {
    if (shuttingDown) {
      console.log("  Forcing exit.");
      process.exit(1);
    }
    shuttingDown = true;

    console.log("-----------------------------------------------");
    console.log(`  Shutting Down (Signal: ${signal})  `);
    console.log("-----------------------------------------------\n");

    // Don't hang forever if something refuses to close.
    setTimeout(() => {
      console.error("  Shutdown timed out, forcing exit.");
      process.exit(1);
    }, 5000).unref();

    app.close(async (error) => {
      if (error) console.error("Failed to close Fastify:", error);
      console.log("  55GMS has shut down.");
      await Promise.allSettled([
        redisPubClient?.quit(),
        redisSubClient?.quit(),
      ]);
      process.exit(error ? 1 : 0);
    });

    // app.close() waits for open connections; end them so it can finish.
    io.close();
    for (const socket of upgradedSockets) socket.destroy();
    server.closeAllConnections();
  }

  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));

  configureSocketAdapter()
    .then(async () => {
      if (features.database) {
        const { startMessageRetention } =
          await import("./services/messageRetention.js");
        startMessageRetention();
      }
      if (features.saves) {
        const { startSaveRetention } = await import("./services/gameSaves.js");
        startSaveRetention();
      }
      await app.listen({ port: Number(port), host: "::" });
    })
    .catch((error) => {
      console.error("Failed to initialize server dependencies:", error);
      process.exit(1);
    });

  server.on("error", (error) => {
    console.error("Server error:", error);
  });
} catch (e) {
  console.error("Failed to start server:", e);
  process.exit(1);
}
