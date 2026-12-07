<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { drawCanvasSpark } from './canvasChart';
import type { CanvasHoverHit } from './canvasChart';

// 60fps Monotone Cubic Bézier Canvas chart with smooth sub-sample scrolling and optional hover crosshair.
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
    /** Smoothly scroll leftward between samples at 60fps when enabled and unpaused. */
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
    animate: true,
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

function phase(): number {
  if (!props.animate || props.paused) return 0;
  if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return 0;
  const elapsed = performance.now() - lastDataChange;
  return Math.min(1, Math.max(0, elapsed / Math.max(250, props.cadenceMs)));
}

function draw() {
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
    phase: phase(),
    hoverX: props.interactive ? hoverX.value : null
  });
  if (props.interactive) emit('hover', hit);
}

function stopLoop() {
  if (rafId != null) {
    cancelAnimationFrame(rafId);
    rafId = null;
  }
}

function loop() {
  draw();
  if (props.animate && !props.paused && document.visibilityState !== 'hidden') {
    rafId = requestAnimationFrame(loop);
  } else {
    rafId = null;
  }
}

function syncLoop() {
  if (typeof window === 'undefined' || typeof requestAnimationFrame === 'undefined') return;
  if (props.animate && !props.paused && document.visibilityState !== 'hidden') {
    if (rafId == null) rafId = requestAnimationFrame(loop);
  } else {
    stopLoop();
    draw();
  }
}

function onVisibility() {
  syncLoop();
}

function onPointerMove(event: MouseEvent) {
  if (!props.interactive || !canvasRef.value) return;
  const rect = canvasRef.value.getBoundingClientRect();
  hoverX.value = event.clientX - rect.left;
  if (rafId == null) draw();
}

function onPointerLeave() {
  if (!props.interactive) return;
  hoverX.value = null;
  emit('hover', null);
  if (rafId == null) draw();
}

watch(
  () => [props.values, props.secondary],
  () => {
    if (props.paused) return;
    lastDataChange = typeof performance !== 'undefined' ? performance.now() : 0;
    if (rafId == null) draw();
  }
);

watch(
  () => [props.animate, props.paused, props.color, props.max, props.grid],
  () => {
    syncLoop();
  }
);

let themeObserver: MutationObserver | null = null;
let themeMedia: MediaQueryList | null = null;
const onThemeChange = () => {
  if (rafId == null) draw();
};

onMounted(() => {
  draw();
  syncLoop();
  document.addEventListener('visibilitychange', onVisibility);
  if (typeof ResizeObserver !== 'undefined' && canvasRef.value) {
    observer = new ResizeObserver(() => {
      if (rafId == null) draw();
    });
    observer.observe(canvasRef.value);
  }
  if (typeof MutationObserver !== 'undefined') {
    themeObserver = new MutationObserver(onThemeChange);
    themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  }
  if (typeof window.matchMedia === 'function') {
    themeMedia = window.matchMedia('(prefers-color-scheme: light)');
    themeMedia.addEventListener?.('change', onThemeChange);
  }
});

onBeforeUnmount(() => {
  stopLoop();
  observer?.disconnect();
  themeObserver?.disconnect();
  themeMedia?.removeEventListener?.('change', onThemeChange);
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
    @mousemove="onPointerMove"
    @mouseleave="onPointerLeave"
  />
</template>
