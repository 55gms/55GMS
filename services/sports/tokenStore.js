import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

const IV_BYTES = 12;
const TAG_BYTES = 16;
const OFFSET = IV_BYTES + TAG_BYTES;

function checkAccount(uuid) {
  if (
    typeof uuid !== "string" ||
    !uuid.trim() ||
    uuid.length > 255 ||
    uuid.includes("\0")
  ) {
    throw new TypeError("Invalid sports account");
  }
}

export async function createTokenStore(db, keyHex, binding) {
  if (typeof keyHex !== "string" || !/^[0-9a-f]{64}$/i.test(keyHex)) {
    throw new TypeError("Invalid sports encryption key");
  }
  if (typeof binding !== "string" || !binding.trim()) {
    throw new TypeError("Missing sports service binding");
  }
  const key = Buffer.from(keyHex, "hex");
  const aad = (uuid) =>
    Buffer.from(JSON.stringify(["55gms:sports:token:v1", uuid, binding]));

  // Serialize table creation across workers starting at the same time.
  await db.transaction(async (transaction) => {
    await db.query("SELECT pg_advisory_xact_lock(5524861)", { transaction });
    await db.query(
      `CREATE TABLE IF NOT EXISTS sports_tokens (
         user_uuid VARCHAR(255) PRIMARY KEY REFERENCES users(uuid) ON DELETE CASCADE,
         sealed BYTEA NOT NULL
       )`,
      { transaction },
    );
  });

  return {
    async get(uuid) {
      checkAccount(uuid);
      const [rows] = await db.query(
        "SELECT sealed FROM sports_tokens WHERE user_uuid = $1",
        { bind: [uuid] },
      );
      const sealed = rows[0]?.sealed;
      if (!(sealed instanceof Uint8Array) || sealed.length <= OFFSET)
        return null;

      // Fail closed on tampering or a different account, key or service.
      const iv = sealed.subarray(0, IV_BYTES);
      const decipher = createDecipheriv("aes-256-gcm", key, iv);
      decipher.setAAD(aad(uuid));
      decipher.setAuthTag(sealed.subarray(IV_BYTES, OFFSET));
      try {
        const bytes = decipher.update(sealed.subarray(OFFSET));
        return Buffer.concat([bytes, decipher.final()]).toString("utf8");
      } catch {
        return null;
      }
    },

    async set(uuid, token) {
      checkAccount(uuid);
      if (typeof token !== "string" || !/^[!-~]+$/.test(token)) {
        throw new TypeError("Invalid sports token");
      }
      const iv = randomBytes(IV_BYTES);
      const cipher = createCipheriv("aes-256-gcm", key, iv);
      cipher.setAAD(aad(uuid));
      const bytes = Buffer.concat([cipher.update(token), cipher.final()]);
      const sealed = Buffer.concat([iv, cipher.getAuthTag(), bytes]);
      await db.query(
        `INSERT INTO sports_tokens (user_uuid, sealed) VALUES ($1, $2)
         ON CONFLICT (user_uuid) DO UPDATE SET sealed = EXCLUDED.sealed`,
        { bind: [uuid, sealed] },
      );
    },

    async remove(uuid) {
      checkAccount(uuid);
      await db.query("DELETE FROM sports_tokens WHERE user_uuid = $1", {
        bind: [uuid],
      });
    },
  };
}
