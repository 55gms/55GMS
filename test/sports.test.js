import assert from "node:assert/strict";
import { createPublicKey, verify } from "node:crypto";
import { once } from "node:events";
import { createServer, get } from "node:http";
import test from "node:test";
import cookie from "@fastify/cookie";
import Fastify from "fastify";
import sportsRoutes from "../routes/sports.js";
import { createWorkerAccounts } from "../services/workerAccounts.js";
import {
  createSessionToken,
  verifySessionToken,
  SESSION_TTL_MS,
} from "../utils/sessionToken.js";

const prefix = "/api/sports";
const matches = prefix + "/v1/matches";
const playback = matches + "/0123456789abcdef/playback";
const upcoming = prefix + "/v1/upcoming";
const tv = prefix + "/v1/tv";
const channelId = "89abcdef01234567";
const tvSources = tv + "/" + channelId + "/sources";
const tvPlayback = tv + "/" + channelId + "/playback";
const sourceId = "abcdef0123456789";
const media = prefix + "/v1/media/" + "a".repeat(32);
const paths = [
  matches,
  playback,
  upcoming,
  tv,
  tvSources,
  tvPlayback,
  tvPlayback + "?source=" + sourceId,
  media + ".m3u8",
  media + ".ts",
];
const secret = "sports-tests-only";
const uuid = "50000000-0000-4000-8000-000000000001";
const session = createSessionToken(uuid, secret);

test.beforeEach((t) => {
  const previous = process.env.ADMIN_TOKEN_SECRET;
  const signing = process.env.SPORTS_SIGNING_SECRET;
  delete process.env.SPORTS_SIGNING_SECRET;
  process.env.ADMIN_TOKEN_SECRET = secret;
  t.after(() => {
    if (signing === undefined) delete process.env.SPORTS_SIGNING_SECRET;
    else process.env.SPORTS_SIGNING_SECRET = signing;
    if (previous === undefined) delete process.env.ADMIN_TOKEN_SECRET;
    else process.env.ADMIN_TOKEN_SECRET = previous;
  });
});

function signed(app, request) {
  const options = typeof request === "string" ? { url: request } : request;
  return app.inject({ ...options, cookies: { session } });
}

async function setup(t, handler, options = {}) {
  const requests = [];
  const service = createServer((req, res) => {
    requests.push({ method: req.method, url: req.url, headers: req.headers });
    handler(req, res);
  });
  service.listen(0, "127.0.0.1");
  await once(service, "listening");
  const app = Fastify({
    routerOptions: { caseSensitive: false, ignoreTrailingSlash: true },
  });
  t.after(async () => {
    service.closeAllConnections();
    service.close();
    app.server.closeAllConnections();
    await app.close();
  });
  app.register(cookie);
  app.register(sportsRoutes, {
    prefix,
    accountExists: async () => true,
    baseUrl: "http://127.0.0.1:" + service.address().port + "/sports/",
    mediaUrl: "",
    ...options,
  });
  app.all("/api/*", (_, reply) => reply.code(404).send());
  await app.ready();
  return { app, requests, url: "http://127.0.0.1:" + service.address().port };
}

test("only exhausted playback requests forward the fixed no-streams message", async (t) => {
  const { app } = await setup(t, (req, res) => {
    if (!req.url.includes("after="))
      res.setHeader("x-match-playback", "no-streams");
    res.writeHead(503).end("private provider detail");
  });
  for (const path of [
    playback,
    tvPlayback,
    tvPlayback + "?source=" + sourceId,
  ]) {
    const missing = await signed(app, path);
    assert.equal(missing.statusCode, 503);
    assert.deepEqual(missing.json(), {
      error: "No available streams",
      code: "no_streams",
    });
  }
  for (const path of [
    matches,
    upcoming,
    tv,
    tvSources,
    playback + "?after=retry",
    tvPlayback + "?after=retry",
    media + ".ts",
  ]) {
    const failed = await signed(app, path);
    assert.equal(failed.statusCode, 503);
    assert.deepEqual(failed.json(), { error: "Sports feed unavailable" });
  }
});

