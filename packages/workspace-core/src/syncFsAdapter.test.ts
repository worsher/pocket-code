import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import {
  applySyncPullToFs,
  base64ToBytes,
  bytesToBase64,
  collectSyncPushChanges,
  createMemorySyncFs,
  isBlockedSyncPath,
  md5Hex,
  scanSyncFs,
  sha256Hex,
  type SyncPullManifest,
} from "./syncFsAdapter.js";

describe("syncFsAdapter", () => {
  it("matches Node crypto md5 and sha256 test vectors", async () => {
    const samples = [
      new Uint8Array(),
      new TextEncoder().encode("hello world"),
      new TextEncoder().encode("你好，Pocket Code! 🚀"),
      new Uint8Array([0, 1, 2, 127, 128, 254, 255]),
    ];
    for (const sample of samples) {
      expect(md5Hex(sample)).toBe(createHash("md5").update(sample).digest("hex"));
      const b64 = bytesToBase64(sample);
      expect(base64ToBytes(b64)).toEqual(sample);
    }
    const text = JSON.stringify([{ path: "a.txt", size: 5, digest: "abc" }]);
    expect(await sha256Hex(text)).toBe(createHash("sha256").update(text).digest("hex"));
  });

  it("blocks ignored dirs, OS metadata, and sensitive credential paths", () => {
    expect(isBlockedSyncPath("src/index.ts")).toBe(false);
    expect(isBlockedSyncPath("node_modules/pkg/index.js")).toBe(true);
    expect(isBlockedSyncPath(".git/config")).toBe(true);
    expect(isBlockedSyncPath(".git-credentials")).toBe(true);
    expect(isBlockedSyncPath("nested/.ssh/id_rsa")).toBe(true);
    expect(isBlockedSyncPath(".DS_Store")).toBe(true);
    expect(isBlockedSyncPath("debug.log")).toBe(true);
    expect(isBlockedSyncPath("../escape.txt")).toBe(true);
    expect(isBlockedSyncPath(".")).toBe(true);
  });

  it("scans files deterministically ignoring sensitive/build entries", async () => {
    const fs = createMemorySyncFs({
      "b.txt": "beta",
      "a.txt": "alpha",
      "node_modules/x.js": "ignored",
      ".git-credentials": "secret",
    });
    const scan = await scanSyncFs(fs);
    expect(scan.files.map((f) => f.path)).toEqual(["a.txt", "b.txt"]);
    const expected = createHash("sha256").update(JSON.stringify(scan.files)).digest("hex");
    expect(scan.snapshot).toBe(expected);
  });

  it("applies full and incremental sync pulls and verifies digests", async () => {
    const fs = createMemorySyncFs({ "stale.txt": "old", "keep.txt": "v1" });
    const keepV2 = new TextEncoder().encode("v2");
    const added = new TextEncoder().encode("new");
    const targetFiles = [
      { path: "keep.txt", size: keepV2.byteLength, digest: md5Hex(keepV2) },
      { path: "sub/new.txt", size: added.byteLength, digest: md5Hex(added) },
    ];
    const snapshot = await sha256Hex(JSON.stringify(targetFiles));
    const manifest: SyncPullManifest = {
      commit: "a".repeat(40),
      snapshot,
      parent: null,
      full: true,
      files: [
        { path: "keep.txt", status: "M", size: keepV2.byteLength, digest: md5Hex(keepV2) },
        { path: "sub/new.txt", status: "A", size: added.byteLength, digest: md5Hex(added) },
      ],
    };

    const payload: Record<string, Uint8Array> = {
      "keep.txt": keepV2,
      "sub/new.txt": added,
    };

    const res = await applySyncPullToFs(fs, manifest, async (_c, p) => ({
      path: p,
      encoding: "base64",
      content: bytesToBase64(payload[p]),
    }));

    expect(res.applied).toBe(2);
    expect(res.deleted).toBe(1);
    expect(res.snapshot).toBe(snapshot);
    expect(await fs.listFiles()).toEqual(["keep.txt", "sub/new.txt"]);

    // Digest mismatch rejection
    await expect(
      applySyncPullToFs(fs, manifest, async (_c, p) => ({
        path: p,
        encoding: "base64",
        content: bytesToBase64(new TextEncoder().encode("corrupted")),
      }))
    ).rejects.toThrow(/Digest mismatch|Size mismatch/);

    // Blocked path rejection
    await expect(
      applySyncPullToFs(
        fs,
        {
          commit: "b".repeat(40),
          snapshot: "c".repeat(64),
          full: false,
          files: [{ path: ".git-credentials", status: "A" }],
        },
        async () => ({ path: ".git-credentials", content: "" })
      )
    ).rejects.toThrow(/blocked path/i);
  });

  it("collects A/M/D push changes against baseline", async () => {
    const base = createMemorySyncFs({ "a.txt": "1", "b.txt": "2", "c.txt": "3" });
    const baseline = await scanSyncFs(base);

    await base.writeFileBytes("b.txt", new TextEncoder().encode("2-edited"));
    await base.writeFileBytes("d.txt", new TextEncoder().encode("4"));
    await base.deleteFile("c.txt");

    const { changes } = await collectSyncPushChanges(base, baseline.files);
    expect(changes.map((c) => [c.path, c.status])).toEqual([
      ["b.txt", "M"],
      ["c.txt", "D"],
      ["d.txt", "A"],
    ]);
    expect(new TextDecoder().decode(base64ToBytes(changes[0].content!))).toBe("2-edited");
    expect(changes[1].content).toBeUndefined();
    expect(new TextDecoder().decode(base64ToBytes(changes[2].content!))).toBe("4");
  });
});
