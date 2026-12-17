// Run against local servers with identical static files and feature flags.
// Install the load generator outside the app's dependency tree:
//   bench=$(mktemp -d)
//   npm install --prefix "$bench" autocannon@8.0.0
//   NODE_PATH="$bench/node_modules" node scripts/benchmark-http.cjs 8080 8081
// Set BENCH_UUID to include the database lookup on a disposable local account.
const { createHash } = require("node:crypto");
const autocannon = require("autocannon");

const rounds = Number(process.env.BENCH_ROUNDS ?? 3);
const duration = Number(process.env.BENCH_SECONDS ?? 5);
if (
  ![rounds, duration].every((value) => Number.isSafeInteger(value) && value > 0)
) {
  throw new Error(
    "BENCH_ROUNDS and BENCH_SECONDS must be positive whole numbers",
  );
}

const ports = process.argv.slice(2);
if (
  !ports.length ||
  ports.some((port) => !/^\d+$/.test(port) || port < 1 || port > 65535)
) {
  throw new Error("Provide the local port for each server to compare");
}

const json = (body) => ({
  method: "POST",
  body: JSON.stringify(body),
  headers: { "content-type": "application/json" },
});

const api = [
  ["/api/krillion/announcements/current", {}],
  ["/api/krillion/unlimited/1/complete", json({ score: 42 })],
];
if (process.env.BENCH_UUID) {
  api.push(["/api/checkPremium", json({ uuid: process.env.BENCH_UUID })]);
}
const files = [
  ["/", {}],
  ["/assets/js/script.js", { headers: { "accept-encoding": "gzip" } }],
];

async function run() {
  const cases = process.env.STATIC_ONLY ? files : [...api, ...files];
  for (let round = 1; round <= rounds; round++) {
    for (const [path, options] of cases) {
      for (const port of ports) {
        const target = {
          url: `http://127.0.0.1:${port}${path}`,
          connections: 32,
          pipelining: 1,
          ...options,
        };
        // Record the decoded file size and digest outside the timed run.
        // Wire bytes alone vary with headers and transfer encoding.
        let file;
        if (!path.startsWith("/api/")) {
          const response = await fetch(target.url, {
            headers: options.headers ?? { "accept-encoding": "identity" },
          });
          const bytes = Buffer.from(await response.arrayBuffer());
          file = {
            size: bytes.length,
            sha256: createHash("sha256").update(bytes).digest("hex"),
            encoding: response.headers.get("content-encoding") ?? "identity",
          };
        }
        await autocannon({ ...target, duration: 2 });
        const result = await autocannon({ ...target, duration });
        const { errors, non2xx, timeouts, requests, latency, throughput } =
          result;
        if (errors || non2xx || timeouts || !requests.total)
          process.exitCode = 1;
        console.log(
          JSON.stringify({
            round,
            port,
            path,
            file,
            rps: requests.average,
            lat: latency.average,
            p99: latency.p99,
            bytes: throughput.total / requests.total,
            errors,
            non2xx,
            timeouts,
          }),
        );
      }
    }
    ports.reverse();
  }
}

run();
