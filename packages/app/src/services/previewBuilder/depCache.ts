// CDN 依赖缓存:纯 key 函数由 @pocket-code/client-core 提供 + expo-fs 薄读写。
import { cacheKeyForUrl, fnv1aHex } from "@pocket-code/client-core";

export { fnv1aHex, cacheKeyForUrl };

declare function require(name: string): any;

const CACHE_DIR = "preview-deps";

export async function readCachedDep(url: string): Promise<string | null> {
  try {
    const { Paths, File } = require("expo-file-system");
    const f = new File(Paths.cache, CACHE_DIR, cacheKeyForUrl(url));
    if (!f.exists) return null;
    return await f.text();
  } catch {
    return null;
  }
}

export async function writeCachedDep(url: string, content: string): Promise<void> {
  try {
    const { Paths, Directory, File } = require("expo-file-system");
    const dir = new Directory(Paths.cache, CACHE_DIR);
    if (!dir.exists) dir.create({ idempotent: true, intermediates: true });
    const f = new File(dir, cacheKeyForUrl(url));
    if (!f.exists) f.create({ overwrite: true });
    f.write(content);
  } catch {
    // 缓存写失败不致命:下次仍会 fetch
  }
}
