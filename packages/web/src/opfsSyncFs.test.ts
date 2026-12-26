import { describe, expect, it } from "vitest";
import { buildLocalPreviewDocument } from "@pocket-code/client-core";
import {
  createOpfsSyncFs,
  loadWebSyncMeta,
  saveWebSyncMeta,
  seedStarterProject,
} from "./opfsSyncFs";

function fakeStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => void map.set(k, v),
  };
}

describe("opfsSyncFs", () => {
  it("falls back to memory backend when OPFS is unavailable", async () => {
    const { adapter, backend } = await createOpfsSyncFs("test-ns");
    expect(backend).toBe("memory");
    await adapter.writeFileBytes("hello.txt", new TextEncoder().encode("world"));
    expect(await adapter.listFiles()).toEqual(["hello.txt"]);
    const raw = await adapter.readFileBytes("hello.txt");
    expect(new TextDecoder().decode(raw!)).toBe("world");
  });

  it("persists and reloads WebSyncMeta per namespace", () => {
    const storage = fakeStorage();
    expect(loadWebSyncMeta(storage, "proj1")).toBeNull();
    saveWebSyncMeta(
      storage,
      {
        commit: "a".repeat(40),
        snapshot: "b".repeat(64),
        files: [{ path: "index.html", size: 10, digest: "c".repeat(32) }],
        updatedAt: 12345,
        prePushRef: "refs/pocket-code/pre-push",
      },
      "proj1"
    );
    const loaded = loadWebSyncMeta(storage, "proj1");
    expect(loaded).toMatchObject({
      commit: "a".repeat(40),
      prePushRef: "refs/pocket-code/pre-push",
    });
    expect(loadWebSyncMeta(storage, "other")).toBeNull();
  });

  it("seeds starter project that builds into a valid multi-file offline preview document", async () => {
    const { adapter } = await createOpfsSyncFs("starter");
    await seedStarterProject(adapter);
    const paths = await adapter.listFiles();
    expect(paths).toContain("index.html");
    expect(paths).toContain("src/main.js");
    expect(paths).toContain("src/counter.js");

    const fileMap: Record<string, string> = {};
    const decoder = new TextDecoder();
    for (const p of paths) {
      const bytes = await adapter.readFileBytes(p);
      if (bytes) fileMap[p] = decoder.decode(bytes);
    }
    const preview = buildLocalPreviewDocument(fileMap);
    expect(preview.ok).toBe(true);
    if (!preview.ok) return;
    expect(preview.html).toContain('<script type="importmap">');
    expect(preview.html).toContain("pc://mod/src/counter.js");
    expect(preview.warnings).toHaveLength(0);
  });
});
