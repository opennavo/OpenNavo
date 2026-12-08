import { markRaw, ref } from 'vue';
import { defineStore } from 'pinia';
import type { Kind, LocalizedText, Locale } from '@/ipc/bindings';
import { commands, packageKey, unwrap } from '@/ipc/client';
import type { LocalItem } from '@/ipc/client';

export interface PackageIdentity {
  sourceLocale: Locale;
  name: string;
  displayName: LocalizedText;
  iconUrl: string | null;
  accentColor: string | null;
  /** Third-party tap of the cask, for brew commands shown before an install. */
  tap?: string | null;
  brewToken?: string | null;
}

const MAX_CACHED_NAMES = 10_000;
const MAX_REQUESTED_KEYS = 50_000;
const REFRESH_CONCURRENCY = 8;

function sameLocalizedText(left: LocalizedText, right: LocalizedText): boolean {
  const leftKeys = Object.keys(left) as (keyof LocalizedText)[];
  const rightKeys = Object.keys(right) as (keyof LocalizedText)[];
  if (leftKeys.length !== rightKeys.length) return false;
  for (let i = 0; i < leftKeys.length; i += 1) {
    const k = leftKeys[i]!;
    if (left[k] !== right[k]) return false;
  }
  return true;
}

function sameIdentity(existing: PackageIdentity, item: LocalItem): boolean {
  return (
    existing.name === item.name &&
    existing.sourceLocale === item.sourceLocale &&
    existing.iconUrl === item.iconUrl &&
    existing.accentColor === item.accentColor &&
    (existing.tap ?? null) === (item.tap ?? null) &&
    (existing.brewToken ?? null) === (item.brewToken ?? null) &&
    sameLocalizedText(existing.displayName, item.displayName)
  );
}

/**
 * Package display cache: tasks, history, and installed records contain only kind/token; names and icons come from the local catalog.
 * Cache read entries through remember; fetch unseen entries with catalog_get on demand. Callers fall back to the token until loaded.
 */
export const useNamesStore = defineStore('names', () => {
  const entries = ref<Record<string, PackageIdentity>>({});
  const requested = new Set<string>();
  const lru = new Set<string>();
  const pending = new Map<string, Promise<void>>();
  let generation = 0;

  function touchRequested(key: string) {
    requested.delete(key);
    requested.add(key);
    if (requested.size > MAX_REQUESTED_KEYS) {
      const oldest = requested.values().next().value;
      if (oldest !== undefined) requested.delete(oldest);
    }
  }

  function load(kind: Kind, token: string): Promise<void> {
    const current = generation;
    const key = packageKey(kind, token);
    touchRequested(key);
    const inFlight = pending.get(key);
    if (inFlight) return inFlight;
    const task = unwrap(commands.catalogGet(kind, token))
      .then(item => {
        if (current !== generation) return;
        if (item) remember([item]);
        else if (key in entries.value) {
          delete entries.value[key];
          lru.delete(key);
        }
      })
      .catch(() => {
        // Retain cached names on offline read failure; later sync can retry.
      })
      .finally(() => {
        if (pending.get(key) === task) pending.delete(key);
      });
    pending.set(key, task);
    return task;
  }

  async function refresh() {
    const ordered = new Set<string>(requested);
    for (const key of Object.keys(entries.value)) {
      ordered.delete(key);
      ordered.add(key);
    }
    for (const key of lru) {
      ordered.delete(key);
      ordered.add(key);
    }
    const keys = [...ordered].slice(-MAX_CACHED_NAMES);
    generation += 1;
    pending.clear();
    requested.clear();
    let cursor = 0;
    const workers = Array.from({ length: Math.min(REFRESH_CONCURRENCY, keys.length) }, async () => {
      while (cursor < keys.length) {
        const key = keys[cursor++]!;
        const [kind, token] = key.split('/');
        await load(kind as Kind, token ?? '');
      }
    });
    await Promise.all(workers);
  }

  function remember(items: readonly LocalItem[]) {
    for (const item of items) {
      const key = packageKey(item.kind, item.token);
      lru.delete(key);
      lru.add(key);
      const existing = entries.value[key];
      if (existing && sameIdentity(existing, item)) continue;
      entries.value[key] = markRaw({
        name: item.name,
        sourceLocale: item.sourceLocale,
        displayName: markRaw({ ...item.displayName }),
        iconUrl: item.iconUrl,
        accentColor: item.accentColor,
        tap: item.tap ?? null,
        brewToken: item.brewToken ?? null
      });
    }
    // Reconcile any keys added directly in tests outside remember().
    const entryKeys = Object.keys(entries.value);
    if (entryKeys.length > MAX_CACHED_NAMES) {
      for (const k of entryKeys) {
        if (!lru.has(k)) lru.add(k);
      }
      while (lru.size > MAX_CACHED_NAMES) {
        const evicted = lru.values().next().value;
        if (evicted === undefined) break;
        lru.delete(evicted);
        delete entries.value[evicted];
      }
    }
  }

  function lookup(kind: Kind, token: string): PackageIdentity | undefined {
    if (token.includes('/')) return undefined;
    const key = packageKey(kind, token);
    const entry = entries.value[key];
    if (entry) {
      lru.delete(key);
      lru.add(key);
    } else if (!requested.has(key)) {
      void load(kind, token);
    }
    return entry;
  }

  return { entries, remember, lookup, refresh };
});
