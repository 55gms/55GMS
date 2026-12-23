// The Share dialog of a playlist: pick friends and groups to send it to, copy
// its link, or stop sharing. Opening it shares nothing; the first copy or send
// does (docs/music.md, "Sharing playlists").

import { api } from "/assets/js/music-api.js?v=1";
import { escapeHtml as h, icon } from "/assets/js/music-icons.js?v=1";
import { sharePath, sendToChats } from "/assets/js/music-sharing.js";
import { unavailable } from "/assets/js/music-shares.js";
import { mosaic } from "/assets/js/music-views.js?v=4";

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

// Friends and groups, the latest conversations first (the order user-chats
// comes in), then friends not talked to yet, online ones first.
async function destinations() {
  const [friends, chats] = await Promise.all([
    chat("friends"),
    chat("user-chats"),
  ]);
  const left = new Map(friends.map((f) => [f.uuid, f]));
  const person = (f) => ({
    username: f.username,
    label: "@" + f.username,
    avatar: f.avatar,
    online: f.isOnline,
    detail: f.isOnline ? "Online" : "",
  });
  const list = [];
  for (const c of chats) {
    if (c.type === "group") {
      const people = (c.members?.length || 0) + 1;
      list.push({
        id: c.id,
        label: c.name,
        detail: `Group · ${people} ${people === 1 ? "person" : "people"}`,
      });
      continue;
    }
    const friend = left.get(c.members?.[0]?.uuid);
    if (!friend) continue;
    left.delete(friend.uuid);
    list.push(person(friend));
  }
  const rest = [...left.values()].sort(
    (a, b) =>
      Number(b.isOnline) - Number(a.isOnline) ||
      a.username.localeCompare(b.username),
  );
  return [...list, ...rest.map(person)];
}

function face(choice) {
  const picture = /^a\d{2}$/.test(choice.avatar || "")
    ? `<img src="/img/avatars/${choice.avatar}.svg" alt="">`
    : h([...choice.label.replace(/^@/, "").trim()][0]?.toUpperCase() || "?");
  return `<span class="face${choice.online ? " is-online" : ""}"><i>${picture}</i></span>`;
}

