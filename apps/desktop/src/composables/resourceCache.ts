import { CONTENT_TTL, registerInvalidator } from './usePageRefresh';

/** Successful data expires; only coalesce in-flight requests, never permanently cache failed or hanging Promises. */
export function resourceCache<T>(ttl = CONTENT_TTL) {
  const entries = new Map<string, { data?: T; updatedAt: number; pending?: Promise<T> }>();
  registerInvalidator(() => {
    for (const entry of entries.values()) entry.updatedAt = 0;
  });
  const read = (key: string, fetcher: () => Promise<T>): Promise<T> => {
    let entry = entries.get(key);
    if (entry) {
      // Promote cache access to MRU order.
      entries.delete(key);
      entries.set(key, entry);
    } else {
      entry = { updatedAt: 0 };
      entries.set(key, entry);
      // A page can stay open while browsing many apps; bound session cache size without evicting in-flight requests.
      if (entries.size > 128) {
        for (const [candidate, value] of entries) {
          if (candidate !== key && !value.pending) {
            entries.delete(candidate);
            break;
          }
        }
      }
    }
    if (entry.pending) return entry.pending;
    if (entry.data !== undefined && Date.now() - entry.updatedAt < ttl) return Promise.resolve(entry.data);
    const current = entry;
    current.pending = fetcher()
      .then(value => {
        current.data = value;
        current.updatedAt = Date.now();
        return value;
      })
      .finally(() => {
        current.pending = undefined;
        // Evict failed skeleton entries that never resolved data so they do not consume cache slots.
        if (current.data === undefined && entries.get(key) === current) {
          entries.delete(key);
        }
      });
    return current.pending;
  };
  return Object.assign(read, { peek: (key: string) => entries.get(key)?.data });
}