test("every sports request needs a current signed session cookie", async (t) => {
  const { app, requests } = await setup(t, (_, res) => res.end());
  const expired = createSessionToken(
    uuid,
    secret,
    Date.now() - SESSION_TTL_MS - 1000,
  );
  const cases = {
    guest: {},
    expired: { cookie: "session=" + expired },
    forged: { cookie: "session=" + createSessionToken(uuid, "wrong-secret") },
    uuidOnly: { "x-user-uuid": uuid },
    headerOnly: { "x-gms-session": session },
    staleCookie: { cookie: "session=" + expired, "x-gms-session": session },
  };
  for (const url of paths) {
    for (const method of ["GET", "HEAD"]) {
      for (const [label, headers] of Object.entries(cases)) {
        const response = await app.inject({ url, method, headers });
        assert.equal(response.statusCode, 401, `${label}: ${method} ${url}`);
      }
    }
  }
  assert.equal(requests.length, 0);
});

test("clearing the cookie stops further HLS requests", async (t) => {
  const { app, requests } = await setup(t, (_, res) => res.end("segment"));
  const url = media + ".ts";
  assert.equal((await signed(app, url)).statusCode, 200);
  assert.equal((await app.inject(url)).statusCode, 401);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].headers.cookie, undefined);
});

test("renewal stays with the account verified from the parsed cookie", async (t) => {
  const checked = [];
  const { app } = await setup(t, (_, res) => res.end("ok"), {
    accountExists: async (id) => {
      checked.push(id);
      return id === uuid;
    },
  });
  const issued = Date.now() - 2 * 86400000;
  const token = createSessionToken(uuid, secret, issued);
  const r = await app.inject({
    url: matches,
    headers: {
      cookie: "session=" + token.replace(".", "%2E"),
      "x-gms-session": createSessionToken("other", secret, issued),
    },
  });
  assert.equal(r.statusCode, 200);
  assert.deepEqual(checked, [uuid]);
  const renewed = r.cookies.find((c) => c.name === "session").value;
  assert.equal(r.headers["x-gms-session"], renewed);
  assert.equal(verifySessionToken(renewed, secret).uuid, uuid);
});

test("a deleted account or unavailable identity backend cannot request media", async (t) => {
  const { app, requests } = await setup(t, (_, res) => res.end(), {
    accountExists: async (id) => id !== uuid,
  });
  assert.equal((await signed(app, media + ".ts")).statusCode, 401);
  assert.equal(requests.length, 0);
  const unavailable = await setup(t, (_, res) => res.end(), {
    accountExists: async () => {
      throw Error("offline");
    },
  });
  assert.equal((await signed(unavailable.app, matches)).statusCode, 503);
  assert.equal(unavailable.requests.length, 0);
});

test("workers share a public key and sign the exact upstream method, path and range", async (t) => {
  const { app, requests } = await setup(t, (_, res) => res.end());
  const other = await setup(t, (_, res) => res.end());
  const published = await app.inject(prefix + "/site-key");
  assert.equal(published.statusCode, 200);
  const jwk = published.json();
  assert.deepEqual(Object.keys(jwk).sort(), ["crv", "kty", "x"]);
  assert.equal(jwk.crv, "Ed25519");
  assert.deepEqual((await other.app.inject(prefix + "/site-key")).json(), jwk);
  const pub = createPublicKey({ key: jwk, format: "jwk" });
  for (const method of ["HEAD", "GET"]) {
    await signed(app, {
      url: media + ".ts",
      method,
      headers: { range: "bytes=2-6", "x-sports-signature": "forged" },
    });
    const { headers, url } = requests.at(-1);
    const message = JSON.stringify([
      "55gms:sports:v1",
      method,
      url,
      "bytes=2-6",
      headers["x-sports-time"],
      headers["x-sports-nonce"],
    ]);
    assert.ok(
      verify(
        null,
        Buffer.from(message),
        pub,
        Buffer.from(headers["x-sports-signature"], "base64url"),
      ),
    );
    assert.equal(headers.cookie, undefined);
    assert.equal(headers.authorization, undefined);
  }
  assert.notEqual(
    requests[0].headers["x-sports-nonce"],
    requests[1].headers["x-sports-nonce"],
  );
});

