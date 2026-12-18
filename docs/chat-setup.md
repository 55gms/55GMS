# Chat

Direct messages, group chats and friends, delivered in real time through Socket.IO and stored in PostgreSQL.

## Setup

Chat turns on by itself once accounts and a database are configured. Follow [Accounts and chat](setup.md#accounts-and-chat) in the setup guide.

With more than one server process, such as pm2 in cluster mode, also set `REDIS_URL`. Without it, a message only reaches people connected to the same process.

Chat is at `/chat`, for signed-in accounts.

## How it behaves

- A message can be up to 2,000 characters and is sanitized with DOMPurify before it is stored.
- Messages are deleted after a year, and each chat keeps its latest 200.
- Only members of a chat can read it or post in it.
- In a direct chat, neither person can send messages while one has blocked the other.
- An account that still has to choose a handle cannot send messages.

## Online status

`services/presence.js` works it out from the account's open sockets on every worker.

- Someone is online while any 55GMS page is open and signed in, and offline 8 seconds after the last one closes. A status with no heartbeat for 30 minutes is cleared.
- Friends also see what they are doing, in the chat header, the friends list and group members: "Playing 2048", "Listening to Nights by Frank Ocean", "Watching …" or "Browsing the proxy". The site open in the proxy is never sent.
- A game, film or the proxy stops showing after its tab has been hidden for a minute; music keeps showing.
- Only the latest activity is kept (`user_status.activity`). "Show friends my activity" in Settings (`gms-chat-activity`) turns it off.

## Notifications

- The chat page shows its own pop-ups for chats that are not open.
- Every other page with the navbar shows pop-ups and an unread count on the Chat link (`static/assets/js/chat-notify.js`, loaded by `script.js`), over a fullscreen game too. Clicking one opens the chat.
- Nobody is notified of a chat they have open in a visible tab, or of messages from an account they blocked.
- Settings can turn them off (`gms-chat-notify`) or hide the message text (`gms-chat-notify-text`).
- They need an open 55GMS tab; there are no browser push notifications.

## API

All routes start with `/api`. Each needs the login session of the account named in `X-User-UUID`, and answers 401 `sign_in_again` without it. A server with no `ADMIN_TOKEN_SECRET` has no sessions and takes the uuid alone.

### Chats and messages

| Route                          | Purpose                                                          |
| ------------------------------ | ---------------------------------------------------------------- |
| `GET /user-chats`              | List the account's chats                                         |
| `POST /chats/direct`           | Start a direct chat                                              |
| `POST /chats/group`            | Create a group chat                                              |
| `GET /chats/:chatId/members`   | List a chat's members                                            |
| `GET /chats/:chatId/messages`  | Read messages, 50 to a page (`page`, and `limit` of 200 at most) |
| `POST /chats/:chatId/messages` | Send a message                                                   |
| `POST /chats/:chatId/leave`    | Leave a chat                                                     |

### Friends

| Route                    | Purpose                    |
| ------------------------ | -------------------------- |
| `GET /friends`           | List friends               |
| `GET /friends/requests`  | List pending requests      |
| `POST /friends/request`  | Send a request             |
| `PUT /friends/:friendId` | Accept or reject a request |
| `POST /friends/remove`   | Remove a friend            |
| `GET /friends/blocked`   | List blocked accounts      |
| `POST /friends/block`    | Block an account           |
| `POST /friends/unblock`  | Unblock an account         |

## Socket.IO events

### Client to server

| Event                               | Purpose                                                                                                                                      |
| ----------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `authenticate`                      | Sign the chat page in with a token from `POST /chat-socket-token`, and optionally join its chats                                             |
| `chat_alerts_subscribe`             | Sent by every page with the same token and its activity: hear of new messages and show the account as online. Answers with the unread counts |
| `activity`                          | What the account is doing: `{ type, name }` items, `type` being `game`, `watch`, `music` or `proxy` (never named)                            |
| `join_chat`, `leave_chat`           | Join or leave a chat's room                                                                                                                  |
| `viewing_chat`, `stop_viewing_chat` | Say which chat is open                                                                                                                       |
| `send_message`                      | Relay a message already stored through the API                                                                                               |
| `typing_start`, `typing_stop`       | Show or hide the typing indicator                                                                                                            |
| `mark_read`                         | Mark a chat as read                                                                                                                          |
| `heartbeat`                         | Keep the account shown as online; every open page sends it every 5 minutes                                                                   |

### Server to client

| Event                      | Purpose                                                                                                                                                  |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `new_message`              | A message in a joined chat                                                                                                                               |
| `new_message_notification` | A message to show as a notification                                                                                                                      |
| `user_typing`              | Someone started or stopped typing                                                                                                                        |
| `user_status_change`       | Someone went online or offline, or does something else. Sent to the chat pages of people who share a chat with them; `activity` only to accepted friends |
| `chat_alert`               | A new message, for the pages other than chat to show                                                                                                     |
| `chat_read`                | The account read a chat, so its unread count is cleared                                                                                                  |
| `messages_read`            | Someone read a chat                                                                                                                                      |
| `error`                    | A request failed                                                                                                                                         |

## Code

| Path                              | Purpose                                                    |
| --------------------------------- | ---------------------------------------------------------- |
| `index.js`                        | Socket.IO events                                           |
| `routes/messaging.js`             | API routes                                                 |
| `services/presence.js`            | Online status and activity                                 |
| `static/assets/js/chat-notify.js` | Notifications, the unread count and activity on every page |
| `services/messageRetention.js`    | Deletes old messages                                       |
| `models/`                         | Chats, messages, members, friends                          |
| `static/chat.html`                | The chat page                                              |

## Troubleshooting

- **`/chat` goes to the home page:** chat is off. Check that the startup log says `Chat: on`.
- **Messages only arrive after a refresh:** check that your reverse proxy passes WebSockets through, and that `REDIS_URL` is set if you run more than one process.
- **Database errors:** see [Troubleshooting](setup.md#troubleshooting) in the setup guide.
