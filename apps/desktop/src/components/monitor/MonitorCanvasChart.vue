<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { drawCanvasSpark } from './canvasChart';
import type { CanvasHoverHit } from './canvasChart';
import { subscribeMonitorTheme } from './monitorTheme';

// Demand-driven Monotone Cubic Bézier Canvas chart with optional sub-sample scrolling and hover crosshair.
const props = withDefaults(
  defineProps<{
    values: readonly (number | null)[];
    color: string;
    secondary?: readonly (number | null)[];
    secondaryColor?: string;
    max?: number;
    height?: number;
    grid?: boolean;
    gridCols?: number;
    fill?: boolean;
    fillAlpha?: number;
    lineWidth?: number;
    padT?: number;
    padB?: number;
    /** Smoothly scroll leftward between samples when explicitly enabled and unpaused; defaults to demand-driven redraws. */
    animate?: boolean;
    /** Sampling cadence in ms used to interpolate smooth scrolling phase. */
    cadenceMs?: number;
    paused?: boolean;
    interactive?: boolean;
    label?: string;
  }>(),
  {
    height: 44,
    grid: false,
    gridCols: 6,
    fill: true,
    fillAlpha: 0.24,
    lineWidth: 1.65,
    padT: 3,
    padB: 2,
    animate: false,
    cadenceMs: 1000,
    paused: false,
    interactive: false
  }
);

const emit = defineEmits<{
  hover: [hit: CanvasHoverHit | null];
}>();

const canvasRef = ref<HTMLCanvasElement | null>(null);
const hoverX = ref<number | null>(null);
let lastDataChange = typeof performance !== 'undefined' ? performance.now() : 0;
let rafId: number | null = null;
let observer: ResizeObserver | null = null;
let unsubscribeTheme: (() => void) | null = null;
let measuredW = 0;
let measuredH = 0;
let cachedLeft = 0;
let hasCachedRect = false;
let lastEmittedNull = true;
let lastHoverIndex = -1;
let lastHoverRoundedX = -1;
let lastHoverVal = Number.NaN;
let lastHoverSecVal: number | null = null;

function emitHoverIfChanged(hit: CanvasHoverHit | null) {
  if (hit == null) {
    if (!lastEmittedNull) {
      lastEmittedNull = true;
      lastHoverIndex = -1;
      lastHoverRoundedX = -1;
      lastHoverVal = Number.NaN;
      lastHoverSecVal = null;
      emit('hover', null);
    }
    return;
  }
  const rx = Math.round(hit.x);
  if (
    !lastEmittedNull &&
    hit.index === lastHoverIndex &&
    rx === lastHoverRoundedX &&
    hit.value === lastHoverVal &&
    hit.secondaryValue === lastHoverSecVal
  ) {
    return;
  }
  lastEmittedNull = false;
  lastHoverIndex = hit.index;
  lastHoverRoundedX = rx;
  lastHoverVal = hit.value;
  lastHoverSecVal = hit.secondaryValue;
  emit('hover', hit);
}

function canAnimate(): boolean {
  if (!props.animate || props.paused) return false;
  if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return false;
  return true;
}

function phase(): number {
  if (!canAnimate()) return 0;
  const elapsed = performance.now() - lastDataChange;
  return Math.min(1, Math.max(0, elapsed / Math.max(250, props.cadenceMs)));
}

function draw(currentPhase = phase()) {
  const canvas = canvasRef.value;
  if (!canvas) return;
  const hit = drawCanvasSpark(canvas, props.values, {
    color: props.color,
    secondary: props.secondary,
    secondaryColor: props.secondaryColor,
    max: props.max,
    grid: props.grid,
    gridCols: props.gridCols,
    fill: props.fill,
    fillAlpha: props.fillAlpha,
    lineWidth: props.lineWidth,
    padT: props.padT,
    padB: props.padB,
    phase: currentPhase,
    hoverX: props.interactive ? hoverX.value : null,
    width: measuredW || undefined,
    height: measuredH || props.height
  });
  if (props.interactive) emitHoverIfChanged(hit);
}

function stopLoop() {
  if (rafId != null) {
    cancelAnimationFrame(rafId);
    rafId = null;
  }
}

function loop() {
  const p = phase();
  draw(p);
  // Stop requesting animation frames once the sub-sample transition reaches 1.0, avoiding idle 60/120fps spin.
  if (canAnimate() && p < 1) {
    rafId = requestAnimationFrame(loop);
  } else {
    rafId = null;
  }
}

function syncLoop() {
  if (typeof window === 'undefined' || typeof requestAnimationFrame === 'undefined') return;
  if (canAnimate() && phase() < 1) {
    if (rafId == null) rafId = requestAnimationFrame(loop);
  } else {
    stopLoop();
    draw();
  }
}

function onVisibility() {
  syncLoop();
}

function refreshRect() {
  if (!canvasRef.value) return;
  const rect = canvasRef.value.getBoundingClientRect();
  measuredW = rect.width;
  measuredH = rect.height;
  cachedLeft = rect.left;
  hasCachedRect = rect.width > 0;
}

function onPointerEnter() {
  if (props.interactive) refreshRect();
}

function onPointerMove(event: MouseEvent) {
  if (!props.interactive || !canvasRef.value) return;
  if (!hasCachedRect) refreshRect();
  hoverX.value = event.clientX - cachedLeft;
  if (rafId == null) draw();
}

function onPointerLeave() {
  if (!props.interactive) return;
  hoverX.value = null;
  emitHoverIfChanged(null);
  if (rafId == null) draw();
}

watch(
  () => [props.values, props.secondary],
  () => {
    if (props.paused) return;
    lastDataChange = typeof performance !== 'undefined' ? performance.now() : 0;
    if (canAnimate()) {
      syncLoop();
    } else if (rafId == null) {
      draw(0);
    }
  }
);

watch(
  () => [props.animate, props.paused, props.color, props.max, props.grid],
  () => {
    syncLoop();
  }
);

const onThemeChange = () => {
  if (rafId == null) draw();
};

onMounted(() => {
  draw();
  syncLoop();
  document.addEventListener('visibilitychange', onVisibility);
  if (typeof ResizeObserver !== 'undefined' && canvasRef.value) {
    observer = new ResizeObserver(entries => {
      const entry = entries[0];
      if (entry) {
        measuredW = entry.contentRect.width;
        measuredH = entry.contentRect.height;
        hasCachedRect = false;
      }
      if (rafId == null) draw();
    });
    observer.observe(canvasRef.value);
  }
  unsubscribeTheme = subscribeMonitorTheme(onThemeChange);
});

onBeforeUnmount(() => {
  stopLoop();
  observer?.disconnect();
  unsubscribeTheme?.();
  unsubscribeTheme = null;
  document.removeEventListener('visibilitychange', onVisibility);
});
</script>

<template>
  <canvas
    ref="canvasRef"
    class="block w-full"
    :style="{ height: `${height}px` }"
    :role="label ? 'img' : undefined"
    :aria-label="label"
    :aria-hidden="label ? undefined : 'true'"
    @mouseenter="onPointerEnter"
    @mousemove="onPointerMove"
    @mouseleave="onPointerLeave"
  />
</template>