test("a dedicated deployment key signs Sports independently of account cookies", async (t) => {
  const handler = (_, res) => res.end("ok");
  const keyFor = async (app) => (await app.inject(prefix + "/site-key")).json();
  const fallback = await setup(t, handler);
  const signing = "a".repeat(32);
  process.env.SPORTS_SIGNING_SECRET = signing;
  const { app, requests } = await setup(t, handler);
  const key = await keyFor(app);
  assert.deepEqual(Object.keys(key).sort(), ["crv", "kty", "x"]);
  assert.notDeepEqual(key, await keyFor(fallback.app));
  const forged = await app.inject({
    url: matches,
    cookies: { session: createSessionToken(uuid, signing) },
  });
  assert.equal(forged.statusCode, 401);
  assert.equal(requests.length, 0);
  assert.equal((await signed(app, matches)).statusCode, 200);
  process.env.SPORTS_SIGNING_SECRET = "b".repeat(32);
  assert.notDeepEqual(await keyFor((await setup(t, handler)).app), key);
  process.env.SPORTS_SIGNING_SECRET = signing;
  process.env.ADMIN_TOKEN_SECRET = "rotated-session-secret";
  assert.deepEqual(await keyFor((await setup(t, handler)).app), key);
});

test("an invalid signing override disables forwarding instead of falling back", async (t) => {
  process.env.SPORTS_SIGNING_SECRET = "short".padEnd(32);
  const { app, requests } = await setup(t, (_, res) => res.end());
  assert.equal((await app.inject(prefix + "/site-key")).statusCode, 503);
  assert.equal((await signed(app, matches)).statusCode, 503);
  assert.equal(requests.length, 0);
});

test("missing session configuration disables sports for every route", async (t) => {
  delete process.env.ADMIN_TOKEN_SECRET;
  process.env.SPORTS_SIGNING_SECRET = "a".repeat(32);
  const { app, requests } = await setup(t, (_, res) => res.end());
  for (const url of paths) {
    for (const method of ["GET", "HEAD"]) {
      const response = await signed(app, { url, method });
      assert.equal(response.statusCode, 503, `${method} ${url}`);
    }
  }
  assert.equal(requests.length, 0);
});

test("sports queries use the configured service and only its credentials", async (t) => {
  const body = '{"matches":[]}\n';
  const { app, requests } = await setup(t, (_, res) => {
    res.writeHead(200, {
      "Content-Type": "application/json; charset=utf-8",
      "Set-Cookie": "session=private",
      "X-Internal": "private",
      "Access-Control-Allow-Origin": "https://private.example",
      "Cache-Control": "public",
    });
    res.end(body);
  });
  const result = await signed(app, {
    url:
      matches +
      "?q=Atl%C3%A9tico+%26+City&sport=soccer&league=UCL&live=1&_=393874-345634-0",
    headers: {
      authorization: "Bearer client-token",
      "x-gms-session": session,
      "x-forwarded-for": "192.0.2.1",
      "x-api-key": "client-key",
      referer: "https://private.example",
    },
  });
  assert.equal(result.statusCode, 200);
  assert.equal(result.body, body);
  assert.match(result.headers["cache-control"], /no-store/);
  for (const name of [
    "set-cookie",
    "x-internal",
    "access-control-allow-origin",
  ]) {
    assert.equal(result.headers[name], undefined);
  }
  assert.equal(
    requests[0].url,
    "/sports/v1/matches?q=Atl%C3%A9tico+%26+City&sport=soccer&league=UCL&live=1",
  );
  assert.equal(requests[0].headers.authorization, undefined);
  assert.ok(requests[0].headers["x-sports-signature"]);
  for (const name of [
    "cookie",
    "x-gms-session",
    "x-forwarded-for",
    "x-api-key",
    "referer",
  ]) {
    assert.equal(requests[0].headers[name], undefined);
  }
  const ticket = "Ab_-".repeat(64);
  const next = await signed(
    app,
    playback + "?after=" + ticket + "&_=393874-345634-1",
  );
  assert.equal(next.statusCode, 200);
  assert.equal(
    requests[1].url,
    "/sports/v1/matches/0123456789abcdef/playback?after=" + ticket,
  );
});

test("a metadata-only tunnel never receives playlists or segments", async (t) => {
  const video = await setup(t, (_, res) => res.end("video"));
  const { app, requests } = await setup(t, (_, res) => res.end("json"), {
    mediaUrl: video.url,
  });
  assert.equal((await signed(app, playback)).body, "json");
  assert.equal((await signed(app, tvSources)).body, "json");
  assert.equal((await signed(app, tvPlayback)).body, "json");
  assert.equal((await signed(app, media + ".ts")).body, "video");
  assert.equal(requests.length, 3);
  assert.equal(video.requests[0].url, media.slice(prefix.length) + ".ts");
});

