import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, get } from "node:http";
import test from "node:test";
import Fastify from "fastify";
import sportsRoutes from "../routes/sports.js";

const prefix = "/api/sports";
const matches = prefix + "/v1/matches";
const playback = matches + "/0123456789abcdef/playback";
const media = prefix + "/v1/media/" + "a".repeat(32);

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
  app.register(sportsRoutes, {
    prefix,
    baseUrl: "http://127.0.0.1:" + service.address().port + "/sports/",
    token: "",
    ...options,
  });
  app.all("/api/*", (_, reply) => reply.code(404).send());
  await app.ready();
  return { app, requests, url: "http://127.0.0.1:" + service.address().port };
}

test("sports queries use the configured service and only its credentials", async (t) => {
  const body = '{"matches":[]}\n';
  const { app, requests } = await setup(
    t,
    (_, res) => {
      res.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
        "Set-Cookie": "session=private",
        "X-Internal": "private",
        "Access-Control-Allow-Origin": "https://private.example",
        "Cache-Control": "public",
      });
      res.end(body);
    },
    { token: "service-token" },
  );
  const result = await app.inject({
    url:
      matches +
      "?q=Atl%C3%A9tico+%26+City&sport=soccer&league=UCL&live=1&_=393874-345634-0",
    headers: {
      authorization: "Bearer client-token",
      cookie: "token=client",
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
  assert.equal(requests[0].headers.authorization, "Bearer service-token");
  for (const name of ["cookie", "x-forwarded-for", "x-api-key", "referer"]) {
    assert.equal(requests[0].headers[name], undefined);
  }
  const ticket = "Ab_-".repeat(64);
  const next = await app.inject(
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
  assert.equal((await app.inject(playback)).body, "json");
  assert.equal((await app.inject(media + ".ts")).body, "video");
  assert.equal(requests.length, 1);
  assert.equal(video.requests[0].url, media.slice(prefix.length) + ".ts");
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
    const response = await app.inject(url);
    assert.ok([400, 404].includes(response.statusCode), url);
  }
  const post = await app.inject({ method: "POST", url: matches });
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
    const response = await app.inject({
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
    const r = await app.inject({ url: media + ".ts", headers: { range } });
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
    const r = await app.inject(media + "." + ext);
    assert.equal(r.statusCode, 200);
    assert.equal(r.body, ext === "m3u8" ? manifest : "segment");
  }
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
    const r = await app.inject(matches + "?q=" + key);
    assert.equal(r.statusCode, status);
    assert.equal(r.headers.location, undefined);
    assert.equal(r.headers["x-error"], undefined);
    assert.deepEqual(r.json(), { error: "Sports feed unavailable" });
  }
  assert.equal(requests.length, 3);
});

test("invalid service configuration and timeout fail closed", async (t) => {
  const bad = await setup(t, () => {}, { baseUrl: "file:///tmp/invalid" });
  assert.equal((await bad.app.inject(matches)).statusCode, 503);
  const slow = await setup(t, () => {}, { timeoutMs: 60 });
  const r = await slow.app.inject(matches);
  assert.equal(r.statusCode, 504);
  assert.deepEqual(r.json(), { error: "Sports feed unavailable" });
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
    const client = get(origin + media + ".ts", { agent: false });
    const [response] = await once(client, "response");
    const [first] = await once(response, "data");
    assert.equal(first.toString(), "first chunk");
    response.destroy();
    await stopped;
  },
);
