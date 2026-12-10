/**
 * Tracks per-room admission generations for a single socket so a leave_chat,
 * account switch, or disconnect cancels any in-flight membership check before
 * (or right after) socket.join resolves.
 */
export function createChatRoomAdmission(socket, isChatMember) {
  const roomGenerations = new Map();
  let sessionGeneration = 0;

  function roomName(chatId) {
    return `chat_${chatId}`;
  }

  function currentRoomGeneration(room) {
    return roomGenerations.get(room) || 0;
  }

  function invalidateRoom(chatId) {
    if (!chatId) return null;
    const room = roomName(chatId);
    roomGenerations.set(room, currentRoomGeneration(room) + 1);
    return room;
  }

  function invalidateAll() {
    sessionGeneration += 1;
    roomGenerations.clear();
    return sessionGeneration;
  }

  function isStillValid(userUuid, sessionGen, room, roomGen) {
    return (
      socket.connected &&
      socket.data.userUuid === userUuid &&
      sessionGeneration === sessionGen &&
      currentRoomGeneration(room) === roomGen
    );
  }

  async function joinChat(chatId) {
    const userUuid = socket.data.userUuid;
    if (!chatId || !userUuid || !socket.connected) return false;

    const room = roomName(chatId);
    const sessionGen = sessionGeneration;
    const roomGen = currentRoomGeneration(room);

    if (!(await isChatMember(chatId, userUuid))) return false;
    if (!isStillValid(userUuid, sessionGen, room, roomGen)) return false;

    await socket.join(room);
    if (!isStillValid(userUuid, sessionGen, room, roomGen)) {
      await socket.leave(room);
      return false;
    }

    return true;
  }

  async function joinAllChats(userUuid, fetchChatIds) {
    if (!userUuid || !socket.connected) return false;

    const sessionGen = sessionGeneration;
    const initialRoomGens = new Map(roomGenerations);
    const chatIds = await fetchChatIds(userUuid);

    if (
      !socket.connected ||
      socket.data.userUuid !== userUuid ||
      sessionGeneration !== sessionGen
    ) {
      return false;
    }

    await Promise.all(
      chatIds.map(async (chatId) => {
        if (!chatId) return;
        const room = roomName(chatId);
        const roomGen = initialRoomGens.get(room) || 0;
        if (!isStillValid(userUuid, sessionGen, room, roomGen)) return;
        await socket.join(room);
        if (!isStillValid(userUuid, sessionGen, room, roomGen)) {
          await socket.leave(room);
        }
      }),
    );

    return (
      socket.connected &&
      socket.data.userUuid === userUuid &&
      sessionGeneration === sessionGen
    );
  }

  function leaveChat(chatId) {
    const room = invalidateRoom(chatId);
    if (!room) return;
    return socket.leave(room);
  }

  return {
    joinChat,
    joinAllChats,
    leaveChat,
    invalidateAll,
    getSessionGeneration: () => sessionGeneration,
  };
}
