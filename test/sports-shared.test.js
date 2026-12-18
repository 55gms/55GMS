import assert from "node:assert/strict";
import { mkdtemp, rm, rmdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import Fastify from "fastify";
import sportsRoutes from "../routes/sports.js";

const prefix = "/api/sports";
const matches = prefix + "/v1/matches";
const playback = matches + "/0123456789abcdef/playback";
const media = prefix + "/v1/media/" + "c".repeat(32);
const config = {
  api: "http://127.0.0.1:17888",
  media: "http://127.0.0.1:17887",
  token: "a".repeat(64),
};

async function setup(t) {
  const dir = await mkdtemp(join(tmpdir(), "sports-shared-"));
  const configFile = join(dir, "sports.json");
  const app = Fastify();
  t.after(async () => {
    await app.close();
    await rm(configFile, { force: true });
    await rmdir(dir);
  });
  const save = (value) => {
    const text = typeof value === "string" ? value : JSON.stringify(value);
    return writeFile(configFile, text, { mode: 0o600 });
  };
  await save(config);
  const requests = [];
  // Capture all outbound calls, including any accidental fallback to an
  // environment URL. The tests never contact a real service.
  t.mock.method(globalThis, "fetch", async (url, { headers }) => {
    requests.push({ url: String(url), headers: new Headers(headers) });
    return new Response("{}", {
      headers: { "content-type": "application/json" },
    });
  });
  app.register(sportsRoutes, { prefix, configFile, configTtlMs: 0 });
  await app.ready();
  return { app, requests, save };
}

test("guests use the shared service and cannot override its credentials or destination", async (t) => {
  const { app, requests } = await setup(t);
  const client = {
    authorization: "Bearer browser",
    cookie: "session=browser",
    "x-gms-session": "browser",
    "x-sports-api-token": "browser",
    "x-sports-api-url": config.media,
    "x-forwarded-host": "browser.invalid",
  };
  for (const url of [matches, playback, media + ".m3u8", media + ".ts"]) {
    const base = url.startsWith(media) ? config.media : config.api;
    for (const headers of [{}, client]) {
      const response = await app.inject({ url, headers });
      assert.equal(response.statusCode, 200, url);
      const sent = requests.at(-1);
      assert.equal(sent.url, base + url.slice(prefix.length));
      assert.equal(sent.headers.get("authorization"), "Bearer " + config.token);
      for (const name of Object.keys(client)) {
        if (name === "authorization") continue;
        assert.equal(sent.headers.has(name), false, name);
      }
      assert.ok(!JSON.stringify(response.headers).includes(config.token));
      assert.ok(!response.body.includes(config.token));
    }
  }
  assert.equal(requests.length, 8);
});

test("the old account form and connection status are gone", async (t) => {
  const { app, requests } = await setup(t);
  for (const path of ["/account", "/connection"]) {
    for (const method of ["GET", "POST"]) {
      const response = await app.inject({ method, url: prefix + path });
      assert.equal(response.statusCode, 404);
    }
  }
  assert.equal(requests.length, 0);
});

test("broken or incomplete settings and remote HTTP fail closed even after a valid request", async (t) => {
  const { app, requests, save } = await setup(t);
  assert.equal((await app.inject(matches)).statusCode, 200);
  const cases = {
    truncated: "{",
    disabled: {},
    missingApi: { ...config, api: undefined },
    missingMedia: { ...config, media: undefined },
    missingToken: { ...config, token: undefined },
    emptyToken: { ...config, token: "" },
    invalidToken: { ...config, token: "z".repeat(64) },
    insecureApi: { ...config, api: "http://api.example.invalid" },
    insecureMedia: { ...config, media: "http://127.0.0.1.example.invalid" },
  };
  for (const [label, bad] of Object.entries(cases)) {
    await save(bad);
    for (const url of [matches, media + ".ts"]) {
      const response = await app.inject(url);
      assert.equal(response.statusCode, 503, label);
      assert.ok(!response.body.includes(config.token));
    }
  }
  assert.equal(requests.length, 1);
});

test("zero config TTL picks up rotated credentials and origins on the next request", async (t) => {
  const { app, requests, save } = await setup(t);
  assert.equal((await app.inject(matches)).statusCode, 200);
  const updated = {
    api: config.media,
    media: config.api,
    token: "b".repeat(64),
  };
  await save(updated);
  assert.equal((await app.inject(playback)).statusCode, 200);
  assert.equal((await app.inject(media + ".ts")).statusCode, 200);
  assert.deepEqual(
    requests.map(({ url, headers }) => [
      new URL(url).origin,
      headers.get("authorization"),
    ]),
    [
      [config.api, "Bearer " + config.token],
      [updated.api, "Bearer " + updated.token],
      [updated.media, "Bearer " + updated.token],
    ],
  );
});