export function showShare(app, playlist) {
  const dialog = document.createElement("dialog");
  dialog.className = "mu-share-dialog";
  dialog.setAttribute("aria-labelledby", "mu-share-title");
  const covers = playlist.covers || [];
  const songs = `${playlist.count ?? 0} ${playlist.count === 1 ? "song" : "songs"}`;
  const glow = covers.find(Boolean);
  dialog.innerHTML = `<header>
      ${glow ? `<img class="glow" src="${h(glow)}" alt="">` : ""}
      ${mosaic(covers)}
      <div><small>Share playlist</small><h2 id="mu-share-title">${h(playlist.name)}</h2><p><span></span><button type="button" class="stop">Stop sharing</button></p></div>
      <button type="button" class="icon-btn close" aria-label="Close">${icon("x")}</button>
    </header>
    <label class="find">${icon("search")}<input type="search" placeholder="Search friends and groups" aria-label="Search friends and groups" autocomplete="off" spellcheck="false"></label>
    <div class="people" role="group" aria-label="Friends and groups"></div>
    <p class="status" role="status"></p>
    <footer></footer>`;

  const $ = (selector) => dialog.querySelector(selector);
  const search = $(".find input");
  const list = $(".people");
  const status = $(".status");
  const footer = $("footer");
  const path = "library/playlists/" + playlist.id + "/share";
  const close = () => dialog.close();

  let choices = null;
  let mode = "link"; // what the footer shows: "link", "send" or "stop"
  let busy = false;
  const selected = new Set();
  const sent = new Set();
  const failed = new Set();

  async function enable() {
    const { token } = await api(path, { method: "PUT" });
    setToken(token);
    return token;
  }

  function setToken(token) {
    playlist.shareToken = token;
    for (const other of [
      app.view()?._playlist,
      app.lib?.playlists.find((p) => p.id === playlist.id),
    ]) {
      if (other?.id === playlist.id) other.shareToken = token;
    }
    renderState();
  }

  function renderState() {
    $("header p span").textContent =
      songs + (playlist.shareToken ? " · Shared by link" : " · Private");
    $(".stop").hidden = !playlist.shareToken;
  }

  // One action at a time, with its button showing it is working.
  async function work(button, run) {
    if (busy) return;
    busy = true;
    status.textContent = "";
    button.setAttribute("aria-busy", "true");
    dialog.classList.add("is-busy");
    try {
      await run();
    } catch {
      status.textContent = "That didn’t work. Try again.";
    } finally {
      busy = false;
      button.removeAttribute("aria-busy");
      dialog.classList.remove("is-busy");
    }
  }

  // --- people ----------------------------------------------------------------------

  async function loadPeople() {
    list.innerHTML =
      '<div class="ghost" aria-hidden="true"><i></i><b></b></div>'.repeat(4);
    try {
      choices = await destinations();
      renderPeople();
    } catch {
      list.innerHTML = `<div class="none"><p>Couldn’t load your friends.</p><button type="button" class="mu-btn">Try again</button></div>`;
      list.querySelector("button").onclick = loadPeople;
    }
  }

  function renderPeople() {
    if (!choices) return;
    const q = search.value.toLowerCase().trim().replace(/^@/, "");
    const shown = choices.filter((c) => c.label.toLowerCase().includes(q));
    list.replaceChildren(...shown.map(personRow));
    if (shown.length) return;
    list.innerHTML = choices.length
      ? `<div class="none"><p>Nobody matches “${h(search.value.trim())}”.</p></div>`
      : `<div class="none"><p><b>No friends yet</b>Add friends in <a href="/chat">Chat</a> and send them playlists here.</p></div>`;
  }

  function personRow(choice) {
    const row = document.createElement("label");
    const done = sent.has(choice);
    const error = failed.has(choice);
    const detail = done ? "Sent" : error ? "Couldn’t send" : choice.detail;
    row.className = "person";
    row.classList.toggle("is-failed", error);
    row.innerHTML = `${face(choice)}<span class="who"><b>${h(choice.label)}</b>${detail ? `<small>${h(detail)}</small>` : ""}</span><input type="checkbox"><span class="tick" aria-hidden="true">${icon("check")}</span>`;
    const box = row.querySelector("input");
    box.checked = done || selected.has(choice);
    box.disabled = done;
    box.onchange = () => {
      if (busy) return void (box.checked = selected.has(choice));
      if (box.checked) selected.add(choice);
      else selected.delete(choice);
      renderFooter(selected.size ? "send" : "link");
    };
    return row;
  }

  // --- footer ----------------------------------------------------------------------

  function renderFooter(next) {
    // Keep the message while people are added or removed.
    if (next === "send" && mode === "send") return void updateSend();
    if (next !== mode) status.textContent = "";
    mode = next;
    footer.dataset.mode = next;
    if (next === "send") sendFooter();
    else if (next === "stop") stopFooter();
    else linkFooter();
  }

  function linkFooter() {
    footer.innerHTML = `<div class="about"><b>Share with a link</b><small>Anyone with the link can see your @handle and the full playlist.</small></div>
      <button type="button" class="solid copy">${icon("link")}<span>Copy link</span></button>`;
    const copy = $(".copy");
    copy.onclick = () => work(copy, copyLink);
  }

  async function copyLink() {
    const url = location.origin + sharePath(await enable());
    let copied = true;
    try {
      await navigator.clipboard.writeText(url);
    } catch {
      copied = false;
    }
    if (!dialog.open) return;
    linkFooter();
    if (copied) {
      const button = $(".copy");
      button.classList.add("is-done");
      button.innerHTML = icon("check") + '<span role="status">Copied</span>';
      button.focus();
      setTimeout(() => {
        if (!button.isConnected) return;
        button.classList.remove("is-done");
        button.innerHTML = icon("link") + "<span>Copy link</span>";
      }, 2400);
      return;
    }
    // The browser refused the clipboard: show the link to copy by hand.
    const field = document.createElement("input");
    field.className = "mu-input by-hand";
    field.readOnly = true;
    field.value = url;
    field.setAttribute("aria-label", "Playlist link");
    footer.append(field);
    field.select();
    status.textContent = "Copy the selected link.";
  }

  function stopFooter() {
    footer.innerHTML = `<div class="about"><b>Stop sharing this playlist?</b><small>Links and chat cards you sent stop working, and it leaves everyone’s saved playlists.</small></div>
      <button type="button" class="quiet keep">Keep sharing</button>
      <button type="button" class="danger">Stop sharing</button>`;
    $(".keep").onclick = () => {
      if (busy) return;
      renderFooter(selected.size ? "send" : "link");
      $(".stop").focus();
    };
    const stop = $(".danger");
    stop.onclick = () =>
      work(stop, async () => {
        await api(path, { method: "DELETE" });
        unavailable(playlist.shareToken);
        setToken(null);
        // A card already sent points at the old link: allow sending again.
        sent.clear();
        renderPeople();
        renderFooter(selected.size ? "send" : "link");
        status.textContent = "Sharing stopped. This playlist is private.";
        $("footer button")?.focus();
      });
  }

  function sendFooter() {
    footer.innerHTML = `<textarea class="mu-input" maxlength="2000" rows="1" placeholder="Add a message" aria-label="Message (optional)"></textarea>
      <button type="button" class="solid send">${icon("send")}<span></span></button>`;
    const button = $(".send");
    button.onclick = () => work(button, () => send($("textarea")));
    updateSend();
  }

  function updateSend() {
    const retry = [...selected].every((c) => failed.has(c));
    $(".send span").textContent =
      (retry ? "Retry" : "Send") +
      (selected.size > 1 ? ` (${selected.size})` : "");
  }

  async function send(note) {
    const targets = [...selected];
    const content = note.value.trim();
    note.readOnly = true;
    try {
      const playlistToken = await enable();
      const missed = await sendToChats(targets, async (choice) => {
        if (!choice.id)
          choice.id = (
            await chat("chats/direct", { username: choice.username })
          ).chatId;
        await chat("chats/" + choice.id + "/messages", {
          content,
          playlistToken,
        });
      });
      failed.clear();
      selected.clear();
      for (const choice of targets) {
        if (missed.includes(choice)) {
          failed.add(choice);
          selected.add(choice);
        } else sent.add(choice);
      }
      if (!missed.length) {
        app.toast(
          targets.length === 1
            ? `Sent to ${targets[0].label}`
            : `Sent to ${targets.length} chats`,
        );
        return close();
      }
      // Show who it didn't reach; they stay picked for Retry.
      search.value = "";
      renderPeople();
      list.querySelector(".is-failed")?.scrollIntoView({ block: "nearest" });
      updateSend();
      status.textContent =
        missed.length === targets.length
          ? "Couldn’t send it. Try again."
          : `Sent to ${targets.length - missed.length} of ${targets.length}. Retry the rest.`;
    } finally {
      note.readOnly = false;
    }
  }

  // --- open ------------------------------------------------------------------------

  $(".close").onclick = close;
  $(".stop").onclick = () => {
    if (busy) return;
    renderFooter("stop");
    $(".keep").focus();
  };
  dialog.onpointerdown = (e) => {
    if (e.target === dialog) close(); // the backdrop
  };
  dialog.onclose = () => dialog.remove();
  search.oninput = renderPeople;
  search.onkeydown = (e) => {
    if (e.key !== "Enter") return;
    e.preventDefault();
    if (search.value.trim()) list.querySelector("input:enabled")?.click();
  };
  renderState();
  footer.dataset.mode = mode;
  linkFooter();
  app.main.append(dialog);
  dialog.showModal();
  // A touch screen would cover half the dialog with its keyboard.
  if (matchMedia("(hover: hover)").matches) search.focus();
  else $(".close").blur();
  loadPeople();
}
