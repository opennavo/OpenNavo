import type { PackageKind } from '@opennavo/shared';

export const PACKAGE_KIND_CACHE_TTL_MS = 5 * 60_000;
export const PACKAGE_MISSING_CACHE_TTL_MS = 15_000;
export const MAX_PACKAGE_LOOKUP_ENTRIES = 2048;

export type PackageLookupEntry =
  | { state: 'kind'; kind: PackageKind; expires: number }
  | { state: 'missing'; expires: number };

interface StoredPackageLookup {
  token: string;
  entry: PackageLookupEntry;
}

const APP_PATH_TOKEN = /^(?:\/[a-z]{2}(?:-[a-z]{4})?)?\/(?:apps|formulae)\/([^/?#]+)/i;

// Share across Nitro handlers and SSR composables in the same Node process so /cache/invalidate
// immediately clears entries populated during SSR renders.
const GLOBAL_KEY = '__opennavoPackageLookupCache__';

function store(): Map<string, StoredPackageLookup> {
  const host = globalThis as Record<string, unknown>;
  let map = host[GLOBAL_KEY] as Map<string, StoredPackageLookup> | undefined;
  if (!map) {
    map = new Map<string, StoredPackageLookup>();
    host[GLOBAL_KEY] = map;
  }
  return map;
}

export function packageLookupCacheKey(apiBase: string, routeKind: PackageKind, token: string): string {
  const normalizedBase = apiBase.trim().replace(/\/+$/, '');
  return `${normalizedBase}:${routeKind}:${token}`;
}

function setBounded(key: string, token: string, entry: PackageLookupEntry): void {
  const cache = store();
  cache.delete(key);
  cache.set(key, { token, entry });
  while (cache.size > MAX_PACKAGE_LOOKUP_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

export function extractAppTokensFromPaths(paths: readonly string[]): Set<string> {
  const tokens = new Set<string>();
  for (const rawPath of paths) {
    const match = APP_PATH_TOKEN.exec(rawPath);
    if (!match?.[1]) continue;
    try {
      tokens.add(decodeURIComponent(match[1]));
    } catch {
      tokens.add(match[1]);
    }
  }
  return tokens;
}

export function getCachedPackageLookup(
  apiBase: string,
  routeKind: PackageKind,
  token: string,
  now = Date.now()
): PackageLookupEntry | undefined {
  const cache = store();
  const key = packageLookupCacheKey(apiBase, routeKind, token);
  const record = cache.get(key);
  if (!record) return undefined;
  if (record.entry.expires <= now) {
    cache.delete(key);
    return undefined;
  }
  cache.delete(key);
  cache.set(key, record);
  return record.entry;
}

export function setCachedPackageKind(
  apiBase: string,
  routeKind: PackageKind,
  token: string,
  kind: PackageKind,
  now = Date.now()
): void {
  const key = packageLookupCacheKey(apiBase, routeKind, token);
  setBounded(key, token, { state: 'kind', kind, expires: now + PACKAGE_KIND_CACHE_TTL_MS });
}

export function setCachedPackageMissing(
  apiBase: string,
  routeKind: PackageKind,
  token: string,
  now = Date.now()
): void {
  const key = packageLookupCacheKey(apiBase, routeKind, token);
  setBounded(key, token, { state: 'missing', expires: now + PACKAGE_MISSING_CACHE_TTL_MS });
}

export function invalidatePackageLookupCache(paths: readonly string[]): number {
  const tokens = extractAppTokensFromPaths(paths);
  if (!tokens.size) return 0;
  const cache = store();
  let removed = 0;
  for (const [key, record] of cache) {
    if (tokens.has(record.token)) {
      cache.delete(key);
      removed += 1;
    }
  }
  return removed;
}

export function clearPackageLookupCache(): void {
  store().clear();
}