test("TV browsing, source selection, retries and upcoming filters reach the signed service", async (t) => {
  const page = {
    channels: [{ id: channelId, name: "Example TV" }],
    genres: ["24/7"],
    nextOffset: 200,
  };
  const sources = { sources: [{ id: sourceId, label: "Example TV · 720p" }] };
  const schedule = { matches: [{ id: "b".repeat(16), kind: "upcoming" }] };
  const selected = {
    url: "../../media/" + "a".repeat(32) + ".m3u8",
    ticket: "abc_xyz-2",
  };
  const cases = [
    [tv, page],
    [tv + "?q=News+%26+TV&genre=24%2F7&country=US&offset=100", page],
    [tv + "?offset=0", page],
    [tvSources, sources],
    [tvPlayback, selected],
    [tvPlayback + "?after=abc_xyz-2", selected],
    [tvPlayback + "?source=" + sourceId, selected],
    [tvPlayback + "?source=" + sourceId + "&after=abc_xyz-2", selected],
    [upcoming, schedule],
    [upcoming + "?sport=soccer&league=UCL&q=Atl%C3%A9tico&live=0", schedule],
  ];
  const { app, requests } = await setup(t, (req, res) => {
    const path = req.url.slice("/sports".length);
    const entry = cases.find(([url]) => url === prefix + path);
    res.writeHead(entry ? 200 : 404, { "Content-Type": "application/json" });
    res.end(JSON.stringify(entry?.[1]));
  });
  for (const [url, body] of cases) {
    const cacheBuster = (url.includes("?") ? "&" : "?") + "_=109-2-3";
    const response = await signed(app, url + cacheBuster);
    assert.equal(response.statusCode, 200, url);
    assert.deepEqual(response.json(), body);
    assert.match(response.headers["cache-control"], /no-store/);
    const last = requests.at(-1);
    assert.equal(last.url, "/sports" + url.slice(prefix.length));
    assert.ok(last.headers["x-sports-signature"]);
    assert.equal(last.headers.cookie, undefined);
  }
  assert.equal(requests.length, cases.length);
});

test("TV IDs, actions and query scopes are validated before contacting the account or match service", async (t) => {
  let lookups = 0;
  const { app, requests } = await setup(t, (_, res) => res.end(), {
    accountExists: async () => {
      lookups++;
      return true;
    },
  });
  for (const id of [
    channelId.toUpperCase(),
    channelId.slice(1),
    channelId + "1",
    "g".repeat(16),
    "%38" + channelId.slice(1),
  ]) {
    for (const action of ["sources", "playback"]) {
      const url = tv + "/" + id + "/" + action;
      assert.equal((await signed(app, url)).statusCode, 404, url);
    }
  }
  for (const url of [
    tv + "/" + channelId + "/stream",
    tvSources + "/extra",
    tvPlayback + "/",
    upcoming + "/" + channelId + "/playback",
  ])
    assert.equal((await signed(app, url)).statusCode, 404, url);
  for (const url of [
    tv + "?q=" + "n".repeat(101),
    tv + "?country=USA",
    tv + "?country=%0AUS",
    tv + "?genre=Sports&genre=News",
    tv + "?sport=tennis",
    tv + "?source=" + sourceId,
    ...["1", "-100", "100.0", "0100", "1000000"].map(
      (offset) => tv + "?offset=" + offset,
    ),
    tvSources + "?source=" + sourceId,
    tvSources + "?after=retry",
    tvPlayback + "?source=",
    tvPlayback + "?source=" + sourceId.toUpperCase(),
    tvPlayback + "?source=" + sourceId.slice(1),
    tvPlayback + "?source=" + sourceId + "1",
    tvPlayback + "?source=" + sourceId + "&source=" + sourceId,
    tvPlayback + "?source=https%3A%2F%2Fexample.org%2Fvideo.m3u8",
    tvPlayback + "?after=one%2Ftwo",
    tvPlayback + "?after=a&after=b",
    tvPlayback + "?country=US",
    playback + "?source=" + sourceId,
    upcoming + "?genre=News",
    upcoming + "?league=NHL&league=NBA",
  ])
    assert.equal((await signed(app, url)).statusCode, 400, url);
  assert.equal(lookups, 0);
  assert.equal(requests.length, 0);
});

