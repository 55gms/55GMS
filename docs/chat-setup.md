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

## API

All routes start with `/api`.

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

| Event                               | Purpose                                                     |
| ----------------------------------- | ----------------------------------------------------------- |
| `authenticate`                      | Tie the socket to an account, and optionally join its chats |
| `join_chat`, `leave_chat`           | Join or leave a chat's room                                 |
| `viewing_chat`, `stop_viewing_chat` | Say which chat is open                                      |
| `send_message`                      | Relay a message already stored through the API              |
| `typing_start`, `typing_stop`       | Show or hide the typing indicator                           |
| `mark_read`                         | Mark a chat as read                                         |
| `heartbeat`                         | Keep the account shown as online                            |

### Server to client

| Event                      | Purpose                             |
| -------------------------- | ----------------------------------- |
| `new_message`              | A message in a joined chat          |
| `new_message_notification` | A message to show as a notification |
| `user_typing`              | Someone started or stopped typing   |
| `user_status_change`       | Someone went online or offline      |
| `messages_read`            | Someone read a chat                 |
| `error`                    | A request failed                    |

## Code

| Path                           | Purpose                           |
| ------------------------------ | --------------------------------- |
| `index.js`                     | Socket.IO events                  |
| `routes/messaging.js`          | API routes                        |
| `services/messageRetention.js` | Deletes old messages              |
| `models/`                      | Chats, messages, members, friends |
| `static/chat.html`             | The chat page                     |

## Troubleshooting

- **`/chat` goes to the home page:** chat is off. Check that the startup log says `Chat: on`.
- **Messages only arrive after a refresh:** check that your reverse proxy passes WebSockets through, and that `REDIS_URL` is set if you run more than one process.
- **Database errors:** see [Troubleshooting](setup.md#troubleshooting) in the setup guide.
