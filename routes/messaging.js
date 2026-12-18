import { Op, QueryTypes } from "sequelize";
import DOMPurify from "isomorphic-dompurify";
import userCache from "../utils/userCache.js";
import blockingCache from "../utils/blockingCache.js";
import {
  removeFriendship,
  requestFriendship,
  respondToFriendRequest,
  withFriendPairLock,
} from "../services/friendships.js";
import { trimChatMessages } from "../services/messageRetention.js";
import accounts from "../services/accounts.js";
import {
  CHAT_SOCKET_SCOPE,
  createScopedToken,
  readSession,
} from "../utils/sessionToken.js";
import { noteSeen } from "../utils/lastSeen.js";
import {
  Chat,
  Message,
  ChatMember,
  Friend,
  UserStatus,
  sequelize,
} from "../models/index.js";
const UNKNOWN_USER = { username: "Unknown User", avatar: null };
const MAX_MESSAGES_PAGE = 200;
const SOCKET_TOKEN_TTL_MS = 10 * 60 * 1000;

// Middleware to authenticate user via UUID
const authenticateUser = (req, res, done) => {
  const uuid = req.headers["x-user-uuid"] || req.body?.uuid;
  if (!uuid) {
    return res.status(401).send({ error: "Authentication required" });
  }
  req.userUuid = uuid;
  noteSeen(uuid);
  done();
};

// An account that was told to choose a handle cannot write to chat until it
// has. The cache can be minutes behind on another worker, so before refusing
// the account is read again from the store.
const requireChosenHandle = async (req, res) => {
  try {
    const cached = await userCache.getUserByUuid(req.userUuid);
    if (cached.handlePending) {
      const fresh = await accounts.getUserByUuid(req.userUuid);
      if (fresh?.handlePending) {
        return res.status(403).send({ error: "handle_required" });
      }
      userCache.invalidateUser(req.userUuid);
    }
  } catch (error) {
    // An unknown account is turned away by the route itself.
  }
};

