<script setup lang="ts">
import { computed } from 'vue';

// Small line chart for the last minute: short gaps from a slower sampling rate stay connected, while a real pause
// still breaks the line instead of dropping to zero or pretending that the value stayed constant.
const props = withDefaults(
  defineProps<{
    values: readonly (number | null)[];
    color: string;
    /** Upper bound; defaults to the largest value (rates), 1 for ratios. */
    max?: number;
    height?: number;
    fill?: boolean;
    label?: string;
  }>(),
  { height: 44, fill: true }
);

interface SparkSegment {
  single: boolean;
  cx: string;
  cy: string;
  polyline: string;
  polygon: string;
}

const WIDTH = 300;
/** Background menu-bar sampling can be as slow as five seconds. Bridge that expected gap, but keep sleep/offline gaps. */
const MAX_BRIDGED_GAP_SLOTS = 5;
const segments = computed<SparkSegment[]>(() => {
  const vals = props.values;
  const n = vals.length;
  if (n < 2) return [];
  let top = props.max;
  if (top == null) {
    let peak = 1;
    for (let i = 0; i < n; i += 1) {
      const v = vals[i];
      if (v != null && v > peak) peak = v;
    }
    top = peak * 1.1;
  }
  const h = props.height;
  const plotH = h - 4;
  const invSpan = WIDTH / (n - 1);
  const runs: SparkSegment[] = [];
  let count = 0;
  let firstX = '';
  let firstY = '';
  let lastX = '';
  let poly = '';
  let lastIndex = -1;

  const flushRun = () => {
    if (count === 0) return;
    if (count === 1) {
      runs.push({ single: true, cx: firstX, cy: firstY, polyline: '', polygon: '' });
    } else {
      runs.push({
        single: false,
        cx: '',
        cy: '',
        polyline: poly,
        polygon: props.fill ? `${firstX},${h} ${poly} ${lastX},${h}` : ''
      });
    }
    count = 0;
    poly = '';
  };

  for (let i = 0; i < n; i += 1) {
    const value = vals[i];
    if (value == null) continue;
    if (lastIndex >= 0 && i - lastIndex - 1 > MAX_BRIDGED_GAP_SLOTS) {
      flushRun();
    }
    const xs = (i * invSpan).toFixed(1);
    const ys = (h - (Math.min(value, top) / top) * plotH - 2).toFixed(1);
    if (count === 0) {
      firstX = xs;
      firstY = ys;
      poly = `${xs},${ys}`;
    } else {
      poly += ` ${xs},${ys}`;
    }
    lastX = xs;
    count += 1;
    lastIndex = i;
  }
  flushRun();
  return runs;
});
</script>

<template>
  <svg
    class="block w-full"
    :viewBox="`0 0 ${WIDTH} ${height}`"
    preserveAspectRatio="none"
    :height="height"
    :role="label ? 'img' : undefined"
    :aria-label="label"
    :aria-hidden="label ? undefined : 'true'"
  >
    <template v-for="(seg, index) in segments" :key="index">
      <circle v-if="seg.single" :cx="seg.cx" :cy="seg.cy" r="2" :fill="color" />
      <polygon v-if="fill && !seg.single" :points="seg.polygon" :fill="color" fill-opacity="0.14" />
      <polyline
        v-if="!seg.single"
        :points="seg.polyline"
        fill="none"
        :stroke="color"
        stroke-width="1.6"
        vector-effect="non-scaling-stroke"
      />
    </template>
  </svg>
</template>
