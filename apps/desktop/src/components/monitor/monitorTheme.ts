import type { DisplayModule } from '@/stores/monitor';

/**
 * Argus-inspired semantic metric palette tuned for WCAG contrast on both OpenNavo dark (#1A1A1A)
 * and light (#FFFFFF) cards. Uses CSS custom properties scoped inside the monitor workspace so
 * dark/light theme switches apply instantaneously without redrawing component trees.
 */
export const METRIC_COLOR_VARS: Record<DisplayModule | 'cpuE' | 'temp', string> = {
  cpu: '--on-m-cpu',
  cpuE: '--on-m-cpu-e',
  memory: '--on-m-mem',
  disk: '--on-m-disk',
  network: '--on-m-net',
  gpu: '--on-m-gpu',
  battery: '--on-m-bat',
  sensors: '--on-m-temp',
  temp: '--on-m-temp'
};

/** Heat-map intensity tier (0 = none, 1..4 = subtle warm to hot danger tint). */
export type HeatTier = 0 | 1 | 2 | 3 | 4;

export function heatTier(value: number | null | undefined, t1: number, t2: number, t3: number, t4: number): HeatTier {
  if (value == null || !Number.isFinite(value)) return 0;
  if (value >= t4) return 4;
  if (value >= t3) return 3;
  if (value >= t2) return 2;
  if (value >= t1) return 1;
  return 0;
}

export function heatClass(tier: HeatTier): string {
  return tier > 0 ? `on-mon-heat on-mon-heat-${tier}` : '';
}

const cssColorCache = new Map<string, string>();
const themeSubscribers = new Set<() => void>();
let sharedThemeObserver: MutationObserver | null = null;
let sharedThemeMedia: MediaQueryList | null = null;

function notifyThemeChanged() {
  cssColorCache.clear();
  for (const listener of themeSubscribers) listener();
}

function ensureThemeWatchers() {
  if (typeof window === 'undefined' || typeof document === 'undefined') return;
  let started = false;
  if (!sharedThemeObserver && typeof MutationObserver !== 'undefined') {
    sharedThemeObserver = new MutationObserver(notifyThemeChanged);
    sharedThemeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    started = true;
  }
  if (!sharedThemeMedia && typeof window.matchMedia === 'function') {
    sharedThemeMedia = window.matchMedia('(prefers-color-scheme: light)');
    sharedThemeMedia.addEventListener?.('change', notifyThemeChanged);
    started = true;
  }
  if (started) cssColorCache.clear();
}

function teardownThemeWatchersIfIdle() {
  if (themeSubscribers.size > 0) return;
  sharedThemeObserver?.disconnect();
  sharedThemeObserver = null;
  sharedThemeMedia?.removeEventListener?.('change', notifyThemeChanged);
  sharedThemeMedia = null;
  cssColorCache.clear();
}

/** Subscribe to theme changes across all monitor charts using a single shared DOM/media observer. */
export function subscribeMonitorTheme(listener: () => void): () => void {
  ensureThemeWatchers();
  themeSubscribers.add(listener);
  return () => {
    themeSubscribers.delete(listener);
    teardownThemeWatchersIfIdle();
  };
}

/** Resolve a CSS variable name (e.g. `--on-m-cpu` or `var(--on-m-cpu)`) against an element or document root. */
export function resolveCssColor(token: string, el?: HTMLElement | null): string {
  if (typeof window === 'undefined' || typeof document === 'undefined') return token;
  const trimmed = token.trim();
  const varName = trimmed.startsWith('var(') && trimmed.endsWith(')') ? trimmed.slice(4, -1).trim() : trimmed;
  if (varName.startsWith('--')) {
    const scoped = el?.closest?.('[data-theme]') as HTMLElement | null | undefined;
    const rootTheme = document.documentElement.getAttribute('data-theme') ?? '';
    const scopedTheme = scoped && scoped !== document.documentElement ? scoped.getAttribute('data-theme') : null;
    const systemLight =
      sharedThemeMedia?.matches ??
      (typeof window.matchMedia === 'function' ? window.matchMedia('(prefers-color-scheme: light)').matches : false);
    const cacheKey =
      scopedTheme == null ? `root:${rootTheme}:${systemLight}:${varName}` : `sub:${scopedTheme}:${varName}`;
    const cached = cssColorCache.get(cacheKey);
    if (cached) return cached;

    const target = scoped ?? el ?? document.documentElement;
    const resolved = getComputedStyle(target).getPropertyValue(varName).trim();
    if (resolved) {
      if (cssColorCache.size >= 128) cssColorCache.clear();
      cssColorCache.set(cacheKey, resolved);
      return resolved;
    }
    const rootResolved =
      target === document.documentElement
        ? ''
        : getComputedStyle(document.documentElement).getPropertyValue(varName).trim();
    if (rootResolved) {
      if (cssColorCache.size >= 128) cssColorCache.clear();
      cssColorCache.set(cacheKey, rootResolved);
      return rootResolved;
    }
  }
  return trimmed;
}

const rgbTupleCache = new Map<string, string>();
const RGB_MATCH_RE = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/;

function parseRgbTuple(trimmed: string): string {
  const cached = rgbTupleCache.get(trimmed);
  if (cached !== undefined) return cached;

  let tuple = '';
  if (trimmed.startsWith('#')) {
    const len = trimmed.length;
    if (len === 7) {
      const r = Number.parseInt(trimmed.slice(1, 3), 16);
      const g = Number.parseInt(trimmed.slice(3, 5), 16);
      const b = Number.parseInt(trimmed.slice(5, 7), 16);
      if (!Number.isNaN(r) && !Number.isNaN(g) && !Number.isNaN(b)) {
        tuple = `${r}, ${g}, ${b}`;
      }
    } else if (len === 4) {
      const r = Number.parseInt(trimmed[1]!, 16) * 17;
      const g = Number.parseInt(trimmed[2]!, 16) * 17;
      const b = Number.parseInt(trimmed[3]!, 16) * 17;
      if (!Number.isNaN(r) && !Number.isNaN(g) && !Number.isNaN(b)) {
        tuple = `${r}, ${g}, ${b}`;
      }
    }
  } else {
    const rgbMatch = RGB_MATCH_RE.exec(trimmed);
    if (rgbMatch) tuple = `${rgbMatch[1]}, ${rgbMatch[2]}, ${rgbMatch[3]}`;
  }

  if (rgbTupleCache.size >= 256) rgbTupleCache.clear();
  rgbTupleCache.set(trimmed, tuple);
  return tuple;
}

export function hexAlpha(color: string, alpha: number): string {
  const trimmed = color.trim();
  const tuple = parseRgbTuple(trimmed);
  return tuple ? `rgba(${tuple}, ${alpha})` : trimmed;
}
