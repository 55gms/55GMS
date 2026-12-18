// The connection every page keeps for a signed-in visitor: a pop-up for a new
// chat message, an unread count on the navbar's Chat link, and their online
// status with what they are doing, shown to friends in chat. Loaded by
// script.js and kept across page swaps. See "Notifications" and "Online
// status" in docs/chat-setup.md.
(function () {
  if (window.GMSChatNotify) return;

  const SHOWN_MS = 7000;
  const MAX_SHOWN = 3;
  const TOKEN_MS = 8 * 60 * 1000; // the server's last 10 minutes

  let socket = null;
  let account = null; // the uuid the socket is for
  let refused = null; // the session the server turned away
  let token = null;
  let unread = {};
  let stack = null;
  const shown = new Map(); // chat id -> its pop-up

  const session = () =>
    `${localStorage.getItem("uuid")}|${localStorage.getItem("gms-session")}`;

  // ---- The unread count ---------------------------------------------------

  function paintBadge() {
    // The chat page shows its own.
    const total =
      onChat() || !alertsOn()
        ? 0
        : Object.values(unread).reduce((sum, n) => sum + n, 0);
    document.querySelectorAll('.navbar a[href="/chat"]').forEach((link) => {
      let badge = link.querySelector(".gms-chat-badge");
      if (!total) {
        badge?.remove();
        return;
      }
      if (!badge) {
        badge = document.createElement("span");
        badge.className = "gms-chat-badge";
        link.appendChild(badge);
      }
      badge.textContent = total > 99 ? "99+" : String(total);
      badge.setAttribute("role", "img");
      badge.setAttribute("aria-label", `${total} unread`);
    });
  }

  // ---- Pop-ups ------------------------------------------------------------

  function addStyles() {
    if (document.getElementById("gms-chat-notify-style")) return;
    const style = document.createElement("style");
    style.id = "gms-chat-notify-style";
    style.dataset.gmsKeep = "";
    style.textContent = `
.gms-chat-badge {
  position: absolute; top: 1px; right: 0; box-sizing: border-box;
  min-width: 17px; height: 17px; padding: 0 4px; border-radius: 9px;
  background: #d92d20; color: #fff; pointer-events: none;
  font: 700 11px/17px "Roboto", sans-serif; text-align: center;
}
#gms-chat-alerts {
  position: fixed; inset: 16px 16px auto auto; z-index: 10000;
  display: flex; flex-direction: column; gap: 8px;
  width: 320px; max-width: calc(100vw - 32px); height: auto;
  margin: 0; padding: 0; border: 0; overflow: visible;
  background: none; pointer-events: none;
}
.gms-chat-alert {
  display: flex; align-items: flex-start; pointer-events: auto;
  color: var(--site-text, #fff);
  background: color-mix(in srgb, var(--site-surface-2, #5e7594) 62%, #000);
  border: 1px solid var(--site-border, #353d49);
  border-radius: var(--site-radius-md, 14px);
  box-shadow: 0 10px 28px var(--site-shadow, rgba(0, 0, 0, 0.35));
  font-family: "Roboto", sans-serif;
  animation: gms-chat-alert-in 0.18s ease-out;
}
.gms-chat-alert a {
  flex: 1; min-width: 0; padding: 12px 0 12px 14px;
  color: inherit; text-decoration: none;
}
.gms-chat-alert strong, .gms-chat-alert span {
  display: block; overflow: hidden; text-overflow: ellipsis;
}
.gms-chat-alert strong { font-size: 14px; white-space: nowrap; }
.gms-chat-alert span {
  display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2;
  margin-top: 3px; font-size: 13px; line-height: 1.35; overflow-wrap: anywhere;
}
.gms-chat-alert button {
  flex: none; width: 36px; height: 36px; margin: 3px; padding: 0;
  border: 0; border-radius: 10px; background: none; color: inherit;
  font-size: 20px; line-height: 1; cursor: pointer;
}
.gms-chat-alert a:focus-visible, .gms-chat-alert button:focus-visible {
  outline: 2px solid currentColor; outline-offset: -3px;
  border-radius: 10px;
}
@keyframes gms-chat-alert-in { from { opacity: 0; transform: translateY(-8px); } }
@media (prefers-reduced-motion: reduce) { .gms-chat-alert { animation: none; } }`;
    document.head.appendChild(style);
  }

  function openStack() {
    if (!stack) {
      stack = document.createElement("div");
      stack.id = "gms-chat-alerts";
      stack.dataset.gmsKeep = "";
      stack.setAttribute("role", "status");
      stack.setAttribute("popover", "manual");
    }
    if (!stack.isConnected) document.body.appendChild(stack);
    // Below the navbar, whose Chat link carries the count.
    const bar = document.fullscreenElement
      ? null
      : document.querySelector(".navbar");
    const below = bar ? bar.getBoundingClientRect().bottom + 12 : 0;
    stack.style.top = `${Math.max(16, below)}px`;
    // A popover opened after a game went fullscreen shows above it.
    if (typeof stack.showPopover !== "function") return;
    try {
      const open = stack.matches(":popover-open");
      if (open && !document.fullscreenElement) return;
      if (open) stack.hidePopover();
      stack.showPopover();
    } catch {}
  }

  function dismiss(chatId) {
    const alert = shown.get(chatId);
    if (!alert) return;
    clearTimeout(alert.timer);
    alert.el.remove();
    shown.delete(chatId);
  }

  function dismissAll() {
    [...shown.keys()].forEach(dismiss);
  }

  function hideLater(alert, chatId) {
    clearTimeout(alert.timer);
    alert.timer = setTimeout(() => dismiss(chatId), SHOWN_MS);
  }

  function build(chatId) {
    const el = document.createElement("div");
    el.className = "gms-chat-alert";
    const link = document.createElement("a");
    link.href = `/chat/${encodeURIComponent(chatId)}`;
    const title = document.createElement("strong");
    const text = document.createElement("span");
    link.append(title, text);
    link.addEventListener("click", () => setTimeout(() => dismiss(chatId)));
    const close = document.createElement("button");
    close.type = "button";
    close.textContent = "×";
    close.setAttribute("aria-label", "Dismiss");
    close.addEventListener("click", () => dismiss(chatId));
    el.append(link, close);

    const alert = { el, title, text, count: 0, timer: 0 };
    for (const type of ["pointerenter", "focusin"]) {
      el.addEventListener(type, () => clearTimeout(alert.timer));
    }
    for (const type of ["pointerleave", "focusout"]) {
      el.addEventListener(type, () => hideLater(alert, chatId));
    }
    return alert;
  }

  // One pop-up per chat: later messages update the one on screen.
  function pop(chatId, { senderUsername, content }) {
    let alert = shown.get(chatId);
    if (!alert) {
      while (shown.size >= MAX_SHOWN) dismiss(shown.keys().next().value);
      alert = build(chatId);
      shown.set(chatId, alert);
    }
    alert.count += 1;
    const name = senderUsername || "Someone";
    const from = /^[a-z0-9-]{3,16}$/.test(name) ? `@${name}` : name;
    alert.title.textContent =
      alert.count > 1 ? `${from} (${alert.count} new)` : from;
    alert.text.textContent =
      localStorage.getItem("gms-chat-notify-text") === "false"
        ? "New message"
        : String(content || "New message");
    openStack();
    if (!alert.el.isConnected) stack.appendChild(alert.el);
    hideLater(alert, chatId);
  }

  // ---- The connection -----------------------------------------------------

  function loadIo() {
    if (window.io) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const script = document.createElement("script");
      script.src = new URL("/socket.io/socket.io.js", location.origin).href;
      script.onload = resolve;
      script.onerror = reject;
      document.head.appendChild(script);
    });
  }

  // False when the server will not have this session (signed out, or chat is
  // off); throws when it could not be asked.
  async function getToken(uuid) {
    if (token && Date.now() - token.at < TOKEN_MS) return true;
    const asked = session();
    const response = await fetch("/api/chat-socket-token", {
      method: "POST",
      headers: { "X-User-UUID": uuid },
    });
    if (response.status === 401 || response.status === 503) {
      refused = asked;
      return false;
    }
    if (!response.ok) throw new Error(`chat token: ${response.status}`);
    const { token: value } = await response.json();
    if (account === uuid) token = { value, at: Date.now() };
    return true;
  }

  function disconnect() {
    socket?.disconnect();
    socket = null;
    account = null;
    token = null;
    sent = null;
    unread = {};
    dismissAll();
    paintBadge();
  }

  async function connect(uuid) {
    account = uuid;
    try {
      if (!(await getToken(uuid))) {
        if (account === uuid) disconnect();
        return;
      }
      await loadIo();
    } catch {
      // Tried again on the next page.
      if (account === uuid) disconnect();
      return;
    }
    if (account !== uuid || socket) return;

    const own = window.io(location.origin, {
      transports: ["websocket"],
      forceNew: true,
    });
    socket = own;

    const subscribe = async () => {
      try {
        if (!(await getToken(uuid))) {
          if (socket === own) disconnect();
          return;
        }
      } catch {
        if (socket === own) setTimeout(subscribe, 15000);
        return;
      }
      if (socket !== own || !own.connected) return;
      const activity = currentActivity();
      sent = null;
      own
        .timeout(10000)
        .emit(
          "chat_alerts_subscribe",
          { uuid, token: token?.value, activity },
          (error, answer) => {
            if (socket !== own || error || !answer?.ok) return;
            unread = { ...answer.unread };
            sent = JSON.stringify(activity);
            beatAt = Date.now();
            paintBadge();
          },
        );
    };
    own.on("connect", subscribe);

    own.on("chat_alert", (data) => {
      if (socket !== own || !data?.chatId) return;
      const chatId = String(data.chatId);
      unread[chatId] = (unread[chatId] || 0) + 1;
      paintBadge();
      if (!document.hidden && !onChat() && alertsOn()) pop(chatId, data);
    });

    own.on("chat_read", (data) => {
      if (socket !== own || !data?.chatId) return;
      const chatId = String(data.chatId);
      delete unread[chatId];
      paintBadge();
      dismiss(chatId);
    });
  }

  // ---- What the visitor is doing --------------------------------------------

  const CHECK_MS = 3000;
  const HIDDEN_MS = 60 * 1000;
  const HEARTBEAT_MS = 5 * 60 * 1000;
  let seenAt = Date.now();
  let sent = null; // the activity the server has, as JSON
  let last = null; // the one found at the previous check
  let beatAt = 0;

  const text = (selector) =>
    document.querySelector(selector)?.textContent.trim() || "";

  const artist = (track) =>
    typeof track.artist === "string"
      ? track.artist
      : (track.artists || []).map((one) => one?.name || one).join(", ");

  function currentActivity() {
    if (localStorage.getItem("gms-chat-activity") === "false") return [];
    const items = [];
    const path = location.pathname;
    // A game or a film in a tab left behind a minute ago no longer counts;
    // music does.
    if (!document.hidden) seenAt = Date.now();
    if (Date.now() - seenAt < HIDDEN_MS) {
      if (path.startsWith("/misc/play/")) {
        const name = text("#gameframe .titletext");
        if (name && name !== "No title provided") {
          items.push({ type: "game", name });
        }
      } else if (/^\/misc\/media\/(movie|tv)\.html$/.test(path)) {
        items.push({ type: "watch", name: text("#titletext") });
      } else if (path === "/b") {
        // Never which site.
        items.push({ type: "proxy" });
      }
    }
    const music = window.GMSMusic?.state;
    if (music?.track?.title && (music.playing || music.buffering)) {
      const by = artist(music.track);
      items.push({
        type: "music",
        name: music.track.title + (by ? ` by ${by}` : ""),
      });
    }
    return items;
  }

  // Sent once it has held for two checks, so the gap between two songs or a
  // page on its way elsewhere shows nothing.
  function reportActivity() {
    if (!socket?.connected || sent === null) return;
    const items = currentActivity();
    const now = JSON.stringify(items);
    if (now === last && now !== sent) {
      socket.emit("activity", items);
      sent = now;
    }
    last = now;
    if (Date.now() - beatAt > HEARTBEAT_MS) {
      beatAt = Date.now();
      socket.emit("heartbeat");
    }
  }

  // ---- The page -------------------------------------------------------------

  const onChat = () => /^\/(c|chat)(\.html)?(\/|$)/.test(location.pathname);
  const alertsOn = () => localStorage.getItem("gms-chat-notify") !== "false";

  // Matches the connection to the account, and the count to the page.
  function refresh() {
    const uuid = localStorage.getItem("uuid");
    const wanted = uuid && session() !== refused;
    if (account && (!wanted || account !== uuid)) disconnect();
    if (onChat() || !alertsOn()) dismissAll();
    paintBadge();
    if (wanted && !account) connect(uuid);
  }

  addStyles();
  window.addEventListener("gms:swap", refresh);
  window.addEventListener("storage", (event) => {
    if (
      event.key === null ||
      ["uuid", "gms-session", "gms-chat-notify"].includes(event.key)
    ) {
      refresh();
    }
  });
  setInterval(reportActivity, CHECK_MS);
  window.GMSChatNotify = { refresh };
  refresh();
})();
