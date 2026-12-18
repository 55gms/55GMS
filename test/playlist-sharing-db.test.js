import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import Fastify from "fastify";
import { createSessionToken } from "../utils/sessionToken.js";

// Opt in with a disposable Postgres database, never the app's POSTGRES_URL.
const url = process.env.MUSIC_TEST_DATABASE_URL;
test(
  "unlisted playlists, private saves and chat delivery",
  { skip: !url },
  async (t) => {
    Object.assign(process.env, {
      POSTGRES_URL: url,
      ACCOUNT_BACKEND: "postgres",
      ADMIN_TOKEN_SECRET: randomUUID(),
      REDIS_URL: "",
    });
    const { sequelize, User, Chat, ChatMember, Friend } =
      await import("../models/index.js");
    const { ensureMusicLibrarySchema } =
      await import("../services/music/librarySchema.js");
    const app = Fastify();
    t.after(async () => {
      await app.close();
      await sequelize.close();
    });
    await sequelize.sync();
    await ensureMusicLibrarySchema(sequelize);
    await ensureMusicLibrarySchema(sequelize);
    const delivered = [];
    app.register((await import("../routes/musicLibrary.js")).default);
    app.register((await import("../routes/messaging.js")).default, {
      prefix: "/chat",
      deliverPlaylist: async (m) => delivered.push(m),
    });
    const [owner, listener, other] = await Promise.all(
      ["dj", "fan", "other"].map((username) =>
        User.create({
          uuid: randomUUID(),
          username: username + randomUUID().slice(0, 6),
          password: "unused",
        }),
      ),
    );
    const call = (user, method, url, payload) =>
      app.inject({
        url,
        method,
        payload,
        headers: user
          ? {
              "x-user-uuid": user.uuid,
              "x-gms-session": createSessionToken(
                user.uuid,
                process.env.ADMIN_TOKEN_SECRET,
              ),
            }
          : {},
      });
    const song = {
      id: "abcdefghijk",
      title: "A",
      duration: 90,
      cover: "/api/music/cover/a",
    };
    const created = await call(owner, "POST", "/playlists", {
      name: "Night Drive",
      tracks: [song, song, { ...song, title: "B" }, { ...song, title: "C" }],
    });
    assert.equal(created.statusCode, 200, created.body);
    const path = "/playlists/" + created.json().id;
    assert.equal(
      (await call(owner, "GET", path)).json().playlist.shareToken,
      null,
    );
    for (const [method, suffix, body] of [
      ["GET", ""],
      ["PUT", "/share"],
      ["DELETE", "/share"],
      ["DELETE", ""],
      ["PATCH", "", { name: "Stolen" }],
      ["POST", "/tracks", { tracks: [song] }],
      ["PATCH", "/order", { from: 0, to: 1 }],
      ["DELETE", "/tracks/0"],
    ]) {
      assert.equal(
        (await call(listener, method, path + suffix, body)).statusCode,
        404,
      );
    }
    const tokens = await Promise.all(
      Array.from(
        { length: 5 },
        async () => (await call(owner, "PUT", path + "/share")).json().token,
      ),
    );
    const [token] = tokens;
    assert.match(token, /^[\w-]{32}$/);
    assert.equal(new Set(tokens).size, 1);
    const share = "/shares/" + token;
    const guest = await call(null, "GET", share + "?preview=1");
    assert.match(guest.headers["cache-control"], /no-store/);
    assert.equal(guest.json().tracks.length, 3);
    assert.equal(guest.json().handle, owner.username);
    assert.equal(guest.json().duration, 360);
    assert.ok(
      !guest.body.includes(owner.uuid) && !guest.body.includes(song.id),
    );
    const before = (await call(null, "GET", share)).json();
    assert.equal(before.tracks.length, 4);
    assert.ok(before.tracks.every((row) => !row.track.id));
    assert.notEqual(before.tracks[0].entryId, before.tracks[1].entryId);
    assert.equal((await call(null, "POST", share + "/listen")).statusCode, 401);
    assert.equal((await call(null, "PUT", share + "/save")).statusCode, 401);
    assert.equal(
      (await call(listener, "POST", share + "/listen")).statusCode,
      200,
    );
    const save = () => call(listener, "PUT", share + "/save");
    for (const r of await Promise.all([save(), save(), save()]))
      assert.equal(r.statusCode, 200, r.body);
    await call(other, "PUT", share + "/save");
    await call(other, "DELETE", share + "/save");
    assert.deepEqual((await call(other, "GET", "/saved")).json(), []);
    await call(owner, "PATCH", path + "/order", { from: 0, to: 2 });
    await call(owner, "PATCH", path, { name: "Sunrise" });
    const after = (
      await call(null, "GET", share + "?revision=" + before.revision)
    ).json();
    assert.equal(after.tracks[2].entryId, before.tracks[0].entryId);
    const saved = (await call(listener, "GET", "/")).json().saved;
    assert.equal(saved.length, 1);
    assert.equal(saved[0].name, "Sunrise");
    assert.equal(
      (await call(owner, "GET", share)).body.includes(listener.uuid),
      false,
    );
    await t.test(
      "chat previews skip missing rows, full views retain them, and empty shares still open",
      async () => {
        const sourceId = "text:list:example";
        const imported = await call(owner, "POST", "/import/save", {
          sourceId,
          name: "Imported",
          rows: [
            {
              track: { title: "Not found", id: "legacy:missing" },
              missing: true,
            },
            { track: song },
          ],
        });
        const playlist = "/playlists/" + imported.json().id;
        const url =
          "/shares/" +
          (await call(owner, "PUT", playlist + "/share")).json().token;
        const preview = (await call(null, "GET", url + "?preview=1")).json();
        assert.equal(preview.count, 2);
        assert.deepEqual(
          preview.tracks.map((row) => row.track.title),
          ["A"],
        );
        const full = (await call(null, "GET", url)).json();
        assert.equal(full.tracks[0].missing, true);
        assert.equal(full.tracks[1].entryId, preview.tracks[0].entryId);
        assert.equal(
          (await call(null, "GET", url + "?revision=" + full.revision)).json()
            .tracks,
          undefined,
        );
        await call(owner, "DELETE", playlist + "/tracks/1");
        await call(owner, "DELETE", playlist + "/tracks/0");
        const empty = (
          await call(null, "GET", url + "?revision=" + full.revision)
        ).json();
        assert.equal(empty.count, 0);
        assert.deepEqual(empty.tracks, []);
      },
    );
    const group = await Chat.create({
      createdBy: owner.uuid,
      type: "group",
      name: "Friends",
    });
    const direct = await Chat.create({ createdBy: owner.uuid, type: "direct" });
    for (const chat of [group, direct])
      await ChatMember.bulkCreate(
        [owner, listener].map((u) => ({
          chatId: chat.id,
          userUuid: u.uuid,
          role: "member",
        })),
      );
    await Friend.create({
      requesterUuid: listener.uuid,
      addresseeUuid: owner.uuid,
      status: "blocked",
    });
    const messages = (id) => "/chat/chats/" + id + "/messages";
    const attach = (user, chat) =>
      call(user, "POST", messages(chat.id), {
        content: "listen!",
        playlistToken: token,
      });
    assert.equal((await attach(other, group)).statusCode, 403);
    assert.equal((await attach(owner, direct)).statusCode, 403);
    assert.equal((await attach(owner, group)).statusCode, 201);
    assert.deepEqual(
      delivered.map((m) => m.playlistToken),
      [token],
    );
    const results = await Promise.all([
      save(),
      call(owner, "DELETE", path + "/share"),
      save(),
    ]);
    assert.equal(results[1].statusCode, 200);
    for (const r of results)
      assert.ok([200, 404].includes(r.statusCode), r.body);
    const [message] = (await call(listener, "GET", messages(group.id))).json();
    assert.equal(message.content, "listen!");
    assert.equal(message.playlistToken, token);
    assert.equal((await attach(owner, group)).statusCode, 404);
    assert.deepEqual((await call(listener, "GET", "/saved")).json(), []);
    const fresh = (await call(owner, "PUT", path + "/share")).json().token;
    assert.notEqual(fresh, token);
    assert.equal(
      (await call(listener, "GET", "/shares/" + fresh)).json().saved,
      false,
    );
    assert.deepEqual(
      (await call(null, "GET", share)).json(),
      (await call(null, "GET", "/shares/" + "a".repeat(32))).json(),
    );
    assert.equal((await save()).statusCode, 404);
    assert.equal(
      (await call(listener, "POST", share + "/listen")).statusCode,
      404,
    );
    await call(listener, "PUT", "/shares/" + fresh + "/save");
    await call(owner, "DELETE", path);
    assert.equal((await call(null, "GET", "/shares/" + fresh)).statusCode, 404);
    assert.deepEqual((await call(listener, "GET", "/saved")).json(), []);
  },
);
