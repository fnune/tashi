import type { D1Database } from "@cloudflare/workers-types";
import { describe, expect, it } from "vitest";
import { migrateD1 } from "../data/d1/migrate.js";
import { migrationStatements } from "../data/migrations/index.js";

const ALL = migrationStatements.map((migration) => migration.name);

function databaseMigratedBy(
  anotherIsolate: string[],
  batchError = "UNIQUE constraint failed: tashi_migrations.name",
) {
  let reads = 0;
  const statement = {
    bind: () => statement,
    run: async () => ({}),
    all: async () => {
      reads += 1;
      const names = reads === 1 ? [] : anotherIsolate;
      return { results: names.map((name) => ({ name })) };
    },
  };
  return {
    prepare: () => statement,
    batch: async () => {
      throw new Error(batchError);
    },
  } as unknown as D1Database;
}

describe("migrating D1 while another isolate migrates it too", () => {
  it("leaves the migrations the other isolate applied to it", async () => {
    expect(await migrateD1(databaseMigratedBy(ALL), new Date())).toEqual([]);
  });

  it("fails when a migration failed and nobody applied it", async () => {
    await expect(
      migrateD1(databaseMigratedBy([], "no such table: users"), new Date()),
    ).rejects.toThrow("no such table: users");
  });
});
