// Keep the GMS controls outside the snapshot's React tree and utility styles.
const host = document.createElement("div");
const root = host.attachShadow({ mode: "open" });
root.innerHTML = `<style>
*{box-sizing:border-box}
dialog{color:#edf5ff;background:repeating-linear-gradient(#252d40 0 2px,#273044 2px 4px);border:3px solid #465875;box-shadow:0 0 0 5px #161e30,0 18px 80px #080e1dcc;width:min(440px,94vw);max-height:90dvh;padding:20px;font:14px/1.5 ui-monospace,monospace;color-scheme:dark;overscroll-behavior:contain;scrollbar-color:#526687 #161e30}
dialog::backdrop{background:#081020bc}
header,.row,form,nav{display:flex;align-items:center;gap:8px}
header,.row{justify-content:space-between}
h1{margin:0;font:32px/1.2 VT323,monospace;letter-spacing:2px;text-transform:uppercase;text-shadow:-2px 1px #ef5687,2px -1px #47deff}
h2,small{font:16px/1.2 VT323,monospace;letter-spacing:1.6px;text-transform:uppercase;color:#69e8ff}
h2{margin:20px 0 8px;border-bottom:1px dashed #526687;padding-bottom:6px}
p{color:#b9c9e4;margin:10px 0}
button,input,a,.row{padding:10px;background:#2e374c;color:inherit;border:1px solid #495d7e;font:inherit;min-width:0;overflow-wrap:anywhere}
button,a{cursor:pointer;text-decoration:none;text-transform:uppercase;font:18px/1.15 VT323,monospace;letter-spacing:.7px}
button:hover,a:hover,:focus-visible{outline:2px solid #60eaff;outline-offset:-2px;background:#354762}
input{flex:1;background:#161e30}
.row{margin:5px 0;flex-wrap:wrap}
.row>span{flex:1;min-width:80px}
.row small{display:block;letter-spacing:0}
nav{margin:14px 0;flex-wrap:wrap}
nav button{flex:1}
.active,strong{color:#70eeff}
.active{border-color:currentColor}
.wide{display:flex;justify-content:space-between;text-align:left;width:100%;margin:6px 0;padding:14px}
[role=status]{color:#ffd19f}
[role=status]:empty{display:none}
</style><dialog aria-labelledby="title"><header><div><small>Krillion / 55GMS</small><h1 id="title"></h1></div><button aria-label="Close">✕</button></header><nav></nav><p role="status"></p><main></main></dialog>`;
const dialog = root.querySelector("dialog"),
  main = root.querySelector("main"),
  status = root.querySelector("[role=status]");
const labels = {
  faq: "FAQ",
  friends: "Friends",
  account: "My Krillion",
  archive: "Archive",
  packs: "Themed packs",
};
let generation = 0;
dialog.onclose = () => generation++;
root.querySelector("header button").onclick = () => dialog.close();
dialog.addEventListener("keydown", (e) => e.stopPropagation());

