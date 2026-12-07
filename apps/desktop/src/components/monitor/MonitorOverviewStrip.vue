<script setup lang="ts">
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import type { DisplayModule } from '@/stores/monitor';
import { useMonitorStore } from '@/stores/monitor';
import { useSettingsStore } from '@/stores/settings';
import MonitorCanvasChart from './MonitorCanvasChart.vue';
import { NONE, useMonitorFormat } from './meta';
import { METRIC_COLOR_VARS } from './monitorTheme';

const props = withDefaults(
  defineProps<{
    paused?: boolean;
    preview?: boolean;
  }>(),
  { paused: false, preview: false }
);

const emit = defineEmits<{
  select: [module: DisplayModule];
}>();

const { t } = useI18n();
const store = useMonitorStore();
const settings = useSettingsStore();
const f = useMonitorFormat();

const STRIP_ORDER: readonly DisplayModule[] = ['cpu', 'memory', 'disk', 'network', 'gpu'];
const visibleModules = computed(() => STRIP_ORDER.filter(m => store.modules.includes(m)));
const cadenceMs = computed(() => settings.value?.monitorIntervalMs ?? 1000);

const hottestTemp = computed(() => {
  const sensors = store.sample?.sensors ?? [];
  if (!sensors.length) return null;
  return Math.max(...sensors.map(s => s.celsius));
});

const gpuTemp = computed(() => {
  const gpuSensor = store.sample?.sensors?.find(s => s.group === 'gpu');
  return gpuSensor?.celsius ?? null;
});

interface StripCard {
  module: DisplayModule;
  label: string;
  colorVar: string;
  scale: string;
  value: string;
  sub: string;
  warn: boolean;
  series: (number | null)[];
  max?: number;
}

const cards = computed<StripCard[]>(() => {
  const s = store.sample;
  return visibleModules.value.map(mod => {
    const colorVar = METRIC_COLOR_VARS[mod];
    const label = t(`monitor.modules.${mod}`);
    if (props.preview || !s) {
      return {
        module: mod,
        label,
        colorVar,
        scale: '',
        value: NONE,
        sub: t('monitor.waiting'),
        warn: false,
        series: [],
        max: 1
      };
    }

    switch (mod) {
      case 'cpu': {
        const parts: string[] = [];
        if (hottestTemp.value != null) parts.push(f.celsius(hottestTemp.value));
        if (s.cpu.powerWatts != null) parts.push(f.watts(s.cpu.powerWatts));
        if (!parts.length) {
          parts.push(t('monitor.cpu.split', { user: f.percent(s.cpu.user), system: f.percent(s.cpu.system) }));
        }
        return {
          module: mod,
          label,
          colorVar,
          scale: '100%',
          value: f.percent(s.cpu.usage),
          sub: parts.join(' · '),
          warn: s.health.issues.some(i => i.key === 'cpu_busy' || i.key === 'temperature'),
          series: store.series(entry => entry.cpu.usage),
          max: 1
        };
      }
      case 'memory': {
        const ratio = s.memory.totalBytes > 0 ? s.memory.usedBytes / s.memory.totalBytes : 0;
        return {
          module: mod,
          label,
          colorVar,
          scale: f.bytes(s.memory.totalBytes),
          value: f.bytes(s.memory.usedBytes),
          sub: `${f.percent(ratio)} · ${t(`monitor.memory.pressure.${s.memory.pressure}`)}`,
          warn: s.memory.pressure !== 'normal',
          series: store.series(entry =>
            entry.memory.totalBytes > 0 ? entry.memory.usedBytes / entry.memory.totalBytes : 0
          ),
          max: 1
        };
      }
      case 'disk': {
        const totalRate = s.disk.readBytesPerSec + s.disk.writeBytesPerSec;
        const series = store.series(entry => entry.disk.readBytesPerSec + entry.disk.writeBytesPerSec);
        const peak = Math.max(10 * 1e6, ...series.map(v => v ?? 0)) * 1.15;
        return {
          module: mod,
          label,
          colorVar,
          scale: f.speed(peak),
          value: f.speed(totalRate),
          sub: t('monitor.processes.diskSplit', {
            read: f.speed(s.disk.readBytesPerSec),
            write: f.speed(s.disk.writeBytesPerSec)
          }),
          warn: s.health.issues.some(i => i.key === 'disk_low' || i.key === 'disk_smart'),
          series,
          max: peak
        };
      }
      case 'network': {
        const totalRate = s.network.downBytesPerSec + s.network.upBytesPerSec;
        const series = store.series(entry => entry.network.downBytesPerSec + entry.network.upBytesPerSec);
        const peak = Math.max(2 * 1e6, ...series.map(v => v ?? 0)) * 1.15;
        return {
          module: mod,
          label,
          colorVar,
          scale: f.speed(peak),
          value: f.speed(totalRate),
          sub: `↓ ${f.speed(s.network.downBytesPerSec)} · ↑ ${f.speed(s.network.upBytesPerSec)}`,
          warn: false,
          series,
          max: peak
        };
      }
      case 'gpu': {
        const parts: string[] = [];
        if (gpuTemp.value != null) parts.push(f.celsius(gpuTemp.value));
        if (s.gpu?.powerWatts != null) parts.push(f.watts(s.gpu.powerWatts));
        if (!parts.length && store.system?.gpuCores) {
          parts.push(t('monitor.gpu.cores', { chip: store.system.chip, count: store.system.gpuCores }));
        }
        return {
          module: mod,
          label,
          colorVar,
          scale: '100%',
          value: f.percent(s.gpu?.usage),
          sub: parts.join(' · ') || store.system?.chip || NONE,
          warn: false,
          series: store.series(entry => entry.gpu?.usage),
          max: 1
        };
      }
      default:
        return {
          module: mod,
          label,
          colorVar,
          scale: '',
          value: NONE,
          sub: '',
          warn: false,
          series: [],
          max: 1
        };
    }
  });
});
</script>

