// Client bridge for nitro.car on 55GMS:
// - Routes api.nitro.car HTTP + WebSocket traffic to the 55GMS local
//   multiplayer server (/api/mp/nitro/*) by default, so 55GMS players match
//   each other directly with low latency and can host private parties (#code).
// - When a player stays in the 55GMS local queue for more than 10 seconds with
//   no local match, the local server signals `fallback: "official"` and this
//   shim transparently hands the search off to official api.nitro.car servers
//   through Wisp (game-net.js -> /api/live/), then routes the resulting match
//   socket and post-match calls through Wisp with the official credential.
// - For local development, set localStorage["gms-mp-base"] = "ws://localhost:8093/api/mp".
(() => {
  if (window.__gmsNitroMpInstalled) return;
  window.__gmsNitroMpInstalled = true;

  const native = window.__gmsNitroNative || {};
  try {
    delete window.__gmsNitroNative;
  } catch {}

  const nativeFetch = native.fetch || window.fetch.bind(window);
  const NativeWebSocket = native.WebSocket || window.WebSocket;
  // Loaded right after game-net.js, so window.fetch and window.WebSocket are
  // game-net.js's Wisp-tunnelled wrappers for api.nitro.car.
  const wispFetch = window.fetch.bind(window);
  const WispWebSocket = window.WebSocket;

  const API_HOST = "api.nitro.car";
  const OFFICIAL_ORIGIN = "https://api.nitro.car";
  const OFFICIAL_ACCOUNT_KEY = "nitro.car.official-account:v1";
  const LOCAL_ACCOUNT_KEY = "nitro.car.matchmaking:global";

  const mpOverride = (() => {
    try {
      return localStorage.getItem("gms-mp-base") || "";
    } catch {
      return "";
    }
  })();
  const mpBaseWs = mpOverride
    ? mpOverride.replace(/\/+$/, "") + "/nitro"
    : `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/api/mp/nitro`;
  const mpBaseHttp = mpBaseWs.replace(/^ws(s?):/, "http$1:");

  const activeTickets = new Map(); // localTicketId -> state
  const officialMatches = new Map(); // officialMatchId -> { region, token, accountId, localAccountId, cleanup }
  let activePartyProxy = null;
  let localAccount = (() => {
    try {
      const saved = JSON.parse(
        localStorage.getItem(LOCAL_ACCOUNT_KEY) || "null",
      );
      if (saved?.id && saved?.token) return saved;
    } catch {}
    return null;
  })();
  let playerInfo = {
    name: "Player",
    appearance: { body: "monkey", color: "#ff403d" },
    build: "nc-p10-5e50987229a57e3b4378d7e8",
    region: "use",
  };
  let officialAccountPromise = null;
  let officialRegionPromise = null;

  function parseUrl(input) {
    try {
      const raw = input instanceof Request ? input.url : String(input);
      return new URL(raw, document.baseURI);
    } catch {
      return null;
    }
  }

  function isApiHost(url) {
    return Boolean(url && url.hostname.toLowerCase() === API_HOST);
  }

  function jsonResponse(obj, status = 200) {
    return new Response(JSON.stringify(obj), {
      status,
      headers: { "content-type": "application/json; charset=utf-8" },
    });
  }

  function readSavedOfficialAccount() {
    try {
      const saved = JSON.parse(
        localStorage.getItem(OFFICIAL_ACCOUNT_KEY) || "null",
      );
      if (saved?.id && saved?.token) return saved;
    } catch {}
    return null;
  }

  function saveOfficialAccount(acct) {
    try {
      localStorage.setItem(
        OFFICIAL_ACCOUNT_KEY,
        JSON.stringify({ id: acct.id, token: acct.token }),
      );
    } catch {}
  }

  async function ensureOfficialAccount(forceNew = false) {
    if (!forceNew && officialAccountPromise) return officialAccountPromise;
    officialAccountPromise = (async () => {
      const saved = forceNew ? null : readSavedOfficialAccount();
      if (saved) {
        try {
          const check = await wispFetch(`${OFFICIAL_ORIGIN}/matchmaking/me`, {
            headers: { Authorization: `Bearer ${saved.token}` },
          });
          if (check.ok) {
            const me = await check.json();
            const out = {
              id: me.id || saved.id,
              token: typeof me.token === "string" ? me.token : saved.token,
            };
            saveOfficialAccount(out);
            return out;
          }
        } catch {}
      }
      const res = await wispFetch(`${OFFICIAL_ORIGIN}/matchmaking/accounts`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      if (!res.ok) throw new Error(`Official account failed (${res.status})`);
      const acct = await res.json();
      if (!acct?.id || !acct?.token)
        throw new Error("Invalid official account reply");
      saveOfficialAccount(acct);
      return acct;
    })().catch((err) => {
      officialAccountPromise = null;
      throw err;
    });
    return officialAccountPromise;
  }

  async function ensureOfficialRegion() {
    if (officialRegionPromise) return officialRegionPromise;
    officialRegionPromise = (async () => {
      const res = await wispFetch(`${OFFICIAL_ORIGIN}/regions`, {
        cache: "no-store",
      });
      if (!res.ok) throw new Error(`Official regions failed (${res.status})`);
      const data = await res.json();
      const region = data.region || "use";
      const regions = data.regions || { [region]: `/r/${region}` };
      const rel = regions[region] || `/r/${region}`;
      const regionBase = rel.startsWith("/")
        ? OFFICIAL_ORIGIN + rel
        : rel.replace(/\/+$/, "");

      let pingMs = 55;
      try {
        // Warm Wisp TLS once, then measure a clean health RTT.
        await wispFetch(`${regionBase}/health`, { cache: "no-store" });
        const t0 = performance.now();
        const probe = await wispFetch(`${regionBase}/health`, {
          cache: "no-store",
        });
        if (probe.ok) {
          pingMs = Math.max(
            15,
            Math.min(180, Math.round(performance.now() - t0)),
          );
        }
      } catch {}
      return { region, regions, regionBase, pingMs };
    })().catch((err) => {
      officialRegionPromise = null;
      throw err;
    });
    return officialRegionPromise;
  }

  function openOfficialPartyWs(regionBase, roomKey, options) {
    return new Promise((resolve, reject) => {
      const wsUrl = `${regionBase.replace(/^http/, "ws")}/rooms/party/${encodeURIComponent(roomKey)}`;
      const ws = new WispWebSocket(wsUrl);
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try {
          ws.close();
        } catch {}
        reject(new Error("Official party handshake timed out"));
      }, 12_000);

      ws.addEventListener("open", () => {
        ws.send(JSON.stringify({ t: "a", options }));
      });
      const onFirst = (ev) => {
        if (typeof ev.data !== "string") return;
        let msg;
        try {
          msg = JSON.parse(ev.data);
        } catch {
          return;
        }
        if (msg.t === "6") {
          settled = true;
          clearTimeout(timer);
          ws.removeEventListener("message", onFirst);
          ws.send(JSON.stringify({ t: "t", type: "u" }));
          resolve({ ws, join: msg });
        } else if (msg.t === "r") {
          settled = true;
          clearTimeout(timer);
          ws.removeEventListener("message", onFirst);
          reject(
            new Error(msg.message || `Official party rejected (${msg.code})`),
          );
        }
      };
      ws.addEventListener("message", onFirst);
      ws.addEventListener("error", () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error("Official party socket error"));
        }
      });
      ws.addEventListener("close", (ev) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error(ev.reason || `Official party closed (${ev.code})`));
        }
      });
    });
  }

  function officialPartyRequest(ws, reqId, type, extra = {}) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        ws.removeEventListener("message", onMsg);
        reject(new Error("Official party request timed out"));
      }, 8_000);
      const onMsg = (ev) => {
        if (typeof ev.data !== "string") return;
        let msg;
        try {
          msg = JSON.parse(ev.data);
        } catch {
          return;
        }
        if (msg.t === "t" && msg.type === "q" && msg.data?.id === reqId) {
          clearTimeout(timer);
          ws.removeEventListener("message", onMsg);
          if (msg.data.error) reject(new Error(msg.data.error));
          else resolve(msg.data.result);
        }
      };
      ws.addEventListener("message", onMsg);
      ws.send(
        JSON.stringify({
          t: "t",
          type: "e",
          data: { id: reqId, type, ...extra },
        }),
      );
    });
  }

  function waitForOfficialPartyMembers(ws, expectedCount, timeoutMs = 8_000) {
    return new Promise((resolve) => {
      let latest = [];
      const timer = setTimeout(() => {
        ws.removeEventListener("message", onMsg);
        resolve(latest);
      }, timeoutMs);
      const onMsg = (ev) => {
        if (typeof ev.data !== "string") return;
        let msg;
        try {
          msg = JSON.parse(ev.data);
        } catch {
          return;
        }
        if (
          msg.t === "t" &&
          msg.type === "u" &&
          Array.isArray(msg.data?.members)
        ) {
          latest = msg.data.members.filter((m) => m.connected).map((m) => m.id);
          if (latest.length >= expectedCount) {
            clearTimeout(timer);
            ws.removeEventListener("message", onMsg);
            resolve(latest);
          }
        }
      };
      ws.addEventListener("message", onMsg);
      ws.send(JSON.stringify({ t: "t", type: "u" }));
    });
  }

  function translateOfficialTicket(state, officialTicket) {
    const localId = localAccount?.id || state.reqBody?.members?.[0] || "";
    const officialId = state.official?.acct?.id || "";
    const translated = {
      ...officialTicket,
      id: state.localId,
      members:
        state.reqBody?.members ||
        (localId ? [localId] : officialTicket.members),
      elapsedMs: Math.max(10_000, Date.now() - state.startedAt),
      priorityDelayMs: 12_000,
    };

    if (officialTicket.assignment?.id) {
      const mapId = (id) =>
        officialId && id === officialId && localId ? localId : id;
      const assignment = {
        ...officialTicket.assignment,
        roster: Array.isArray(officialTicket.assignment.roster)
          ? officialTicket.assignment.roster.map(mapId)
          : officialTicket.assignment.roster,
        teams: Array.isArray(officialTicket.assignment.teams)
          ? officialTicket.assignment.teams.map((t) =>
              Array.isArray(t) ? t.map(mapId) : t,
            )
          : officialTicket.assignment.teams,
      };
      translated.assignment = assignment;
      if (state.official) state.official.matched = true;
      const officialRegion =
        officialTicket.assignment.region || state.official?.region || "use";
      if (!officialMatches.has(assignment.id)) {
        officialMatches.set(assignment.id, {
          region: officialRegion,
          token: state.official.acct.token,
          accountId: officialId,
          localAccountId: localId,
          cleanup: () => closeOfficialParty(state),
        });
      }
    }
    return translated;
  }

  function closeOfficialParty(state) {
    if (!state?.official) return;
    clearInterval(state.official.pollTimer);
    state.official.pollTimer = null;
    const ws = state.official.ws;
    state.official.ws = null;
    if (ws) {
      try {
        if (ws.readyState === 1) ws.send(JSON.stringify({ t: "1" }));
      } catch {}
      try {
        ws.close(4000, "done");
      } catch {}
    }
  }

  function cancelOfficialFallback(state) {
    if (!state) return;
    state.cancelled = true;
    const off = state.official;
    if (!off) return;
    clearInterval(off.pollTimer);
    off.pollTimer = null;
    if (off.ticketId && off.acct?.token) {
      const ticketId = off.ticketId;
      const token = off.acct.token;
      off.ticketId = null;
      wispFetch(
        `${OFFICIAL_ORIGIN}/matchmaking/tickets/${encodeURIComponent(ticketId)}`,
        {
          method: "DELETE",
          headers: { Authorization: `Bearer ${token}` },
        },
      ).catch(() => {});
    }
    closeOfficialParty(state);
  }

  function deliverOfficialTicket(state, officialTicket) {
    if (state.cancelled || !officialTicket) return;
    const translated = translateOfficialTicket(state, officialTicket);
    if (
      ["joining", "playing", "settled", "cancelled", "expired"].includes(
        officialTicket.status,
      )
    ) {
      if (state.official) {
        clearInterval(state.official.pollTimer);
        state.official.pollTimer = null;
      }
    }
    const party = state.partyProxy || activePartyProxy;
    party?.injectServerJson("o", translated);
  }

  function attachOfficialTicketWatcher(state, ws, acct, officialTicketId) {
    const onMsg = (ev) => {
      if (state.cancelled || typeof ev.data !== "string") return;
      let msg;
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return;
      }
      if (
        msg.t === "t" &&
        msg.type === "o" &&
        msg.data?.id === officialTicketId
      ) {
        deliverOfficialTicket(state, msg.data);
      }
    };
    ws.addEventListener("message", onMsg);

    clearInterval(state.official.pollTimer);
    state.official.pollTimer = setInterval(async () => {
      if (state.cancelled || !state.official?.ticketId) {
        clearInterval(state.official?.pollTimer);
        return;
      }
      try {
        const r = await wispFetch(
          `${OFFICIAL_ORIGIN}/matchmaking/tickets/${encodeURIComponent(officialTicketId)}`,
          { headers: { Authorization: `Bearer ${acct.token}` } },
        );
        if (!r.ok || state.cancelled) return;
        const data = await r.json();
        deliverOfficialTicket(state, data);
      } catch {}
    }, 2_500);
  }

  async function startOfficialFallback(state, partyProxy) {
    if (!state || state.cancelled || state.officialStarted) return;
    state.officialStarted = true;
    state.partyProxy = partyProxy || state.partyProxy || activePartyProxy;

    // Non-leader party members wait for the leader's gms_fallback relay.
    if (state.isLeader === false) return;

    try {
      const [acct, reg] = await Promise.all([
        ensureOfficialAccount(),
        ensureOfficialRegion(),
      ]);
      if (state.cancelled) return;

      const { ws } = await openOfficialPartyWs(reg.regionBase, "create", {
        credential: acct.token,
        build: state.reqBody?.build || playerInfo.build,
        region: reg.region,
        name: playerInfo.name,
        appearance: playerInfo.appearance,
      });
      if (state.cancelled) {
        try {
          ws.close();
        } catch {}
        return;
      }

      state.official = {
        acct,
        region: reg.region,
        regionBase: reg.regionBase,
        ws,
        ticketId: null,
        pollTimer: null,
      };

      const localMembers = Array.isArray(state.reqBody?.members)
        ? state.reqBody.members
        : [];
      let officialMembers = [acct.id];

      if (localMembers.length > 1 && state.partyProxy) {
        const code = await officialPartyRequest(ws, 1, "d");
        if (state.cancelled) return cancelOfficialFallback(state);
        state.partyProxy.sendRawJson({
          t: "t",
          type: "gms_fallback",
          data: {
            kind: "join_party",
            localTicketId: state.localId,
            code,
            region: reg.region,
            regionBase: reg.regionBase,
          },
        });
        const joined = await waitForOfficialPartyMembers(
          ws,
          localMembers.length,
          8_000,
        );
        if (state.cancelled) return cancelOfficialFallback(state);
        if (joined.length >= localMembers.length) {
          officialMembers = joined;
        } else {
          // Party members could not all reach official servers; keep solo or abort cleanly.
          return cancelOfficialFallback(state);
        }
      }

      const mode = state.reqBody?.mode || "1v1";
      const modes =
        Array.isArray(state.reqBody?.modes) && state.reqBody.modes.length
          ? state.reqBody.modes
          : [mode];
      const ticketPayload = {
        playlist: state.reqBody?.playlist || "casual",
        modes,
        members: officialMembers,
        mode,
        region: reg.region,
        regions: [reg.region],
        latency: { [reg.region]: reg.pingMs },
        build: state.reqBody?.build || playerInfo.build,
        ping: reg.pingMs,
      };

      const res = await wispFetch(`${OFFICIAL_ORIGIN}/matchmaking/tickets`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${acct.token}`,
        },
        body: JSON.stringify(ticketPayload),
      });
      if (!res.ok) {
        const errText = await res.text().catch(() => "");
        throw new Error(`Official ticket failed (${res.status}): ${errText}`);
      }
      const officialTicket = await res.json();
      if (state.cancelled) {
        state.official.ticketId = officialTicket.id;
        return cancelOfficialFallback(state);
      }

      state.official.ticketId = officialTicket.id;
      attachOfficialTicketWatcher(state, ws, acct, officialTicket.id);
      officialPartyRequest(ws, 2, "Z", { ticketId: officialTicket.id }).catch(
        () => {},
      );
      deliverOfficialTicket(state, officialTicket);
    } catch (err) {
      console.warn("[nitro-mp] official Wisp fallback unavailable:", err);
      closeOfficialParty(state);
    }
  }

  async function handleMemberOfficialFallback(msg, partyProxy) {
    if (!msg || msg.kind !== "join_party" || !msg.code || !msg.localTicketId)
      return;
    const state = activeTickets.get(msg.localTicketId);
    if (!state || state.cancelled) return;
    state.partyProxy = partyProxy;

    try {
      const [acct, reg] = await Promise.all([
        ensureOfficialAccount(),
        ensureOfficialRegion(),
      ]);
      if (state.cancelled) return;
      const regionBase = msg.regionBase || reg.regionBase;
      const region = msg.region || reg.region;
      const { ws } = await openOfficialPartyWs(regionBase, `C-${msg.code}`, {
        credential: acct.token,
        build: state.reqBody?.build || playerInfo.build,
        region,
        name: playerInfo.name,
        appearance: playerInfo.appearance,
      });
      if (state.cancelled) {
        try {
          ws.close();
        } catch {}
        return;
      }
      state.official = {
        acct,
        region,
        regionBase,
        ws,
        ticketId: null,
        pollTimer: null,
      };

      ws.addEventListener("message", async (ev) => {
        if (state.cancelled || typeof ev.data !== "string") return;
        let parsed;
        try {
          parsed = JSON.parse(ev.data);
        } catch {
          return;
        }
        if (
          parsed.t === "t" &&
          parsed.type === "j" &&
          parsed.data?.type === "Z" &&
          parsed.data.ticketId
        ) {
          const offTicketId = parsed.data.ticketId;
          state.official.ticketId = offTicketId;
          attachOfficialTicketWatcher(state, ws, acct, offTicketId);
          try {
            const r = await wispFetch(
              `${OFFICIAL_ORIGIN}/matchmaking/tickets/${encodeURIComponent(offTicketId)}/accept`,
              {
                method: "POST",
                headers: {
                  "Content-Type": "application/json",
                  Authorization: `Bearer ${acct.token}`,
                },
                body: JSON.stringify({
                  playlist: state.reqBody?.playlist || "casual",
                  modes: state.reqBody?.modes || [state.reqBody?.mode || "1v1"],
                  members: [acct.id],
                  mode: state.reqBody?.mode || "1v1",
                  region,
                  regions: [region],
                  latency: { [region]: reg.pingMs },
                  build: state.reqBody?.build || playerInfo.build,
                  ping: reg.pingMs,
                }),
              },
            );
            if (r.ok) deliverOfficialTicket(state, await r.json());
          } catch {}
        }
      });
    } catch (err) {
      console.warn("[nitro-mp] party member official fallback failed:", err);
      closeOfficialParty(state);
    }
  }

  // --- fetch wrapper --------------------------------------------------------
  window.fetch = function (input, init) {
    const url = parseUrl(input);
    if (!isApiHost(url)) {
      return wispFetch(input, init);
    }

    const path = url.pathname;
    const method = String(
      (init && init.method) ||
        (input instanceof Request ? input.method : "GET"),
    ).toUpperCase();

    // Online training drills/ratings can use official servers via Wisp with the official account.
    if (/^\/(?:r\/[a-z]{2,8}\/)?matchmaking\/training\//.test(path)) {
      return (async () => {
        const acct = await ensureOfficialAccount();
        const req = new Request(input, init);
        const headers = new Headers(req.headers);
        headers.set("Authorization", `Bearer ${acct.token}`);
        const body =
          method === "GET" || method === "HEAD"
            ? undefined
            : await req.arrayBuffer();
        return wispFetch(url.href, {
          method,
          headers,
          body,
          signal: req.signal,
        });
      })();
    }

    // Post-match result / leave: route to official via Wisp if it was an official match.
    const matchApi =
      /^\/(?:r\/[a-z]{2,8}\/)?matchmaking\/matches\/([^/]+)\/(result|leave)$/.exec(
        path,
      );
    if (matchApi) {
      const matchId = decodeURIComponent(matchApi[1]);
      const action = matchApi[2];
      const official = officialMatches.get(matchId);
      if (official) {
        return (async () => {
          const req = new Request(input, init);
          const headers = new Headers(req.headers);
          headers.set("Authorization", `Bearer ${official.token}`);
          const body =
            method === "GET" || method === "HEAD"
              ? undefined
              : await req.arrayBuffer();
          const res = await wispFetch(
            `${OFFICIAL_ORIGIN}/matchmaking/matches/${encodeURIComponent(matchId)}/${action}`,
            {
              method,
              headers,
              body,
              signal: req.signal,
            },
          );
          if (action === "leave") {
            official.cleanup?.();
            officialMatches.delete(matchId);
          }
          return res;
        })();
      }
    }

    // POST /matchmaking/tickets -> submit to 55GMS local queue and track for 10s fallback.
    if (
      method === "POST" &&
      /^\/(?:r\/[a-z]{2,8}\/)?matchmaking\/tickets$/.test(path)
    ) {
      return (async () => {
        const req = new Request(input, init);
        const rawBody = await req.text();
        let reqBody = {};
        try {
          reqBody = JSON.parse(rawBody || "{}");
        } catch {}
        const res = await nativeFetch(`${mpBaseHttp}${path}${url.search}`, {
          method: "POST",
          headers: req.headers,
          body: rawBody,
          signal: req.signal,
        });
        const text = await res.text();
        if (res.ok) {
          try {
            const ticket = JSON.parse(text);
            if (ticket?.id) {
              activeTickets.set(ticket.id, {
                localId: ticket.id,
                reqBody,
                startedAt: Date.now(),
                isLeader: true,
                officialStarted: false,
                official: null,
                cancelled: false,
                partyProxy: activePartyProxy,
              });
            }
          } catch {}
        }
        return new Response(text, {
          status: res.status,
          statusText: res.statusText,
          headers: {
            "content-type":
              res.headers.get("content-type") || "application/json",
          },
        });
      })();
    }

    // POST /matchmaking/tickets/:id/accept -> track for non-leader party members.
    const acceptMatch =
      /^\/(?:r\/[a-z]{2,8}\/)?matchmaking\/tickets\/([^/]+)\/accept$/.exec(
        path,
      );
    if (method === "POST" && acceptMatch) {
      const localId = decodeURIComponent(acceptMatch[1]);
      return (async () => {
        const req = new Request(input, init);
        const rawBody = await req.text();
        let reqBody = {};
        try {
          reqBody = JSON.parse(rawBody || "{}");
        } catch {}
        activeTickets.set(localId, {
          localId,
          reqBody,
          startedAt: Date.now(),
          isLeader: false,
          officialStarted: false,
          official: null,
          cancelled: false,
          partyProxy: activePartyProxy,
        });
        return nativeFetch(`${mpBaseHttp}${path}${url.search}`, {
          method: "POST",
          headers: req.headers,
          body: rawBody,
          signal: req.signal,
        });
      })();
    }

    // GET / DELETE /matchmaking/tickets/:id
    const ticketMatch =
      /^\/(?:r\/[a-z]{2,8}\/)?matchmaking\/tickets\/([^/]+)$/.exec(path);
    if (ticketMatch) {
      const localId = decodeURIComponent(ticketMatch[1]);
      const state = activeTickets.get(localId);

      if (method === "DELETE") {
        if (state) {
          cancelOfficialFallback(state);
          activeTickets.delete(localId);
        }
        return (async () => {
          const req = new Request(input, init);
          return nativeFetch(`${mpBaseHttp}${path}${url.search}`, {
            method: "DELETE",
            headers: req.headers,
            signal: req.signal,
          });
        })();
      }

      if (method === "GET") {
        return (async () => {
          if (state?.official?.ticketId && state.official.acct?.token) {
            const r = await wispFetch(
              `${OFFICIAL_ORIGIN}/matchmaking/tickets/${encodeURIComponent(state.official.ticketId)}`,
              {
                headers: {
                  Authorization: `Bearer ${state.official.acct.token}`,
                },
              },
            );
            if (!r.ok) return r;
            const data = await r.json();
            return jsonResponse(translateOfficialTicket(state, data), r.status);
          }
          const req = new Request(input, init);
          const res = await nativeFetch(`${mpBaseHttp}${path}${url.search}`, {
            method: "GET",
            headers: req.headers,
            signal: req.signal,
          });
          if (!res.ok) return res;
          const data = await res.json();
          if (data?.fallback === "official" && state) {
            startOfficialFallback(state, activePartyProxy);
            const sanitized = { ...data, priorityDelayMs: 12_000 };
            delete sanitized.fallback;
            delete sanitized.fallbackAt;
            return jsonResponse(sanitized, res.status);
          }
          return jsonResponse(data, res.status);
        })();
      }
    }

    // Default: route api.nitro.car HTTP calls to 55GMS local server (/api/mp/nitro/*).
    return (async () => {
      const req = new Request(input, init);
      const body =
        method === "GET" || method === "HEAD"
          ? undefined
          : await req.arrayBuffer();
      const res = await nativeFetch(`${mpBaseHttp}${path}${url.search}`, {
        method,
        headers: req.headers,
        body,
        signal: req.signal,
      });

      if (
        res.ok &&
        (/^\/(?:r\/[a-z]{2,8}\/)?matchmaking\/accounts$/.test(path) ||
          /^\/(?:r\/[a-z]{2,8}\/)?matchmaking\/me$/.test(path))
      ) {
        const text = await res.text();
        try {
          const data = JSON.parse(text);
          if (data?.id) {
            const auth = req.headers.get("authorization") || "";
            const bearer = /^Bearer\s+(\S+)$/i.exec(auth)?.[1];
            localAccount = {
              id: data.id,
              token: data.token || bearer || localAccount?.token || "",
            };
          }
        } catch {}
        return new Response(text, {
          status: res.status,
          statusText: res.statusText,
          headers: {
            "content-type":
              res.headers.get("content-type") || "application/json",
          },
        });
      }
      return res;
    })();
  };

  // --- WebSocket wrappers ---------------------------------------------------
  class ProxySocket extends EventTarget {
    #inner;
    #handlers = {};

    constructor(inner) {
      super();
      this.#inner = inner;
      for (const type of ["open", "message", "error", "close"]) {
        this.addEventListener(type, (e) => {
          const fn = this.#handlers[type];
          if (typeof fn === "function") fn.call(this, e);
        });
      }
      inner.addEventListener("open", () =>
        this.dispatchEvent(new Event("open")),
      );
      inner.addEventListener("error", () =>
        this.dispatchEvent(new Event("error")),
      );
      inner.addEventListener("close", (ev) => {
        this.onInnerClose(ev);
        this.dispatchEvent(
          new CloseEvent("close", {
            code: ev.code,
            reason: ev.reason,
            wasClean: ev.wasClean,
          }),
        );
      });
      inner.addEventListener("message", (ev) => this.onInnerMessage(ev));
    }

    get inner() {
      return this.#inner;
    }
    get url() {
      return this.#inner.url;
    }
    get readyState() {
      return this.#inner.readyState;
    }
    get bufferedAmount() {
      return this.#inner.bufferedAmount;
    }
    get extensions() {
      return this.#inner.extensions;
    }
    get protocol() {
      return this.#inner.protocol;
    }
    get binaryType() {
      return this.#inner.binaryType;
    }
    set binaryType(v) {
      this.#inner.binaryType = v;
    }
    get onopen() {
      return this.#handlers.open ?? null;
    }
    set onopen(v) {
      this.#handlers.open = typeof v === "function" ? v : null;
    }
    get onmessage() {
      return this.#handlers.message ?? null;
    }
    set onmessage(v) {
      this.#handlers.message = typeof v === "function" ? v : null;
    }
    get onerror() {
      return this.#handlers.error ?? null;
    }
    set onerror(v) {
      this.#handlers.error = typeof v === "function" ? v : null;
    }
    get onclose() {
      return this.#handlers.close ?? null;
    }
    set onclose(v) {
      this.#handlers.close = typeof v === "function" ? v : null;
    }

    onInnerMessage(ev) {
      this.dispatchEvent(
        new MessageEvent("message", { data: ev.data, origin: ev.origin }),
      );
    }
    onInnerClose() {}

    send(data) {
      this.#inner.send(data);
    }
    close(code, reason) {
      if (code === undefined) this.#inner.close();
      else if (reason === undefined) this.#inner.close(code);
      else this.#inner.close(code, reason);
    }
  }
  Object.setPrototypeOf(ProxySocket.prototype, NativeWebSocket.prototype);

  class PartyProxySocket extends ProxySocket {
    constructor(inner) {
      super(inner);
      activePartyProxy = this;
    }

    injectServerJson(type, data) {
      if (this.readyState !== 1) return;
      this.dispatchEvent(
        new MessageEvent("message", {
          data: JSON.stringify({ t: "t", type, data }),
        }),
      );
    }

    sendRawJson(obj) {
      if (this.readyState === 1) this.inner.send(JSON.stringify(obj));
    }

    send(data) {
      if (typeof data === "string") {
        try {
          const msg = JSON.parse(data);
          if (msg.t === "a" && msg.options) {
            if (msg.options.name) playerInfo.name = msg.options.name;
            if (msg.options.appearance)
              playerInfo.appearance = msg.options.appearance;
            if (msg.options.build) playerInfo.build = msg.options.build;
            if (msg.options.region) playerInfo.region = msg.options.region;
          } else if (msg.t === "t" && msg.type === "e" && msg.data) {
            if (msg.data.type === "b" && msg.data.name)
              playerInfo.name = msg.data.name;
            if (msg.data.type === "U" && msg.data.appearance)
              playerInfo.appearance = msg.data.appearance;
            if (msg.data.type === "7") {
              for (const state of [...activeTickets.values()]) {
                cancelOfficialFallback(state);
              }
            }
          }
        } catch {}
      }
      super.send(data);
    }

    onInnerMessage(ev) {
      if (typeof ev.data === "string") {
        try {
          const msg = JSON.parse(ev.data);
          if (msg.t === "t" && msg.type === "gms_fallback") {
            handleMemberOfficialFallback(msg.data, this);
            return;
          }
          if (
            msg.t === "t" &&
            msg.type === "o" &&
            msg.data?.fallback === "official"
          ) {
            const ticket = msg.data;
            let state = activeTickets.get(ticket.id);
            if (!state) {
              state = {
                localId: ticket.id,
                reqBody: {
                  mode: ticket.mode,
                  modes: ticket.modes,
                  playlist: ticket.playlist,
                  members: ticket.members,
                  build: playerInfo.build,
                },
                startedAt: Date.now() - (ticket.elapsedMs || 10_000),
                isLeader: true,
                officialStarted: false,
                official: null,
                cancelled: false,
                partyProxy: this,
              };
              activeTickets.set(ticket.id, state);
            }
            startOfficialFallback(state, this);
            const sanitized = { ...ticket, priorityDelayMs: 12_000 };
            delete sanitized.fallback;
            delete sanitized.fallbackAt;
            this.dispatchEvent(
              new MessageEvent("message", {
                data: JSON.stringify({ t: "t", type: "o", data: sanitized }),
                origin: ev.origin,
              }),
            );
            return;
          }
        } catch {}
      }
      super.onInnerMessage(ev);
    }

    onInnerClose() {
      if (activePartyProxy === this) activePartyProxy = null;
      for (const state of [...activeTickets.values()]) {
        if (state.partyProxy === this && !state.official?.matched) {
          cancelOfficialFallback(state);
        }
      }
    }
  }

  class OfficialMatchProxySocket extends ProxySocket {
    #official;
    #rewroteAuth = false;

    constructor(inner, official) {
      super(inner);
      this.#official = official;
    }

    send(data) {
      if (!this.#rewroteAuth && typeof data === "string") {
        try {
          const msg = JSON.parse(data);
          if (msg.t === "a" && msg.options) {
            this.#rewroteAuth = true;
            msg.options = { ...msg.options, credential: this.#official.token };
            return super.send(JSON.stringify(msg));
          }
        } catch {}
      }
      super.send(data);
    }

    onInnerClose() {
      // Keep officialMatches entry briefly so post-match /result and /leave still route via Wisp.
      const official = this.#official;
      setTimeout(() => official.cleanup?.(), 15_000);
    }
  }

  function NitroWebSocket(url, protocols) {
    if (!new.target) {
      throw new TypeError(
        "Failed to construct 'WebSocket': Please use the 'new' operator.",
      );
    }
    const parsed = parseUrl(url);
    if (!isApiHost(parsed)) {
      return protocols === undefined
        ? new WispWebSocket(url)
        : new WispWebSocket(url, protocols);
    }

    const matchRoom = /^\/(?:r\/[a-z]{2,8}\/)?rooms\/match\/([^/]+)$/.exec(
      parsed.pathname,
    );
    if (matchRoom) {
      const matchId = decodeURIComponent(matchRoom[1]);
      const official = officialMatches.get(matchId);
      if (official) {
        const officialWsUrl = `wss://${API_HOST}/r/${official.region}/rooms/match/${encodeURIComponent(matchId)}`;
        const inner =
          protocols === undefined
            ? new WispWebSocket(officialWsUrl)
            : new WispWebSocket(officialWsUrl, protocols);
        return new OfficialMatchProxySocket(inner, official);
      }
      const localUrl = `${mpBaseWs}${parsed.pathname}${parsed.search}`;
      return protocols === undefined
        ? new NativeWebSocket(localUrl)
        : new NativeWebSocket(localUrl, protocols);
    }

    const partyRoom = /^\/(?:r\/[a-z]{2,8}\/)?rooms\/party\/([^/]+)$/.exec(
      parsed.pathname,
    );
    if (partyRoom) {
      const localUrl = `${mpBaseWs}${parsed.pathname}${parsed.search}`;
      const inner =
        protocols === undefined
          ? new NativeWebSocket(localUrl)
          : new NativeWebSocket(localUrl, protocols);
      return new PartyProxySocket(inner);
    }

    const localUrl = `${mpBaseWs}${parsed.pathname}${parsed.search}`;
    return protocols === undefined
      ? new NativeWebSocket(localUrl)
      : new NativeWebSocket(localUrl, protocols);
  }
  NitroWebSocket.prototype = NativeWebSocket.prototype;
  for (const k of ["CONNECTING", "OPEN", "CLOSING", "CLOSED"]) {
    Object.defineProperty(NitroWebSocket, k, {
      value: NativeWebSocket[k],
      enumerable: true,
    });
  }
  window.WebSocket = NitroWebSocket;
})();
