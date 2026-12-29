import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import type { SqlCursor, SqlStorage } from "../src/worker/store.js";

export interface InstrumentedSqlStorage extends SqlStorage {
  close(): void;
  readonly db: DatabaseSync;
  queries: number;
  resetCounters(): void;
  rowsReturned: number;
}

export function createSqliteStorage(): InstrumentedSqlStorage {
  const db = new DatabaseSync(":memory:");
  const storage: InstrumentedSqlStorage = {
    close() {
      db.close();
    },
    db,
    exec<T = Record<string, unknown>>(query: string, ...params: unknown[]): SqlCursor<T> {
      storage.queries += 1;
      const stmt = db.prepare(query);
      const sqlParams = params as SQLInputValue[];
      const trimmed = query.trimStart().toUpperCase();
      if (
        trimmed.startsWith("SELECT") ||
        trimmed.startsWith("PRAGMA") ||
        trimmed.startsWith("EXPLAIN")
      ) {
        const rows = stmt.all(...sqlParams) as T[];
        storage.rowsReturned += rows.length;
        return {
          rowsRead: rows.length,
          rowsWritten: 0,
          toArray() {
            return rows;
          },
        };
      }
      const info = stmt.run(...sqlParams);
      const written = Number(info.changes);
      return {
        rowsRead: 0,
        rowsWritten: written,
        toArray() {
          return [];
        },
      };
    },
    queries: 0,
    resetCounters() {
      storage.queries = 0;
      storage.rowsReturned = 0;
    },
    rowsReturned: 0,
  };
  return storage;
}
