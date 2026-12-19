function resolveMedia(raw, responseUrl, endpoint, video, mediaRoot) {
  const invalid = () => {
    throw new Error("Invalid playback URL.");
  };
  if (typeof raw !== "string" || !raw || /[\\\s]/.test(raw)) invalid();
  const direct = /^https:\/\//i.test(raw);
  let url;
  if (direct) {
    url = new URL(raw);
  } else {
    // Resolve a proxied manifest beside the API, never beside the player page.
    const documentBase =
      video.ownerDocument?.baseURI ||
      globalThis.document?.baseURI ||
      globalThis.location?.href;
    const api = new URL(endpoint, documentBase || responseUrl || undefined);
    const base = responseUrl ? new URL(responseUrl, api) : api;
    url = new URL(raw, base);
    if (
      base.origin !== api.origin ||
      url.origin !== api.origin ||
      raw.startsWith("//")
    )
      invalid();
    const loopback =
      /^(?:localhost|[\w.-]+\.localhost|127\.\d+\.\d+\.\d+|\[::1\])$/i.test(
        api.hostname,
      );
    if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback))
      invalid();
  }
  if (url.username || url.password) invalid();
  // Compare the resolved origin and directory, including for absolute URLs.
  if (
    mediaRoot &&
    (new URL(".", url).href !== mediaRoot.href ||
      url.search ||
      !/\/[0-9a-f]{32}\.m3u8$/.test(url.pathname))
  )
    invalid();
  return url.href;
}