function add(parent, tag, text, cls) {
  const el = document.createElement(tag);
  if (text != null) el.textContent = text;
  if (cls) el.className = cls;
  parent.append(el);
  return el;
}
function button(parent, text, fn, cls) {
  const el = add(parent, "button", text, cls);
  el.type = "button";
  el.onclick = fn;
  return el;
}
function link(text, path, parent = main) {
  const a = add(parent, "a", text);
  a.href = location.origin + path;
  a.target = "_top";
}
async function api(path, options = {}) {
  const response = await fetch(location.origin + "/api/" + path, options);
  const data = await response.json().catch(() => null);
  if (!response.ok || !data)
    throw Object.assign(
      new Error(data?.error || "GMS is unavailable. Try again."),
      { code: response.status },
    );
  return data;
}
function post(body, method = "POST") {
  return {
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  };
}
function title(id) {
  const [kind, value, number] = id.split(":");
  if (kind === "pack")
    return value.replaceAll("-", " ") + (number === "1" ? "" : " #" + number);
  if (kind === "archive") return value;
  return kind === "daily" ? "Daily · " + value : "Unlimited #" + value;
}
function row(label, value) {
  const line = add(main, "div", null, "row");
  add(line, "span", label);
  if (value != null) add(line, "strong", value);
  return line;
}
function profile(me) {
  const { rating, history } = me;
  add(main, "h2", "@" + me.handle + " · Puffer Party");
  row("Rating", rating.rating + " · Peak " + rating.peak);
  row("Rated games", rating.games + " · " + rating.wins + " wins");
  add(main, "h2", "First finishes · " + history.length);
  if (!history.length)
    add(main, "p", "Finish a dive while signed in to start your history.");
  for (const item of history) row(title(item.dive), item.score + " / 700");
  link("GMS profile ↗", "/profile", add(main, "nav"));
}
function faq() {
  for (const [question, answer] of [
    [
      "How do I dive?",
      "Give one answer per prompt. Rarer accepted answers take you deeper, up to 100 m each and 700 m per dive.",
    ],
    [
      "What gets saved?",
      "Sign in to 55GMS before playing. My Krillion keeps your first score for each dive. Replays leave it in place. Guest scores stay off your profile.",
    ],
    [
      "Who sees my scores?",
      "Your GMS friends can compare today's first score and your Party rating. Adding or removing a friend here changes your GMS friends list too.",
    ],
    [
      "Where do packs come from?",
      "Themed packs use GMS prompts. The archive collects past daily dives after reset. Both give you seven prompts and show results at the end.",
    ],
    [
      "How do I play together?",
      "Open Puffer Party from the menu to host a room or join one with a four-letter code.",
    ],
  ]) {
    add(main, "h2", question);
    add(main, "p", answer);
  }
}
async function friends(me, turn) {
  const request = (path = "", options = {}) =>
    api("friends" + path, {
      ...options,
      headers: { ...options.headers, "X-User-UUID": me.uuid },
    });
  const [list, pending] = await Promise.all([request(), request("/requests")]);
  if (turn !== generation) return;
  let busy = false;
  async function change(path, options) {
    if (busy) return;
    busy = true;
    status.textContent = "Updating…";
    try {
      const result = await request(path, options);
      if (turn === generation)
        show("friends", result.message || "Friends updated");
    } catch (error) {
      if (turn === generation) status.textContent = error.message;
      busy = false;
    }
  }
  add(main, "h2", "Add a GMS friend · @" + me.handle);
  const form = add(main, "form");
  const input = add(form, "input");
  input.placeholder = "GMS username";
  input.required = true;
  input.setAttribute("aria-label", "GMS username");
  add(form, "button", "Add +");
  form.onsubmit = (e) => {
    e.preventDefault();
    const username = input.value.trim().replace(/^@/, "");
    if (username) change("/request", post({ username }));
  };
  if (pending.length) add(main, "h2", "Requests · " + pending.length);
  for (const p of pending) {
    const line = row(p.requesterUsername);
    for (const action of ["accept", "reject"])
      button(line, action, () => change("/" + p.id, post({ action }, "PUT")));
  }
  add(main, "h2", "Daily dive · first scores");
  const board = new Map(me.board.map((r) => [r.uuid, r]));
  const players = [...list, { uuid: me.uuid, username: me.handle }];
  players.sort(
    (a, b) =>
      (board.get(b.uuid)?.score ?? -1) - (board.get(a.uuid)?.score ?? -1),
  );
  for (const player of players) {
    const self = player.uuid === me.uuid;
    const stats = board.get(player.uuid);
    const line = row(
      player.username + (self ? " (you)" : ""),
      stats?.score == null ? "—" : stats.score + " m",
    );
    add(
      line.firstChild,
      "small",
      (!self ? (player.isOnline ? "Online" : "Offline") + " · " : "") +
        "Party " +
        (stats?.rating ?? 1200),
    );
    if (!self)
      button(line, "Remove", () => {
        if (confirm("Remove " + player.username + " from your GMS friends?"))
          change("/remove", post({ username: player.username }));
      });
  }
  if (!list.length)
    add(
      main,
      "p",
      "Add a GMS friend to compare daily scores and Party ratings.",
    );
}
async function library(name, turn) {
  const [ids, me] = await Promise.all([
    api("krillion/library"),
    api("krillion/account").catch(() => null),
  ]);
  if (turn !== generation) return;
  const history = new Map(me?.history.map((r) => [r.dive, r.score]));
  const archive = name === "archive";
  const dives = ids.filter((id) =>
    id.startsWith(archive ? "archive:" : "pack:"),
  );
  if (archive) dives.reverse();
  add(
    main,
    "p",
    me
      ? "First scores saved for @" + me.handle + "."
      : "Guest play · Sign in to keep your scores.",
  );
  if (!dives.length)
    add(
      main,
      "p",
      archive
        ? "Past dives appear here after the daily reset."
        : "No packs available yet.",
    );
  for (const id of dives) {
    const el = button(main, title(id), () => play(id, turn), "wide");
    add(el, "strong", history.has(id) ? history.get(id) + " m" : "→");
  }
}
async function play(id, turn) {
  const path = "krillion/library/" + encodeURIComponent(id);
  const answers = [];
  main.replaceChildren();
  status.textContent = "Loading dive…";
  try {
    const prompts = await api(path);
    if (turn !== generation) return;
    status.textContent = "";
    async function finish() {
      const submit = root.querySelector("form button");
      submit.disabled = true;
      try {
        const data = await api(path, post({ answers }));
        if (turn !== generation) return;
        main.replaceChildren();
        add(main, "h2", title(id) + " · " + data.score + " / 700");
        add(
          main,
          "p",
          data.saved
            ? "Your first score is on your GMS profile."
            : "Score not saved to GMS.",
        );
        data.results.forEach((r, i) => {
          const line = row(r.answer || answers[i] || "Skipped", r.score + " m");
          add(
            line.firstChild,
            "small",
            prompts[i] + " · Top answer: " + r.best,
          );
        });
      } catch (error) {
        if (turn !== generation) return;
        status.textContent = error.message;
        submit.disabled = false;
        submit.textContent = "Retry";
        answers.pop();
      }
    }
    function round() {
      main.replaceChildren();
      const i = answers.length;
      add(main, "h2", title(id) + " · " + (i + 1) + " / 7");
      add(main, "p", prompts[i]);
      const form = add(main, "form");
      const input = add(form, "input");
      input.maxLength = 120;
      input.placeholder = "Answer or skip";
      input.setAttribute("aria-label", prompts[i]);
      add(form, "button", i === 6 ? "Finish" : "Next");
      input.focus();
      form.onsubmit = (e) => {
        e.preventDefault();
        if (answers.length === 7) return;
        answers.push(input.value.trim());
        if (answers.length === 7) finish();
        else round();
      };
    }
    round();
  } catch (error) {
    if (turn === generation) status.textContent = error.message;
  }
}
export async function show(name, message = "") {
  const turn = ++generation;
  if (!host.isConnected) document.body.append(host);
  root.querySelector("h1").textContent = labels[name];
  const nav = root.querySelector("nav");
  nav.replaceChildren();
  for (const key of name === "faq"
    ? []
    : ["friends", "account"].includes(name)
      ? ["friends", "account"]
      : ["archive", "packs"])
    button(nav, labels[key], () => show(key), key === name ? "active" : "");
  main.replaceChildren();
  status.textContent = "Loading…";
  if (!dialog.open) dialog.showModal();
  dialog.scrollTop = 0;
  try {
    if (name === "friends" || name === "account") {
      const me = await api("krillion/account");
      if (turn !== generation) return;
      if (name === "account") profile(me);
      else await friends(me, turn);
    } else if (name === "faq") faq();
    else await library(name, turn);
    if (turn === generation) status.textContent = message;
  } catch (error) {
    if (turn !== generation) return;
    status.textContent = error.message;
    if (error.code === 401) link("Sign in to 55GMS ↗", "/login");
    else if (error.code === 403) link("GMS profile ↗", "/profile");
    else button(main, "Retry", () => show(name));
  }
}
