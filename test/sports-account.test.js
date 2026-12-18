import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import formbody from "@fastify/formbody";
import Fastify from "fastify";
import sportsRoutes from "../routes/sports.js";
import { createSessionToken } from "../utils/sessionToken.js";

const prefix = "/api/sports";
const account = prefix + "/account";
const matches = prefix + "/v1/matches";
const paths = [
  matches,
  matches + "/0123456789abcdef/playback",
  prefix + "/v1/media/" + "e".repeat(32) + ".m3u8",
  prefix + "/v1/media/" + "f".repeat(32) + ".ts",
];
const alice = "50000000-0000-4000-8000-000000000001";
const bob = "50000000-0000-4000-8000-000000000002";
const first = "a".repeat(64);
const second = "b".repeat(64);
const rejected = "c".repeat(64);
const shared = "never-use-shared";
const secret = "sports-account-test-session-secret";
const session = (id) => ({
  cookie: "session=" + createSessionToken(id, secret),
});

function assertPrivate(response, ...extra) {
  const text = response.body + JSON.stringify(response.headers);
  for (const key of [first, second, rejected, shared, ...extra]) {
    assert.ok(!text.includes(key), "credential leaked in a response");
  }
}

async function setup(t, options = {}) {
  const previous = process.env.ADMIN_TOKEN_SECRET;
  process.env.ADMIN_TOKEN_SECRET = secret;
  const keys = new Map();
  const requests = [];
  const upstream = createServer(({ method, url, headers }, res) => {
    requests.push({ method, url, headers });
    const ok = [first, second].some(
      (key) => headers.authorization === "Bearer " + key,
    );
    res.writeHead(ok ? 200 : 401, { "Content-Type": "application/json" });
    res.end(ok ? '{"matches":[]}' : JSON.stringify({ error: rejected }));
  });
  const app = Fastify();
  t.after(async () => {
    if (previous === undefined) delete process.env.ADMIN_TOKEN_SECRET;
    else process.env.ADMIN_TOKEN_SECRET = previous;
    upstream.close();
    upstream.closeAllConnections();
    await app.close();
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  app.register(formbody);
  app.register(sportsRoutes, {
    prefix,
    baseUrl: "http://127.0.0.1:" + upstream.address().port,
    mediaUrl: "",
    access: "account",
    token: shared,
    store: {
      get: async (id) => keys.get(id),
      set: async (id, key) => keys.set(id, key),
      remove: async (id) => keys.delete(id),
    },
    ...options,
  });
  const post = (id, token, headers = session(id)) =>
    app.inject({
      method: "POST",
      url: account,
      headers: {
        host: "localhost",
        origin: "http://localhost",
        "content-type": "application/x-www-form-urlencoded",
        ...headers,
      },
      payload: new URLSearchParams({
        account: id,
        ...(token ? { action: "save", token } : { action: "remove" }),
      }).toString(),
    });
  return { app, keys, requests, post };
}

test("account mode requires a signed cookie and saved key even for media", async (t) => {
  const { app, keys, requests } = await setup(t);
  keys.set(alice, first);
  for (const url of paths) {
    for (const headers of [
      {},
      { "x-user-uuid": alice, authorization: "Bearer " + first },
      { cookie: "session=" + alice },
      { "x-gms-session": createSessionToken(alice, secret) },
    ]) {
      assert.equal((await app.inject({ url, headers })).statusCode, 401, url);
    }
    const result = await app.inject({ url, headers: session(bob) });
    assert.equal(result.statusCode, 403, url);
  }
  assert.equal(requests.length, 0);
});

test("saves and removes keys independently and forwards only the signed user's key", async (t) => {
  const { app, post, requests, keys } = await setup(t);
  const status = async (id) => {
    const result = await app.inject({
      url: prefix + "/connection",
      headers: session(id),
    });
    assertPrivate(result);
    assert.match(result.headers["cache-control"], /no-store/);
    return result.json();
  };
  assert.deepEqual(await status(alice), { enabled: true, connected: false });
  for (const [id, key] of [
    [alice, first],
    [bob, second],
  ]) {
    const saved = await post(id, key);
    assert.equal(saved.statusCode, 303);
    assert.equal(keys.get(id), key);
    assert.deepEqual(await status(id), { enabled: true, connected: true });
    assert.equal(requests.at(-1).method, "HEAD");
    assert.match(requests.at(-1).url, /^\/v1\/matches\?/);
    assert.equal(requests.at(-1).headers.authorization, "Bearer " + key);
    const form = await app.inject({ url: account, headers: session(id) });
    assert.equal(form.statusCode, 200);
    assert.match(form.headers["content-type"], /text\/html/);
    assert.match(form.body, /<form\b/i);
    assert.match(form.headers["content-security-policy"], /default-src 'none'/);
    assert.doesNotMatch(form.body, /<script/i);
    assertPrivate(form);
    assertPrivate(saved);
  }
  for (const url of paths) {
    for (const [id, key] of [
      [alice, first],
      [bob, second],
    ]) {
      const headers = {
        ...session(id),
        "x-user-uuid": bob,
        authorization: "Bearer client",
      };
      assert.equal((await app.inject({ url, headers })).statusCode, 200);
      const sent = requests.at(-1).headers;
      assert.equal(sent.authorization, "Bearer " + key);
      assert.equal(sent.cookie, undefined);
    }
  }
  assert.equal((await post(alice)).statusCode, 303);
  assert.equal(keys.has(alice), false);
  assert.deepEqual(await status(alice), { enabled: true, connected: false });
  assert.deepEqual(await status(bob), { enabled: true, connected: true });
  assert.equal(keys.get(bob), second);
  const after = await app.inject({ url: matches, headers: session(alice) });
  assert.equal(after.statusCode, 403);
});

test("a rejected replacement leaves the working key intact and private", async (t) => {
  const { keys, post, requests } = await setup(t);
  keys.set(alice, first);
  const malformed = "invalid-private-token";
  const invalid = await post(alice, malformed);
  assert.equal(invalid.statusCode, 400);
  assertPrivate(invalid, malformed);
  assert.equal(requests.length, 0);
  const result = await post(alice, rejected);
  assert.equal(result.statusCode, 401);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].method, "HEAD");
  assert.equal(requests[0].headers.authorization, "Bearer " + rejected);
  assert.ok(!requests[0].url.includes(rejected));
  assertPrivate(result);
  assert.equal(keys.get(alice), first);
});

