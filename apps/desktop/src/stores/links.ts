import { markRaw, shallowRef } from 'vue';
import { defineStore } from 'pinia';
import { usePermissionGateStore } from './permissionGate';
import type { LinkOpenTarget } from '@/ipc/bindings';
import { commands, unwrap } from '@/ipc/client';
import type { LocalItem } from '@/ipc/client';
import { useLocalAppsStore } from './localApps';

const MAX_LINK_CACHE = 4_000;
const MAX_REQUESTED_LINK_KEYS = 4_000;
const REFRESH_CONCURRENCY = 8;

/**
 * Link apps (store/security plan §4): catalog entries offered only through their official site or GitHub. Their
 * download info and bundle IDs come from the local catalog; an app counts as installed when a local app carries one of
 * those bundle IDs, since nothing installs it through OpenNavo.
 */
export const useLinksStore = defineStore('links', () => {
  const items = shallowRef<Record<string, LocalItem>>({});
  const requested = new Set<string>();
  const lru = new Set<string>();
  const pending = new Map<string, Promise<LocalItem | null>>();
  let revision = 0;
  const localApps = useLocalAppsStore();

  function touchRequested(token: string) {
    requested.delete(token);
    requested.add(token);
    if (requested.size > MAX_REQUESTED_LINK_KEYS) {
      const oldest = requested.values().next().value;
      if (oldest !== undefined) requested.delete(oldest);
    }
  }

  function remember(list: readonly LocalItem[]) {
    let next: Record<string, LocalItem> | undefined;
    for (const item of list) {
      if (item.kind !== 'link') continue;
      lru.delete(item.token);
      lru.add(item.token);
      next ??= { ...items.value };
      next[item.token] = markRaw(item);
    }
    if (!next) return;
    const itemKeys = Object.keys(next);
    if (itemKeys.length > MAX_LINK_CACHE) {
      for (const key of itemKeys) {
        if (!lru.has(key)) lru.add(key);
      }
      while (lru.size > MAX_LINK_CACHE) {
        const evicted = lru.values().next().value;
        if (evicted === undefined) break;
        lru.delete(evicted);
        delete next[evicted];
      }
    }
    items.value = next;
  }

  function load(token: string): Promise<LocalItem | null> {
    touchRequested(token);
    const cached = items.value[token];
    if (cached) {
      lru.delete(token);
      lru.add(token);
      return Promise.resolve(cached);
    }
    const active = pending.get(token);
    if (active) return active;
    const started = revision;
    const request = unwrap(commands.catalogGet('link', token))
      .then(item => {
        if (started !== revision) return load(token);
        if (item) remember([item]);
        return item;
      })
      .finally(() => {
        if (pending.get(token) === request) pending.delete(token);
      });
    pending.set(token, request);
    return request;
  }

  /** Refresh observed tokens once per catalog revision, prioritizing active cached entries over older misses. */
  async function refresh() {
    const ordered = new Set<string>(requested);
    for (const key of Object.keys(items.value)) {
      ordered.delete(key);
      ordered.add(key);
    }
    for (const key of lru) {
      ordered.delete(key);
      ordered.add(key);
    }
    const tokens = [...ordered].slice(-MAX_LINK_CACHE);
    ++revision;
    pending.clear();
    requested.clear();
    lru.clear();
    items.value = {};
    // Mark attempts before reactive consumers rerender. Explicit load() can always retry a miss.
    for (const token of tokens) touchRequested(token);
    let cursor = 0;
    const workers = Array.from({ length: Math.min(REFRESH_CONCURRENCY, tokens.length) }, async () => {
      while (cursor < tokens.length) {
        const token = tokens[cursor++]!;
        await load(token).catch(() => undefined);
      }
    });
    await Promise.all(workers);
  }

  /** Read-through for reactive callers: returns what is cached and starts a load once otherwise. */
  function get(token: string): LocalItem | undefined {
    const item = items.value[token];
    if (item) {
      lru.delete(token);
      lru.add(token);
    } else if (!requested.has(token)) {
      void load(token).catch(() => undefined);
    }
    return item;
  }

  /** The local copy of a link app, matched by bundle ID in O(1) per bundle ID. */
  function installed(token: string) {
    const ids = get(token)?.bundleIds ?? [];
    if (!ids.length) return undefined;
    const byBundle = localApps.byBundleId;
    for (let i = 0; i < ids.length; i++) {
      const found = byBundle.get(ids[i]!);
      if (found) return found;
    }
    return undefined;
  }

  /** Where Download goes: the official download page first, then GitHub releases, then the homepage. */
  function target(item: LocalItem | null | undefined): LinkOpenTarget | null {
    const link = item?.link;
    if (!link) return null;
    if (link.downloadUrl) return 'download';
    if (link.github) return 'github';
    return link.homepage ? 'homepage' : null;
  }

  async function open(token: string, destination?: LinkOpenTarget) {
    if (
      destination !== 'homepage' &&
      !(await usePermissionGateStore().require({ feature: 'install', targets: [{ kind: 'link', token }] }))
    )
      return;
    const chosen = destination ?? target(await load(token));
    if (!chosen) throw new Error(`No download address for ${token}`);
    await unwrap(commands.linkOpen(token, chosen));
  }

  return { items, remember, load, get, installed, target, open, refresh };
});
