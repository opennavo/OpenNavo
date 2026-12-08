import { computed, markRaw, onScopeDispose, ref, shallowRef } from 'vue';
import { defineStore } from 'pinia';
import { convertFileSrc, isTauri } from '@tauri-apps/api/core';
import type {
  AppError,
  AppSource,
  Footprint,
  FootprintProgress,
  LocalApp,
  LocalAppsChangedReason,
  Task
} from '@/ipc/bindings';
import { commands, unwrap } from '@/ipc/client';
import { SETTLE_LIMIT } from './library';

/** Days without opening an app before Installed suggests it under "Unused". */
export const UNUSED_DAYS = 90;
const DAY = 86_400_000;
/** Bursts of local-apps:changed (a footprint scan sends two per app) are read once. */
const COALESCE_MS = 150;

/** Installed filters: App Store keeps its own segment; drag-installed and .pkg apps share "Other"; Electron is runtime-based. */
export type SourceFilter = 'all' | 'homebrew' | 'app_store' | 'other' | 'electron';

export function matchesSource(app: LocalApp, filter: SourceFilter): boolean {
  if (filter === 'all') return true;
  if (filter === 'electron') return app.runtime === 'electron';
  if (filter === 'other') return app.source === 'direct' || app.source === 'pkg';
  return app.source === (filter satisfies AppSource);
}

/**
 * Unused = known last-used time (Unix ms) older than UNUSED_DAYS; unknown times never count (Spotlight may be off),
 * and a running app is in use whatever Spotlight says (login items rarely update it).
 */
export function isUnused(app: LocalApp, now = Date.now()): boolean {
  return app.removable && !app.running && app.lastUsedAt !== null && now - app.lastUsedAt >= UNUSED_DAYS * DAY;
}

const fileSrcCache = new Map<string, string>();
const MAX_FILE_SRC_CACHE = 2048;

/** Memoized Tauri asset URL for local icon paths; returns null outside Tauri runtime. */
export function cachedFileSrc(path: string | null | undefined): string | null {
  if (!path || !isTauri()) return null;
  let hit = fileSrcCache.get(path);
  if (hit !== undefined) return hit;
  hit = convertFileSrc(path);
  if (fileSrcCache.size >= MAX_FILE_SRC_CACHE) fileSrcCache.clear();
  fileSrcCache.set(path, hit);
  return hit;
}

/** Icon exported by Rust into the asset-protocol cache; browser mode (dev:web) falls back to letter tiles. */
export function localAppIcon(app: LocalApp | undefined): string | null {
  return cachedFileSrc(app?.iconPath);
}

/** Cask task targets carry a site alias or the complete Homebrew installation identity. */
export function matchesCask(app: LocalApp, token: string): boolean {
  return Boolean((app.cask || app.source === 'homebrew') && (app.cask === token || app.catalogToken === token));
}

function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function sameLocalApp(a: LocalApp, b: LocalApp): boolean {
  return (
    a.id === b.id &&
    a.name === b.name &&
    a.version === b.version &&
    a.path === b.path &&
    a.bundleId === b.bundleId &&
    a.sizeBytes === b.sizeBytes &&
    a.installedAt === b.installedAt &&
    a.lastUsedAt === b.lastUsedAt &&
    a.running === b.running &&
    a.removable === b.removable &&
    a.protectedReason === b.protectedReason &&
    a.uninstaller === b.uninstaller &&
    a.source === b.source &&
    a.updater === b.updater &&
    a.teamId === b.teamId &&
    a.vendor === b.vendor &&
    a.arch === b.arch &&
    a.runtime === b.runtime &&
    a.runtimeConfidence === b.runtimeConfidence &&
    a.cask === b.cask &&
    a.homebrewCask === b.homebrewCask &&
    a.catalogToken === b.catalogToken &&
    a.iconPath === b.iconPath &&
    sameStringArray(a.runtimeEvidence, b.runtimeEvidence)
  );
}

function sameLocalAppList(prev: readonly LocalApp[], next: readonly LocalApp[]): boolean {
  if (prev.length !== next.length) return false;
  for (let i = 0; i < prev.length; i += 1) {
    if (!sameLocalApp(prev[i]!, next[i]!)) return false;
  }
  return true;
}

function sameFootprintMap(prev: Record<string, Footprint>, next: Record<string, Footprint>): boolean {
  const prevKeys = Object.keys(prev);
  const nextKeys = Object.keys(next);
  if (prevKeys.length !== nextKeys.length) return false;
  for (let i = 0; i < nextKeys.length; i += 1) {
    const k = nextKeys[i]!;
    const a = prev[k];
    const b = next[k];
    if (!a || !b) return false;
    if (
      a.appBytes !== b.appBytes ||
      a.dataBytes !== b.dataBytes ||
      a.cacheBytes !== b.cacheBytes ||
      a.complete !== b.complete
    ) {
      return false;
    }
  }
  return true;
}