export default async function messagingRoutes(
  router,
  { deliverPlaylist } = {},
) {
  router.addHook("preHandler", authenticateUser);
  // What a chat socket signs in with, as the Socket.IO handshake carries no
  // session. Null where there are no sessions (no ADMIN_TOKEN_SECRET): the
  // socket then takes the uuid, as these routes do.
  router.post("/chat-socket-token", (req, res) => {
    if (!process.env.ADMIN_TOKEN_SECRET) return res.send({ token: null });
    const uuid = readSession(req)?.uuid;
    if (!uuid || String(uuid) !== String(req.userUuid)) {
      return res.status(401).send({ error: "sign_in_again" });
    }
    return res.send({
      token: createScopedToken(
        String(uuid),
        CHAT_SOCKET_SCOPE,
        SOCKET_TOKEN_TTL_MS,
      ),
    });
  });

  // GET /chats/:chatId/members
  router.get("/chats/:chatId/members", async (req, res) => {
    try {
      const chatId = req.params.chatId;
      const userUuid = req.userUuid;

      // Verify the user is a member, make sure it's a group chat, and load the
      // member list in one round of queries
      const [userMembership, chat, members] = await Promise.all([
        ChatMember.findOne({
          where: {
            chatId: chatId,
            userUuid: userUuid,
          },
          attributes: ["id"],
          raw: true,
        }),
        Chat.findByPk(chatId, { attributes: ["id", "type"], raw: true }),
        ChatMember.findAll({
          where: { chatId: chatId },
          attributes: ["userUuid", "role", "createdAt"],
          order: [
            ["role", "ASC"],
            ["createdAt", "ASC"],
          ], // Admin first, then by join order
          raw: true,
        }),
      ]);

      if (!userMembership) {
        return res.status(403).send({ error: "Not a member of this chat" });
      }

      if (!chat || chat.type !== "group") {
        return res
          .status(400)
          .send({ error: "Chat not found or not a group chat" });
      }

      const memberUuids = members.map((member) => member.userUuid);
      const [userMap, statusMap] = await Promise.all([
        getUsersByUuidMap(memberUuids),
        getStatusesByUuidMap(memberUuids),
      ]);

      // Format the response with user data from cache and status
      const formattedMembers = members.map((member) => {
        const userData = userMap.get(member.userUuid) || UNKNOWN_USER;
        const status = statusMap.get(member.userUuid);

        return {
          uuid: member.userUuid,
          username: userData.username,
          avatar: userData.avatar || null,
          premium: Boolean(userData.premium),
          role: member.role,
          status: status?.isOnline ? "online" : "offline",
          joinedAt: member.createdAt,
        };
      });

      res.send({
        success: true,
        members: formattedMembers,
        memberCount: formattedMembers.length,
      });
    } catch (error) {
      console.error("Error fetching chat members:", error);
      res.status(500).send({ error: "Internal server error" });
    }
  });

  // Leave a group chat
  // Get user's chats
  router.get("/user-chats", async (req, res) => {
    try {
      const userChats = await ChatMember.findAll({
        where: { userUuid: req.userUuid },
        include: [
          {
            model: Chat,
            as: "chat",
            include: [
              {
                model: ChatMember,
                as: "members",
                attributes: ["userUuid"],
              },
            ],
          },
        ],
        order: [[{ model: Chat, as: "chat" }, "lastActivity", "DESC"]],
      });

      const visibleMemberUuids = collectVisibleMemberUuidsFromChats(
        userChats,
        req.userUuid,
      );
      const [userMap, statusMap, messageMap] = await Promise.all([
        getUsersByUuidMap(visibleMemberUuids),
        getStatusesByUuidMap(visibleMemberUuids),
        getChatMessageMap(userChats, req.userUuid),
      ]);

      const chatsWithUsernames = formatUserChats(
        userChats,
        req.userUuid,
        userMap,
        statusMap,
        messageMap,
      );

      res.send(chatsWithUsernames);
    } catch (error) {
      console.error("Error fetching chats:", error);
      res.status(500).send({ error: "Internal server error" });
    }
  });

  // Get messages for a specific chat
  router.get("/chats/:chatId/messages", async (req, res) => {
    try {
      const { chatId } = req.params;
      // Bad or missing values fall back to the defaults: a page below 1 made a
      // negative OFFSET, which Postgres rejects, and the limit had no ceiling.
      const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
      const limit = Math.min(
        MAX_MESSAGES_PAGE,
        Math.max(1, Number.parseInt(req.query.limit, 10) || 50),
      );
      const offset = (page - 1) * limit;

      // Check if user is member of the chat
      const membership = await ChatMember.findOne({
        where: { chatId, userUuid: req.userUuid },
        attributes: ["id"],
        raw: true,
      });

      if (!membership) {
        return res
          .status(403)
          .send({ error: "Not authorized to view this chat" });
      }

      const messages = await Message.findAll({
        where: { chatId },
        order: [["createdAt", "DESC"]],
        limit,
        offset,
        raw: true,
      });

      const messagesWithUsernames =
        await addSenderUsernamesToMessages(messages);

      res.send(messagesWithUsernames.reverse()); // Return in chronological order

      // The Socket.IO mark_read path also updates this. Keep the REST update best-effort.
      void ChatMember.update(
        { lastReadAt: new Date() },
        { where: { chatId, userUuid: req.userUuid } },
      ).catch((error) => {
        console.error(
          "Error updating read timestamp after message fetch:",
          error,
        );
      });
    } catch (error) {
      console.error("Error fetching messages:", error);
      res.status(500).send({ error: "Internal server error" });
    }
  });

  // Send a message
  router.post(
    "/chats/:chatId/messages",
    { preHandler: requireChosenHandle },
    async (req, res) => {
      try {
        const { chatId } = req.params;
        const { content = "", playlistToken = null } = req.body;
        if (playlistToken !== null) {
          if (readSession(req)?.uuid !== req.userUuid)
            return res.status(401).send({ error: "sign_in" });
          if (
            typeof playlistToken !== "string" ||
            !/^[\w-]{32}$/.test(playlistToken)
          )
            return res.status(404).send({ error: "unavailable" });
        }
        if (
          typeof content !== "string" ||
          (!playlistToken && content.trim().length === 0)
        ) {
          return res.status(400).send({ error: "Message content is required" });
        }

        if (content.length > 2000) {
          return res.status(400).send({
            error: "Message too long. Maximum 2000 characters allowed.",
          });
        }

        // Sanitize content
        const sanitizedContent = DOMPurify.sanitize(content.trim());

        // Membership, chat type and sender name don't depend on each other
        const [membership, chat, senderUsername] = await Promise.all([
          ChatMember.findOne({
            where: { chatId, userUuid: req.userUuid },
            attributes: ["id"],
            raw: true,
          }),
          Chat.findByPk(chatId, { attributes: ["id", "type"], raw: true }),
          getUsernameByUuid(req.userUuid).then(
            (user) => user.username,
            (error) => {
              console.error("Error fetching sender username:", error);
              return "Unknown User";
            },
          ),
        ]);

        if (!membership) {
          return res
            .status(403)
            .send({ error: "Not authorized to send messages to this chat" });
        }

        // Check if this is a direct chat and if the user is blocked
        if (chat && chat.type === "direct") {
          // Find other chat member
          const otherMember = await ChatMember.findOne({
            where: {
              chatId,
              userUuid: { [Op.ne]: req.userUuid },
            },
            attributes: ["userUuid"],
            raw: true,
          });

          if (otherMember) {
            // Use the blocking cache to check blocking status
            const blockingStatus = await blockingCache.getBlockingStatus(
              req.userUuid,
              otherMember.userUuid,
            );

            if (blockingStatus.blockedByOther) {
              return res.status(403).send({
                error: "Cannot send message",
                blocked: true,
                message: "You have been blocked by this user",
              });
            }

            if (blockingStatus.blockedByMe) {
              return res.status(403).send({
                error: "Cannot send message",
                blocked: true,
                message: "You have blocked this user",
              });
            }
          }
        }

        if (playlistToken) {
          const [active] = await sequelize.query(
            "SELECT 1 FROM music_shares WHERE token=:playlistToken",
            { type: QueryTypes.SELECT, replacements: { playlistToken } },
          );
          if (!active) return res.status(404).send({ error: "unavailable" });
        }
        // Create message and update chat's last activity
        const [message] = await Promise.all([
          Message.create({
            chatId,
            senderUuid: req.userUuid,
            senderUsername,
            content: sanitizedContent,
            playlistToken,
            // System notices ("… has left this group") are written by the
            // server; a client must not be able to post one.
            isSystem: false,
          }),
          Chat.update({ lastActivity: new Date() }, { where: { id: chatId } }),
        ]);

        const messageWithUsername = {
          ...message.toJSON(),
          senderUsername,
        };

        res.status(201).send(messageWithUsername);
        if (playlistToken && deliverPlaylist) {
          void deliverPlaylist(messageWithUsername).catch((error) =>
            console.error("Error relaying playlist:", error),
          );
        }

        // Enforce max 200 messages per chat. The sender doesn't need to wait on it.
        void trimChatMessages(chatId).catch((error) => {
          console.error("Error trimming old chat messages:", error);
        });
      } catch (error) {
        console.error("Error sending message:", error);
        res.status(500).send({ error: "Internal server error" });
      }
    },
  );

  // Create a direct message chat
  router.post(
    "/chats/direct",
    { preHandler: requireChosenHandle },
    async (req, res) => {
      try {
        const { username } = req.body;

        if (!username) {
          return res.status(400).send({ error: "Username is required" });
        }

        // Get the other user's UUID
        let otherUserUuid;
        try {
          const userResponse = await getUserByUsername(username);
          otherUserUuid = userResponse.uuid;
        } catch (error) {
          return res.status(404).send({ error: "User not found" });
        }

        if (otherUserUuid === req.userUuid) {
          return res
            .status(400)
            .send({ error: "Cannot create chat with yourself" });
        }

        // Check if direct chat already exists
        const existingChatMembers = await ChatMember.findAll({
          include: [
            {
              model: Chat,
              as: "chat",
              where: { type: "direct" },
            },
          ],
          where: {
            userUuid: {
              [Op.in]: [req.userUuid, otherUserUuid],
            },
          },
        });

        // Group by chatId and find chats with both users
        const chatCounts = {};
        existingChatMembers.forEach((member) => {
          if (!chatCounts[member.chatId]) {
            chatCounts[member.chatId] = [];
          }
          chatCounts[member.chatId].push(member.userUuid);
        });

        const existingChatId = Object.keys(chatCounts).find(
          (chatId) =>
            chatCounts[chatId].length === 2 &&
            chatCounts[chatId].includes(req.userUuid) &&
            chatCounts[chatId].includes(otherUserUuid),
        );

        if (existingChatId) {
          return res.send({ chatId: existingChatId });
        }

        // Create new direct chat
        const chat = await Chat.create({
          type: "direct",
          createdBy: req.userUuid,
        });

        // Add both users as members
        await ChatMember.bulkCreate([
          { chatId: chat.id, userUuid: req.userUuid, role: "member" },
          { chatId: chat.id, userUuid: otherUserUuid, role: "member" },
        ]);

        res.status(201).send({ chatId: chat.id });
      } catch (error) {
        console.error("Error creating direct chat:", error);
        res.status(500).send({ error: "Internal server error" });
      }
    },
  );

  // Create a group chat
  router.post(
    "/chats/group",
    { preHandler: requireChosenHandle },
    async (req, res) => {
      try {
        const { name, members = [] } = req.body;

        if (!name || name.trim().length === 0) {
          return res.status(400).send({ error: "Group name is required" });
        }

        // Check if trying to add more than 10 people total (including creator)
        if (members.length > 9) {
          return res.status(400).send({
            error:
              "Cannot add more than 10 people to a group chat (including yourself)",
          });
        }

        const sanitizedName = DOMPurify.sanitize(name.trim());

        // Create group chat
        const chat = await Chat.create({
          name: sanitizedName,
          type: "group",
          createdBy: req.userUuid,
        });

        // Add creator as admin
        const chatMembers = [
          { chatId: chat.id, userUuid: req.userUuid, role: "admin" },
        ];

        // Add other members, but prevent adding self
        const resolvedMembers = await Promise.all(
          members.map(async (username) => {
            try {
              return await getUserByUsername(username);
            } catch (error) {
              console.error(`User ${username} not found, skipping`);
              return null;
            }
          }),
        );
        const addedUuids = new Set([req.userUuid]);
        for (const userResponse of resolvedMembers) {
          if (!userResponse || addedUuids.has(userResponse.uuid)) continue;
          addedUuids.add(userResponse.uuid);
          chatMembers.push({
            chatId: chat.id,
            userUuid: userResponse.uuid,
            role: "member",
          });
        }

        await ChatMember.bulkCreate(chatMembers);

        res.status(201).send({ chatId: chat.id });
      } catch (error) {
        console.error("Error creating group chat:", error);
        res.status(500).send({ error: "Internal server error" });
      }
    },
  );

  // Leave a group chat
  router.post("/chats/:chatId/leave", async (req, res) => {
    try {
      const { chatId } = req.params;

      // Verify that the chat exists and is a group chat
      const chat = await Chat.findOne({
        where: { id: chatId, type: "group" },
      });

      if (!chat) {
        return res.status(404).send({ error: "Group chat not found" });
      }

      // Verify that the user is a member of this chat
      const membership = await ChatMember.findOne({
        where: {
          chatId: chatId,
          userUuid: req.userUuid,
        },
      });

      if (!membership) {
        return res
          .status(404)
          .send({ error: "You are not a member of this group" });
      }

      // Get username from cache or default to "A user"
      const userInfo = await userCache.getUserInfo(req.userUuid);
      const username = userInfo ? userInfo.username : "A user";

      // Create a system message about the user leaving
      await Message.create({
        chatId,
        senderUuid: req.userUuid,
        senderUsername: username || "System",
        content: `${username} has left this group`,
        isSystem: true,
      });

      // Remove the user from the chat
      await membership.destroy();

      // Check if this was the last member
      const remainingMembers = await ChatMember.count({
        where: { chatId: chatId },
      });

      // If no members remain, delete the chat and all its messages
      if (remainingMembers === 0) {
        await Message.destroy({
          where: { chatId: chatId },
        });
        await chat.destroy();
      }

      res.send({ message: "Successfully left the group" });
    } catch (error) {
      console.error("Error leaving group chat:", error);
      res.status(500).send({ error: "Internal server error" });
    }
  });

  // Get friends list
  router.get("/friends", async (req, res) => {
    try {
      const friends = await Friend.findAll({
        where: {
          [Op.or]: [
            { requesterUuid: req.userUuid },
            { addresseeUuid: req.userUuid },
          ],
          status: "accepted",
        },
      });

      const friendUuids = friends.map((friend) =>
        friend.requesterUuid === req.userUuid
          ? friend.addresseeUuid
          : friend.requesterUuid,
      );
      const [userMap, statusMap] = await Promise.all([
        getUsersByUuidMap(friendUuids),
        getStatusesByUuidMap(friendUuids),
      ]);

      // What friends are doing goes only to a signed-in session, not to
      // whoever sends the account's uuid.
      const showActivity =
        !process.env.ADMIN_TOKEN_SECRET ||
        String(readSession(req)?.uuid) === String(req.userUuid);
      const friendsWithUsernames = friendUuids.map((friendUuid) => {
        const status = statusMap.get(friendUuid);
        const userData = userMap.get(friendUuid) || UNKNOWN_USER;
        return {
          uuid: friendUuid,
          username: userData.username,
          avatar: userData.avatar || null,
          premium: Boolean(userData.premium),
          isOnline: status?.isOnline || false,
          lastSeen: status?.lastSeen ?? null,
          activity:
            showActivity && status?.isOnline ? (status.activity ?? []) : [],
        };
      });

      res.send(friendsWithUsernames);
    } catch (error) {
      console.error("Error fetching friends:", error);
      res.status(500).send({ error: "Internal server error" });
    }
  });

  // Send friend request
  router.post(
    "/friends/request",
    { preHandler: requireChosenHandle },
    async (req, res) => {
      try {
        const { username } = req.body;

        if (!username) {
          return res.status(400).send({ error: "Username is required" });
        }

        // Get the other user's UUID
        let otherUserUuid;
        try {
          const userResponse = await getUserByUsername(username);
          otherUserUuid = userResponse.uuid;
        } catch (error) {
          return res.status(404).send({ error: "User not found" });
        }

        if (otherUserUuid === req.userUuid) {
          return res
            .status(400)
            .send({ error: "Cannot add yourself as friend" });
        }

        switch (await requestFriendship(req.userUuid, otherUserUuid)) {
          case "already-friends":
            return res.status(400).send({ error: "Already friends" });
          case "already-sent":
            return res
              .status(400)
              .send({ error: "Friend request already sent" });
          case "unavailable":
            return res
              .status(400)
              .send({ error: "Friend request unavailable" });
          case "accepted":
            return res.send({
              message: "Friend request accepted",
              accepted: true,
            });
          case "sent":
            return res.status(201).send({ message: "Friend request sent" });
        }
      } catch (error) {
        console.error("Error sending friend request:", error);
        res.status(500).send({ error: "Internal server error" });
      }
    },
  );

  // Accept/reject friend request
  router.put(
    "/friends/:friendId",
    { preHandler: requireChosenHandle },
    async (req, res) => {
      try {
        const { friendId } = req.params;
        const { action } = req.body; // 'accept' or 'reject'

        if (!["accept", "reject"].includes(action)) {
          return res.status(400).send({ error: "Invalid action" });
        }

        const requesterUuid = await respondToFriendRequest(
          req.userUuid,
          friendId,
          action,
        );
        if (!requesterUuid) {
          return res.status(404).send({ error: "Friend request not found" });
        }

        if (action === "accept") {
          let friendUsername = "Unknown User";
          try {
            const userResponse = await getUsernameByUuid(requesterUuid);
            friendUsername = userResponse.username;
          } catch (error) {
            console.error("Error fetching friend username:", error);
          }

          res.send({
            message: "Friend request accepted",
            friendUsername: friendUsername,
          });
        } else {
          res.send({ message: "Friend request rejected" });
        }
      } catch (error) {
        console.error("Error handling friend request:", error);
        res.status(500).send({ error: "Internal server error" });
      }
    },
  );

  // Remove a friend
  router.post("/friends/remove", async (req, res) => {
    try {
      const { username } = req.body;

      if (!username) {
        return res.status(400).send({ error: "Username is required" });
      }

      // Get the other user's UUID
      let otherUserUuid;
      try {
        const userResponse = await getUserByUsername(username);
        otherUserUuid = userResponse.uuid;
      } catch (error) {
        return res.status(404).send({ error: "User not found" });
      }

      const removed = await removeFriendship(req.userUuid, otherUserUuid);
      if (!removed) {
        return res.status(404).send({ error: "Friendship not found" });
      }

      res.status(200).send({ message: "Friend removed" });
    } catch (error) {
      console.error("Error removing friend:", error);
      res.status(500).send({ error: "Internal server error" });
    }
  });

  // Block a user
  router.post("/friends/block", async (req, res) => {
    try {
      const { username } = req.body;

      if (!username) {
        return res.status(400).send({ error: "Username is required" });
      }

      // Get the other user's UUID
      let otherUserUuid;
      try {
        const userResponse = await getUserByUsername(username);
        otherUserUuid = userResponse.uuid;
      } catch (error) {
        return res.status(404).send({ error: "User not found" });
      }

      if (otherUserUuid === req.userUuid) {
        return res.status(400).send({ error: "Cannot block yourself" });
      }

      const alreadyBlocked = await withFriendPairLock(
        req.userUuid,
        otherUserUuid,
        async (transaction) => {
          // Both directions can have a row: each user's own block is theirs.
          const rows = await Friend.findAll({
            where: {
              [Op.or]: [
                { requesterUuid: req.userUuid, addresseeUuid: otherUserUuid },
                { requesterUuid: otherUserUuid, addresseeUuid: req.userUuid },
              ],
            },
            transaction,
          });
          const mine = rows.find((row) => row.requesterUuid === req.userUuid);
          const theirs = rows.find(
            (row) => row.requesterUuid === otherUserUuid,
          );

          if (mine?.status === "blocked") return true;

          // Blocking ends a friendship or request sent by the other user, but
          // a block they placed stays: deleting it would let us message them
          // again as soon as we unblock.
          if (theirs && theirs.status !== "blocked") {
            await theirs.destroy({ transaction });
          }
          if (mine) {
            await mine.update({ status: "blocked" }, { transaction });
            return false;
          }
          await Friend.create(
            {
              requesterUuid: req.userUuid,
              addresseeUuid: otherUserUuid,
              status: "blocked",
            },
            { transaction },
          );
          return false;
        },
      );
      if (alreadyBlocked) {
        return res.status(200).send({ message: "User already blocked" });
      }

      // Invalidate the blocking cache for these users
      blockingCache.invalidateCache(req.userUuid, otherUserUuid);

      res.status(200).send({ message: "User blocked successfully" });
    } catch (error) {
      console.error("Error blocking user:", error);
      res.status(500).send({ error: "Internal server error" });
    }
  });

  // Unblock a user
  router.post("/friends/unblock", async (req, res) => {
    try {
      const { username } = req.body;

      if (!username) {
        return res.status(400).send({ error: "Username is required" });
      }

      // Get the other user's UUID
      let otherUserUuid;
      try {
        const userResponse = await getUserByUsername(username);
        otherUserUuid = userResponse.uuid;
      } catch (error) {
        return res.status(404).send({ error: "User not found" });
      }

      // Find the block record
      const friendship = await Friend.findOne({
        where: {
          requesterUuid: req.userUuid,
          addresseeUuid: otherUserUuid,
          status: "blocked",
        },
      });

      if (!friendship) {
        return res.status(404).send({ error: "Block record not found" });
      }

      // Remove the block (delete the friendship record)
      await friendship.destroy();

      // Invalidate the blocking cache for these users
      blockingCache.invalidateCache(req.userUuid, otherUserUuid);

      res.status(200).send({ message: "User unblocked successfully" });
    } catch (error) {
      console.error("Error unblocking user:", error);
      res.status(500).send({ error: "Internal server error" });
    }
  });

  // Get blocked users
  router.get("/friends/blocked", async (req, res) => {
    try {
      const blockedFriendships = await Friend.findAll({
        where: {
          requesterUuid: req.userUuid,
          status: "blocked",
        },
      });

      const blockedUsers = await Promise.all(
        blockedFriendships.map(async (friendship) => {
          try {
            const userResponse = await getUsernameByUuid(
              friendship.addresseeUuid,
            );
            return {
              uuid: friendship.addresseeUuid,
              username: userResponse.username,
              avatar: userResponse.avatar || null,
            };
          } catch (error) {
            return {
              uuid: friendship.addresseeUuid,
              username: "Unknown User",
              avatar: null,
            };
          }
        }),
      );

      res.send(blockedUsers);
    } catch (error) {
      console.error("Error fetching blocked users:", error);
      res.status(500).send({ error: "Internal server error" });
    }
  });

  // Get pending friend requests
  router.get("/friends/requests", async (req, res) => {
    try {
      const requests = await Friend.findAll({
        where: {
          addresseeUuid: req.userUuid,
          status: "pending",
        },
      });

      const requestsWithUsernames = await Promise.all(
        requests.map(async (request) => {
          try {
            const userResponse = await getUsernameByUuid(request.requesterUuid);
            return {
              id: request.id,
              requesterUuid: request.requesterUuid,
              requesterUsername: userResponse.username,
              requesterAvatar: userResponse.avatar || null,
              requesterPremium: Boolean(userResponse.premium),
              createdAt: request.createdAt,
            };
          } catch (error) {
            return {
              id: request.id,
              requesterUuid: request.requesterUuid,
              requesterUsername: "Unknown User",
              requesterAvatar: null,
              createdAt: request.createdAt,
            };
          }
        }),
      );

      res.send(requestsWithUsernames);
    } catch (error) {
      console.error("Error fetching friend requests:", error);
      res.status(500).send({ error: "Internal server error" });
    }
  });
}

