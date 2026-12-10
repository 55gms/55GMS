import assert from "node:assert/strict";
import test from "node:test";

import { createChatRoomAdmission } from "../utils/chatRooms.js";

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createFakeSocket(userUuid = "user-1", { asyncJoin = false } = {}) {
  const rooms = new Set();
  const joinGates = new Map();
  return {
    connected: true,
    data: { userUuid },
    rooms,
    joinGates,
    async join(room) {
      if (asyncJoin) {
        const gate = deferred();
        joinGates.set(room, gate);
        await gate.promise;
      }
      rooms.add(room);
    },
    async leave(room) {
      rooms.delete(room);
    },
  };
}

test("member join_chat succeeds and admits socket to room", async () => {
  const socket = createFakeSocket("user-1");
  const admission = createChatRoomAdmission(socket, async () => true);

  const joined = await admission.joinChat("chat-1");

  assert.equal(joined, true);
  assert.equal(socket.rooms.has("chat_chat-1"), true);
});

test("non-member join_chat is rejected and does not join room", async () => {
  const socket = createFakeSocket("user-1");
  const admission = createChatRoomAdmission(socket, async () => false);

  const joined = await admission.joinChat("chat-1");

  assert.equal(joined, false);
  assert.equal(socket.rooms.has("chat_chat-1"), false);
});

test("leave_chat during pending membership check cancels admission", async () => {
  const socket = createFakeSocket("user-1");
  const membershipCheck = deferred();
  const admission = createChatRoomAdmission(
    socket,
    () => membershipCheck.promise,
  );

  const pendingJoin = admission.joinChat("chat-1");
  admission.leaveChat("chat-1");
  membershipCheck.resolve(true);

  const joined = await pendingJoin;

  assert.equal(joined, false);
  assert.equal(socket.rooms.has("chat_chat-1"), false);
});

test("leave_chat during async socket.join immediately leaves and rejects admission", async () => {
  const socket = createFakeSocket("user-1", { asyncJoin: true });
  const admission = createChatRoomAdmission(socket, async () => true);

  const pendingJoin = admission.joinChat("chat-1");
  // Let isChatMember resolve so socket.join is entered.
  await Promise.resolve();
  await Promise.resolve();

  admission.leaveChat("chat-1");
  socket.joinGates.get("chat_chat-1").resolve();

  const joined = await pendingJoin;

  assert.equal(joined, false);
  assert.equal(socket.rooms.has("chat_chat-1"), false);
});

test("re-joining after leave cancels the stale join but admits the newer join", async () => {
  const socket = createFakeSocket("user-1");
  const checks = [deferred(), deferred()];
  let callIndex = 0;
  const admission = createChatRoomAdmission(
    socket,
    () => checks[callIndex++].promise,
  );

  const firstJoin = admission.joinChat("chat-1");
  admission.leaveChat("chat-1");
  const secondJoin = admission.joinChat("chat-1");

  checks[0].resolve(true);
  assert.equal(await firstJoin, false);
  assert.equal(socket.rooms.has("chat_chat-1"), false);

  checks[1].resolve(true);
  assert.equal(await secondJoin, true);
  assert.equal(socket.rooms.has("chat_chat-1"), true);
});

test("invalidateAll cancels pending admission even if socket returns to same user", async () => {
  const socket = createFakeSocket("user-1");
  const membershipCheck = deferred();
  const admission = createChatRoomAdmission(
    socket,
    () => membershipCheck.promise,
  );

  const pendingJoin = admission.joinChat("chat-1");
  admission.invalidateAll();
  socket.data.userUuid = "user-2";
  socket.data.userUuid = "user-1";
  membershipCheck.resolve(true);

  const joined = await pendingJoin;

  assert.equal(joined, false);
  assert.equal(socket.rooms.has("chat_chat-1"), false);
});

test("disconnecting during pending membership check cancels admission", async () => {
  const socket = createFakeSocket("user-1");
  const membershipCheck = deferred();
  const admission = createChatRoomAdmission(
    socket,
    () => membershipCheck.promise,
  );

  const pendingJoin = admission.joinChat("chat-1");
  socket.connected = false;
  membershipCheck.resolve(true);

  const joined = await pendingJoin;

  assert.equal(joined, false);
  assert.equal(socket.rooms.has("chat_chat-1"), false);
});

test("joinAllChats skips a room left while chat membership is loading", async () => {
  const socket = createFakeSocket("user-1");
  const fetchChats = deferred();
  const admission = createChatRoomAdmission(socket, async () => true);

  const pendingJoinAll = admission.joinAllChats(
    "user-1",
    () => fetchChats.promise,
  );
  admission.leaveChat("chat-left");
  fetchChats.resolve(["chat-keep", "chat-left"]);

  const joined = await pendingJoinAll;

  assert.equal(joined, true);
  assert.equal(socket.rooms.has("chat_chat-keep"), true);
  assert.equal(socket.rooms.has("chat_chat-left"), false);
});
