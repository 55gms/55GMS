import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { normalize } from "../services/krillion.js";
import {
  getPool,
  findInPrompt,
  poolForParty,
} from "../services/krillionPool.js";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const PROMPTS_DIR = path.join(ROOT, "data", "krillion", "prompts");
const PATCHES_FILE = path.join(ROOT, "data", "krillion", "patches.json");
const TIERS = new Set([
  "plankton",
  "tooclever",
  "schooler",
  "rare",
  "deepcut",
  "krillion",
]);

function isPalindrome(text) {
  const clean = text.toLowerCase().replace(/[^a-z0-9]/g, "");
  return clean.length > 0 && clean === [...clean].reverse().join("");
}

const errors = [];
const warnings = [];
const seenPrompts = new Map();

let files = [];
try {
  files = (await fs.readdir(PROMPTS_DIR))
    .filter((f) => f.endsWith(".json"))
    .sort();
  if (files.length === 0) {
    errors.push(`${PROMPTS_DIR}: no curated prompt JSON files found`);
  }
} catch (err) {
  errors.push(`${PROMPTS_DIR}: failed to read directory: ${err.message}`);
}

let totalPrompts = 0;
let totalAnswers = 0;

for (const file of files) {
  const full = path.join(PROMPTS_DIR, file);
  let data;
  try {
    data = JSON.parse(await fs.readFile(full, "utf8"));
  } catch (err) {
    errors.push(`${file}: invalid JSON: ${err.message}`);
    continue;
  }
  if (!Array.isArray(data?.prompts) || data.prompts.length === 0) {
    errors.push(`${file}: missing non-empty prompts array`);
    continue;
  }

  for (const prompt of data.prompts) {
    totalPrompts++;
    if (typeof prompt?.text !== "string" || !prompt.text.trim()) {
      errors.push(`${file}: prompt missing text`);
      continue;
    }
    const promptKey = normalize(prompt.text);
    if (seenPrompts.has(promptKey)) {
      errors.push(
        `${file}: duplicate prompt "${prompt.text}" (already in ${seenPrompts.get(promptKey)})`,
      );
    }
    seenPrompts.set(promptKey, file);

    if (!Array.isArray(prompt.answers) || prompt.answers.length < 20) {
      errors.push(
        `${file} / "${prompt.text}": too few answers (${prompt.answers?.length ?? 0})`,
      );
      continue;
    }

    const answerSeen = new Map();
    const aliasSeen = new Map();
    const tierCounts = {};

    for (const item of prompt.answers) {
      totalAnswers++;
      if (typeof item?.answer !== "string" || !item.answer.trim()) {
        errors.push(`${file} / "${prompt.text}": answer missing text`);
        continue;
      }
      if (!TIERS.has(item.tier)) {
        errors.push(
          `${file} / "${prompt.text}": bad tier "${item.tier}" on "${item.answer}"`,
        );
        continue;
      }
      tierCounts[item.tier] = (tierCounts[item.tier] || 0) + 1;

      const key = normalize(item.answer);
      if (!key) {
        errors.push(
          `${file} / "${prompt.text}": answer normalizes to empty: "${item.answer}"`,
        );
      } else if (answerSeen.has(key)) {
        errors.push(
          `${file} / "${prompt.text}": duplicate answer "${item.answer}" (collides with "${answerSeen.get(key)}")`,
        );
      } else {
        answerSeen.set(key, item.answer);
      }

      if (item.tier === "krillion" && !item.quip) {
        warnings.push(
          `${file} / "${prompt.text}": krillion "${item.answer}" missing quip`,
        );
      }
      if (item.tier === "tooclever" && !item.quip) {
        warnings.push(
          `${file} / "${prompt.text}": tooclever "${item.answer}" missing quip`,
        );
      }

      if (item.aliases !== undefined) {
        if (!Array.isArray(item.aliases) || item.aliases.length === 0) {
          warnings.push(
            `${file} / "${prompt.text}": empty/invalid aliases on "${item.answer}"`,
          );
        } else {
          for (const alias of item.aliases) {
            const ak = normalize(alias);
            if (!ak) {
              warnings.push(
                `${file} / "${prompt.text}": empty alias on "${item.answer}"`,
              );
              continue;
            }
            if (aliasSeen.has(ak) && aliasSeen.get(ak) !== item.answer) {
              warnings.push(
                `${file} / "${prompt.text}": alias "${alias}" shared by "${aliasSeen.get(ak)}" and "${item.answer}"`,
              );
            }
            aliasSeen.set(ak, item.answer);
          }
        }
      }

      // Specific rule checks
      if (prompt.text.toLowerCase().includes("palindrome")) {
        for (const form of [item.answer, ...(item.aliases || [])]) {
          if (!isPalindrome(form)) {
            errors.push(
              `${file} / "${prompt.text}": NOT a palindrome: "${form}"`,
            );
          }
        }
      }
      if (prompt.text.includes("starting with X or Z")) {
        for (const form of [item.answer, ...(item.aliases || [])]) {
          if (!/^[xz]/i.test(form.trim())) {
            errors.push(
              `${file} / "${prompt.text}": does NOT start with X or Z: "${form}"`,
            );
          }
        }
      }
    }

    if (!tierCounts.plankton) {
      errors.push(`${file} / "${prompt.text}": no plankton answers`);
    }
    if (!tierCounts.krillion) {
      errors.push(`${file} / "${prompt.text}": no krillion answer`);
    }
  }
}

