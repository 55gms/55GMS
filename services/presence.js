import { QueryTypes } from "sequelize";

// Who is online and what they are doing, from the account's open sockets on
// any worker: chat's (room user_<uuid>) and the other pages' (notify_<uuid>,
// assets/js/chat-notify.js). Kept in user_status, where the chat API reads it.

// In the order they are shown. The proxy never carries a name: which site
// someone has open is not sent, kept or shown.
const TYPES = ["game", "watch", "music", "proxy"];
const MAX_ITEMS = 2;
const NAME_MAX = 80;
// A page load closes one socket and opens the next; only someone gone for
// longer than this is offline.
const LEAVE_GRACE_MS = 8000;
const PUBLISH_DELAY_MS = 1000;

// The activity a page reported, with anything unexpected dropped.
export function cleanActivity(items) {
  if (!Array.isArray(items)) return [];
  const clean = [];
  for (const item of items.slice(0, TYPES.length)) {
    const type = item?.type;
    if (!TYPES.includes(type) || clean.some((known) => known.type === type)) {
      continue;
    }
    const name =
      type !== "proxy" && typeof item.name === "string"
        ? Array.from(
            item.name
              .slice(0, 400)
              .replace(/[\p{Cc}\p{Cf}\s]+/gu, " ")
              .trim(),
          )
            .slice(0, NAME_MAX)
            .join("")
        : "";
    if (!name && (type === "game" || type === "music")) continue;
    clean.push(name ? { type, name } : { type });
  }
  return clean;
}

// Over several tabs, the latest report of each type.
function mergeActivity(sockets) {
  const reports = sockets
    .map((socket) => socket.data.activity)
    .filter(Boolean)
    .sort((a, b) => b.at - a.at)
    .flatMap((report) => report.items);
  return TYPES.map((type) => reports.find((item) => item.type === type))
    .filter(Boolean)
    .slice(0, MAX_ITEMS);
}

const keyOf = (activity) =>
  JSON.stringify((activity ?? []).map(({ type, name }) => [type, name ?? ""]));

export function createPresence(io, { UserStatus, sequelize }) {
  const changing = new Set();
  const leaving = new Map(); // uuid -> timer

  async function announce({ userUuid, isOnline, lastSeen, activity }) {
    // Only an open chat page shows this (user_ rooms). Everyone who shares a
    // chat sees online or offline; accepted friends also see the activity.
    const peers = await sequelize.query(
      `SELECT uuid, bool_or(friend) AS friend FROM (
         SELECT CASE WHEN "requesterUuid" = $userUuid
                     THEN "addresseeUuid" ELSE "requesterUuid" END AS uuid,
                true AS friend
           FROM friends
          WHERE status = 'accepted'
            AND ("requesterUuid" = $userUuid OR "addresseeUuid" = $userUuid)
         UNION ALL
         SELECT other."userUuid", false
           FROM chat_members mine
           JOIN chat_members other ON other."chatId" = mine."chatId"
          WHERE mine."userUuid" = $userUuid AND other."userUuid" <> $userUuid
       ) AS peers GROUP BY uuid`,
      { bind: { userUuid }, type: QueryTypes.SELECT },
    );
    const rooms = (friend) =>
      peers
        .filter((peer) => peer.friend === friend)
        .map((peer) => `user_${peer.uuid}`);
    const status = { userUuid, isOnline, lastSeen };
    const [friends, others] = [rooms(true), rooms(false)];
    if (friends.length) {
      io.to(friends).emit("user_status_change", {
        ...status,
        activity: activity ?? [],
      });
    }
    if (others.length) io.to(others).emit("user_status_change", status);
  }

  async function publish(userUuid, mayLeave) {
    const [sockets, previous] = await Promise.all([
      io.in([`user_${userUuid}`, `notify_${userUuid}`]).fetchSockets(),
      UserStatus.findOne({ where: { userUuid }, raw: true }),
    ]);
    const isOnline = sockets.length > 0;
    if (!isOnline && !mayLeave) return; // left() decides that
    const activity = isOnline ? mergeActivity(sockets) : [];
    if (
      previous
        ? previous.isOnline === isOnline &&
          keyOf(previous.activity) === keyOf(activity)
        : !isOnline
    ) {
      return;
    }
    const status = { userUuid, isOnline, lastSeen: new Date(), activity };
    await UserStatus.upsert({ ...status, socketId: null });
    await announce(status);
  }

  function report(userUuid, leaving) {
    publish(userUuid, leaving).catch((error) =>
      console.error("Error publishing presence:", error),
    );
  }

  // Something changed: published shortly, several changes together.
  function refresh(userUuid) {
    if (!userUuid || changing.has(userUuid)) return;
    changing.add(userUuid);
    setTimeout(() => {
      changing.delete(userUuid);
      report(userUuid, false);
    }, PUBLISH_DELAY_MS).unref?.();
  }

  // A socket closed: offline if no other has opened once the grace is over.
  function left(userUuid) {
    if (!userUuid) return;
    clearTimeout(leaving.get(userUuid));
    const timer = setTimeout(() => {
      leaving.delete(userUuid);
      report(userUuid, true);
    }, LEAVE_GRACE_MS);
    timer.unref?.();
    leaving.set(userUuid, timer);
  }

  return { announce, refresh, left };
}
