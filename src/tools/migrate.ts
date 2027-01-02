import pg from "pg";
import { migrate, migrationDiagnostic } from "../persistence/migrate.ts";
async function main() {
  if (!process.env.DATABASE_URL) throw new Error("database_url_required");
  const mode = process.argv.slice(2);
  if (
    mode.length &&
    (mode.length !== 1 ||
      ![
        "booking-expand-034",
        "maintenance-expand-035",
        "projector-expand-036",
        "verify-applied",
      ].includes(mode[0] ?? ""))
  )
    throw new Error("invalid_migration_mode");
  const online = mode.length === 1;
  const pool = new pg.Pool({
    connectionString: process.env.DATABASE_URL,
    max: 1,
    connectionTimeoutMillis: 2000,
    statement_timeout: online ? 500 : 30_000,
  });
  try {
    await migrate(
      pool,
      undefined,
      mode[0] === "verify-applied" ||
        mode[0] === "maintenance-expand-035" ||
        mode[0] === "projector-expand-036"
        ? mode[0]
        : online,
    );
  } finally {
    await pool.end();
  }
}
main().catch((error: unknown) => {
  process.stderr.write(JSON.stringify(migrationDiagnostic(error)) + "\n");
  process.exitCode = 1;
});