<template>
  <div
    v-if="cards.length"
    class="grid overflow-hidden rounded-panel border border-solid border-line-subtle bg-surface-card"
    :style="{ gridTemplateColumns: `repeat(${cards.length}, minmax(0, 1fr))` }"
    data-testid="monitor-overview-strip"
  >
    <button
      v-for="card in cards"
      :key="card.module"
      type="button"
      class="group relative flex min-w-0 cursor-pointer flex-col gap-2px border-0 border-r border-r-solid border-line-subtle bg-transparent px-12px pb-8px pt-10px text-left transition-colors duration-fast ease-standard last:border-r-0 hover:bg-surface-card-alt focus-visible:shadow-focus-ring focus-visible:outline-none"
      :data-module="card.module"
      :aria-label="t('monitor.detail.open', { name: card.label })"
      @click="emit('select', card.module)"
    >
      <div class="flex items-center justify-between gap-6px text-11.5px text-ink-secondary">
        <span class="inline-flex items-center gap-6px font-600">
          <i class="block h-7px w-7px shrink-0 rounded-full" :style="{ background: `var(${card.colorVar})` }" />
          {{ card.label }}
        </span>
        <span class="truncate text-10.5px tabular-nums text-ink-tertiary">{{ card.scale }}</span>
      </div>
      <div class="mt-2px grid grid-cols-[auto_minmax(0,1fr)] items-end gap-8px">
        <div class="min-w-0">
          <div
            class="whitespace-nowrap text-22px font-600 leading-[1.1] tracking-[-0.02em] tabular-nums"
            :class="card.warn ? 'text-status-warning' : 'text-ink-primary'"
          >
            {{ card.value }}
          </div>
          <div class="mt-3px truncate text-11px tabular-nums text-ink-tertiary">
            {{ card.sub }}
          </div>
        </div>
        <MonitorCanvasChart
          v-if="!preview && card.series.length"
          :values="card.series"
          :color="card.colorVar"
          :max="card.max"
          :height="42"
          :line-width="1.55"
          :cadence-ms="cadenceMs"
          :paused="paused"
        />
      </div>
    </button>
  </div>
</template>