// Helper functions

// Kept here for its existing importers.
export { removeFriendship };

function dedupe(values) {
  return [...new Set(values.filter(Boolean))];
}

function toPlainObject(record) {
  return typeof record?.toJSON === "function" ? record.toJSON() : record;
}

export async function getUsersByUuidMap(
  uuids,
  fetchUserByUuid = getUsernameByUuid,
) {
  const userMap = new Map();

  await Promise.all(
    dedupe(uuids).map(async (uuid) => {
      try {
        userMap.set(uuid, await fetchUserByUuid(uuid));
      } catch (error) {
        userMap.set(uuid, UNKNOWN_USER);
      }
    }),
  );

  return userMap;
}

export async function addSenderUsernamesToMessages(
  messages,
  fetchUserByUuid = getUsernameByUuid,
) {
  const plainMessages = messages.map(toPlainObject);
  const senderUuidsToFetch = plainMessages
    .filter((message) => !message.senderUsername && !message.isSystem)
    .map((message) => message.senderUuid);
  const userMap = await getUsersByUuidMap(senderUuidsToFetch, fetchUserByUuid);

  return plainMessages.map((message) => ({
    ...message,
    senderUsername:
      message.senderUsername ||
      userMap.get(message.senderUuid)?.username ||
      (message.isSystem ? "System" : "Unknown User"),
  }));
}

