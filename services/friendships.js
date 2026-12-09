import { Op, Transaction } from "sequelize";
import sequelize from "../config/database.js";
import Friend from "../models/Friend.js";

export function withFriendPairLock(userUuid, otherUuid, change) {
  // The lock must cover both directions, even before either row exists.
  const pair = JSON.stringify([userUuid, otherUuid].sort());
  return sequelize.transaction(
    { isolationLevel: Transaction.ISOLATION_LEVELS.READ_COMMITTED },
    async (transaction) => {
      await sequelize.query(
        "SELECT pg_advisory_xact_lock(55006, hashtext(:pair))",
        { replacements: { pair }, transaction },
      );
      return change(transaction);
    },
  );
}

function findFriendships(userUuid, otherUuid, transaction) {
  return Friend.findAll({
    where: {
      [Op.or]: [
        { requesterUuid: userUuid, addresseeUuid: otherUuid },
        { requesterUuid: otherUuid, addresseeUuid: userUuid },
      ],
    },
    transaction,
  });
}

async function acceptPending(friendship, reverse, transaction) {
  if (reverse?.status === "accepted") {
    await friendship.destroy({ transaction });
    return;
  }
  if (reverse?.status === "pending") {
    await reverse.destroy({ transaction });
  }
  await friendship.update({ status: "accepted" }, { transaction });
}

export function requestFriendship(userUuid, otherUuid) {
  return withFriendPairLock(userUuid, otherUuid, async (transaction) => {
    const friendships = await findFriendships(userUuid, otherUuid, transaction);
    if (friendships.some((friendship) => friendship.status === "blocked")) {
      return "unavailable";
    }
    if (friendships.some((friendship) => friendship.status === "accepted")) {
      return "already-friends";
    }

    const incoming = friendships.find(
      (friendship) => friendship.addresseeUuid === userUuid,
    );
    const outgoing = friendships.find(
      (friendship) => friendship.requesterUuid === userUuid,
    );
    if (friendships.some((friendship) => friendship.status !== "pending")) {
      return "unavailable";
    }
    if (incoming) {
      await acceptPending(incoming, outgoing, transaction);
      return "accepted";
    }
    if (outgoing) return "already-sent";

    await Friend.create(
      { requesterUuid: userUuid, addresseeUuid: otherUuid, status: "pending" },
      { transaction },
    );
    return "sent";
  });
}

export async function respondToFriendRequest(userUuid, friendId, action) {
  const request = await Friend.findOne({
    where: { id: friendId, addresseeUuid: userUuid, status: "pending" },
  });
  if (!request) return null;

  const otherUuid = request.requesterUuid;
  return withFriendPairLock(userUuid, otherUuid, async (transaction) => {
    const friendships = await findFriendships(userUuid, otherUuid, transaction);
    const pending = friendships.find(
      (friendship) =>
        friendship.id === request.id && friendship.status === "pending",
    );
    if (!pending) return null;

    if (action === "reject") {
      await pending.destroy({ transaction });
    } else {
      const reverse = friendships.find(
        (friendship) => friendship.requesterUuid === userUuid,
      );
      if (reverse?.status === "blocked") return null;
      await acceptPending(pending, reverse, transaction);
    }
    return otherUuid;
  });
}

// Deletes the accepted friendship between two users, whichever of them sent
// the original request. Pending requests and blocks are left alone.
export async function removeFriendship(
  userUuid,
  otherUserUuid,
  FriendModel = Friend,
) {
  const friendship = await FriendModel.findOne({
    where: {
      status: "accepted",
      [Op.or]: [
        { requesterUuid: userUuid, addresseeUuid: otherUserUuid },
        { requesterUuid: otherUserUuid, addresseeUuid: userUuid },
      ],
    },
  });

  if (!friendship) return false;

  await friendship.destroy();
  return true;
}