/** Every app on this Mac (Installed, uninstall): local_apps_list returns the cache immediately; reread on local-apps:changed. */
export const useLocalAppsStore = defineStore('localApps', () => {
  const items = ref<LocalApp[]>([]);
  const loaded = ref(false);
  const refreshing = ref(false);
  let sequence = 0;
  const footprints = ref<Record<string, Footprint>>({});
  const footprintErrors = ref<Record<string, AppError>>({});
  const scanProgress = shallowRef<FootprintProgress | null>(null);
  let footprintGeneration = 0;
  let cacheSequence = 0;
  let disposed = false;
  const retrying = new Set<string>();
  const pending = new Map<string, Promise<Footprint | null>>();
  // Apps whose uninstall or adoption just succeeded: the list Rust rereads after the task (for casks, after the
  // Homebrew inventory) lands seconds later, so the change applies here until then. Rust announces that reread,
  // and any undo, as a "task" change; `signal` counts those, and a read started after one ends the override.
  let signal = 0;
  const removals = new Map<string, { at: number; signal: number }>();
  const adoptions = new Map<string, { cask: string; at: number; signal: number }>();
  const adopted = (app: LocalApp): LocalApp => {
    const adoption = adoptions.get(app.id);
    // The alias is known now; the full Homebrew identity arrives with the inventory reread.
    return adoption ? { ...app, catalogToken: adoption.cask, homebrewCask: null, source: 'homebrew' } : app;
  };
  const occupiedBytes = (id: string): number | null => {
    const value = footprints.value[id];
    return value ? value.appBytes + value.dataBytes + value.cacheBytes : null;
  };
  /** Space an app takes, as the Installed size column shows it: its footprint, or the bundle until that is known. */
  const spaceOf = (app: LocalApp): number => occupiedBytes(app.id) ?? app.sizeBytes ?? 0;

  async function footprint(id: string): Promise<Footprint | null> {
    if (disposed || footprintErrors.value[id]) return null;
    if (footprints.value[id]) return footprints.value[id];
    const generation = footprintGeneration;
    const key = `${generation}:${id}`;
    const existing = pending.get(key);
    if (existing) return existing;
    const request = unwrap(commands.localAppFootprint(id))
      .catch(() => null)
      .then(result => {
        if (result && !disposed && generation === footprintGeneration && find(id))
          footprints.value[id] = markRaw(result);
        return generation === footprintGeneration ? result : null;
      })
      .finally(() => pending.delete(key));
    pending.set(key, request);
    return request;
  }

  // Native code owns scheduling and retry. Events only fetch its current report.
  async function loadFootprints() {
    const current = footprintGeneration;
    const request = ++cacheSequence;
    const result = await unwrap(commands.localAppFootprints()).catch(() => null);
    if (result && !disposed && current === footprintGeneration && request === cacheSequence) {
      const nextValues: Record<string, Footprint> = {};
      for (const [key, val] of Object.entries(result.values)) {
        if (val) nextValues[key] = markRaw(val);
      }
      const nextErrors: Record<string, AppError> = {};
      for (const [key, err] of Object.entries(result.errors)) {
        if (err) nextErrors[key] = markRaw(err);
      }
      if (!sameFootprintMap(footprints.value, nextValues)) {
        footprints.value = nextValues;
      }
      footprintErrors.value = nextErrors;
      scanProgress.value = result.progress ? markRaw(result.progress) : null;
    }
  }

  /**
   * Start measuring footprints; `force` recalculates every app. Values on screen stay until new ones replace them:
   * blanking the whole column made the table reshuffle for a minute on every visit.
   */
  async function scan(force = false) {
    if (refreshing.value) return;
    refreshing.value = true;
    // Answers of single-app requests issued before this point would be older than the scan's.
    if (force) footprintGeneration++;
    try {
      await unwrap(commands.localAppsScanFootprints(force));
    } finally {
      refreshing.value = false;
      await loadFootprints();
    }
  }
  async function retryFootprint(id: string) {
    if (disposed || retrying.has(id) || !footprintErrors.value[id]) return;
    retrying.add(id);
    try {
      await unwrap(commands.localAppRetryFootprint(id));
      if (!disposed) {
        delete footprintErrors.value[id];
        await loadFootprints();
      }
    } finally {
      retrying.delete(id);
    }
  }
  async function enterInstalled() {
    await load();
    await scan();
  }

  const byId = computed(() => new Map(items.value.map(app => [app.id, app])));
  const byBundleId = computed(() => {
    const map = new Map<string, LocalApp>();
    for (const app of items.value) {
      if (app.bundleId && !map.has(app.bundleId)) map.set(app.bundleId, app);
    }
    return map;
  });
  const byPath = computed(() => {
    const map = new Map<string, LocalApp>();
    for (const app of items.value) {
      if (!map.has(app.path)) map.set(app.path, app);
    }
    return map;
  });
  const byCask = computed(
    () =>
      new Map(
        items.value.flatMap(app =>
          app.cask || app.source === 'homebrew'
            ? [app.cask, app.catalogToken]
                .filter((token): token is string => Boolean(token))
                .map(token => [token, app] as const)
            : []
        )
      )
  );
  const find = (id: string) => byId.value.get(id);
  const findByBundleId = (bundleId: string) => byBundleId.value.get(bundleId);
  const findByPath = (path: string) => byPath.value.get(path);
  const findCask = (token: string) => byCask.value.get(token);

  /** seen: the task changes announced when the read started, so it reflects them. */
  function accept(current: number, result: LocalApp[], seen: number) {
    if (current !== sequence) return;
    const listed = new Map(result.map(app => [app.id, app]));
    const now = Date.now();
    const settled = (entry: { at: number; signal: number }) => seen > entry.signal || now - entry.at > SETTLE_LIMIT;
    for (const [id, removal] of removals) if (!listed.has(id) || settled(removal)) removals.delete(id);
    for (const [id, adoption] of adoptions) {
      const app = listed.get(id);
      if (!app || matchesCask(app, adoption.cask) || settled(adoption)) adoptions.delete(id);
    }
    const list = result.filter(app => !removals.has(app.id)).map(adopted);
    if (!loaded.value || !sameLocalAppList(items.value, list)) {
      items.value = list;
    }
    loaded.value = true;
    const activeIds = new Set(list.map(app => app.id));
    for (const id of Object.keys(footprints.value)) {
      if (!activeIds.has(id)) delete footprints.value[id];
    }
    void loadFootprints();
  }

  /**
   * Apply a finished uninstall (drop the app, or a cask's apps) or adoption (the app turns Homebrew-managed)
   * before Rust's reread shows it.
   */
  function settle(task: Task) {
    if (task.state !== 'succeeded' || !task.target) return;
    const { kind, token } = task.target;
    const at = task.finishedAt ?? Date.now();
    if (task.op === 'install' && kind === 'cask' && task.options.adopt) {
      const taken = items.value.filter(app => !app.cask && app.catalogToken === token && app.source !== 'app_store');
      for (const app of taken) adoptions.set(app.id, { cask: token, at, signal });
      if (taken.length) items.value = items.value.map(adopted);
      return;
    }
    if (task.op !== 'uninstall') return;
    const gone = items.value.filter(app =>
      kind === 'app' ? app.id === token : kind === 'cask' && matchesCask(app, token)
    );
    if (!gone.length) return;
    for (const app of gone) removals.set(app.id, { at, signal });
    items.value = items.value.filter(app => !removals.has(app.id));
  }

  async function load() {
    const current = ++sequence;
    const seen = signal;
    accept(current, await unwrap(commands.localAppsList()), seen);
  }

  /** Re-enumerate the Applications folders; sizes keep arriving through local-apps:changed. */
  async function refresh() {
    if (refreshing.value) return;
    const current = ++sequence;
    const seen = signal;
    refreshing.value = true;
    try {
      accept(current, await unwrap(commands.localAppsRefresh()), seen);
    } finally {
      refreshing.value = false;
    }
  }

  // local-apps:changed: a footprint change needs only the report; anything else rereads the list (and the report).
  let listTimer: ReturnType<typeof setTimeout> | undefined;
  let reportTimer: ReturnType<typeof setTimeout> | undefined;
  function changed(reason: LocalAppsChangedReason) {
    if (disposed) return;
    if (reason === 'task') signal++;
    if (reason === 'footprints') {
      reportTimer ??= setTimeout(() => {
        reportTimer = undefined;
        void loadFootprints();
      }, COALESCE_MS);
      return;
    }
    listTimer ??= setTimeout(() => {
      listTimer = undefined;
      void load().catch(() => undefined);
    }, COALESCE_MS);
  }

  onScopeDispose(() => {
    disposed = true;
    footprintGeneration++;
    pending.clear();
    clearTimeout(listTimer);
    clearTimeout(reportTimer);
  });

  return {
    items,
    loaded,
    refreshing,
    footprints,
    footprintErrors,
    scanProgress,
    scan,
    retryFootprint,
    enterInstalled,
    occupiedBytes,
    spaceOf,
    footprint,
    loadFootprints,
    byId,
    byBundleId,
    byPath,
    find,
    findByBundleId,
    findByPath,
    findCask,
    load,
    refresh,
    changed,
    settle
  };
});
