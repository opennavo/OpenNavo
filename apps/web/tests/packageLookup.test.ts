import { afterEach, describe, expect, it } from 'vitest';
import {
  clearPackageLookupCache,
  extractAppTokensFromPaths,
  getCachedPackageLookup,
  invalidatePackageLookupCache,
  MAX_PACKAGE_LOOKUP_ENTRIES,
  PACKAGE_KIND_CACHE_TTL_MS,
  PACKAGE_MISSING_CACHE_TTL_MS,
  setCachedPackageKind,
  setCachedPackageMissing
} from '../shared/utils/packageLookupCache';

afterEach(() => {
  clearPackageLookupCache();
});

describe('package lookup cache', () => {
  it('extracts decoded package tokens across localized app and formula subpage paths', () => {
    expect([
      ...extractAppTokensFromPaths([
        '/',
        '/categories/utilities',
        '/apps/ordinary-app',
        '/formulae/jq',
        '/zh/apps/plus-app%2B%2B/versions?page=2',
        '/zh-hant/apps/visual-studio-code@insiders/alternatives'
      ])
    ]).toEqual(['ordinary-app', 'jq', 'plus-app++', 'visual-studio-code@insiders']);
  });

  it('isolates cached entries by apiBase and route kind, and invalidates across namespaces', () => {
    const baseA = 'http://api-a:8080/api/v1/';
    const baseB = 'http://api-b:8080/api/v1';

    setCachedPackageKind(baseA, 'cask', 'lumen-notes', 'link', 1000);
    setCachedPackageMissing(baseA, 'formula', 'docker', 1000);

    // Formula 404 never poisons same-token cask lookup, and distinct API bases never collide.
    expect(getCachedPackageLookup(baseA, 'cask', 'docker', 1001)).toBeUndefined();
    expect(getCachedPackageLookup(baseB, 'formula', 'docker', 1001)).toBeUndefined();
    expect(getCachedPackageLookup(baseA, 'formula', 'docker', 1000 + PACKAGE_MISSING_CACHE_TTL_MS - 1)).toEqual({
      state: 'missing',
      expires: 1000 + PACKAGE_MISSING_CACHE_TTL_MS
    });

    expect(
      getCachedPackageLookup('http://api-a:8080/api/v1', 'cask', 'lumen-notes', 1000 + PACKAGE_KIND_CACHE_TTL_MS - 1)
    ).toEqual({
      state: 'kind',
      kind: 'link',
      expires: 1000 + PACKAGE_KIND_CACHE_TTL_MS
    });
    expect(getCachedPackageLookup(baseA, 'cask', 'lumen-notes', 1000 + PACKAGE_KIND_CACHE_TTL_MS)).toBeUndefined();

    setCachedPackageMissing(baseA, 'cask', 'missing-token', 1000);
    setCachedPackageMissing(baseB, 'cask', 'missing-token', 1000);
    expect(invalidatePackageLookupCache(['/es/apps/missing-token'])).toBe(2);
    expect(getCachedPackageLookup(baseA, 'cask', 'missing-token', 2000)).toBeUndefined();
    expect(getCachedPackageLookup(baseB, 'cask', 'missing-token', 2000)).toBeUndefined();
  });

  it('bounds retained entries to MAX_PACKAGE_LOOKUP_ENTRIES via LRU eviction', () => {
    const base = 'http://api.test/api/v1';
    for (let i = 0; i <= MAX_PACKAGE_LOOKUP_ENTRIES; i += 1) {
      setCachedPackageMissing(base, 'cask', `missing-${i}`, 1000);
    }
    expect(getCachedPackageLookup(base, 'cask', 'missing-0', 1001)).toBeUndefined();
    expect(getCachedPackageLookup(base, 'cask', `missing-${MAX_PACKAGE_LOOKUP_ENTRIES}`, 1001)).toMatchObject({
      state: 'missing'
    });
  });
});
