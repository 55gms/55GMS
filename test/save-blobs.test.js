import assert from "node:assert/strict";
import test from "node:test";
import { gzipSync } from "node:zlib";
import { loadSaveText, storeSaveText } from "../services/saveBlobs.js";

test("queued save uploads keep the existing level-six gzip format", async () => {
  const saves = ["第一關", "Próximo nível", "Level 3", "🕹️"].map((value) =>
    JSON.stringify({ v: 1, ls: { progress: value.repeat(1000) } }),
  );
  const stored = await Promise.all(
    saves.map((save, index) => storeSaveText("user", String(index), save)),
  );

  for (const [index, entry] of stored.entries()) {
    assert.equal(entry.blobKey, null);
    assert.deepEqual(entry.data, gzipSync(saves[index], { level: 6 }));
    assert.equal(await loadSaveText(entry), saves[index]);
  }
});
