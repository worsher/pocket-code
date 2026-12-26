// ── Shared SyncFsAdapter & pure-TS shadow snapshot sync engine ──
// Zero Node-only imports: runs identically in Web browsers, Web Workers,
// Expo React Native, and Node.js.

import { normalizeWorkspaceRelativePath } from "./safeRelativePath.js";

export const SYNC_IGNORED_DIRECTORIES = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
  ".next",
  ".nuxt",
  ".cache",
  ".expo",
  ".turbo",
  "coverage",
  "__pycache__",
  ".venv",
  "venv",
  ".ssh",
  ".pocket-code-credentials",
]);

export const SYNC_BLOCKED_CREDENTIAL_FILES = new Set([
  ".git-credentials",
  ".gitconfig",
  ".netrc",
  ".pocket-code-credentials",
]);

export interface SyncFsFileEntry {
  path: string;
  size: number;
  /** Lower-case MD5 hex used only for transfer integrity, never for security. */
  digest: string;
}

export interface SyncPullManifestFile {
  path: string;
  status: "A" | "M" | "D";
  size?: number;
  digest?: string;
}

export interface SyncPullManifest {
  commit: string;
  snapshot: string;
  parent?: string | null;
  full: boolean;
  files: SyncPullManifestFile[];
}

export interface SyncPullFileContent {
  path: string;
  content?: string;
  encoding?: string;
  error?: string;
}

export interface SyncPushChange {
  path: string;
  status: "A" | "M" | "D";
  encoding?: "base64";
  content?: string;
}

export interface SyncFsAdapter {
  listFiles(): Promise<string[]>;
  readFileBytes(relPath: string): Promise<Uint8Array | null>;
  writeFileBytes(relPath: string, data: Uint8Array): Promise<void>;
  deleteFile(relPath: string): Promise<void>;
}

/**
 * Returns true if a relative workspace path should never be scanned, pulled,
 * or pushed (ignored build/dep dirs, OS metadata, or credential files).
 */
export function isBlockedSyncPath(relPath: string): boolean {
  if (!relPath || relPath.includes("\0")) return true;
  let normalized: string;
  try {
    normalized = normalizeWorkspaceRelativePath(relPath);
  } catch {
    return true;
  }
  if (!normalized || normalized === ".") return true;
  const lower = normalized.toLowerCase();
  const segments = lower.split("/").filter(Boolean);
  if (segments.length === 0) return true;
  if (segments.some((seg) => SYNC_IGNORED_DIRECTORIES.has(seg))) return true;
  const fileName = segments[segments.length - 1];
  if (SYNC_BLOCKED_CREDENTIAL_FILES.has(fileName)) return true;
  if (fileName === ".ds_store" || fileName.endsWith(".log")) return true;
  return false;
}

export function bytesToBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== "undefined") {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
  }
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const sub = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...sub);
  }
  return btoa(binary);
}

