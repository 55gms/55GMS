# Chat notifications on every page

Approved 2026-12-18.

## Why

Chat messages only reach people who have `/chat` open. Signed-in visitors
playing a game or listening to music should see them too.

## Goals

- A pop-up with the sender's handle and a preview on every page with the site's navbar, over a fullscreen game too, linking to the chat.
- A live unread count on the navbar's Chat link.
- Settings to turn it off, or to hide the message text.
- Nobody can listen to, or speak as, another account over the socket.

Not goals: notifications while 55GMS is closed, browser permission prompts, sounds. Having the site open must not show someone as online in chat.

## Approaches

- **A socket on every page (picked).** Reuses the event the server already sends. Costs one connection per signed-in tab.
- **Web Push.** Reaches people with the site closed, but needs a permission prompt, a service worker and an opt-in per domain, and may be blocked on managed Chromebooks. Can be added later from `deliverMessage()`.
- **Polling an unread count.** No open connection, but late, and more load per visitor.

## Design

- `POST /api/chat-socket-token` gives the session's account a short-lived token (scope `chat`). `authenticate` and `chat_alerts_subscribe` need it. Where `ADMIN_TOKEN_SECRET` is unset there are no sessions, so the uuid is taken as before.
- `chat_alerts_subscribe` joins `notify_<uuid>`, not `user_<uuid>`, so presence is untouched, and answers with the unread count of each chat.
- `deliverMessage()` sends `chat_alert` (text cut to 200 characters) to that room, except for people viewing the chat and people who blocked the sender. `mark_read` sends it `chat_read`.
- Presence changes go to a `presence` room of chat sockets instead of every connection.
- `assets/js/chat-notify.js` is loaded by `script.js`, lives across page swaps, and is off on `/chat`, which has its own socket. Only a visible tab shows pop-ups; every tab keeps its badge.
- A chat tab in the background stops counting as viewing. An open, visible chat marks messages read as they arrive, so they are not counted as unread later.

## Left out

The chat REST routes still trust the `X-User-UUID` header. That is a separate change.
