import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { resolve } from "node:path";
import type { Pool } from "pg";

class MigrationFailure extends Error {
  readonly step: number;
  readonly code: string;
  constructor(step: number, error: unknown) {
    super("migration_failed");
    this.step = step;
    this.code = migrationDiagnostic(error).code;
  }
}

export function migrationDiagnostic(error: unknown) {
  const code =
    error && typeof error === "object" && "code" in error
      ? error.code
      : undefined;
  return {
    event: "migration_failed",
    step: error instanceof MigrationFailure ? error.step : 0,
    code:
      typeof code === "string" && /^[0-9A-Z]{5}$/.test(code) ? code : "unknown",
  };
}

// The reviewed production schema at 458497f and this exact expansion through 034.
const bookingBaseline =
  "186c525f9eaec5720104428963b810f80445f1c0174d962d1a9930afdce28605";
const bookingExpanded =
  "5f92e725a17472ee120e95259143060789c04107072690d25dd368308b39021d";
const maintenanceExpanded =
  "982ff1e79f9670698ed8c30deb312d9e243cae6c6e33c4998a57b65fadb9ad9b";
const projectorExpanded =
  "2da4cf3652e1b82221b5a19d2ca6d9966eb5b6237cc02b1366e9b0d6fb355aaf";
function fingerprint(rows: ReadonlyMap<string, string>) {
  const hash = createHash("sha256");
  for (const [name, checksum] of rows)
    hash.update(name + ":" + checksum + "\n");
  return hash.digest("hex");
}

export async function migrate(
  pool: Pool,
  directory = resolve("migrations"),
  mode:
    | boolean
    | "verify-applied"
    | "maintenance-expand-035"
    | "projector-expand-036" = false,
) {
  const bookingOnline = mode === true;
  const verifyOnly = mode === "verify-applied";
  const maintenanceOnline = mode === "maintenance-expand-035";
  const projectorOnline = mode === "projector-expand-036";
  const files = (await readdir(directory))
    .filter((name) => /^\d{3}_[a-z0-9_]+\.sql$/.test(name))
    .sort();
  if (!files.length) throw new Error("migrations_missing");
  const scripts = await Promise.all(
    files.map(async (name) => {
      const sql = await readFile(resolve(directory, name), "utf8");
      return {
        name,
        sql,
        checksum: createHash("sha256").update(sql).digest("hex"),
      };
    }),
  );
  const packaged = fingerprint(
    new Map(scripts.map(({ name, checksum }) => [name, checksum])),
  );
  if (
    (bookingOnline &&
      packaged !== bookingExpanded &&
      packaged !== maintenanceExpanded &&
      packaged !== projectorExpanded) ||
    ((maintenanceOnline || verifyOnly) &&
      packaged !== maintenanceExpanded &&
      packaged !== projectorExpanded) ||
    (projectorOnline && packaged !== projectorExpanded)
  )
    throw new Error("unreviewed_online_schema");
  // The historical expansion may only apply its originally reviewed 001–034 prefix.
  const selected = bookingOnline
    ? scripts.slice(0, 34)
    : maintenanceOnline
      ? scripts.slice(0, 35)
      : scripts;
  const client = await pool.connect();
  let discard = false;
  try {
    await client.query(
      verifyOnly
        ? "BEGIN READ ONLY; SET LOCAL transaction_timeout='750ms'; SET LOCAL lock_timeout='50ms'; SET LOCAL statement_timeout='500ms'"
        : bookingOnline || maintenanceOnline || projectorOnline
          ? "BEGIN; SET LOCAL transaction_timeout='750ms'; SET LOCAL lock_timeout='50ms'; SET LOCAL statement_timeout='500ms'"
          : "BEGIN",
    );
    await client.query(
      "SELECT pg_advisory_xact_lock(hashtextextended(current_schema() || ':harness_migrations',0))",
    );
    if (!mode)
      await client.query(
        "CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, checksum text NOT NULL)",
      );
    const applied = new Map<string, string>(
      (
        await client.query(
          "SELECT name,checksum FROM schema_migrations ORDER BY name",
        )
      ).rows.map((row) => [row.name, row.checksum]),
    );
    if (verifyOnly) {
      if (fingerprint(applied) !== packaged)
        throw new Error("applied_schema_mismatch");
      await client.query("COMMIT");
      return;
    }
    if ([...applied.keys()].some((name, index) => files[index] !== name))
      throw new Error("migration_history_mismatch");
    if (bookingOnline) {
      const ledger = fingerprint(applied);
      if (ledger !== bookingExpanded && ledger !== bookingBaseline)
        throw new Error("unreviewed_online_baseline");
      if (ledger === bookingBaseline)
        await client.query(
          "LOCK TABLE groups, sources IN ACCESS EXCLUSIVE MODE NOWAIT",
        );
    }
    if (maintenanceOnline) {
      const ledger = fingerprint(applied);
      if (ledger !== maintenanceExpanded && ledger !== bookingExpanded)
        throw new Error("unreviewed_online_baseline");
      if (ledger === bookingExpanded)
        await client.query(
          "LOCK TABLE runtime_state IN ACCESS EXCLUSIVE MODE NOWAIT",
        );
    }
    if (projectorOnline) {
      const ledger = fingerprint(applied);
      if (ledger !== maintenanceExpanded && ledger !== projectorExpanded)
        throw new Error("unreviewed_online_baseline");
      if (ledger === maintenanceExpanded)
        await client.query(
          "LOCK TABLE groups IN SHARE ROW EXCLUSIVE MODE NOWAIT",
        );
    }
    for (const { name, sql, checksum } of selected) {
      if (applied.has(name)) {
        if (applied.get(name) !== checksum)
          throw new Error("migration_checksum_mismatch");
        continue;
      }
      try {
        await client.query(sql);
        await client.query(
          "INSERT INTO schema_migrations(name,checksum) VALUES($1,$2)",
          [name, checksum],
        );
      } catch (error) {
        throw new MigrationFailure(Number(name.slice(0, 3)), error);
      }
    }
    await client.query("COMMIT");
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch {
      discard = true;
    }
    throw error;
  } finally {
    client.release(discard);
  }
}
