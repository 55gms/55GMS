// Editing on the Music page: the ⋯ menus, create/edit/delete playlist, add to
// playlist, drag to reorder, save album, follow artist, save a YouTube Music
// playlist. Every change shows at once and goes back, with a toast, if the
// server refuses it.

import { mosaic } from "/assets/js/music-views.js?v=4";
import {
  api,
  isLiked,
  tooLong,
  UNSUPPORTED,
} from "/assets/js/music-api.js?v=1";
import { escapeHtml as h, icon } from "/assets/js/music-icons.js?v=1";

import { showShare } from "/assets/js/music-share-dialog.js";
import { shareAction } from "/assets/js/music-shares.js";

const MAX_ADD = 500;

export function installEditing(app) {
  const { actions, main } = app;

  // --- menu ------------------------------------------------------------------------

  let menu = null;
  let menuAnchor = null;

  function closeMenu({ focus = true } = {}) {
    if (!menu) return;
    menu.remove();
    menu = null;
    document.removeEventListener("pointerdown", outside, true);
    document.removeEventListener("keydown", menuKey, true);
    window.removeEventListener("blur", closeMenu);
    main.querySelector(".mu-view")?.removeEventListener("scroll", onScroll);
    if (focus && menuAnchor?.isConnected) menuAnchor.focus();
    menuAnchor = null;
  }

  function onScroll() {
    closeMenu({ focus: false });
  }

  function outside(e) {
    if (menu && !menu.contains(e.target) && !menuAnchor?.contains(e.target))
      closeMenu({ focus: false });
  }

  function menuKey(e) {
    if (!menu) return;
    const items = [...menu.querySelectorAll("button:not([disabled])")];
    const i = items.indexOf(document.activeElement);
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      closeMenu();
    } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const n = items.length;
      items[(i + (e.key === "ArrowDown" ? 1 : n - 1) + n) % n]?.focus();
    } else if (e.key === "Tab") closeMenu({ focus: false });
  }

  // items: [{label, icon, run, disabled, danger, sub: () => items}], "-" for a
  // line, {playlist} for its cover and name, or {note} for a line of text
  function openMenu(anchor, items, { x, y } = {}) {
    closeMenu({ focus: false });
    menuAnchor = anchor;
    menu = document.createElement("div");
    menu.className = "mu-menu";
    menu.setAttribute("role", "menu");
    document.body.appendChild(menu);
    fill(items);
    place(x, y);
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("keydown", menuKey, true);
    window.addEventListener("blur", closeMenu);
    main
      .querySelector(".mu-view")
      ?.addEventListener("scroll", onScroll, { passive: true });
  }

  function fill(items, back) {
    menu.innerHTML = "";
    if (back)
      items = [
        { label: "Back", icon: "left", run: back, keep: true },
        "-",
        ...items,
      ];
    for (const item of items) {
      if (item === "-") {
        menu.appendChild(document.createElement("hr"));
        continue;
      }
      if (item.playlist || item.note) {
        const p = item.playlist;
        const head = document.createElement("div");
        head.className = p ? "head" : "note";
        head.setAttribute("role", "presentation");
        if (p)
          head.innerHTML = `${mosaic(p.covers)}<div><b>${h(p.name)}</b><small>${songs(p.count ?? 0)}</small></div>`;
        else head.textContent = item.note;
        menu.appendChild(head);
        continue;
      }
      const b = document.createElement("button");
      b.type = "button";
      b.setAttribute("role", "menuitem");
      b.disabled = Boolean(item.disabled);
      b.classList.toggle("danger", Boolean(item.danger));
      b.innerHTML = `${item.icon ? icon(item.icon) : ""}<span>${h(item.label)}</span>${
        item.sub ? `<span class="sub">${icon("right")}</span>` : ""
      }`;
      b.addEventListener("click", async () => {
        if (item.sub) {
          const subItems = await item.sub();
          if (!menu) return;
          fill(subItems, () => fill(items));
          menu.querySelector("button")?.focus();
          return;
        }
        if (!item.keep) closeMenu();
        item.run?.();
      });
      menu.appendChild(b);
    }
    menu.querySelector("button:not([disabled])")?.focus();
  }

  function place(x, y) {
    const r = menuAnchor.getBoundingClientRect();
    const mw = menu.offsetWidth;
    const mh = menu.offsetHeight;
    let left = x ?? r.right - mw;
    let top = y ?? r.bottom + 4;
    if (top + mh > innerHeight - 8) top = Math.max(8, (y ?? r.top) - mh - 4);
    left = Math.min(Math.max(8, left), innerWidth - mw - 8);
    menu.style.left = `${left}px`;
    menu.style.top = `${top}px`;
  }

  // --- helpers -----------------------------------------------------------------------

  function failed(e, what) {
    if (e?.status === 409) {
      const limits = {
        too_many_playlists: "You can have up to 200 playlists",
        too_many_tracks: "A playlist can hold up to 5,000 songs",
        too_many_likes: "You've reached the limit of liked songs",
        playlist_changed: "The playlist changed elsewhere. It's up to date now",
      };
      return app.toast(
        limits[e.error] || `Couldn't ${what}: a limit was reached`,
      );
    }
    if (e?.status === 401)
      return app.toast("Sign in again to change your library");
    app.toast(`Couldn't ${what}. Try again.`);
  }

  // What to tell someone whose cover the server refused, or "".
  function coverProblem(e) {
    if (e?.error === "cover_limit") {
      const minutes = Math.ceil((e.retryAfter || 3600) / 60);
      const wait =
        minutes > 90
          ? `${Math.ceil(minutes / 60)} hours`
          : `${minutes} ${minutes === 1 ? "minute" : "minutes"}`;
      return `You've uploaded a lot of covers. Try again in ${wait}, or save without a new one.`;
    }
    if (e?.error === "cover_storage_full")
      return "Your covers are using all their space. Remove one from another playlist first.";
    if (e?.error === "bad_cover")
      return "That image couldn't be used. Choose another one.";
    return "";
  }

  function songs(n) {
    return `${n} ${n === 1 ? "song" : "songs"}`;
  }

  async function playlistsForAdd() {
    const lib = await app.library();
    return lib.playlists;
  }

  async function addToPlaylist(p, tracks) {
    const list = tracks.slice(0, MAX_ADD);
    const entry = app.lib?.playlists.find((x) => x.id === p.id);
    if (entry) {
      entry.count += list.length;
      // With an uploaded cover, these show once it is removed.
      const covers = entry.customCover
        ? (entry.songCovers ??= [])
        : entry.covers;
      for (const t of list)
        if (t.cover && !covers.includes(t.cover) && covers.length < 4)
          covers.push(t.cover);
      app.renderSide();
    }
    try {
      await api(`library/playlists/${p.id}/tracks`, {
        method: "POST",
        body: { tracks: list },
      });
      app.toast(
        `Added ${list.length === 1 ? `“${list[0].title}”` : songs(list.length)} to ${p.name}`,
      );
      if (location.pathname === `/music/playlist/${p.id}`) app.reload();
    } catch (e) {
      if (entry) entry.count -= list.length;
      app.renderSide();
      failed(e, "add to the playlist");
    }
  }

  // handled(error): true when the caller shows the error itself.
  async function createPlaylist(name, tracks = [], options = {}, handled) {
    const lib = await app.library().catch(() => null);
    const songCovers = [
      ...new Set(tracks.map((t) => t.cover).filter(Boolean)),
    ].slice(0, 4);
    const temp = {
      id: `new-${Date.now()}`,
      name,
      count: tracks.length,
      customCover: Boolean(options.cover),
      covers: options.cover ? [options.cover] : songCovers,
      ...(options.cover && { songCovers }),
      sourceId: null,
    };
    lib?.playlists.unshift(temp);
    app.renderSide();
    try {
      const { id, shareToken, covers } = await api("library/playlists", {
        method: "POST",
        body: { ...options, name, tracks: tracks.slice(0, 5000) },
      });
      temp.id = id;
      temp.shareToken = shareToken;
      if (covers) temp.covers = covers;
      temp.description = options.description ?? "";
      app.renderSide();
      return id;
    } catch (e) {
      if (lib) lib.playlists = lib.playlists.filter((p) => p !== temp);
      app.renderSide();
      if (!handled?.(e)) failed(e, "make the playlist");
      return null;
    }
  }

  function addToItems(tracks) {
    return async () => {
      const lists = await playlistsForAdd();
      return [
        {
          label: "New playlist",
          icon: "plus",
          run: () => openPlaylistDialog({ tracks }),
        },
        ...(lists.length ? ["-"] : []),
        ...lists.map((p) => ({
          label: p.name,
          icon: "music",
          run: () => addToPlaylist(p, tracks),
        })),
      ];
    };
  }

  // --- song menu ---------------------------------------------------------------------

  function songMenu(anchor, track, { entry, i } = {}, at) {
    const music = app.music;
    const own = entry?.ctx?.own;
    const missing = entry?.ctx?.missing?.[i];
    const liked = isLiked(track.id);
    if (entry?.ctx.type === "shared") {
      const run = (action) =>
        shareAction(entry.ctx.id, action, {
          entryId: track.entryId,
          notify: app.toast,
        });
      return openMenu(
        anchor,
        [
          {
            label: "Play next",
            icon: "listStart",
            disabled: missing,
            run: () => run("next"),
          },
          {
            label: "Add to queue",
            icon: "listPlus",
            disabled: missing,
            run: () => run("queue"),
          },
          {
            label: "Add to playlist",
            icon: "plus",
            disabled: missing,
            sub: addToItems([track]),
          },
        ],
        at,
      );
    }
    const items = [
      {
        label: "Play next",
        icon: "listStart",
        disabled: missing,
        run: () => music.playNext(track) !== false && app.toast("Plays next"),
      },
      {
        label: "Add to queue",
        icon: "listPlus",
        disabled: missing,
        run: () =>
          music.enqueue([track]) !== false && app.toast("Added to the queue"),
      },
      {
        label: "Add to playlist",
        icon: "plus",
        disabled: missing,
        sub: addToItems([track]),
      },
      "-",
      {
        label: "Go to album",
        icon: "album",
        disabled: !track.albumId,
        run: () => app.navigate(`/music/album/${track.albumId}`),
      },
      {
        label: "Go to artist",
        icon: "user",
        disabled: !track.artistId,
        run: () => app.navigate(`/music/artist/${track.artistId}`),
      },
      "-",
      {
        label: liked ? "Remove from Liked songs" : "Add to Liked songs",
        icon: "heart",
        disabled: missing,
        run: () => app.toggleLike(track),
      },
    ];
    if (own)
      items.push({
        label: "Remove from this playlist",
        icon: "trash",
        run: () => removeFromPlaylist(entry, i),
      });
    openMenu(anchor, items, at);
  }

  async function removeFromPlaylist(entry, i) {
    const id = entry.ctx.id;
    const view = app.view();
    const row = view?.querySelector(`.mu-tr[data-i="${i}"]`);
    const table = row?.parentElement;
    const track = entry.tracks[i];
    // Off the page and renumbered now, so a second remove or a drag before
    // the reload names the right position. The id lets the server refuse
    // (409) if the playlist changed elsewhere.
    row?.remove();
    entry.tracks.splice(i, 1);
    entry.ctx.missing?.splice(i, 1);
    if (table) renumber(table);
    try {
      const q = track?.id ? `?track=${encodeURIComponent(track.id)}` : "";
      await api(`library/playlists/${id}/tracks/${i}${q}`, {
        method: "DELETE",
      });
      const p = app.lib?.playlists.find((x) => x.id === id);
      if (p) p.count = Math.max(0, p.count - 1);
      app.toast("Removed from the playlist");
    } catch (e) {
      failed(e, "remove the song");
    }
    // Positions moved up: show the playlist as the server has it now.
    app.library(true).catch(() => {});
    app.reload();
  }

  actions.more = (el, e) => {
    const row = el.closest(".mu-tr");
    const r = row && app.rowTrack(row);
    if (r?.track) songMenu(el, r.track, r);
  };

  const shareItem = (p) => ({
    label: "Share",
    icon: "share",
    run: () => showShare(app, p),
  });

  // Right-click on an owned playlist in the sidebar, Home or Collection.
  main.addEventListener("contextmenu", (e) => {
    const anchor = e.target.closest('a[href^="/music/playlist/"], .mu-head');
    if (!anchor) return;
    const p = anchor.matches("a")
      ? app.lib?.playlists.find(
          (p) => anchor.pathname === "/music/playlist/" + p.id,
        )
      : app.view()?._playlist;
    if (!p) return;
    e.preventDefault();
    playlistMenu(anchor, p, { x: e.clientX, y: e.clientY });
  });

  // Right-click on a song opens the same menu.
  main.addEventListener("contextmenu", (e) => {
    const row = e.target.closest(".mu-tr");
    if (!row || e.target.closest("a")) return;
    const r = app.rowTrack(row);
    if (!r?.track) return;
    e.preventDefault();
    songMenu(row, r.track, r, { x: e.clientX, y: e.clientY });
  });

  // --- new playlist ----------------------------------------------------------------

  function openPlaylistDialog({ tracks = [], playlist } = {}) {
    const dialog = document.createElement("dialog");
    dialog.className = "mu-create";
    dialog.setAttribute("aria-labelledby", "mu-create-title");
    // The covers of its songs show whenever there is no uploaded one.
    const uploaded = playlist?.customCover ? playlist.covers : null;
    const songCovers = playlist
      ? ((uploaded ? playlist.songCovers : playlist.covers) ?? [])
      : [...new Set(tracks.map((t) => t.cover).filter(Boolean))].slice(0, 4);
    const heading = playlist ? "Edit playlist" : "New playlist";
    const verb = playlist ? "Save" : "Create";
    dialog.innerHTML = `<form>
      <div class="hero">
        <div class="cover-box">
          <button type="button" class="cover"><span class="preview"></span><span class="change">${icon("upload")}<span></span></span></button>
          <button type="button" class="remove" aria-label="Remove cover" title="Remove cover">${icon("trash")}</button>
        </div>
        <input type="file" accept="image/jpeg,image/png,image/webp" hidden>
        <div class="text">
          <h2 id="mu-create-title">${heading}${tracks.length ? ` · ${songs(tracks.length)}` : ""}</h2>
          <textarea class="name" rows="1" maxlength="100" placeholder="Name it" aria-label="Name" autocomplete="off" spellcheck="false" autofocus></textarea>
          <div class="about">
            <textarea maxlength="500" placeholder="Add a description" aria-label="Description" aria-describedby="mu-count"></textarea>
            <small id="mu-count"></small>
          </div>
        </div>
        <button type="button" class="icon-btn close" aria-label="Close">${icon("x")}</button>
      </div>
      <p class="error" role="alert"></p>
      <footer>
        <label>
          <input type="checkbox" role="switch" aria-describedby="mu-share-state">
          <span><b>Share by link</b><small id="mu-share-state"></small></span>
        </label>
        <button type="submit" class="save" disabled>${verb}</button>
      </footer>
    </form>`;
    main.append(dialog);
    const $ = (selector) => dialog.querySelector(selector);
    const close = $(".close");
    const change = $(".cover");
    const save = $(".save");
    const file = $('[type="file"]');
    const visibility = $('[role="switch"]');
    const title = $(".name");
    const description = $(".about textarea");
    const error = $(".error");
    const remove = $(".remove");
    const showCover = (list, custom) => {
      remove.hidden = !custom;
      change.classList.toggle("has-cover", Boolean(list[0]));
      $(".preview").innerHTML = mosaic(list);
      $(".change span").textContent = list[0] ? "Change cover" : "Add a cover";
    };
    showCover(uploaded ?? songCovers, Boolean(uploaded));
    if (playlist) {
      title.value = playlist.name;
      description.value = playlist.description ?? "";
      visibility.checked = Boolean(playlist.shareToken);
    }
    let cover; // a data URL to upload, null to remove, undefined to keep
    let saving = false;
    const update = () => {
      save.disabled = saving || change.disabled || !title.value.trim();
      $("#mu-count").textContent = `${description.value.length}/500`;
      $("#mu-share-state").textContent = visibility.checked
        ? "Anyone with the link can listen."
        : playlist?.shareToken
          ? "Saving turns off the link and removes it from everyone’s library."
          : "Only you can see this playlist.";
      // Long names step down in size, then wrap.
      const length = title.value.length;
      title.dataset.size = length > 36 ? "s" : length > 14 ? "m" : "l";
      title.style.height = "0";
      title.style.height = `${title.scrollHeight}px`;
    };
    const setSaving = (busy) => {
      saving = busy;
      for (const control of [
        close,
        change,
        remove,
        title,
        description,
        visibility,
      ])
        control.disabled = busy;
      save.textContent = busy ? (playlist ? "Saving…" : "Creating…") : verb;
      update();
    };
    dialog.oninput = update;
    close.onclick = () => dialog.close();
    dialog.onclose = () => dialog.remove();
    dialog.oncancel = (event) => {
      if (saving) event.preventDefault();
    };
    // On press, not click: a text selection that ends outside must not close it.
    dialog.onpointerdown = (event) => {
      if (event.target === dialog && !saving) dialog.close();
    };
    title.onkeydown = (event) => {
      if (event.key !== "Enter" || event.isComposing) return;
      event.preventDefault();
      dialog.querySelector("form").requestSubmit();
    };
    change.onclick = () => file.click();
    remove.onclick = () => {
      cover = uploaded ? null : undefined;
      error.textContent = "";
      showCover(songCovers, false);
      change.focus();
    };
    file.onchange = async () => {
      const image = file.files[0];
      if (!image) return;
      file.value = "";
      change.disabled = remove.disabled = true;
      update();
      error.textContent = "";
      try {
        if (!["image/jpeg", "image/png", "image/webp"].includes(image.type))
          throw new Error();
        const bitmap = await createImageBitmap(image);
        const { width, height } = bitmap;
        const size = Math.min(width, height);
        const canvas = document.createElement("canvas");
        canvas.width = canvas.height = 640;
        canvas
          .getContext("2d")
          .drawImage(
            bitmap,
            (width - size) / 2,
            (height - size) / 2,
            size,
            size,
            0,
            0,
            640,
            640,
          );
        bitmap.close();
        // The server makes the small copy it keeps (docs/music.md).
        cover = canvas.toDataURL("image/jpeg", 0.88);
        showCover([cover], true);
      } catch {
        error.textContent = "Choose a valid JPEG, PNG or WebP image.";
      } finally {
        change.disabled = remove.disabled = false;
        update();
      }
    };
    dialog.querySelector("form").onsubmit = async (event) => {
      event.preventDefault();
      if (save.disabled) return;
      const name = title.value.replace(/\s+/g, " ").trim();
      error.textContent = "";
      setSaving(true);
      const options = {
        cover,
        description: description.value.trim(),
        shareByLink:
          visibility.checked === Boolean(playlist?.shareToken)
            ? undefined
            : visibility.checked,
      };
      if (playlist) {
        try {
          const saved = await api(`library/playlists/${playlist.id}`, {
            method: "PATCH",
            body: { name, ...options },
          });
          Object.assign(playlist, {
            shareToken: saved.shareToken,
            covers: saved.covers,
            customCover: saved.customCover,
            songCovers: saved.songCovers,
          });
        } catch (e) {
          error.textContent =
            coverProblem(e) || "Couldn't save the playlist. Try again.";
          setSaving(false);
          return;
        }
        dialog.close();
        const entry = app.lib?.playlists.find((p) => p.id === playlist.id);
        if (entry) {
          entry.name = name;
          entry.description = options.description;
          entry.shareToken = playlist.shareToken;
          entry.covers = playlist.covers;
          entry.customCover = playlist.customCover;
          entry.songCovers = playlist.songCovers;
          app.renderSide();
        }
        if (app.view()?._playlist?.id === playlist.id) app.reload();
        return;
      }
      let problem;
      const id = await createPlaylist(name, tracks, options, (e) => {
        problem = coverProblem(e);
        return Boolean(problem);
      });
      if (!id) {
        error.textContent =
          problem || "Couldn't create the playlist. Try again.";
        setSaving(false);
        return;
      }
      dialog.close();
      if (tracks.length) app.toast(`Added ${songs(tracks.length)} to ${name}`);
      else app.navigate(`/music/playlist/${id}`);
    };
    dialog.showModal();
    update(); // after opening: the name's height needs layout
    title.setSelectionRange(title.value.length, title.value.length);
  }

  actions["new-playlist"] = () => openPlaylistDialog();

  // --- playlist menu: edit, delete -----------------------------------------------

  actions["edit-playlist"] = () => {
    const playlist = app.view()?._playlist;
    if (playlist?.owned) openPlaylistDialog({ playlist });
  };

  // The ⋯ on the playlist's page, and a right-click on it anywhere. Away from
  // its page the songs are fetched when a row that needs them is picked.
  function playlistMenu(anchor, p, at) {
    const entry = [...app.lists().values()].find(
      (x) => x.ctx.own && x.ctx.id === p.id,
    );
    const open = app.view()?._playlist?.id === p.id && entry;
    const none = open
      ? !entry.tracks.some((_, k) => !entry.ctx.missing?.[k])
      : !p.count;
    const withSongs = (use) => async () => {
      try {
        const tracks = open
          ? entry.tracks.filter((_, k) => !entry.ctx.missing?.[k])
          : (await api(`library/playlists/${p.id}`)).tracks
              .filter((r) => !r.missing)
              .map((r) => r.track);
        if (!tracks.length) return app.toast("Nothing here can play");
        const supported = tracks.filter((t) => !tooLong(t));
        if (!supported.length) return app.toast(UNSUPPORTED);
        use(supported);
      } catch (e) {
        failed(e, "load the playlist");
      }
    };
    openMenu(
      anchor,
      [
        { playlist: p },
        {
          label: "Play",
          icon: "play",
          disabled: none,
          run: withSongs((tracks) =>
            app.music?.play(tracks, 0, {
              type: "playlist",
              id: p.id,
              title: p.name,
              own: true,
            }),
          ),
        },
        {
          label: "Play next",
          icon: "listStart",
          disabled: none,
          run: withSongs((tracks) => {
            [...tracks].reverse().forEach((t) => app.music.playNext(t));
            app.toast("Plays next");
          }),
        },
        {
          label: "Add to queue",
          icon: "listPlus",
          disabled: none,
          run: withSongs((tracks) => {
            app.music.enqueue(tracks);
            app.toast("Added to the queue");
          }),
        },
        "-",
        shareItem(p),
        {
          label: "Edit playlist",
          icon: "pencil",
          run: () => openPlaylistDialog({ playlist: p }),
        },
        "-",
        {
          label: "Delete playlist",
          icon: "trash",
          danger: true,
          run: () => confirmDelete(anchor, p, at),
        },
      ],
      at,
    );
  }

  actions["playlist-menu"] = (el) => {
    const p = app.view()?._playlist;
    if (p) playlistMenu(el, p);
  };

  function confirmDelete(anchor, p, at) {
    openMenu(
      anchor,
      [
        { playlist: p },
        { note: "Delete this playlist? This can’t be undone." },
        { label: "Keep it", icon: "left", run: () => {} },
        {
          label: "Delete playlist",
          icon: "trash",
          danger: true,
          run: () => remove(p),
        },
      ],
      at,
    );
  }

  async function remove(p) {
    const lib = app.lib;
    const before = lib ? [...lib.playlists] : null;
    if (lib) lib.playlists = lib.playlists.filter((x) => x.id !== p.id);
    const open = app.view()?._playlist?.id === p.id;
    if (open) app.navigate("/music/collection", { replace: true });
    else {
      app.renderSide();
      const href = `/music/playlist/${p.id}`;
      app
        .view()
        ?.querySelectorAll(`.mu-card[href="${href}"]`)
        .forEach((card) => card.remove());
    }
    try {
      await api(`library/playlists/${p.id}`, { method: "DELETE" });
      app.toast(`Deleted ${p.name}`);
    } catch (e) {
      if (lib && before) lib.playlists = before;
      app.renderSide();
      if (!open) app.reload();
      failed(e, "delete the playlist");
    }
  }

  // --- save album, follow artist, save a YouTube Music playlist -----------------------

  function toggleButton(btn, on, onLabel, offLabel, withIcon) {
    btn.classList.toggle("is-on", on);
    btn.setAttribute("aria-pressed", String(on));
    btn.innerHTML = `${withIcon ? icon(on ? "check" : "plus") : ""}${on ? onLabel : offLabel}`;
  }

  actions["save-album"] = async (btn) => {
    const a = app.view()?._album;
    if (!a) return;
    const coll = await app.collection();
    const on = !coll.albums.some((x) => x.id === a.id);
    toggleButton(btn, on, "Saved", "Save album", true);
    const before = coll.albums;
    coll.albums = on
      ? [a, ...coll.albums]
      : coll.albums.filter((x) => x.id !== a.id);
    try {
      await api(
        `library/albums/${a.id}`,
        on ? { method: "PUT", body: a } : { method: "DELETE" },
      );
      app.toast(
        on ? "Saved to your collection" : "Removed from your collection",
      );
    } catch (e) {
      coll.albums = before;
      toggleButton(btn, !on, "Saved", "Save album", true);
      failed(e, on ? "save the album" : "remove the album");
    }
  };

  actions.follow = async (btn) => {
    const a = app.view()?._artist;
    if (!a) return;
    const coll = await app.collection();
    const on = !coll.artists.some((x) => x.id === a.id);
    toggleButton(btn, on, "Following", "Follow", false);
    const before = coll.artists;
    coll.artists = on
      ? [a, ...coll.artists]
      : coll.artists.filter((x) => x.id !== a.id);
    try {
      await api(
        `library/artists/${a.id}`,
        on ? { method: "PUT", body: a } : { method: "DELETE" },
      );
    } catch (e) {
      coll.artists = before;
      toggleButton(btn, !on, "Following", "Follow", false);
      failed(e, on ? "follow the artist" : "unfollow the artist");
    }
  };

  actions["save-yt"] = async (btn) => {
    const entry = app.lists().get(btn.dataset.list);
    if (!entry?.tracks.length) return;
    btn.disabled = true;
    const id = await createPlaylist(
      entry.ctx.title || "Playlist",
      entry.tracks,
    );
    btn.disabled = false;
    if (id) app.toast(`Saved to your playlists as ${entry.ctx.title}`);
  };

  // --- drag to reorder your own playlists ------------------------------------------

  let drag = null;
  main.addEventListener("dragstart", (e) => {
    const row = e.target.closest?.(".mu-tr[draggable]");
    if (!row) return;
    drag = { row, from: Number(row.dataset.i) };
    row.classList.add("is-dragging");
    e.dataTransfer.effectAllowed = "move";
    e.dataTransfer.setData("text/plain", row.dataset.id);
  });
  main.addEventListener("dragover", (e) => {
    if (!drag) return;
    const row = e.target.closest(".mu-tr[draggable]");
    clearDrop();
    if (!row || row === drag.row) return;
    e.preventDefault();
    const r = row.getBoundingClientRect();
    row.classList.add(
      e.clientY < r.top + r.height / 2 ? "is-drop-before" : "is-drop-after",
    );
  });
  main.addEventListener("dragleave", (e) => {
    if (!e.relatedTarget || !main.contains(e.relatedTarget)) clearDrop();
  });
  main.addEventListener("drop", async (e) => {
    if (!drag) return;
    const row = e.target.closest(".mu-tr[draggable]");
    const before = row?.classList.contains("is-drop-before");
    clearDrop();
    if (!row || row === drag.row) return;
    e.preventDefault();
    const entry = app.lists().get(drag.row.dataset.list);
    if (!entry?.ctx.own) return;
    const from = drag.from;
    let to = Number(row.dataset.i) + (before ? 0 : 1);
    if (to > from) to--;
    if (to === from) return;
    // Move it on the page first, renumbered.
    const tracks = entry.tracks;
    const [moved] = tracks.splice(from, 1);
    tracks.splice(to, 0, moved);
    if (entry.ctx.missing) {
      const [m] = entry.ctx.missing.splice(from, 1);
      entry.ctx.missing.splice(to, 0, m);
    }
    before ? row.before(drag.row) : row.after(drag.row);
    renumber(drag.row.parentElement);
    try {
      await api(`library/playlists/${entry.ctx.id}/order`, {
        method: "PATCH",
        body: { from, to, track: moved?.id },
      });
    } catch (err) {
      failed(err, "move the song");
      app.reload();
    }
  });
  main.addEventListener("dragend", () => {
    drag?.row.classList.remove("is-dragging");
    drag = null;
    clearDrop();
  });

  function clearDrop() {
    for (const el of main.querySelectorAll(".is-drop-before, .is-drop-after"))
      el.classList.remove("is-drop-before", "is-drop-after");
  }

  function renumber(table) {
    [...table.querySelectorAll(".mu-tr")].forEach((r, k) => {
      r.dataset.i = String(k);
      const n = r.querySelector(".num > span");
      if (n) n.textContent = String(k + 1);
    });
  }

  return { closeMenu, openMenu };
}
