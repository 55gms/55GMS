importScripts(
  "https://cdn.jsdelivr.net/gh/55gms/assets@bfac352da7d391bcb68e867ca5e55f20ea2b0fb7/lib/vendor-worker.js",
);

const frames = self[["$j", "etController"].join("")];
const RECONNECT_MS = 10000;
const reconnecting = new Map();
const connected = new Set();
let askDelay = 0;

// Pages follow a replacement worker by themselves, usually as its first
// requests arrive.
self.addEventListener("activate", () => {
  askDelay = 1000;
});

// The controller owns RPC, activation and client claiming. Leave local
// requests to the browser instead of intercepting every asset.
self.addEventListener("fetch", (event) => {
  const { url } = event.request;
  if (frames.shouldRoute(event)) {
    event.respondWith(frames.route(event));
  } else if (url.startsWith(registration.scope)) {
    event.respondWith(
      reconnect(url).then(() =>
        frames.shouldRoute(event) ? frames.route(event) : disconnected(),
      ),
    );
  }
});

// The browser stops an idle worker, and the controllers live only in its
// memory, so the request that wakes it has none. The page that owns the prefix
// must register again first: the server has nothing but a 404 for these URLs.
function reconnect(url) {
  const [id] = url.slice(registration.scope.length).split("/");
  const prefix = new URL(registration.scope).pathname + id + "/";
  if (!reconnecting.has(prefix)) {
    let done;
    const ready = new Promise((resolve) => {
      done = resolve;
      setTimeout(resolve, RECONNECT_MS);
    }).then(() => reconnecting.delete(prefix));
    reconnecting.set(prefix, { ready, done });
    setTimeout(askPages, askDelay, prefix);
  }
  return reconnecting.get(prefix).ready;
}

// Asks until the page registers, as it skips an ask that comes just after its
// last registration, and never after that: a second registration closes the port
// that requests are using. Pages from before the prefix was sent ignore it and
// register on every ask, so those already connected are skipped. The embed pages
// are outside this worker's scope, so they are not its clients.
async function askPages(prefix) {
  if (!reconnecting.has(prefix)) return;
  const windows = await clients.matchAll({
    type: "window",
    includeUncontrolled: true,
  });
  for (const client of windows) {
    if (client.url.startsWith(registration.scope) || connected.has(client.id))
      continue;
    client.postMessage({ $controller$swrevive: { prefix, at: Date.now() } });
  }
  setTimeout(askPages, 2000, prefix);
}

// Added after the bundle's own listener, so the controller is in place by now.
self.addEventListener("message", (event) => {
  const { data } = event;
  if (data?.$controller$init) {
    connected.add(event.source?.id);
    reconnecting.get(data.$controller$init.prefix)?.done();
  }
  // A page's empty iframes send their port this way, without a request, and the
  // bundle has just dropped it if the controller is missing. Deliver it again.
  const url = data?.$sw$initRemoteTransport?.prefix;
  if (!url?.startsWith(registration.scope)) return;
  const known = () => frames.shouldRoute({ request: { url } });
  if (known()) return;
  event.waitUntil(
    reconnect(url).then(() => {
      if (known()) self.dispatchEvent(new MessageEvent("message", { data }));
    }),
  );
});

function disconnected() {
  return new Response(
    `<!doctype html><meta charset="utf-8"><title>Connection lost</title>
<body style="margin:0;display:grid;place-content:center;height:100vh;text-align:center;font-family:system-ui,sans-serif;background:#0a0a0a;color:#ededed">
<p>This page lost its connection.</p>
<p><a href="" style="color:#3b82f6">Try again</a></p>`,
    {
      status: 503,
      headers: { "Content-Type": "text/html; charset=utf-8" },
    },
  );
}
