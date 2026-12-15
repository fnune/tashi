import type { D1Database } from "@cloudflare/workers-types";
import type { StartTimer } from "../../domain/clock.js";
import type { WriteBatch } from "../write-batch.js";
import { prepared } from "./d1-dialect.js";
import { type QueryObserver, timedQuery } from "./timed-query.js";

export const WRITE_ATTEMPTS = 3;
const FIRST_RETRY_DELAY_MS = 100;

const ERRORS_BEFORE_THE_WRITE_RAN = [
  "reset because its code was updated",
  "Internal error while starting up D1 DB storage",
  "Cannot resolve D1 DB due to transient issue",
  "DB overloaded",
];

export function d1WriteBatch(
  database: D1Database,
  observer: QueryObserver,
  random: () => number = Math.random,
): WriteBatch {
  return {
    async write(queries) {
      if (queries.length === 0) return [];
      const compiled = queries.map((query) => query.compile());
      const sql = `batch of ${compiled.length}: ${compiled.map((query) => query.sql).join("; ")}`;
      for (let attempt = 1; ; attempt++) {
        try {
          const statements = compiled.map((query) => prepared(database, query));
          const results = await timedQuery(observer, sql, () =>
            database.batch(statements),
          );
          return results.map((result) => ({
            affectedRows: result.meta.changes ?? 0,
          }));
        } catch (error) {
          if (attempt >= WRITE_ATTEMPTS || !failedBeforeTheWriteRan(error)) {
            throw error;
          }
          observer.logger.warn("d1_write_retried", {
            attempt,
            error: messagesOf(error),
          });
          await wait(
            observer.startTimer,
            FIRST_RETRY_DELAY_MS * 2 ** (attempt - 1) * (0.5 + random()),
          );
        }
      }
    },
  };
}

function failedBeforeTheWriteRan(error: unknown): boolean {
  const messages = messagesOf(error);
  return ERRORS_BEFORE_THE_WRITE_RAN.some((text) => messages.includes(text));
}

function messagesOf(error: unknown): string {
  const messages: string[] = [];
  for (let current = error; current instanceof Error; current = current.cause) {
    messages.push(current.message);
  }
  return messages.join(": ");
}

function wait(startTimer: StartTimer, ms: number): Promise<void> {
  return new Promise((resolve) => {
    startTimer(ms, resolve);
  });
}
