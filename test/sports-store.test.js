import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";
import { createTokenStore } from "../services/sports/tokenStore.js";

const key = randomBytes(32).toString("hex");
const binding = "https://api.example|https://media.example";
const token = "private-test-token-12345678901234567890";

// Simulate Sequelize raw query results and Postgres BYTEA values in memory.
function database() {
  const rows = new Map();
  const transaction = {};
  const calls = [];
  return {
    rows,
    calls,
    transaction: (fn) => fn(transaction),
    async query(sql, options) {
      calls.push({ sql, ...options });
      if (/^SELECT pg_advisory_xact_lock|^CREATE TABLE/.test(sql)) {
        assert.equal(options.transaction, transaction);
        return [[], {}];
      }
      const [uuid, sealed] = options.bind;
      if (sql.startsWith("SELECT sealed")) {
        return [rows.has(uuid) ? [{ sealed: rows.get(uuid) }] : [], {}];
      }
      if (sql.startsWith("INSERT")) rows.set(uuid, sealed);
      else if (sql.startsWith("DELETE")) rows.delete(uuid);
      else assert.fail("Unexpected SQL statement");
      return [[], {}];
    },
  };
}

test("sports tokens use a per-account cascading key and bound SQL", async () => {
  const db = database();
  const store = await createTokenStore(db, key, binding);
  const [lock, create] = db.calls;
  assert.match(lock.sql, /pg_advisory_xact_lock/);
  assert.match(create.sql, /CREATE TABLE IF NOT EXISTS sports_tokens/);
  assert.match(
    create.sql,
    /user_uuid VARCHAR\(255\) PRIMARY KEY REFERENCES users\(uuid\) ON DELETE CASCADE/,
  );
  const uuid = "player's-id";
  assert.equal(await store.get(uuid), null);
  await store.set(uuid, token);
  assert.equal(await store.get(uuid), token);
  await store.remove(uuid);
  for (const call of db.calls.slice(2)) {
    assert.ok(!call.sql.includes(uuid));
    assert.match(call.sql, /\$1/);
    assert.equal(call.bind[0], uuid);
    assert.ok(!call.sql.includes(token));
    assert.ok(!call.bind.includes(token));
  }
  const write = db.calls.find((call) => call.sql.startsWith("INSERT"));
  assert.match(write.sql, /\$2/);
  assert.match(write.sql, /ON CONFLICT \(user_uuid\) DO UPDATE/);
  assert.ok(Buffer.isBuffer(write.bind[1]));
  assert.ok(!write.bind[1].includes(token));
});

test("rewrites use fresh IVs and account removal is isolated", async () => {
  const db = database();
  const store = await createTokenStore(db, key, binding);
  await store.set("a", token);
  const first = db.rows.get("a");
  await store.set("a", token);
  assert.notDeepEqual(db.rows.get("a").subarray(0, 12), first.subarray(0, 12));
  await store.set("b", token);
  await store.set("a", "replacement");
  const reopened = await createTokenStore(db, key, binding);
  assert.equal(await reopened.get("a"), "replacement");
  await reopened.remove("a");
  await reopened.remove("a");
  assert.equal(await store.get("a"), null);
  assert.equal(await store.get("b"), token);
});

test("a different account, origin binding or encryption key cannot use the token", async () => {
  const db = database();
  const store = await createTokenStore(db, key, binding);
  await store.set("a", token);
  db.rows.set("b", db.rows.get("a"));
  assert.equal(await store.get("b"), null);
  const moved = await createTokenStore(db, key, binding + "/other");
  assert.equal(await moved.get("a"), null);
  const rotated = await createTokenStore(
    db,
    randomBytes(32).toString("hex"),
    binding,
  );
  assert.equal(await rotated.get("a"), null);
  assert.equal(await store.get("a"), token);
});

test("malformed records and modified IVs, tags or ciphertext fail closed", async () => {
  const db = database();
  const store = await createTokenStore(db, key, binding);
  await store.set("a", token);
  const original = db.rows.get("a");
  for (const index of [0, 12, 28]) {
    const changed = Buffer.from(original);
    changed[index] ^= 1;
    db.rows.set("a", changed);
    assert.equal(await store.get("a"), null);
  }
  for (const bad of [
    null,
    "plaintext",
    Buffer.alloc(28),
    original.subarray(1),
  ]) {
    db.rows.set("a", bad);
    assert.equal(await store.get("a"), null);
  }
});

test("invalid configuration and input are rejected before database access", async () => {
  const db = database();
  for (const bad of [undefined, key.slice(2), "z".repeat(64), key + "00"]) {
    await assert.rejects(createTokenStore(db, bad, binding), TypeError);
  }
  await assert.rejects(createTokenStore(db, key, ""), TypeError);
  assert.equal(db.calls.length, 0);
  const store = await createTokenStore(db, key, binding);
  const count = db.calls.length;
  await assert.rejects(store.get(null), TypeError);
  await assert.rejects(store.remove(""), TypeError);
  await assert.rejects(store.set("a\0b", token), TypeError);
  for (const bad of [null, "", "a b", "a\r\nb"]) {
    await assert.rejects(store.set("a", bad), TypeError);
  }
  assert.equal(db.calls.length, count);
});

test("database errors propagate instead of appearing as missing tokens", async () => {
  const db = database();
  const store = await createTokenStore(db, key, binding);
  const outage = new Error("Database offline");
  db.query = async () => {
    throw outage;
  };
  await assert.rejects(store.get("a"), outage);
  await assert.rejects(store.set("a", token), outage);
  await assert.rejects(store.remove("a"), outage);
  await assert.rejects(createTokenStore(db, key, binding), outage);
});