test("sports paths and query keys are an explicit allowlist", async (t) => {
  const { app, requests } = await setup(t, (_, res) => res.end());
  for (const url of [
    prefix + "/v1/health",
    prefix + "/v1/https://example.org",
    matches + "/abcd/playback",
    matches + "/0123456789ABCDEF/playback",
    matches + "?url=https://example.org",
    matches + "?q=1&q=2",
    matches + "?q=one%0Atwo",
    playback + "?after=abc%2Fdef",
    playback + "?after=" + "a".repeat(257),
    playback + "?after=x&after=y",
    playback + "?token=x",
    media + ".m3u8?target=x",
    media + ".ts/extra",
    media + ".html",
    media + ".mp4%2Fadmin",
    media + ".TS",
    media.slice(0, -1) + ".ts",
  ]) {
    const response = await signed(app, url);
    assert.ok([400, 404].includes(response.statusCode), url);
  }
  const post = await signed(app, { method: "POST", url: matches });
  assert.equal(post.statusCode, 404);
  assert.equal(requests.length, 0);
});

test("sports media retains byte ranges, HEAD and the original bytes", async (t) => {
  const data = Buffer.from([0, 255, 127]);
  const { app, requests } = await setup(t, (_, res) => {
    res.writeHead(206, {
      "Content-Type": "video/mp4",
      "Content-Length": data.length,
      "Content-Range": "bytes 2-4/8",
      "Accept-Ranges": "bytes",
      "Set-Cookie": "bad=1",
    });
    res.end(data);
  });
  for (const method of ["GET", "HEAD"]) {
    const response = await signed(app, {
      method,
      url: media + ".mp4",
      headers: { range: "bytes=2-4", authorization: "Bearer client" },
    });
    assert.equal(response.statusCode, 206);
    assert.equal(response.headers["content-length"], "3");
    assert.equal(response.headers["content-range"], "bytes 2-4/8");
    assert.equal(response.headers["accept-ranges"], "bytes");
    assert.equal(response.headers["content-type"], "video/mp4");
    assert.equal(response.headers["set-cookie"], undefined);
    assert.deepEqual(
      response.rawPayload,
      method === "HEAD" ? Buffer.alloc(0) : data,
    );
    const last = requests.at(-1);
    assert.equal(last.method, method);
    assert.equal(last.headers.range, "bytes=2-4");
    assert.equal(last.headers.authorization, undefined);
  }
  for (const range of ["bytes=2-1", "bytes=0-1,4-5", "bytes=-0", "items=1-2"]) {
    const r = await signed(app, { url: media + ".ts", headers: { range } });
    assert.equal(r.statusCode, 416);
  }
  assert.equal(requests.length, 2);
});

test("HLS references pass through untouched across all listed media types", async (t) => {
  const manifest = "#EXTM3U\n#EXTINF:4,\n" + "b".repeat(32) + ".ts\n";
  const { app } = await setup(t, (req, res) => {
    const playlist = req.url.endsWith(".m3u8");
    res.setHeader(
      "Content-Type",
      playlist ? "application/vnd.apple.mpegurl" : "application/octet-stream",
    );
    res.end(playlist ? manifest : "segment");
  });
  for (const ext of ["m3u8", "ts", "m4s", "aac", "vtt"]) {
    const r = await signed(app, media + "." + ext);
    assert.equal(r.statusCode, 200);
    assert.equal(r.body, ext === "m3u8" ? manifest : "segment");
  }
});

test("a service 401 leaves the signed-in viewer's session intact", async (t) => {
  const { app, requests } = await setup(t, (_, res) => {
    res.writeHead(401, {
      "WWW-Authenticate": "Bearer",
      "Set-Cookie": "session=; Max-Age=0; Path=/api",
    });
    res.end("private service error");
  });
  const response = await signed(app, playback);
  assert.equal(requests.length, 1);
  assert.equal(response.statusCode, 502);
  assert.deepEqual(response.json(), { error: "Sports feed unavailable" });
  assert.equal(response.headers["set-cookie"], undefined);
  assert.equal(response.headers["www-authenticate"], undefined);
});

