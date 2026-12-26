// ── SQLite Driver Abstraction ──────────────────────────────
// Supports native Node 22+ `node:sqlite` (incremental WAL mode, zero main-thread
// full-DB export blocking) with transparent fallback to `sql.js`.

import type { Database as SqlJsDatabase } from "sql.js";

export interface SqlPreparedStatement {
  bind(params?: unknown[]): void;
  step(): boolean;
  getAsObject(): Record<string, unknown>;
  free(): void;
}

export interface SqlDbAdapter {
  readonly driver: "node-sqlite" | "sqljs";
  run(sql: string, params?: unknown[]): void;
  prepare(sql: string): SqlPreparedStatement;
  getRowsModified(): number;
  close(): void;
  /** Present only for in-memory sql.js driver; native WAL persists incrementally. */
  exportBytes?(): Uint8Array;
}

interface NativeStatementLike {
  run(...params: unknown[]): { changes?: number | bigint };
  all(...params: unknown[]): Record<string, unknown>[];
}

interface NativeDatabaseLike {
  exec(sql: string): void;
  prepare(sql: string): NativeStatementLike;
  close(): void;
}

/** Decide whether to use native `node:sqlite` WAL or legacy `sql.js`. */
export function shouldUseNativeSqlite(): boolean {
  if (process.env.POCKET_DB_DRIVER === "sqljs") return false;
  if (process.env.POCKET_DB_DRIVER === "native") return true;
  // Preserve sql.js backup-recovery tests that mock atomicFile.ts under Vitest.
  if (process.env.VITEST === "true") return false;
  return true;
}

/** Wrap a `sql.js` Database instance behind `SqlDbAdapter`. */
export function wrapSqlJsDatabase(raw: SqlJsDatabase): SqlDbAdapter {
  return {
    driver: "sqljs",
    run(sql: string, params?: unknown[]) {
      if (params && params.length > 0) {
        raw.run(sql, params as (string | number | null | Uint8Array)[]);
      } else {
        raw.run(sql);
      }
    },
    prepare(sql: string): SqlPreparedStatement {
      const stmt = raw.prepare(sql);
      return {
        bind(params?: unknown[]) {
          if (params) {
            stmt.bind(params as (string | number | null | Uint8Array)[]);
          }
        },
        step() {
          return stmt.step();
        },
        getAsObject() {
          return stmt.getAsObject() as Record<string, unknown>;
        },
        free() {
          stmt.free();
        },
      };
    },
    getRowsModified() {
      return raw.getRowsModified();
    },
    close() {
      raw.close();
    },
    exportBytes() {
      return raw.export();
    },
  };
}

/** Open a file-backed SQLite database using Node 22+ built-in `node:sqlite` in WAL mode. */
export async function openNativeSqliteWal(dbPath: string): Promise<SqlDbAdapter> {
  const sqliteMod = (await import("node:sqlite" as string)) as {
    DatabaseSync: new (path: string) => NativeDatabaseLike;
  };
  const native = new sqliteMod.DatabaseSync(dbPath);
  native.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;");
  let lastChanges = 0;

  return {
    driver: "node-sqlite",
    run(sql: string, params?: unknown[]) {
      if (!params || params.length === 0) {
        native.exec(sql);
        lastChanges = 0;
        return;
      }
      const res = native.prepare(sql).run(...params);
      lastChanges = Number(res?.changes ?? 0);
    },
    prepare(sql: string): SqlPreparedStatement {
      const stmt = native.prepare(sql);
      let bound: unknown[] = [];
      let rows: Record<string, unknown>[] | null = null;
      let cursor = -1;
      return {
        bind(params?: unknown[]) {
          bound = params ?? [];
          rows = null;
          cursor = -1;
        },
        step() {
          if (rows === null) {
            rows = stmt.all(...bound);
            cursor = 0;
          } else {
            cursor += 1;
          }
          return cursor < rows.length;
        },
        getAsObject() {
          if (!rows || cursor < 0 || cursor >= rows.length) return {};
          return { ...rows[cursor] };
        },
        free() {
          rows = null;
          cursor = -1;
        },
      };
    },
    getRowsModified() {
      return lastChanges;
    },
    close() {
      native.close();
    },
  };
}
