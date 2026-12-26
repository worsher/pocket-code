// 纯字符串 URL 缓存 key 计算(零平台依赖)。

export function fnv1aHex(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

export function cacheKeyForUrl(url: string): string {
  const tailRaw = url.slice(url.lastIndexOf("/") + 1);
  const tail = tailRaw.replace(/[^a-zA-Z0-9._-]/g, "").slice(0, 40) || "dep";
  return `${fnv1aHex(url)}-${tail}`;
}
