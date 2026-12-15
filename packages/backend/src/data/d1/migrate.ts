import type { D1Database } from "@cloudflare/workers-types";
import { migrationStatements } from "../migrations/index.js";

export async function migrateD1(
  database: D1Database,
  appliedAt: Date,
): Promise<string[]> {
  await database
    .prepare(
      "CREATE TABLE IF NOT EXISTS tashi_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL) STRICT",
    )
    .run();
  const applied = await appliedMigrations(database);
  const pending = migrationStatements.filter((m) => !applied.has(m.name));
  const appliedHere: string[] = [];
  for (const migration of pending) {
    try {
      await database.batch([
        ...migration.statements.map((statement) => database.prepare(statement)),
        database
          .prepare(
            "INSERT INTO tashi_migrations (name, applied_at) VALUES (?, ?)",
          )
          .bind(migration.name, appliedAt.toISOString()),
      ]);
      appliedHere.push(migration.name);
    } catch (error) {
      const appliedByAnotherIsolate = (await appliedMigrations(database)).has(
        migration.name,
      );
      if (!appliedByAnotherIsolate) throw error;
    }
  }
  return appliedHere;
}

async function appliedMigrations(database: D1Database): Promise<Set<string>> {
  const { results } = await database
    .prepare("SELECT name FROM tashi_migrations")
    .all<{ name: string }>();
  return new Set(results.map((row) => row.name));
}