test("upstream redirects, HTTP failures and HTML cannot expose details", async (t) => {
  const { app, requests } = await setup(t, (req, res) => {
    if (req.url.endsWith("redirect")) {
      res.writeHead(302, { Location: "/private" });
    } else if (req.url.endsWith("error")) {
      res.writeHead(409, { "X-Error": "private" });
    } else {
      res.writeHead(200, { "Content-Type": "text/html" });
    }
    res.end("private details");
  });
  for (const [key, status] of [
    ["redirect", 502],
    ["error", 409],
    ["html", 502],
  ]) {
    const r = await signed(app, matches + "?q=" + key);
    assert.equal(r.statusCode, status);
    assert.equal(r.headers.location, undefined);
    assert.equal(r.headers["x-error"], undefined);
    assert.deepEqual(r.json(), { error: "Sports feed unavailable" });
  }
  assert.equal(requests.length, 3);
});

test("invalid service configuration and timeout fail closed", async (t) => {
  const bad = await setup(t, () => {}, { baseUrl: "file:///tmp/invalid" });
  assert.equal((await signed(bad.app, matches)).statusCode, 503);
  const slow = await setup(t, () => {}, { timeoutMs: 60 });
  const r = await signed(slow.app, matches);
  assert.equal(r.statusCode, 504);
  assert.deepEqual(r.json(), { error: "Sports feed unavailable" });
});

test("media keeps streaming past the upstream header timeout", async (t) => {
  const timeoutMs = 150;
  const { app } = await setup(
    t,
    (_, res) => {
      res.setHeader("Content-Type", "video/mp4");
      res.write("first");
      setTimeout(() => res.end("last"), timeoutMs * 2);
    },
    { timeoutMs },
  );
  const response = await signed(app, media + ".mp4");
  assert.equal(response.statusCode, 200);
  assert.equal(response.body, "firstlast");
});

test(
  "client disconnect cancels a still-streaming segment",
  { timeout: 5000 },
  async (t) => {
    let closed;
    const stopped = new Promise((resolve) => {
      closed = resolve;
    });
    const { app } = await setup(t, (_, res) => {
      res.once("close", closed);
      res.setHeader("Content-Type", "video/mp2t");
      res.write("first chunk");
    });
    const origin = await app.listen({ host: "127.0.0.1", port: 0 });
    const client = get(origin + media + ".ts", {
      agent: false,
      headers: { cookie: "session=" + session },
    });
    const [response] = await once(client, "response");
    const [first] = await once(response, "data");
    assert.equal(first.toString(), "first chunk");
    response.destroy();
    await stopped;
  },
);

test("only local media filenames are accepted in playlists and URI attributes", async (t) => {
  const child = "b".repeat(32) + ".m3u8";
  const variant = "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=240000\n";
  let text;
  const { app } = await setup(t, (_, res) => {
    res.setHeader("Content-Type", "application/vnd.apple.mpegurl");
    res.end(text);
  });
  for (const uri of [
    "https://offsite.example/" + child,
    "//offsite.example/a",
    "../other/" + child,
    "not-an-id.m3u8",
    child.replace(".m3u8", ".ts"),
  ]) {
    text = variant + uri + "\n";
    const result = await signed(app, media + ".m3u8");
    assert.equal(result.statusCode, 502, uri);
    assert.ok(!result.body.includes(uri));
  }
  for (const line of [
    '#EXT-X-MEDIA:TYPE=AUDIO,URI="https://offsite.example/audio.m3u8"',
    '#EXT-X-KEY:METHOD=AES-128,URI="//offsite.example/key"',
    '#EXT-X-MAP:URI="../map.mp4"',
    '#EXT-X-CONTENT-STEERING:SERVER-URI="https://offsite.example/steer"',
    "#EXT-X-MAP:URI=https://offsite.example/map.mp4",
    "#EXTINF:4,\nhttps://offsite.example/segment.ts",
    '#EXT-X-DEFINE:NAME="a",VALUE="https://offsite.example"',
  ]) {
    text = "#EXTM3U\n" + line + "\n";
    assert.equal((await signed(app, media + ".m3u8")).statusCode, 502, line);
  }
  for (text of [
    variant + child + "\n",
    '#EXTM3U\r\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="radio",URI="' +
      child +
      '"\r\n',
    '#EXTM3U\n#EXT-X-MAP:URI="' +
      "b".repeat(32) +
      '.mp4"\n#EXTINF:4,\n' +
      "c".repeat(32) +
      ".m4s\n",
  ]) {
    const r = await signed(app, media + ".m3u8");
    assert.equal(r.statusCode, 200);
    assert.equal(r.body, text);
  }
});

