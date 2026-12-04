import { randomUUID } from "node:crypto";
import { QueryTypes } from "sequelize";
import { sequelize } from "../models/index.js";

export const RETENTION_JOBS = {
  messages: "messages",
  saveHistory: "save-history",
};

const CHECK_INTERVAL_MS = 60_000;
const LEASE_MS = 5 * 60_000;
let ready;

export function ensureRetentionSchedule() {
  // Serialize schema creation across workers during the first rollout.
  ready ??= sequelize
    .transaction(async (transaction) => {
      await sequelize.query("SELECT pg_advisory_xact_lock(55005, 1)", {
        transaction,
      });
      const [table] = await sequelize.query(
        "SELECT to_regclass('retention_schedule') AS name",
        { type: QueryTypes.SELECT, transaction },
      );
      if (!table.name) {
        await sequelize.query(
          `CREATE TABLE retention_schedule (
             job text PRIMARY KEY,
             completed_at timestamptz,
             owner_token uuid,
             lease_until timestamptz
           )`,
          { transaction },
        );
      }
      await sequelize.query(
        `INSERT INTO retention_schedule (job)
         SELECT unnest($jobs::text[]) ON CONFLICT DO NOTHING`,
        { bind: { jobs: Object.values(RETENTION_JOBS) }, transaction },
      );
    })
    .catch((error) => {
      ready = undefined;
      throw error;
    });
  return ready;
}

export async function runScheduledRetention(job, intervalMs, sweep) {
  await ensureRetentionSchedule();
  const owner = { job, token: randomUUID() };
  const [claimed] = await sequelize.query(
    `UPDATE retention_schedule
        SET owner_token = $token,
            lease_until = clock_timestamp() + $leaseMs::integer * interval '1 millisecond'
      WHERE job = (
        SELECT job FROM retention_schedule
         WHERE job = $job
           AND (completed_at IS NULL OR
                completed_at <= clock_timestamp() - $intervalMs::integer * interval '1 millisecond')
           AND (lease_until IS NULL OR lease_until <= clock_timestamp())
         FOR UPDATE SKIP LOCKED
      )
      RETURNING job`,
    {
      bind: { ...owner, intervalMs, leaseMs: LEASE_MS },
      type: QueryTypes.SELECT,
    },
  );
  if (!claimed) return null;

  function runBatch(work) {
    return sequelize.transaction(async (transaction) => {
      const [held] = await sequelize.query(
        `SELECT job FROM retention_schedule
          WHERE job = $job AND owner_token = $token
          FOR UPDATE`,
        { bind: owner, type: QueryTypes.SELECT, transaction },
      );
      if (!held) throw new Error(`Lost retention claim for ${job}`);

      // Each delete batch commits separately. Its row lock protects the
      // claim even if a slow batch takes longer than the lease.
      const result = await work(transaction);
      await sequelize.query(
        `UPDATE retention_schedule
            SET lease_until = clock_timestamp() + $leaseMs::integer * interval '1 millisecond'
          WHERE job = $job AND owner_token = $token`,
        { bind: { ...owner, leaseMs: LEASE_MS }, transaction },
      );
      return result;
    });
  }

  try {
    const result = await sweep(runBatch);
    const [completed] = await sequelize.query(
      `UPDATE retention_schedule
          SET completed_at = clock_timestamp(), owner_token = NULL, lease_until = NULL
        WHERE job = $job AND owner_token = $token RETURNING job`,
      { bind: owner, type: QueryTypes.SELECT },
    );
    if (!completed) throw new Error(`Lost retention claim for ${job}`);
    return result;
  } catch (error) {
    await sequelize
      .query(
        `UPDATE retention_schedule SET owner_token = NULL, lease_until = NULL
          WHERE job = $job AND owner_token = $token`,
        { bind: owner },
      )
      .catch(() => {
        // The next worker can claim the sweep after the lease expires.
      });
    throw error;
  }
}

export function startRetentionSchedule(
  job,
  intervalMs,
  firstDelayMs,
  sweep,
  onComplete,
) {
  const run = async () => {
    try {
      const result = await runScheduledRetention(job, intervalMs, sweep);
      if (result !== null) await onComplete(result);
    } catch (error) {
      console.error(`[retention] ${job} sweep failed:`, error);
    } finally {
      setTimeout(run, CHECK_INTERVAL_MS).unref();
    }
  };
  setTimeout(run, firstDelayMs).unref();
}