// Pass a <video> and a match playback endpoint. The host supplies hls.js on
// browsers without native HLS. Call the returned function before reusing the video.
// Optional endsAt (ISO timestamp) caps playback, including retries and pauses.
// Optional mediaRoot restricts the first playlist. The adapter checks its children.
export function playMatch(
  video,
  playback,
  {
    Hls = globalThis.Hls,
    mediaRoot,
    onReady,
    onUnavailable,
    onSwitch,
    watchMotion,
    now = Date.now,
    endsAt,
    onDeadline,
    onEnded,
    autoplay = true,
    maxAttempts = 8,
    stallMs = 18000,
    requestTimeoutMs = 60000,
    fetch: request = globalThis.fetch,
  } = {},
) {
  const native = !!video.canPlayType("application/vnd.apple.mpegurl");
  const endpoint = String(playback).split("#")[0];
  const limit =
    Number.isSafeInteger(maxAttempts) && maxAttempts > 0 ? maxAttempts : 8;
  const seen = new Set();
  let stopped = false,
    resume = autoplay,
    revision = 0,
    release,
    ticket;
  let deadline = Infinity,
    endTimer;

  function reset() {
    revision++;
    const dispose = release;
    release = undefined;
    dispose?.();
  }

  function stop() {
    if (stopped) return;
    stopped = true;
    clearTimeout(endTimer);
    reset();
  }

  function checkEnd() {
    if (stopped) return;
    const remaining = deadline - now();
    if (remaining > 0) {
      endTimer = setTimeout(checkEnd, Math.min(remaining, 2_147_483_647));
      return;
    }
    stop();
    onEnded?.();
  }

  function setEnd(iso) {
    if (!iso) return;
    const time = Date.parse(iso);
    if (!Number.isFinite(time) || time >= deadline) return;
    deadline = time;
    onDeadline?.(iso);
    clearTimeout(endTimer);
    checkEnd();
  }

  function unavailable(error) {
    if (stopped) return;
    stop();
    onUnavailable?.(error);
  }

  async function next() {
    if (stopped) return;
    if (deadline <= now()) return checkEnd();
    reset();
    if (seen.size >= limit)
      return unavailable(new Error("Playback attempt limit reached."));
    const current = revision;
    const active = () => !stopped && current === revision;
    const controller = new AbortController();
    const timeout = setTimeout(() => {
      if (active()) unavailable(new Error("Playback request timed out."));
    }, requestTimeoutMs);
    release = () => {
      clearTimeout(timeout);
      controller.abort();
    };
    let mediaUrl;
    try {
      const suffix = ticket
        ? (endpoint.includes("?") ? "&" : "?") +
          "after=" +
          encodeURIComponent(ticket)
        : "";
      const response = await request(endpoint + suffix, {
        signal: controller.signal,
        cache: "no-store",
      });
      if (!active()) return;
      if (!response.ok) {
        const error = new Error(
          "Playback unavailable (HTTP " + response.status + ").",
        );
        error.status = response.status;
        // Only the resolver's explicit result means the search was exhausted.
        // Account store errors and site outages can also return HTTP 503.
        if (response.status === 503) {
          try {
            if ((await response.json())?.code === "no_streams")
              error.code = "no_streams";
          } catch {
            // A non-JSON error page is a transient service failure.
          }
        }
        throw error;
      }
      const source = await response.json();
      if (!active()) return;
      if (deadline <= now()) return checkEnd();
      mediaUrl = resolveMedia(
        source.url,
        response.url,
        endpoint,
        video,
        mediaRoot,
      );
      if (
        typeof source.ticket !== "string" ||
        !source.ticket ||
        (mediaRoot && !/^[a-zA-Z0-9_-]{1,256}$/.test(source.ticket)) ||
        seen.has(source.ticket)
      ) {
        throw new Error("Invalid or repeated playback source.");
      }
      // An unusable source must not shorten the next connection's deadline.
      setEnd(source.endsAt);
      if (!active()) return;
      if (deadline <= now()) return checkEnd();
      ticket = source.ticket;
      seen.add(ticket);
    } catch (error) {
      if (active()) unavailable(error);
      return;
    } finally {
      clearTimeout(timeout);
    }

    let engine,
      timer,
      awaitingManifest = !native;
    const listeners = [];
    const listen = (name, fn) => {
      video.addEventListener(name, fn);
      listeners.push([name, fn]);
    };
    const clear = () => {
      clearTimeout(timer);
      timer = undefined;
    };
    const fail = () => {
      if (!active()) return;
      onSwitch?.();
      void next();
    };
    const stopWatching = watchMotion?.(video, fail);
    release = () => {
      stopWatching?.();
      clear();
      for (const [name, fn] of listeners) video.removeEventListener(name, fn);
      engine?.destroy();
      video.pause();
      video.removeAttribute("src");
      video.load();
    };
    // A browser can report "stalled" while buffered frames still play.
    // Only switch if the media clock actually stops advancing.
    function monitor() {
      if (!active() || !resume || timer !== undefined) return;
      const position = video.currentTime;
      timer = setTimeout(() => {
        timer = undefined;
        if (!active() || !resume || video.ended || video.seeking) return;
        if (!awaitingManifest && video.paused) return;
        if (video.currentTime !== position) monitor();
        else fail();
      }, stallMs);
    }
    async function start() {
      if (!active()) return;
      awaitingManifest = false;
      if (!resume) return onReady?.();
      monitor();
      try {
        await video.play();
      } catch (error) {
        if (!active()) return;
        if (error.name === "NotAllowedError" || error.name === "AbortError") {
          // Leave the source loaded so native controls can resume on a user gesture.
          resume = false;
          clear();
          onReady?.();
        } else fail();
      }
    }
    listen("error", fail);
    listen("playing", () => onReady?.());
    listen("play", () => {
      resume = true;
      monitor();
    });
    listen("pause", () => {
      if (!video.error && !video.ended && video.paused) {
        resume = false;
        clear();
      }
    });
    listen("ended", () => {
      clear();
      if (resume && now() < deadline) fail();
    });
    listen("seeking", clear);
    for (const name of ["playing", "waiting", "stalled", "seeked"])
      listen(name, monitor);
    try {
      if (native) {
        video.src = mediaUrl;
        void start();
      } else {
        engine = new Hls();
        engine.on(Hls.Events.ERROR, (_, info) => {
          if (info?.fatal) fail();
        });
        engine.on(Hls.Events.MANIFEST_PARSED, start);
        monitor();
        engine.loadSource(mediaUrl);
        if (active()) engine.attachMedia(video);
      }
    } catch (error) {
      if (active()) unavailable(error);
    }
  }

  setEnd(endsAt);
  if (native || Hls?.isSupported?.()) void next();
  else {
    const error = new Error("This browser needs hls.js or native HLS support.");
    error.code = "unsupported_hls";
    queueMicrotask(() => unavailable(error));
  }
  return stop;
}