export function base64ToBytes(base64: string): Uint8Array {
  if (typeof Buffer !== "undefined") {
    const buf = Buffer.from(base64, "base64");
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength).slice();
  }
  const binary = atob(base64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

// ── Pure-TS RFC 1321 MD5 (matches Node crypto.createHash("md5")) ──

const MD5_SHIFTS = [
  7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
  5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
  4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
  6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
];

const MD5_K = new Uint32Array(64);
for (let i = 0; i < 64; i++) {
  MD5_K[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 0x100000000) >>> 0;
}

function toHexLE(val: number): string {
  let s = "";
  for (let i = 0; i < 4; i++) {
    s += ((val >>> (i * 8)) & 0xff).toString(16).padStart(2, "0");
  }
  return s;
}

export function md5Hex(input: Uint8Array): string {
  const len = input.length;
  const bitLen = len * 8;
  const paddedLen = ((len + 8) >>> 6) * 64 + 64;
  const buf = new Uint8Array(paddedLen);
  buf.set(input);
  buf[len] = 0x80;
  const view = new DataView(buf.buffer);
  view.setUint32(paddedLen - 8, bitLen >>> 0, true);
  view.setUint32(paddedLen - 4, Math.floor(bitLen / 0x100000000) >>> 0, true);

  let a0 = 0x67452301;
  let b0 = 0xefcdab89;
  let c0 = 0x98badcfe;
  let d0 = 0x10325476;
  const M = new Uint32Array(16);

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let j = 0; j < 16; j++) {
      M[j] = view.getUint32(offset + j * 4, true);
    }
    let A = a0;
    let B = b0;
    let C = c0;
    let D = d0;

    for (let i = 0; i < 64; i++) {
      let F: number;
      let g: number;
      if (i < 16) {
        F = (B & C) | (~B & D);
        g = i;
      } else if (i < 32) {
        F = (D & B) | (~D & C);
        g = (5 * i + 1) & 15;
      } else if (i < 48) {
        F = B ^ C ^ D;
        g = (3 * i + 5) & 15;
      } else {
        F = C ^ (B | ~D);
        g = (7 * i) & 15;
      }
      const sum = (A + F + MD5_K[i] + M[g]) >>> 0;
      const shift = MD5_SHIFTS[i];
      const rot = ((sum << shift) | (sum >>> (32 - shift))) >>> 0;
      A = D;
      D = C;
      C = B;
      B = (B + rot) >>> 0;
    }

    a0 = (a0 + A) >>> 0;
    b0 = (b0 + B) >>> 0;
    c0 = (c0 + C) >>> 0;
    d0 = (d0 + D) >>> 0;
  }

  return toHexLE(a0) + toHexLE(b0) + toHexLE(c0) + toHexLE(d0);
}

export async function sha256Hex(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text);
  const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes);
  const out = new Uint8Array(digest);
  let hex = "";
  for (let i = 0; i < out.length; i++) {
    hex += out[i].toString(16).padStart(2, "0");
  }
  return hex;
}

export async function scanSyncFs(adapter: SyncFsAdapter): Promise<{
  snapshot: string;
  files: SyncFsFileEntry[];
}> {
  const rawPaths = await adapter.listFiles();
  const seen = new Set<string>();
  const paths: string[] = [];
  for (const raw of rawPaths) {
    if (isBlockedSyncPath(raw)) continue;
    const normalized = normalizeWorkspaceRelativePath(raw);
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    paths.push(normalized);
  }
  paths.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  const files: SyncFsFileEntry[] = [];
  for (const p of paths) {
    const bytes = await adapter.readFileBytes(p);
    if (bytes === null) continue;
    files.push({
      path: p,
      size: bytes.byteLength,
      digest: md5Hex(bytes),
    });
  }
  const snapshot = await sha256Hex(JSON.stringify(files));
  return { snapshot, files };
}

function validatePullManifest(manifest: SyncPullManifest): SyncPullManifest {
  if (!/^[0-9a-f]{40,64}$/i.test(manifest.commit)) {
    throw new Error("Invalid remote sync commit");
  }
  if (!/^[0-9a-f]{64}$/i.test(manifest.snapshot)) {
    throw new Error("Invalid remote sync snapshot");
  }
  const seen = new Set<string>();
  const files = manifest.files.map((file) => {
    const normalized = normalizeWorkspaceRelativePath(file.path);
    if (normalized === "." || seen.has(normalized)) {
      throw new Error(`Invalid or duplicate sync path: ${file.path}`);
    }
    if (isBlockedSyncPath(normalized)) {
      throw new Error(`Remote sync manifest contains blocked path: ${normalized}`);
    }
    seen.add(normalized);
    return {
      ...file,
      path: normalized,
      digest: file.digest?.toLowerCase(),
    };
  });
  return {
    ...manifest,
    snapshot: manifest.snapshot.toLowerCase(),
    files,
  };
}

