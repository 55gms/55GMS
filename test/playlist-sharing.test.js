import assert from "node:assert/strict";
import test from "node:test";
import { registerHooks } from "node:module";
import { setImmediate as flush } from "node:timers/promises";
import {
  attachment,
  parseShare,
  sharePath,
  signInPath,
  refreshQueue,
  sendToChats,
} from "../static/assets/js/music-sharing.js";

const token = "ABC-def_".repeat(4);
const path = sharePath(token);
test("foreign links open locally, including after login", () => {
  for (const url of [
    path,
    "https://another.example" + path,
    "http://localhost:8080" + path + "/",
  ]) {
    assert.equal(parseShare(url), token);
    assert.deepEqual(attachment({ content: " " + url + "\n" }), {
      token,
      note: "",
    });
  }
  for (const text of [
    "try " + path,
    path + " note",
    path + "?url=evil",
    path + "#fragment",
    "javascript:" + path,
    "//example.org" + path,
    "https://a@b" + path,
    "https://a/../" + path,
    path + "!",
    path.slice(0, -1),
  ]) {
    assert.equal(attachment({ content: text }), null);
  }
  assert.deepEqual(
    attachment({ content: "hello " + path, playlistToken: token }),
    { token, note: "hello " + path },
  );
  const login = new URL(signInPath(token), "https://here.example");
  assert.equal(login.pathname, "/login");
  assert.equal(login.searchParams.get("next"), path);
});

test("partial delivery retries only the failed destinations", async () => {
  const sent = [];
  const failed = await sendToChats(
    ["friend", "group", "second"],
    async (name) => {
      if (name !== "group") throw Error();
      sent.push(name);
    },
  );
  assert.deepEqual(failed, ["friend", "second"]);
  assert.deepEqual(
    await sendToChats(failed, async (name) => sent.push(name)),
    [],
  );
  assert.deepEqual(sent, ["group", "friend", "second"]);
});

const track = (entryId, id = entryId) => ({
  id: id.repeat(11),
  entryId,
  title: entryId,
});
const a = track("a"),
  b = track("b"),
  c = track("c"),
  d = track("d"),
  duplicate = track("e", "a");
const manual = { id: "x".repeat(11), playNext: true };
test("shuffle preserves surviving occurrences and manual picks without replaying completed ones", () => {
  const tail = { id: b.id };
  const { queue, original } = refreshQueue(
    [a, b, manual, duplicate, c, tail],
    1,
    [b, c, duplicate, d, a],
    true,
    () => 0.5,
  );
  assert.deepEqual(queue, [a, b, manual, duplicate, d, c, tail]);
  assert.deepEqual(original, [a, b, manual, c, duplicate, d, tail]);
  assert.deepEqual(refreshQueue(queue, 1, [], true).queue, [
    a,
    b,
    manual,
    tail,
  ]);
});

test("real player keeps its source and position through edits, reconnect and revocation", async (t) => {
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier.startsWith("/assets/js/"))
        return {
          url: new URL("../static" + specifier, import.meta.url).href,
          shortCircuit: true,
        };
      return next(specifier, context);
    },
  });
  t.after(() => hooks.deregister());
  let signedIn = false,
    redirect;
  const events = new EventTarget();
  const audio = Object.assign(new EventTarget(), {
    setAttribute() {},
    pause() {
      this.paused = true;
    },
    async play() {
      this.paused = false;
    },
    currentTime: 0,
    volume: 1,
  });
  const native = {
    setInterval() {},
    setTimeout() {},
    clearTimeout() {},
    addEventListener(el, type, fn) {
      el.addEventListener(type, fn);
    },
  };
  Object.assign(globalThis, {
    document: { body: { appendChild() {} }, createElement: () => audio },
    window: Object.assign(events, { GMSSwap: { native } }),
    sessionStorage: { getItem: () => null },
    localStorage: { getItem: () => (signedIn ? "user" : null) },
    location: { assign: (path) => (redirect = path) },
  });
  let revision = 1,
    songs = [a, b, c],
    revoked = false;
  let delayed;
  const requests = [];
  const payload = () => ({
    name: "Night Drive",
    revision: String(revision),
    tracks: songs.map((track) => ({ entryId: track.entryId, track })),
  });
  globalThis.fetch = async (url) => {
    requests.push(url);
    assert.ok(url.startsWith("/api/music/"));
    if (url.includes("/source/")) return Response.json({ url });
    if (revoked)
      return Response.json({ error: "unavailable" }, { status: 404 });
    if (delayed) return delayed.promise;
    if (url.endsWith("revision=" + revision))
      return Response.json({ revision: String(revision) });
    return Response.json(payload());
  };
  const { shareAction, watchShare } =
    await import("../static/assets/js/music-shares.js");
  for (const action of ["play", "queue", "save"]) {
    redirect = null;
    await shareAction(token, action);
    assert.equal(redirect, signInPath(token));
  }
  assert.deepEqual(requests, []);
  signedIn = true;
  const player = (await import("../static/assets/js/music-player.js")).default;
  window.GMSSwap.music = async () => player;
  await shareAction(token, "play", { entryId: c.entryId });
  await flush();
  assert.equal(player.state.index, 2);
  assert.equal(player.state.track.id, c.id);
  await shareAction(token, "play");
  await flush();
  player.playNext(manual);
  const source = audio.src;
  audio.currentTime = 42;
  songs = [c, d];
  revision++;
  events.dispatchEvent(new Event("online"));
  await flush();
  assert.equal(player.state.position, 42);
  assert.equal(audio.src, source);
  assert.deepEqual(
    player.state.queue.map((t) => t.id),
    [a.id, manual.id, c.id, d.id],
  );
  await player.next();
  await flush();
  assert.equal(player.state.track.id, manual.id);
  await player.next();
  await flush();
  assert.equal(player.state.track.id, c.id);
  await shareAction(token, "queue");
  assert.ok(!player.state.queue.at(-1).entryId);
  const updates = [];
  delayed = Promise.withResolvers();
  const stale = watchShare(token, (data) => updates.push(data));
  revoked = true;
  events.dispatchEvent(new Event("focus"));
  await flush();
  delayed.resolve(Response.json(payload()));
  await flush();
  assert.deepEqual(updates, [null]);
  stale.stop();
  assert.equal(player.state.context.type, "revoked");
  assert.equal(player.state.track.id, c.id);
  assert.deepEqual(
    player.state.queue.slice(player.state.index + 1).map((t) => t.id),
    [c.id, d.id],
  );
  assert.ok(player.state.playing);
  await player.next();
  assert.ok(!player.state.track.entryId);
});