// Validate patches.json
try {
  const patchData = JSON.parse(await fs.readFile(PATCHES_FILE, "utf8"));
  if (!Array.isArray(patchData?.patches)) {
    errors.push("patches.json: missing patches array");
  }
} catch (err) {
  errors.push(`patches.json: ${err.message}`);
}

// End-to-end pool check
const pool = await getPool();
const party = await poolForParty(pool);
if (pool.prompts.length < totalPrompts) {
  errors.push(
    `Merged pool has fewer prompts (${pool.prompts.length}) than curated packs (${totalPrompts}); a cache source may be corrupt`,
  );
} else {
  const poolById = new Set(pool.prompts.map((p) => normalize(p.text)));
  for (const [id, file] of seenPrompts) {
    if (!poolById.has(id)) {
      errors.push(`Merged pool is missing curated prompt "${id}" from ${file}`);
    }
  }
}
console.log(
  `Curated: ${files.length} packs, ${totalPrompts} prompts, ${totalAnswers} answers`,
);
console.log(
  `Merged pool: ${pool.prompts.length} prompts (version ${pool.version}), party gz: ${Math.round(party.length / 1024)} KB`,
);

// Spot-check critical repaired matches
const checks = [
  ["Name an English word containing “age”", "page"],
  ["Name an English word containing “age”", "stage"],
  ["Name an English word containing “age”", "village"],
  ["Name an English word ending in “-ism”", "socialism"],
  ["Name an English word ending in “-ism”", "buddhism"],
  ["Name an English word containing “anti”", "antivirus"],
  [
    "Name an idiom or saying that mentions food",
    "take it with a grain of salt",
  ],
  ["Name an NBA team", "Lakers"],
  ["Name an NBA team", "Sixers"],
  ["Name a Pixar feature film", "walle"],
  ["Name a Pixar feature film", "bugs life"],
  ["Name a movie starring Harrison Ford", "Indiana Jones"],
  ["Name a movie starring Samuel L. Jackson", "Phantom Menace"],
  ["Name a movie monster or horror villain", "Pinhead"],
  ["Name a movie monster or horror villain", "Freddy"],
  ["Name a character from Stranger Things", "Dustin"],
  ["Name a country with a coastline", "USA"],
  ["Name a desert", "Antarctica"],
];

for (const [promptText, typed] of checks) {
  const prompt = pool.prompts.find(
    (p) => normalize(p.text) === normalize(promptText),
  );
  if (!prompt) continue; // free cache might not be present in CI
  const found = await findInPrompt(prompt, typed);
  if (!found) {
    errors.push(
      `Spot-check FAILED: "${typed}" not accepted for "${promptText}"`,
    );
  }
}

if (warnings.length) {
  console.log(`\nWarnings (${warnings.length}):`);
  for (const w of warnings.slice(0, 40)) console.log("  WARN:", w);
  if (warnings.length > 40)
    console.log(`  ... and ${warnings.length - 40} more`);
}

if (errors.length) {
  console.error(`\nErrors (${errors.length}):`);
  for (const e of errors.slice(0, 60)) console.error("  ERR:", e);
  process.exit(1);
}

console.log("\nAll Krillion prompt validations passed!");
