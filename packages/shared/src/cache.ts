/** Bounded LRU Map lookup: refreshes key recency on hit and evicts the oldest entry at capacity. */
export function cached<K, V>(cache: Map<K, V>, max: number, key: K, create: () => V): V {
  if (cache.has(key)) {
    const value = cache.get(key) as V;
    cache.delete(key);
    cache.set(key, value);
    return value;
  }
  const value = create();
  if (!(max >= 1)) return value;
  while (cache.size >= max) {
    cache.delete(cache.keys().next().value as K);
  }
  cache.set(key, value);
  return value;
}
