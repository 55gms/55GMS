import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { text } from "node:stream/consumers";
import { pathToFileURL } from "node:url";

const file = join(homedir(), ".config", "55gms", "sports.json");
const loopback = new Set(["localhost", "127.0.0.1", "[::1]"]);

function serviceUrl(value) {
  if (typeof value !== "string" || !URL.canParse(value)) return;
  const url = new URL(value);
  if (url.username || url.password || url.search || url.hash) return;
  if (
    url.protocol === "https:" ||
    (url.protocol === "http:" && loopback.has(url.hostname))
  )
    return url;
}

// Always bind both destinations and the credential together. A partial
// deployment must never pick up a bearer or address from another source.
function parse({ api, media, token }, direct = false) {
  if (!direct && typeof media !== "string") return null;
  const base = serviceUrl(api);
  const videoBase = media ? serviceUrl(media) : base;
  if (!base || !videoBase) return null;
  if (direct) {
    if (typeof token !== "string" || /[^!-~]/.test(token)) return null;
    if (
      !token &&
      !(loopback.has(base.hostname) && loopback.has(videoBase.hostname))
    )
      return null;
  } else if (typeof token !== "string" || !/^[0-9a-f]{64}$/i.test(token))
    return null;
  return { base, videoBase, token };
}

export function sportsConfig(options = {}) {
  const direct = parse(
    {
      api:
        options.baseUrl ??
        (process.env.SPORTS_API_URL || "http://127.0.0.1:8787"),
      media: options.mediaUrl ?? process.env.SPORTS_MEDIA_URL,
      token: options.token ?? process.env.SPORTS_API_TOKEN ?? "",
    },
    true,
  );
  if (options.baseUrl !== undefined) return () => direct;

  // Workers re-read a rotated credential without restarting chat or games.
  let pending,
    expires = 0;
  return () => {
    if (!pending || Date.now() >= expires) {
      expires = Date.now() + (options.configTtlMs ?? 5000);
      pending = readFile(options.configFile ?? file, "utf8")
        .then((data) => parse(JSON.parse(data)))
        .catch((err) => (err.code === "ENOENT" ? direct : null));
    }
    return pending;
  };
}

// Called by the production deploy after the application passes its checks.
// Only this server-side file sees the record, never a static asset or build.
async function publish() {
  const { api, media, token } = JSON.parse(await text(process.stdin));
  const disabled = token === "";
  if (!disabled && !parse({ api, media, token }))
    throw Error("Invalid Sports configuration");
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = file + "." + randomUUID();
  try {
    const body = disabled ? {} : { api, media, token };
    await writeFile(tmp, JSON.stringify(body), { mode: 0o600, flag: "wx" });
    await rename(tmp, file);
  } finally {
    await rm(tmp, { force: true });
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  publish().catch(() => {
    // Never log JSON parsing errors. They can contain parts of the credential.
    console.error(
      "Could not apply Sports settings. Check the production secret and URLs.",
    );
    process.exitCode = 1;
  });
}