test("changes require a same-origin form bound to the signed account", async (t) => {
  const { keys, post, requests } = await setup(t);
  keys.set(alice, first);
  for (const token of [second, undefined]) {
    for (const headers of [
      { "x-user-uuid": alice },
      { cookie: "session=" + alice },
    ]) {
      assert.equal((await post(alice, token, headers)).statusCode, 401);
    }
    const foreign = { ...session(alice), origin: "http://localhost.example" };
    assert.equal((await post(alice, token, foreign)).statusCode, 403);
    assert.equal((await post(alice, token, session(bob))).statusCode, 403);
  }
  assert.equal(requests.length, 0);
  assert.deepEqual([...keys], [[alice, first]]);
});

for (const [reason, options] of [
  ["missing storage", { store: null }],
  ["insecure API", { baseUrl: "http://api.example.test" }],
  ["insecure media", { mediaUrl: "http://media.example.test" }],
  ["unknown mode", { access: "typo" }],
]) {
  test("no shared access with " + reason, async (t) => {
    const { app, requests } = await setup(t, options);
    const response = await app.inject({
      url: matches,
      headers: session(alice),
    });
    assert.equal(response.statusCode, 503);
    assertPrivate(response);
    assert.equal(requests.length, 0);
  });
}

test("a token rejected by the media server cannot replace a working connection", async (t) => {
  const media = createServer((req, res) => res.writeHead(401).end());
  media.listen(0, "127.0.0.1");
  await once(media, "listening");
  t.after(() => {
    media.closeAllConnections();
    media.close();
  });
  const { post, keys } = await setup(t, {
    mediaUrl: "http://127.0.0.1:" + media.address().port,
  });
  keys.set(alice, first);
  const result = await post(alice, second);
  assert.equal(result.statusCode, 401);
  assert.equal(keys.get(alice), first);
  assertPrivate(result);
});