export function collectVisibleMemberUuidsFromChats(userChats, userUuid) {
  return dedupe(
    userChats.flatMap((chatMember) =>
      (chatMember.chat?.members || [])
        .filter((member) => member.userUuid !== userUuid)
        .map((member) => member.userUuid),
    ),
  );
}

async function getStatusesByUuidMap(uuids) {
  const uniqueUuids = dedupe(uuids);
  if (uniqueUuids.length === 0) {
    return new Map();
  }

  const statuses = await UserStatus.findAll({
    where: { userUuid: { [Op.in]: uniqueUuids } },
  });

  return new Map(statuses.map((status) => [status.userUuid, status]));
}

export async function getChatMessageMap(userChats, userUuid) {
  if (userChats.length === 0) {
    return new Map();
  }

  // Both lookups use the existing (chatId, createdAt) index. Passing chat
  // IDs and read times as rows keeps the SQL the same size for any chat list.
  const rows = await sequelize.query(
    `SELECT requested.chat_id AS "requestedChatId", latest.*, unread.count AS "unreadCount"
       FROM unnest($chatIds::uuid[], $lastReads::timestamptz[]) AS requested(chat_id, last_read)
       LEFT JOIN LATERAL (
         SELECT m.id, m."chatId", m."senderUuid", m."senderUsername", m.content, m."playlistToken",
                m."isEdited", m."editedAt", m."isSystem", m."createdAt", m."updatedAt"
           FROM messages m
          WHERE m."chatId" = requested.chat_id
          ORDER BY m."createdAt" DESC LIMIT 1
       ) AS latest ON true
       CROSS JOIN LATERAL (
         SELECT count(*) FROM messages m
          WHERE m."chatId" = requested.chat_id
            AND m."createdAt" > requested.last_read
            AND m."senderUuid" <> $userUuid
       ) AS unread`,
    {
      bind: {
        chatIds: userChats.map(({ chat }) => chat.id),
        lastReads: userChats.map(({ lastReadAt }) =>
          (lastReadAt || new Date(0)).toISOString(),
        ),
        userUuid,
      },
      type: QueryTypes.SELECT,
    },
  );
  return new Map(
    rows.map(({ requestedChatId, unreadCount, ...message }) => [
      requestedChatId,
      {
        lastMessage: message.id ? message : null,
        unreadCount: Number(unreadCount),
      },
    ]),
  );
}