test("bounded playlists never pass through partially", async (t) => {
  const { app } = await setup(t, (_, res) => {
    res.write("#EXTM3U\n");
    res.end("#".repeat(1024 * 1024));
  });
  assert.equal((await signed(app, media + ".m3u8")).statusCode, 502);
});

test(
  "Sports holds admission until the transfer finishes and releases the slot",
  { timeout: 5000 },
  async (t) => {
    let done;
    const ready = new Promise((resolve) => {
      done = resolve;
    });
    let count = 0;
    const { app, requests } = await setup(
      t,
      (_, res) => {
        if (++count === 1) {
          res.write("first");
          done(res);
        } else res.end("next");
      },
      { maxPerAccount: 1, maxInFlight: 2 },
    );
    const url = media + ".ts";
    const first = signed(app, url).then((r) => r.body);
    const stream = await ready;
    try {
      const blocked = await signed(app, url);
      assert.equal(blocked.statusCode, 429);
      assert.equal(requests.length, 1);
      const another = createSessionToken(
        "60000000-0000-4000-8000-000000000002",
        secret,
      );
      assert.equal(
        (await app.inject({ url, cookies: { session: another } })).body,
        "next",
      );
    } finally {
      stream.end("last");
    }
    assert.equal(await first, "firstlast");
    assert.equal((await signed(app, url)).body, "next");
  },
);

test(
  "the per-worker limit also covers pending upstream headers",
  { timeout: 5000 },
  async (t) => {
    let done;
    const ready = new Promise((resolve) => {
      done = resolve;
    });
    let count = 0;
    const { app, requests } = await setup(
      t,
      (_, res) => {
        if (++count === 1) done(res);
        else res.end("fine");
      },
      { maxInFlight: 1 },
    );
    const first = signed(app, matches).then((r) => r.statusCode);
    const stream = await ready;
    const another = createSessionToken(
      "60000000-0000-4000-8000-000000000002",
      secret,
    );
    const second = { url: media + ".ts", cookies: { session: another } };
    try {
      const r = await app.inject(second);
      assert.equal(r.statusCode, 429);
      assert.equal(r.headers["retry-after"], "2");
      assert.equal(requests.length, 1);
    } finally {
      stream.end("{}");
    }
    assert.equal(await first, 200);
    assert.equal((await app.inject(second)).statusCode, 200);
  },
);

test("Sports renews only a verified cookie for an account that still exists", async (t) => {
  let lookups = 0;
  const accounts = createWorkerAccounts({
    httpClient: {
      async get(_url, { signal }) {
        assert.ok(signal instanceof AbortSignal);
        lookups++;
        if (lookups === 1) return { data: { uuid } };
        if (lookups === 2) throw { response: { status: 404 } };
        throw new Error("Account store offline");
      },
    },
  });
  const { app, requests } = await setup(t, (_, res) => res.end("ok"), {
    accountExists: accounts.getUserByUuid,
    maxPerAccount: 1,
  });
  const old = createSessionToken(uuid, secret, Date.now() - 2 * 86400000);
  const headerOnly = await app.inject({
    url: matches,
    headers: { "x-gms-session": old },
  });
  assert.equal(headerOnly.statusCode, 401);
  assert.equal(headerOnly.headers["set-cookie"], undefined);
  assert.equal(lookups, 0);
  const first = await app.inject({ url: matches, cookies: { session: old } });
  assert.equal(first.statusCode, 200);
  assert.match(first.headers["set-cookie"], /session=.*HttpOnly/);
  const renewed = first.cookies.find((c) => c.name === "session").value;
  assert.notEqual(renewed, old);
  for (const status of [401, 503]) {
    const r = await app.inject({
      url: media + ".ts",
      cookies: { session: renewed },
    });
    assert.equal(r.statusCode, status);
    assert.equal(r.headers["set-cookie"], undefined);
  }
  assert.equal(lookups, 3);
  assert.equal(requests.length, 1);
});

