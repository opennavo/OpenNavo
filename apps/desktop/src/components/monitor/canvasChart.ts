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
}

export interface CanvasHoverHit {
  index: number;
  value: number;
  secondaryValue: number | null;
  x: number;
  y: number;
}

/**
 * Trace a Fritsch-Carlson monotone cubic Hermite spline (zero overshooting, exact at data points).
 */
export function traceMonotoneCurve(ctx: CanvasRenderingContext2D, pts: readonly { x: number; y: number }[]) {
  const n = pts.length;
  if (n < 2) return;
  ctx.moveTo(pts[0]!.x, pts[0]!.y);
  if (n === 2) {
    ctx.lineTo(pts[1]!.x, pts[1]!.y);
    return;
  }

  const dx = Array.from<number>({ length: n - 1 });
  const dy = Array.from<number>({ length: n - 1 });
  const m = Array.from<number>({ length: n - 1 });
  for (let i = 0; i < n - 1; i += 1) {
    dx[i] = pts[i + 1]!.x - pts[i]!.x;
    dy[i] = pts[i + 1]!.y - pts[i]!.y;
    m[i] = dy[i]! / (dx[i]! || 1);
  }
  const t = Array.from<number>({ length: n });
  t[0] = m[0]!;
  t[n - 1] = m[n - 2]!;
  for (let i = 1; i < n - 1; i += 1) {
    if (m[i - 1]! * m[i]! <= 0) t[i] = 0;
    else t[i] = (m[i - 1]! + m[i]!) / 2;
  }
  for (let i = 0; i < n - 1; i += 1) {
    if (Math.abs(m[i]!) < 1e-6) {
      t[i] = 0;
      t[i + 1] = 0;
    } else {
      const a = t[i]! / m[i]!;
      const b = t[i + 1]! / m[i]!;
      const s = a * a + b * b;
      if (s > 9) {
        const k = 3 / Math.sqrt(s);
        t[i] = k * a * m[i]!;
        t[i + 1] = k * b * m[i]!;
      }
    }
  }
  for (let i = 0; i < n - 1; i += 1) {
    const h = dx[i]! / 3;
    ctx.bezierCurveTo(
      pts[i]!.x + h,
      pts[i]!.y + t[i]! * h,
      pts[i + 1]!.x - h,
      pts[i + 1]!.y - t[i + 1]! * h,
      pts[i + 1]!.x,
      pts[i + 1]!.y
    );
  }
}

export function setupHiDpiCanvas(
  canvas: HTMLCanvasElement
): { ctx: CanvasRenderingContext2D; w: number; h: number } | null {
  const rect = canvas.getBoundingClientRect();
  const w = rect.width || canvas.clientWidth;
  const h = rect.height || canvas.clientHeight;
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
  const box = setupHiDpiCanvas(canvas);
  if (!box) return null;
  const { ctx, w, h } = box;
  ctx.clearRect(0, 0, w, h);

  const color = resolveCssColor(opts.color, canvas);
  const gridColor = resolveCssColor('--on-chart-grid', canvas) || 'rgba(128,128,128,0.12)';
  const padT = opts.padT ?? 3;
  const padB = opts.padB ?? 2;
  const phase = opts.phase ?? 0;
  const maxBridgedGap = opts.maxBridgedGap ?? 5;

  const allNums = values.filter((v): v is number => v != null && Number.isFinite(v));
  const secNums = (opts.secondary ?? []).filter((v): v is number => v != null && Number.isFinite(v));
  const top = opts.max ?? Math.max(1e-6, ...allNums, ...secNums) * 1.15;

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

    if (opts.fill !== false) {
      ctx.save();
      ctx.beginPath();
      traceMonotoneCurve(ctx, pts);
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
    traceMonotoneCurve(ctx, pts);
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
      ctx.save();
      ctx.beginPath();
      traceMonotoneCurve(ctx, secPts);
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
    const flat = runs.flat();
    let closest: ChartPoint | null = null;
    let bestDist = Infinity;
    for (const pt of flat) {
      const dist = Math.abs(pt.x - opts.hoverX);
      if (dist < bestDist) {
        bestDist = dist;
        closest = pt;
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
