import { hexAlpha, resolveCssColor } from './monitorTheme';

export interface ChartPoint {
  x: number;
  y: number;
  index: number;
  value: number;
}

export interface CanvasSparkOptions {
  color: string;
  secondary?: readonly (number | null)[];
  secondaryColor?: string;
  max?: number;
  grid?: boolean;
  gridCols?: number;
  fill?: boolean;
  fillAlpha?: number;
  lineWidth?: number;
  padT?: number;
  padB?: number;
  /** Sub-sample scroll phase in [0, 1] for 60fps continuous leftward curve motion. */
  phase?: number;
  /** Pointer X in CSS pixels for hover crosshair hit testing. */
  hoverX?: number | null;
  /** Bridge short sampling gaps up to this many slots (matches MonitorSpark contract). */
  maxBridgedGap?: number;
  /** Pre-measured CSS width from ResizeObserver to avoid per-frame getBoundingClientRect layout flushes. */
  width?: number;
  /** Pre-measured CSS height from ResizeObserver to avoid per-frame getBoundingClientRect layout flushes. */
  height?: number;
}

export interface CanvasHoverHit {
  index: number;
  value: number;
  secondaryValue: number | null;
  x: number;
  y: number;
}

// Reusable module-level scratch buffers for Fritsch-Carlson monotone cubic spline tangents & control points,
// eliminating per-frame array allocations and duplicate tangent math across fill + stroke passes.
let scratchCap = 0;
let scratchDx = new Float64Array(0);
let scratchDy = new Float64Array(0);
let scratchM = new Float64Array(0);
let scratchT = new Float64Array(0);
let scratchBezier = new Float64Array(0);

function ensureScratch(n: number) {
  if (n <= scratchCap) return;
  scratchCap = Math.max(n, scratchCap * 2, 128);
  scratchDx = new Float64Array(scratchCap);
  scratchDy = new Float64Array(scratchCap);
  scratchM = new Float64Array(scratchCap);
  scratchT = new Float64Array(scratchCap);
  scratchBezier = new Float64Array(scratchCap * 6);
}

/**
 * Precompute Fritsch-Carlson monotone cubic Hermite spline control points into the shared scratch buffer.
 * Returns the number of cubic segments written (0 when `pts.length <= 2`).
 */
export function prepareMonotoneCurve(pts: readonly { x: number; y: number }[]): number {
  const n = pts.length;
  if (n <= 2) return 0;

  ensureScratch(n);
  const segs = n - 1;
  for (let i = 0; i < segs; i += 1) {
    const dx = pts[i + 1]!.x - pts[i]!.x;
    const dy = pts[i + 1]!.y - pts[i]!.y;
    scratchDx[i] = dx;
    scratchDy[i] = dy;
    scratchM[i] = dy / (dx || 1);
  }
  scratchT[0] = scratchM[0]!;
  scratchT[n - 1] = scratchM[n - 2]!;
  for (let i = 1; i < segs; i += 1) {
    const m0 = scratchM[i - 1]!;
    const m1 = scratchM[i]!;
    scratchT[i] = m0 * m1 <= 0 ? 0 : (m0 + m1) * 0.5;
  }
  for (let i = 0; i < segs; i += 1) {
    const mi = scratchM[i]!;
    if (Math.abs(mi) < 1e-6) {
      scratchT[i] = 0;
      scratchT[i + 1] = 0;
    } else {
      const a = scratchT[i]! / mi;
      const b = scratchT[i + 1]! / mi;
      const s = a * a + b * b;
      if (s > 9) {
        const k = 3 / Math.sqrt(s);
        scratchT[i] = k * a * mi;
        scratchT[i + 1] = k * b * mi;
      }
    }
  }
  for (let i = 0, off = 0; i < segs; i += 1, off += 6) {
    const h = scratchDx[i]! / 3;
    const p0 = pts[i]!;
    const p1 = pts[i + 1]!;
    scratchBezier[off] = p0.x + h;
    scratchBezier[off + 1] = p0.y + scratchT[i]! * h;
    scratchBezier[off + 2] = p1.x - h;
    scratchBezier[off + 3] = p1.y - scratchT[i + 1]! * h;
    scratchBezier[off + 4] = p1.x;
    scratchBezier[off + 5] = p1.y;
  }
  return segs;
}

/**
 * Replay precomputed monotone cubic control points onto a 2D canvas context.
 */
