import type { D1Database } from "@cloudflare/workers-types";
import { describe, expect, it } from "vitest";
import { d1WriteBatch, WRITE_ATTEMPTS } from "../data/d1/d1-write-batch.js";
import { QUERY_DEADLINE_MS } from "../data/d1/timed-query.js";
import type { WriteQuery } from "../data/write-batch.js";
import type { StartTimer } from "../domain/clock.js";
import { recordingLogger } from "./recording-logger.js";

const retriesAtOnce: StartTimer = (ms, onElapsed) => {
  if (ms < QUERY_DEADLINE_MS) queueMicrotask(onElapsed);
  return () => {};
};

const insert = {
  compile: () => ({ sql: "INSERT INTO timeline VALUES (?)", parameters: [1] }),
} as unknown as WriteQuery;

function databaseFailingWith(...errors: string[]) {
  const failures = [...errors];
  let batches = 0;
  const statement = { bind: () => statement };
  const database = {
    prepare: () => statement,
    batch: async () => {
      batches += 1;
      const failure = failures.shift();
      if (failure) throw new Error(failure);
      return [{ meta: { changes: 1 } }];
    },
  } as unknown as D1Database;
  return { database, batches: () => batches };
}

function batchOn(database: D1Database) {
  const { logger, records } = recordingLogger();
  const batch = d1WriteBatch(
    database,
    { logger, clock: () => new Date(0), startTimer: retriesAtOnce },
    () => 0.5,
  );
  return { batch, records };
}

describe("a D1 write", () => {
  it("is tried again when D1 restarted before running it", async () => {
    const { database, batches } = databaseFailingWith(
      "D1_ERROR: D1 DB reset because its code was updated.",
    );
    const { batch, records } = batchOn(database);

    expect(await batch.write([insert])).toEqual([{ affectedRows: 1 }]);
    expect(batches()).toBe(2);
    expect(records.map((record) => record.event)).toEqual(["d1_write_retried"]);
  });

  it("is tried again when D1 is overloaded", async () => {
    const { database, batches } = databaseFailingWith(
      "D1_ERROR: DB overloaded. Too many requests queued.",
    );
    await batchOn(database).batch.write([insert]);
    expect(batches()).toBe(2);
  });

  it("is not tried again when the connection dropped, since it may have run", async () => {
    const { database, batches } = databaseFailingWith(
      "D1_ERROR: Network connection lost.",
    );
    await expect(batchOn(database).batch.write([insert])).rejects.toThrow();
    expect(batches()).toBe(1);
  });

  it(`gives up after ${WRITE_ATTEMPTS} attempts`, async () => {
    const { database, batches } = databaseFailingWith(
      ...Array.from(
        { length: WRITE_ATTEMPTS },
        () => "D1_ERROR: D1 DB reset because its code was updated.",
      ),
    );
    await expect(batchOn(database).batch.write([insert])).rejects.toThrow();
    expect(batches()).toBe(WRITE_ATTEMPTS);
  });
});