export async function applySyncPullToFs(
  adapter: SyncFsAdapter,
  rawManifest: SyncPullManifest,
  fetchFile: (commit: string, relPath: string) => Promise<SyncPullFileContent>,
  onProgress?: (msg: string) => void
): Promise<{
  applied: number;
  deleted: number;
  snapshot: string;
  files: SyncFsFileEntry[];
}> {
  const manifest = validatePullManifest(rawManifest);
  let applied = 0;
  let deleted = 0;

  if (manifest.full) {
    const keepPaths = new Set(
      manifest.files.filter((f) => f.status !== "D").map((f) => f.path)
    );
    const localPaths = await adapter.listFiles();
    for (const raw of localPaths) {
      if (isBlockedSyncPath(raw)) continue;
      const normalized = normalizeWorkspaceRelativePath(raw);
      if (!keepPaths.has(normalized)) {
        await adapter.deleteFile(normalized);
        deleted++;
      }
    }
  }

  for (let i = 0; i < manifest.files.length; i++) {
    const entry = manifest.files[i];
    onProgress?.(`正在同步 (${i + 1}/${manifest.files.length}): ${entry.path}`);
    if (entry.status === "D") {
      await adapter.deleteFile(entry.path);
      deleted++;
      continue;
    }
    const resp = await fetchFile(manifest.commit, entry.path);
    if (resp.error || typeof resp.content !== "string") {
      throw new Error(resp.error || `Failed to download ${entry.path}`);
    }
    const bytes = base64ToBytes(resp.content);
    if (typeof entry.size === "number" && bytes.byteLength !== entry.size) {
      throw new Error(`Size mismatch for ${entry.path}: expected ${entry.size}, got ${bytes.byteLength}`);
    }
    if (entry.digest) {
      const actualDigest = md5Hex(bytes);
      if (actualDigest !== entry.digest) {
        throw new Error(`Digest mismatch for ${entry.path}: expected ${entry.digest}, got ${actualDigest}`);
      }
    }
    await adapter.writeFileBytes(entry.path, bytes);
    applied++;
  }

  const scanned = await scanSyncFs(adapter);
  if (scanned.snapshot !== manifest.snapshot) {
    throw new Error(
      `Snapshot verification failed: expected ${manifest.snapshot}, got ${scanned.snapshot}`
    );
  }

  return { applied, deleted, snapshot: scanned.snapshot, files: scanned.files };
}

export async function collectSyncPushChanges(
  adapter: SyncFsAdapter,
  baselineFiles: SyncFsFileEntry[]
): Promise<{
  changes: SyncPushChange[];
  localSnapshot: string;
  localFiles: SyncFsFileEntry[];
}> {
  const { snapshot: localSnapshot, files: localFiles } = await scanSyncFs(adapter);
  const baseByPath = new Map(baselineFiles.map((f) => [f.path, f]));
  const localByPath = new Map(localFiles.map((f) => [f.path, f]));
  const changes: SyncPushChange[] = [];

  for (const file of localFiles) {
    const prev = baseByPath.get(file.path);
    if (!prev || prev.digest !== file.digest || prev.size !== file.size) {
      const bytes = await adapter.readFileBytes(file.path);
      if (bytes === null) continue;
      changes.push({
        path: file.path,
        status: prev ? "M" : "A",
        encoding: "base64",
        content: bytesToBase64(bytes),
      });
    }
  }

  for (const prev of baselineFiles) {
    if (!localByPath.has(prev.path) && !isBlockedSyncPath(prev.path)) {
      changes.push({ path: prev.path, status: "D" });
    }
  }

  changes.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { changes, localSnapshot, localFiles };
}

/** In-memory SyncFsAdapter for tests and Web fallback when OPFS is unavailable. */
export function createMemorySyncFs(
  initial: Record<string, string | Uint8Array> = {}
): SyncFsAdapter {
  const encoder = new TextEncoder();
  const files = new Map<string, Uint8Array>();
  for (const [k, v] of Object.entries(initial)) {
    const normalized = normalizeWorkspaceRelativePath(k);
    if (normalized === ".") continue;
    files.set(normalized, typeof v === "string" ? encoder.encode(v) : v.slice());
  }
  return {
    async listFiles() {
      return [...files.keys()].sort();
    },
    async readFileBytes(relPath) {
      const normalized = normalizeWorkspaceRelativePath(relPath);
      const data = files.get(normalized);
      return data ? data.slice() : null;
    },
    async writeFileBytes(relPath, data) {
      const normalized = normalizeWorkspaceRelativePath(relPath);
      if (normalized === ".") throw new Error("A file path is required");
      files.set(normalized, data.slice());
    },
    async deleteFile(relPath) {
      const normalized = normalizeWorkspaceRelativePath(relPath);
      files.delete(normalized);
    },
  };
}