// Unread messages in each of an account's chats that has any, by chat id.
export async function getUnreadCounts(userUuid) {
  const rows = await sequelize.query(
    `SELECT cm."chatId", count(*)::int AS count
       FROM chat_members cm
       JOIN messages m
         ON m."chatId" = cm."chatId"
        AND m."createdAt" > COALESCE(cm."lastReadAt", 'epoch')
        AND m."senderUuid" <> cm."userUuid"
      WHERE cm."userUuid" = $userUuid
      GROUP BY cm."chatId"`,
    { bind: { userUuid }, type: QueryTypes.SELECT },
  );
  return Object.fromEntries(rows.map(({ chatId, count }) => [chatId, count]));
}

export function formatUserChats(
  userChats,
  userUuid,
  userMap = new Map(),
  statusMap = new Map(),
  messageMap = new Map(),
) {
  return userChats.map((chatMember) => {
    const chat = chatMember.chat;
    let chatName = chat.name;

    const otherMembers = (chat.members || []).filter(
      (member) => member.userUuid !== userUuid,
    );

    const members = otherMembers.map((member) => {
      const userData = userMap.get(member.userUuid) || UNKNOWN_USER;
      const status = statusMap.get(member.userUuid);

      return {
        uuid: member.userUuid,
        username: userData.username,
        avatar: userData.avatar || null,
        premium: Boolean(userData.premium),
        isOnline: status?.isOnline || false,
      };
    });

    if (chat.type === "direct") {
      chatName = members[0]?.username || "Unknown User";
    }

    const messages = messageMap.get(chat.id);
    return {
      id: chat.id,
      name: chatName,
      type: chat.type,
      avatar: chat.type === "direct" ? members[0]?.avatar || null : null,
      premium: chat.type === "direct" && Boolean(members[0]?.premium),
      lastMessage: messages?.lastMessage ?? null,
      unreadCount: messages?.unreadCount ?? 0,
      members,
      lastActivity: chat.lastActivity,
    };
  });
}

// Use the userCache for getting user information
async function getUsernameByUuid(uuid) {
  try {
    const userData = await userCache.getUserByUuid(uuid);
    return userData;
  } catch (error) {
    throw new Error("User not found");
  }
}

async function getUserByUsername(username) {
  try {
    const userData = await userCache.getUserByUsername(username);
    return userData;
  } catch (error) {
    throw new Error("User not found");
  }
}