export function replayMonotoneCurve(
  ctx: CanvasRenderingContext2D,
  pts: readonly { x: number; y: number }[],
  segments: number
) {
  const n = pts.length;
  if (n < 2) return;
  ctx.moveTo(pts[0]!.x, pts[0]!.y);
  if (n === 2) {
    ctx.lineTo(pts[1]!.x, pts[1]!.y);
    return;
  }
  for (let i = 0, off = 0; i < segments; i += 1, off += 6) {
    ctx.bezierCurveTo(
      scratchBezier[off]!,
      scratchBezier[off + 1]!,
      scratchBezier[off + 2]!,
      scratchBezier[off + 3]!,
      scratchBezier[off + 4]!,
      scratchBezier[off + 5]!
    );
  }
}

/**
 * Trace a Fritsch-Carlson monotone cubic Hermite spline (zero overshooting, exact at data points).
 */
export function traceMonotoneCurve(ctx: CanvasRenderingContext2D, pts: readonly { x: number; y: number }[]) {
  const segments = prepareMonotoneCurve(pts);
  replayMonotoneCurve(ctx, pts, segments);
}

export function setupHiDpiCanvas(
  canvas: HTMLCanvasElement,
  measuredW?: number,
  measuredH?: number
): { ctx: CanvasRenderingContext2D; w: number; h: number } | null {
  let w = measuredW && measuredW > 0 ? measuredW : 0;
  let h = measuredH && measuredH > 0 ? measuredH : 0;
  if (!w || !h) {
    const rect = canvas.getBoundingClientRect();
    w = w || rect.width || canvas.clientWidth;
    h = h || rect.height || canvas.clientHeight;
  }
  if (w < 2 || h < 2) return null;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  const dpr = window.devicePixelRatio || 1;
  const bw = Math.round(w * dpr);
  const bh = Math.round(h * dpr);
  if (canvas.width !== bw || canvas.height !== bh) {
    canvas.width = bw;
    canvas.height = bh;
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { ctx, w, h };
}

/** Split nullable values into contiguous runs, breaking only across real pauses (> maxBridgedGap). */
export function buildPointRuns(
  values: readonly (number | null)[],
  w: number,
  h: number,
  top: number,
  padT: number,
  padB: number,
  phase: number,
  maxBridgedGap: number
): ChartPoint[][] {
  const n = values.length;
  if (n === 0) return [];
  const step = n > 2 && phase > 0 ? w / (n - 2) : w / Math.max(1, n - 1);
  const plotH = Math.max(1, h - padT - padB);
  const runs: ChartPoint[][] = [];
  let current: ChartPoint[] = [];
  let lastIndex: number | null = null;
  for (let i = 0; i < n; i += 1) {
    const raw = values[i];
    if (raw == null || !Number.isFinite(raw)) continue;
    if (lastIndex != null && i - lastIndex - 1 > maxBridgedGap) {
      if (current.length) runs.push(current);
      current = [];
    }
    const clamped = Math.max(0, Math.min(raw, top));
    current.push({
      x: (i - phase) * step,
      y: h - padB - (clamped / top) * plotH,
      index: i,
      value: raw
    });
    lastIndex = i;
  }
  if (current.length) runs.push(current);
  return runs;
}

/**
 * Draw a smooth monotone cubic Bézier sparkline or detail chart on a Canvas.
 * Returns hover hit info when `hoverX` is inside the canvas.
 */
export function drawCanvasSpark(
  canvas: HTMLCanvasElement,
  values: readonly (number | null)[],
  opts: CanvasSparkOptions
): CanvasHoverHit | null {
  const box = setupHiDpiCanvas(canvas, opts.width, opts.height);
  if (!box) return null;
  const { ctx, w, h } = box;
  ctx.clearRect(0, 0, w, h);

  const color = resolveCssColor(opts.color, canvas);
  const gridColor = resolveCssColor('--on-chart-grid', canvas) || 'rgba(128,128,128,0.12)';
  const padT = opts.padT ?? 3;
  const padB = opts.padB ?? 2;
  const phase = opts.phase ?? 0;
  const maxBridgedGap = opts.maxBridgedGap ?? 5;

  let top = opts.max;
  if (top == null) {
    let peak = 1e-6;
    for (let i = 0; i < values.length; i += 1) {
      const v = values[i];
      if (v != null && Number.isFinite(v) && v > peak) peak = v;
    }
    const sec = opts.secondary;
    if (sec) {
      for (let i = 0; i < sec.length; i += 1) {
        const v = sec[i];
        if (v != null && Number.isFinite(v) && v > peak) peak = v;
      }
    }
    top = peak * 1.15;
  }

  if (opts.grid) {
    ctx.save();
    ctx.strokeStyle = gridColor;
    ctx.lineWidth = 1;
    for (let r = 1; r <= 3; r += 1) {
      const gy = Math.round((h / 4) * r) + 0.5;
      ctx.beginPath();
      ctx.moveTo(0, gy);
      ctx.lineTo(w, gy);
      ctx.stroke();
    }
    const cols = opts.gridCols ?? 6;
    const step = w / Math.max(1, values.length - 1);
    for (let c = 1; c < cols; c += 1) {
      const gx = Math.round((w / cols) * c - phase * step) + 0.5;
      ctx.beginPath();
      ctx.moveTo(gx, 0);
      ctx.lineTo(gx, h);
      ctx.stroke();
    }
    ctx.restore();
  }

  const runs = buildPointRuns(values, w, h, top, padT, padB, phase, maxBridgedGap);

  for (const pts of runs) {
    if (pts.length === 1) {
      ctx.save();
      ctx.fillStyle = color;
      ctx.beginPath();
      ctx.arc(pts[0]!.x, pts[0]!.y, 2.2, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
      continue;
    }

    const segments = prepareMonotoneCurve(pts);

    if (opts.fill !== false) {
      ctx.save();
      ctx.beginPath();
      replayMonotoneCurve(ctx, pts, segments);
      ctx.lineTo(pts[pts.length - 1]!.x, h);
      ctx.lineTo(pts[0]!.x, h);
      ctx.closePath();
      const grad = ctx.createLinearGradient(0, padT, 0, h);
      grad.addColorStop(0, hexAlpha(color, opts.fillAlpha ?? 0.24));
      grad.addColorStop(1, hexAlpha(color, 0.01));
      ctx.fillStyle = grad;
      ctx.fill();
      ctx.restore();
    }

    ctx.save();
    ctx.beginPath();
    replayMonotoneCurve(ctx, pts, segments);
    ctx.strokeStyle = color;
    ctx.lineWidth = opts.lineWidth ?? 1.65;
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    ctx.stroke();
    ctx.restore();
  }

  if (opts.secondary?.length) {
    const secColor = resolveCssColor(opts.secondaryColor ?? opts.color, canvas);
    const secRuns = buildPointRuns(opts.secondary, w, h, top, padT, padB, phase, maxBridgedGap);
    for (const secPts of secRuns) {
      if (secPts.length < 2) continue;
      const secSegments = prepareMonotoneCurve(secPts);
      ctx.save();
      ctx.beginPath();
      replayMonotoneCurve(ctx, secPts, secSegments);
      ctx.strokeStyle = hexAlpha(secColor, 0.78);
      ctx.lineWidth = 1.4;
      ctx.setLineDash([4, 4]);
      ctx.lineJoin = 'round';
      ctx.lineCap = 'round';
      ctx.stroke();
      ctx.restore();
    }
  }

  if (opts.hoverX != null && opts.hoverX >= 0 && opts.hoverX <= w) {
    let closest: ChartPoint | null = null;
    let bestDist = Infinity;
    for (const run of runs) {
      for (const pt of run) {
        const dist = Math.abs(pt.x - opts.hoverX);
        if (dist < bestDist) {
          bestDist = dist;
          closest = pt;
        }
      }
    }
    if (closest) {
      const borderStrong = resolveCssColor('--on-border-strong', canvas) || 'rgba(255,255,255,0.35)';
      const surfaceCard = resolveCssColor('--on-surface-card', canvas) || '#1A1A1A';
      ctx.save();
      ctx.strokeStyle = borderStrong;
      ctx.lineWidth = 1;
      ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.moveTo(closest.x, 0);
      ctx.lineTo(closest.x, h);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = color;
      ctx.beginPath();
      ctx.arc(closest.x, closest.y, 4, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = surfaceCard;
      ctx.lineWidth = 1.8;
      ctx.stroke();
      ctx.restore();
      const secVal = opts.secondary?.[closest.index];
      return {
        index: closest.index,
        value: closest.value,
        secondaryValue: secVal != null && Number.isFinite(secVal) ? secVal : null,
        x: closest.x,
        y: closest.y
      };
    }
  }

  return null;
}
