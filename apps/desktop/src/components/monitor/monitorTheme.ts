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

/** Resolve a CSS variable name (e.g. `--on-m-cpu` or `var(--on-m-cpu)`) against an element or document root. */
export function resolveCssColor(token: string, el?: HTMLElement | null): string {
  if (typeof window === 'undefined') return token;
  const trimmed = token.trim();
  const varName = trimmed.startsWith('var(') && trimmed.endsWith(')') ? trimmed.slice(4, -1).trim() : trimmed;
  if (varName.startsWith('--')) {
    const target = el ?? document.documentElement;
    const resolved = getComputedStyle(target).getPropertyValue(varName).trim();
    if (resolved) return resolved;
    const rootResolved = getComputedStyle(document.documentElement).getPropertyValue(varName).trim();
    if (rootResolved) return rootResolved;
  }
  return trimmed;
}

export function hexAlpha(color: string, alpha: number): string {
  const trimmed = color.trim();
  if (trimmed.startsWith('#')) {
    let hex = trimmed.slice(1);
    if (hex.length === 3)
      hex = hex
        .split('')
        .map(c => c + c)
        .join('');
    if (hex.length === 6) {
      const r = Number.parseInt(hex.slice(0, 2), 16);
      const g = Number.parseInt(hex.slice(2, 4), 16);
      const b = Number.parseInt(hex.slice(4, 6), 16);
      return `rgba(${r}, ${g}, ${b}, ${alpha})`;
    }
  }
  const rgbMatch = trimmed.match(/^rgba?\((\d+),\s*(\d+),\s*(\d+)/);
  if (rgbMatch) return `rgba(${rgbMatch[1]}, ${rgbMatch[2]}, ${rgbMatch[3]}, ${alpha})`;
  return trimmed;
}
