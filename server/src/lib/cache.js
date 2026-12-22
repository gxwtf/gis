// 进程内缓存：Map + TTL + LRU 上限。
// 过期条目不会被主动删除（惰性替换），以便上游失败时提供 stale 数据。
const MAX_ENTRIES = 500;

class Cache {
  constructor(max = MAX_ENTRIES) {
    this.max = max;
    this.map = new Map();
  }

  // 返回 { value, expired } 或 null
  peek(key) {
    const entry = this.map.get(key);
    if (!entry) return null;
    // 命中即刷新 LRU 顺序
    this.map.delete(key);
    this.map.set(key, entry);
    return { value: entry.value, expired: Date.now() > entry.expiresAt };
  }

  get(key) {
    const hit = this.peek(key);
    if (!hit || hit.expired) return undefined;
    return hit.value;
  }

  getStale(key) {
    const hit = this.peek(key);
    return hit ? hit.value : undefined;
  }

  set(key, value, ttlSeconds) {
    if (this.map.has(key)) this.map.delete(key);
    this.map.set(key, { value, expiresAt: Date.now() + ttlSeconds * 1000 });
    // LRU 淘汰
    while (this.map.size > this.max) {
      const oldest = this.map.keys().next().value;
      this.map.delete(oldest);
    }
    return value;
  }

  delete(key) {
    this.map.delete(key);
  }

  get size() {
    return this.map.size;
  }
}

export const cache = new Cache();

// 通用取数：命中直接返回；未命中调用 loader；loader 抛错时回退 stale 值。
// 返回 { data, cached, stale }
export async function withCache(key, ttlSeconds, loader) {
  const fresh = cache.get(key);
  if (fresh !== undefined) {
    return { data: fresh, cached: true, stale: false };
  }
  try {
    const data = await loader();
    cache.set(key, data, ttlSeconds);
    return { data, cached: false, stale: false };
  } catch (err) {
    const stale = cache.getStale(key);
    if (stale !== undefined) {
      return { data: stale, cached: true, stale: true };
    }
    throw err;
  }
}
