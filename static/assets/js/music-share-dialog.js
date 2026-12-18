import { api } from "/assets/js/music-api.js?v=1";
import { escapeHtml as h, icon } from "/assets/js/music-icons.js?v=1";
import { sharePath, sendToChats } from "/assets/js/music-sharing.js";
import { unavailable } from "/assets/js/music-shares.js";

async function chat(path, body) {
  const response = await fetch("/api/" + path, {
    method: body ? "POST" : "GET",
    headers: {
      "X-User-UUID": localStorage.getItem("uuid"),
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.message || data.error);
  return data;
}

async function destinations() {
  const [friends, chats] = await Promise.all([
    chat("friends"),
    chat("user-chats"),
  ]);
  return [
    ...friends.map(({ username }) => ({ username, label: "@" + username })),
    ...chats
      .filter((c) => c.type === "group")
      .map((c) => ({ id: c.id, label: c.name, group: true })),
  ];
}

export function showShare(app, playlist) {
  const dialog = document.createElement("dialog");
  dialog.className = "mu-share-dialog";
  dialog.setAttribute("aria-labelledby", "mu-share-title");
  dialog.innerHTML = `<button class="icon-btn close" aria-label="Close">${icon("x")}</button>
    <h2 id="mu-share-title">Share ${h(playlist.name)}</h2>
    <p>Anyone with the link can see your @handle and the full playlist.</p>
    <section></section><p role="status"></p>`;
  const body = dialog.querySelector("section");
  const status = dialog.querySelector("[role=status]");
  const path = "library/playlists/" + playlist.id + "/share";
  const close = () => dialog.close();
  dialog.querySelector(".close").onclick = close;
  dialog.onclose = () => dialog.remove();
  app.main.append(dialog);
  dialog.showModal();

  async function enable() {
    const { token } = await api(path, { method: "PUT" });
    playlist.shareToken = token;
    sync(token);
    return token;
  }
  function sync(token) {
    for (const other of [
      app.view()?._playlist,
      app.lib?.playlists.find((p) => p.id === playlist.id),
    ]) {
      if (other?.id === playlist.id) other.shareToken = token;
    }
  }
  function button(label, symbol, run) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "mu-btn";
    b.innerHTML = icon(symbol) + h(label);
    b.onclick = async () => {
      status.textContent = "";
      const buttons = [...body.querySelectorAll("button")];
      for (const item of buttons) item.disabled = true;
      try {
        await run();
      } catch {
        status.textContent = "Couldn’t complete that action. Try again.";
      } finally {
        for (const item of buttons) item.disabled = false;
      }
    };
    body.append(b);
    return b;
  }
  function menu() {
    status.textContent = "";
    body.replaceChildren();
    button("Copy link", "link", async () => {
      const token = await enable();
      const url = location.origin + sharePath(token);
      try {
        await navigator.clipboard.writeText(url);
        app.toast("Link copied");
        close();
      } catch {
        menu();
        const field = document.createElement("input");
        field.className = "mu-input";
        field.readOnly = true;
        field.value = url;
        field.setAttribute("aria-label", "Playlist link");
        body.append(field);
        field.select();
        status.textContent = "Copy the selected link.";
      }
    });
    button("Send in chat", "listStart", async () => {
      status.textContent = "Loading friends and groups…";
      const choices = await destinations();
      if (dialog.open) picker(choices);
    });
    if (playlist.shareToken)
      button("Stop sharing", "minus", () => {
        body.innerHTML =
          "<p>Old links and chat cards will stop working. This playlist will disappear from everyone’s saved playlists.</p>";
        button("Cancel", "left", menu);
        button("Stop sharing", "minus", async () => {
          await api(path, { method: "DELETE" });
          unavailable(playlist.shareToken);
          playlist.shareToken = null;
          sync(null);
          app.toast("Sharing stopped");
          close();
        });
      });
  }
  function picker(choices) {
    status.textContent = "";
    body.innerHTML = `<input class="mu-input" type="search" placeholder="Find friends and groups" aria-label="Find friends and groups">
      <div class="recipients"></div>
      <textarea class="mu-input" maxlength="2000" rows="2" placeholder="Add a message (optional)" aria-label="Optional message"></textarea>`;
    const search = body.querySelector("input");
    const list = body.querySelector(".recipients");
    const note = body.querySelector("textarea");
    const selected = new Set();
    let retry = null;
    let playlistToken;
    function filter() {
      const q = search.value.toLowerCase().trim();
      list.replaceChildren();
      for (const choice of choices) {
        if (!choice.label.toLowerCase().includes(q)) continue;
        const label = document.createElement("label");
        label.innerHTML = `<input type="checkbox">${icon(choice.group ? "library" : "user")}<span>${h(choice.label)}</span>`;
        const box = label.querySelector("input");
        box.checked = selected.has(choice);
        box.onchange = () => {
          if (box.checked) selected.add(choice);
          else selected.delete(choice);
          send.disabled = !selected.size;
        };
        list.append(label);
      }
      if (!list.childElementCount)
        list.textContent = "No friends or groups found";
    }
    search.oninput = filter;
    button("Back", "left", menu);
    const send = button("Send", "listStart", async () => {
      const targets = retry ?? [...selected];
      const content = note.value.trim();
      playlistToken ??= await enable();
      status.textContent = "Sending…";
      retry = await sendToChats(targets, async (choice) => {
        if (!choice.id)
          choice.id = (
            await chat("chats/direct", { username: choice.username })
          ).chatId;
        await chat("chats/" + choice.id + "/messages", {
          content,
          playlistToken,
        });
      });
      if (!retry.length) {
        app.toast("Playlist sent");
        close();
        return;
      }
      search.hidden = true;
      note.readOnly = true;
      list.replaceChildren();
      for (const choice of retry) {
        const line = document.createElement("p");
        line.textContent = "Couldn’t send to " + choice.label;
        list.append(line);
      }
      status.textContent = "Only failed destinations will be retried.";
      send.innerHTML = icon("refresh") + "Retry failed";
    });
    send.disabled = true;
    filter();
    search.focus();
  }
  menu();
}
