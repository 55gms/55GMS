import fs from "node:fs/promises";

// One prompt's lookup (krillionPoolBuild.js writes it, krillionPool.js reads
// it): which answer each accepted spelling means. A prompt can have over a
// million spellings, so they are kept as sorted 53-bit hashes in a file of
// plain numbers, which is read without parsing and takes 12 bytes each. In
// order: the keys' hashes, the compact keys' hashes, the answer each key
// means, the answer each compact key means, and where each answer starts in
// the answers file (one more than there are answers).

// cyrb53, a public domain string hash.
function hash(text) {
  let a = 0xdeadbeef;
  let b = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    a = Math.imul(a ^ c, 2654435761);
    b = Math.imul(b ^ c, 1597334677);
  }
  a = Math.imul(a ^ (a >>> 16), 2246822507);
  a ^= Math.imul(b ^ (b >>> 13), 3266489909);
  b = Math.imul(b ^ (b >>> 16), 2246822507);
  b ^= Math.imul(a ^ (a >>> 13), 3266489909);
  return 4294967296 * (2097151 & b) + (a >>> 0);
}

function views(buffer, { keys, compactKeys, answers }) {
  let at = 0;
  const take = (Type, length) => {
    const view = new Type(buffer, at, length);
    at += view.byteLength;
    return view;
  };
  return {
    hashes: take(Float64Array, keys),
    compactHashes: take(Float64Array, compactKeys),
    keysAt: take(Uint32Array, keys),
    compactKeysAt: take(Uint32Array, compactKeys),
    offsets: take(Uint32Array, answers + 1),
  };
}

export const lookupBytes = ({ keys, compactKeys, answers }) =>
  12 * (keys + compactKeys) + 4 * (answers + 1);

// Writes a lookup from buildAnswerIndex()'s maps and returns its counts,
// which reading it needs.
export async function writeLookup(file, { keys, compactKeys }, offsets) {
  const byHash = [keys, compactKeys].map(
    (map) => new Map(Array.from(map, ([key, at]) => [hash(key), at])),
  );
  const counts = {
    keys: byHash[0].size,
    compactKeys: byHash[1].size,
    answers: offsets.length - 1,
  };
  const buffer = new ArrayBuffer(lookupBytes(counts));
  const to = views(buffer, counts);
  const fill = (map, hashes, ats) => {
    let i = 0;
    for (const h of map.keys()) hashes[i++] = h;
    hashes.sort();
    hashes.forEach((h, n) => (ats[n] = map.get(h)));
  };
  fill(byHash[0], to.hashes, to.keysAt);
  fill(byHash[1], to.compactHashes, to.compactKeysAt);
  to.offsets.set(offsets);
  await fs.writeFile(file, new Uint8Array(buffer));
  return counts;
}

// has() and get() of a Map, for lookupKey() in krillion.js.
class HashedKeys {
  constructor(hashes, ats) {
    this.hashes = hashes;
    this.ats = ats;
  }

  get(key) {
    const wanted = hash(key);
    let low = 0;
    let high = this.hashes.length - 1;
    while (low <= high) {
      const middle = (low + high) >>> 1;
      const found = this.hashes[middle];
      if (found === wanted) return this.ats[middle];
      if (found < wanted) low = middle + 1;
      else high = middle - 1;
    }
    return undefined;
  }

  has(key) {
    return this.get(key) !== undefined;
  }
}

export async function readLookup(file, counts) {
  const buffer = new ArrayBuffer(lookupBytes(counts));
  const handle = await fs.open(file);
  try {
    const { bytesRead } = await handle.read(new Uint8Array(buffer), {
      position: 0,
    });
    if (bytesRead !== buffer.byteLength) throw new Error(`${file} is cut off`);
  } finally {
    await handle.close();
  }
  const v = views(buffer, counts);
  return {
    keys: new HashedKeys(v.hashes, v.keysAt),
    compactKeys: new HashedKeys(v.compactHashes, v.compactKeysAt),
    offsets: v.offsets,
  };
}
