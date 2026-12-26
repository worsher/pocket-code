import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openNativeSqliteWal } from "./sqliteDriver.js";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("openNativeSqliteWal", () => {
  it("enables WAL mode, executes DDL and parameterized queries, and persists across reopen", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pc-wal-"));
    tempDirs.push(dir);
    const dbPath = join(dir, "test.db");

    const db1 = await openNativeSqliteWal(dbPath);
    const modeStmt = db1.prepare("PRAGMA journal_mode");
    expect(modeStmt.step()).toBe(true);
    expect(String(modeStmt.getAsObject().journal_mode).toLowerCase()).toBe("wal");
    modeStmt.free();

    db1.run("CREATE TABLE items (id TEXT PRIMARY KEY, val TEXT NOT NULL);");
    db1.run("INSERT INTO items (id, val) VALUES (?, ?)", ["k1", "v1"]);
    expect(db1.getRowsModified()).toBe(1);
    db1.run("UPDATE items SET val = ? WHERE id = ?", ["v2", "k1"]);
    expect(db1.getRowsModified()).toBe(1);
    db1.close();

    const db2 = await openNativeSqliteWal(dbPath);
    const sel = db2.prepare("SELECT id, val FROM items WHERE id = ?");
    sel.bind(["k1"]);
    expect(sel.step()).toBe(true);
    expect(sel.getAsObject()).toEqual({ id: "k1", val: "v2" });
    expect(sel.step()).toBe(false);
    sel.free();
    db2.close();
  });
});
