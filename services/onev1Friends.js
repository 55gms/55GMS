import Friend from "../models/Friend.js";
import { Op } from "sequelize";
import { GameError, query } from "./onev1.js";
import {
  removeFriendship,
  requestFriendship,
  respondToFriendRequest,
} from "./friendships.js";

// 4.46's friends are 55GMS friends (the `friends` table the site's
// messaging uses), so a request sent in the game shows on the site and the
// other way round. The game names players by account uuid.

const UUID = /^[0-9a-f-]{36}$/i;
const MAX_IDS = 100;
const RECENT = 20;

// The other player's uuid from whichever parameter the call uses.
// The game's friend ID field takes letters and digits only, so a typed ID
// arrives without its dashes; they are put back.
export function dashed(id) {
  const m =
    /^([0-9a-f]{8})([0-9a-f]{4})([0-9a-f]{4})([0-9a-f]{4})([0-9a-f]{12})$/i.exec(
      id,
    );
  return m ? m.slice(1).join("-") : id;
}

function otherOf(params) {
  const id = dashed(
    String(params.friendId ?? params.userId ?? params.id ?? "").trim(),
  ).toLowerCase();
  if (!UUID.test(id)) throw new GameError("Unknown player");
  return id;
}

// A list of uuids from a JSON array or comma list.
function idsOf(value) {
  let list = value;
  if (!Array.isArray(list)) {
    try {
      list = JSON.parse(String(value ?? "[]"));
    } catch {
      list = String(value ?? "").split(",");
    }
  }
  if (!Array.isArray(list)) return [];
  return [...new Set(list.map(String).filter((id) => UUID.test(id)))].slice(
    0,
    MAX_IDS,
  );
}

const entry = (userId, at) => ({
  UserId: userId,
  Timestamp: at ? new Date(at).getTime() : 0,
  Status: "",
});

// Opponents from decided matches, newest first.
export async function recentPlayers(uuid) {
  const rows = await query(
    `SELECT p->>'uuid' AS other, max(m.created_at) AS at
       FROM onev1_matches m, jsonb_array_elements(m.players) p
      WHERE m.players @> CAST(:me AS jsonb) AND p->>'uuid' <> :uuid
        AND m.created_at > now() - interval '30 days'
      GROUP BY 1 ORDER BY 2 DESC LIMIT ${RECENT}`,
    { uuid, me: JSON.stringify([{ uuid }]) },
  );
  return rows.map((row) => entry(row.other, row.at));
}

// UserFriends: accepted friends, requests sent and requests received.
export async function friendList(uuid) {
  const rows = await Friend.findAll({
    where: { [Op.or]: [{ requesterUuid: uuid }, { addresseeUuid: uuid }] },
  });
  const out = {
    Friends: [],
    SentInvites: [],
    PendingInvites: [],
    RecentlyPlayed: [],
  };
  for (const row of rows) {
    const mine = row.requesterUuid === uuid;
    const other = mine ? row.addresseeUuid : row.requesterUuid;
    if (row.status === "accepted")
      out.Friends.push(entry(other, row.updatedAt));
    else if (row.status === "pending") {
      (mine ? out.SentInvites : out.PendingInvites).push(
        entry(other, row.createdAt),
      );
    }
  }
  out.RecentlyPlayed = await recentPlayers(uuid);
  return out;
}

// friends/friendData: { uuid: FriendData } for accounts that exist. The
// game sends the ids as a form body on a GET, which the browser drops, so
// without ids this answers for everyone on the player's lists.
export async function friendData(uuid, params) {
  let ids = idsOf(params.friendIDs ?? params.friendIds ?? params.ids);
  if (!ids.length) {
    const lists = await friendList(uuid);
    ids = [
      ...new Set(
        [
          lists.Friends,
          lists.SentInvites,
          lists.PendingInvites,
          lists.RecentlyPlayed,
        ]
          .flat()
          .map((f) => f.UserId),
      ),
    ].slice(0, MAX_IDS);
  }
  if (!ids.length) return {};
  const rows = await query(
    `SELECT u.uuid, u.username, COALESCE(u.last_seen_at, u."createdAt") AS seen, p.equipped
       FROM users u LEFT JOIN onev1_profiles p ON p.uuid = u.uuid
      WHERE u.uuid IN (:ids)`,
    { ids },
  );
  const out = {};
  for (const row of rows) {
    out[row.uuid] = {
      Nickname: row.username,
      IsRandomGeneratedName: false,
      EquippedCharacterSkin: row.equipped?.character?.[0] || "",
      LastLogin: row.seen ? new Date(row.seen).getTime() : 0,
    };
  }
  return out;
}

async function exists(uuid) {
  const [row] = await query(`SELECT 1 AS ok FROM users WHERE uuid = :uuid`, {
    uuid,
  });
  return Boolean(row);
}

// friends/add: a request, or the acceptance of one the other player sent.
export async function addFriend(uuid, params) {
  const other = otherOf(params);
  if (other === uuid) throw new GameError("Cannot add yourself as friend");
  if (!(await exists(other))) throw new GameError("Unknown player");
  const result = await requestFriendship(uuid, other);
  if (result === "unavailable")
    throw new GameError("Friend request unavailable");
  return {};
}

// friends/add: the player opened another's friend link (friends/token), so
// the two are friends at once. `owner` is the account the link's token
// names; the link must be that friendId's.
export async function addFriendWithLink(uuid, params, owner) {
  const other = otherOf(params);
  if (!owner || owner !== other) throw new GameError("Invalid friend link");
  if (other === uuid) throw new GameError("Cannot add yourself as friend");
  if (!(await exists(other))) throw new GameError("Unknown player");
  // As if the link's owner asked and this player accepted.
  const asked = await requestFriendship(other, uuid);
  if (asked === "unavailable")
    throw new GameError("Friend request unavailable");
  if (asked !== "accepted" && asked !== "already-friends") {
    if ((await requestFriendship(uuid, other)) === "unavailable")
      throw new GameError("Friend request unavailable");
  }
  return {};
}

async function respond(uuid, params, action) {
  const other = otherOf(params);
  const request = await Friend.findOne({
    where: { requesterUuid: other, addresseeUuid: uuid, status: "pending" },
  });
  if (!request) throw new GameError("Friend request not found");
  if (!(await respondToFriendRequest(uuid, request.id, action))) {
    throw new GameError("Friend request not found");
  }
  return {};
}

export const acceptFriend = (uuid, params) => respond(uuid, params, "accept");
export const rejectFriend = (uuid, params) => respond(uuid, params, "reject");

// friends/remove: an accepted friend, or a request this player sent.
export async function removeFriend(uuid, params) {
  const other = otherOf(params);
  if (!(await removeFriendship(uuid, other))) {
    await Friend.destroy({
      where: { requesterUuid: uuid, addresseeUuid: other, status: "pending" },
    });
  }
  return {};
}

// friends/recentPlayers: the game sends whom it saw; the list comes from
// decided matches instead.
export const updateRecentPlayers = (uuid) => recentPlayers(uuid);

// { friends: accepted, pending: requests either way } as uuids, for the
// multiplayer server's chat (presence for friends, messages for both).
export async function friendUuids(uuid) {
  const rows = await Friend.findAll({
    where: {
      status: ["accepted", "pending"],
      [Op.or]: [{ requesterUuid: uuid }, { addresseeUuid: uuid }],
    },
  });
  const out = { friends: [], pending: [] };
  for (const row of rows) {
    const other =
      row.requesterUuid === uuid ? row.addresseeUuid : row.requesterUuid;
    (row.status === "accepted" ? out.friends : out.pending).push(other);
  }
  return out;
}
