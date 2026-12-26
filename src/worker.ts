import pg from "pg";
import { loadWorkerConfig } from "./bootstrap/config.ts";
import { createWorkers, runWorkerBatch } from "./bootstrap/worker-runtime.ts";
import { WakeQueue } from "./providers/queue.ts";
async function main() {
  const config = loadWorkerConfig(process.env);
  const pool = new pg.Pool({
    connectionString: config.databaseUrl,
    max: 3,
    connectionTimeoutMillis: 2000,
    statement_timeout: 5000,
    query_timeout: 5000,
    application_name: "hhc-line-harness-worker",
  });
  pool.on("error", () => process.stderr.write("worker_database_unavailable\n"));
  let stopped = false;
  process.once("SIGTERM", () => {
    stopped = true;
  });
  process.once("SIGINT", () => {
    stopped = true;
  });
  try {
    const worker = createWorkers(pool, config);
    await worker.initialize();
    const queue = new WakeQueue(config.queueUrl, config.identityClientId);
    await runWorkerBatch(queue, worker.processOne, () => stopped);
  } finally {
    await pool.end();
  }
}
main().catch(() => {
  process.stderr.write("worker_failed\n");
  process.exitCode = 1;
});