test(
  "admission covers pending account checks and is released on denial",
  { timeout: 5000 },
  async (t) => {
    const pending = Promise.withResolvers();
    const entered = Promise.withResolvers();
    let lookups = 0;
    const { app, requests } = await setup(t, (_, res) => res.end("ok"), {
      maxPerAccount: 1,
      maxInFlight: 1,
      accountExists() {
        if (++lookups > 1) return true;
        entered.resolve();
        return pending.promise;
      },
    });
    const first = signed(app, matches).then((r) => r.statusCode);
    await entered.promise;
    try {
      assert.equal((await signed(app, matches)).statusCode, 429);
      const another = createSessionToken("another", secret);
      const other = await app.inject({
        url: matches,
        cookies: { session: another },
      });
      assert.equal(other.statusCode, 429);
      assert.equal(lookups, 1);
      assert.equal(requests.length, 0);
    } finally {
      pending.resolve(false);
    }
    assert.equal(await first, 401);
    assert.equal((await signed(app, matches)).statusCode, 200);
    assert.equal(requests.length, 1);
  },
);

test(
  "a stalled account lookup times out, frees capacity and cannot start a late request",
  { timeout: 5000 },
  async (t) => {
    const pending = Promise.withResolvers();
    let signal;
    const { app, requests } = await setup(t, (_, res) => res.end("ok"), {
      maxInFlight: 1,
      accountTimeoutMs: 50,
      accountExists(_, opts) {
        if (signal) return true;
        signal = opts.signal;
        return pending.promise;
      },
    });
    assert.equal((await signed(app, matches)).statusCode, 503);
    assert.ok(signal.aborted);
    assert.equal(requests.length, 0);
    pending.resolve(true);
    assert.equal((await signed(app, matches)).body, "ok");
    assert.equal(requests.length, 1);
  },
);

test(
  "disconnect during an account check cancels it and frees the slot",
  { timeout: 5000 },
  async (t) => {
    const started = Promise.withResolvers();
    let first = true;
    const { app, requests } = await setup(t, (_, res) => res.end("ok"), {
      maxInFlight: 1,
      accountExists(_, { signal }) {
        if (!first) return true;
        first = false;
        started.resolve(signal);
        return new Promise(() => {});
      },
    });
    const origin = await app.listen({ host: "127.0.0.1", port: 0 });
    const client = get(origin + matches, {
      agent: false,
      headers: { cookie: "session=" + session },
    });
    client.on("error", () => {});
    const signal = await started.promise;
    const cancelled = once(signal, "abort");
    client.destroy();
    await cancelled;
    assert.equal(requests.length, 0);
    assert.equal((await signed(app, matches)).body, "ok");
  },
);

test(
  "a stalled playlist is cancelled before responding and releases capacity",
  { timeout: 5000 },
  async (t) => {
    const stopped = Promise.withResolvers();
    const { app, requests } = await setup(
      t,
      (req, res) => {
        if (req.url.endsWith(".m3u8")) {
          res.once("close", stopped.resolve);
          res.writeHead(200, {
            "Content-Type": "application/vnd.apple.mpegurl",
          });
          res.write("#EXTM3U\n");
        } else res.end("ok");
      },
      { maxInFlight: 1, playlistTimeoutMs: 50 },
    );
    const result = await signed(app, media + ".m3u8");
    assert.equal(result.statusCode, 504);
    assert.deepEqual(result.json(), { error: "Sports feed unavailable" });
    await stopped.promise;
    assert.equal((await signed(app, matches)).body, "ok");
    assert.equal(requests.length, 2);
  },
);

test(
  "unfinished Postgres queries retain lookup capacity after HTTP timeout",
  { timeout: 5000 },
  async (t) => {
    const previous = process.env.ACCOUNT_BACKEND;
    process.env.ACCOUNT_BACKEND = "postgres";
    t.after(() => {
      if (previous === undefined) delete process.env.ACCOUNT_BACKEND;
      else process.env.ACCOUNT_BACKEND = previous;
    });
    const pending = [];
    const { app, requests } = await setup(t, (_, res) => res.end("ok"), {
      accountTimeoutMs: 35,
      maxInFlight: 1,
      accountExists() {
        if (pending.length === 4) return true;
        const lookup = Promise.withResolvers();
        pending.push(lookup);
        return lookup.promise;
      },
    });
    try {
      for (let n = 0; n < 4; n++) {
        assert.equal((await signed(app, matches)).statusCode, 503);
      }
      const busy = await signed(app, matches);
      assert.equal(busy.statusCode, 429);
      assert.equal(busy.headers["retry-after"], "2");
      assert.equal(pending.length, 4);
      assert.equal(requests.length, 0);
      pending[0].reject(new Error("late database failure"));
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal((await signed(app, matches)).statusCode, 200);
    } finally {
      for (const lookup of pending) lookup.resolve(true);
    }
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(requests.length, 1);
  },
);
