import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, stat, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const entry = fileURLToPath(
  new URL("../services/sports/config.js", import.meta.url),
);

test("the deploy helper rotates private settings, rejects bad input and clears a removed secret", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "sports-publish-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const file = join(home, ".config", "55gms", "sports.json");
  const api = "https://api.example.test";
  const media = "http://127.0.0.1:18787";
  const token = randomBytes(32).toString("hex");
  function run(input, status) {
    const result = spawnSync(process.execPath, [entry], {
      input,
      encoding: "utf8",
      env: { ...process.env, HOME: home, USERPROFILE: home },
    });
    assert.equal(result.status, status);
    assert.equal(result.stdout, "");
    assert.ok(!result.stderr.includes(token));
  }
  const read = async () => JSON.parse(await readFile(file, "utf8"));
  run(JSON.stringify({ api, media, token }), 0);
  if (process.platform !== "win32")
    assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.ok((await read()).token === token);
  run(JSON.stringify({ api: "http://api.example.test", media, token }), 1);
  run("truncated " + token, 1);
  assert.ok((await read()).token === token);
  const replacement = randomBytes(32).toString("hex");
  run(JSON.stringify({ api, media, token: replacement }), 0);
  assert.ok((await read()).token === replacement);
  run(JSON.stringify({ api, media, token: "" }), 0);
  assert.deepEqual(await read(), {});
});
