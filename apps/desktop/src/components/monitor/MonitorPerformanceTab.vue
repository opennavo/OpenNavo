<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { OnButton, OnChip, OnSegmented } from '@opennavo/ui';
import type { DisplayModule } from '@/stores/monitor';
import { HISTORY, TREND_POINTS, useMonitorStore } from '@/stores/monitor';
import { useCleanupStore } from '@/stores/cleanup';
import { useSettingsStore } from '@/stores/settings';
import type { CanvasHoverHit } from './canvasChart';
import FanControl from './FanControl.vue';
import MenuBarItemSettings from './MenuBarItemSettings.vue';
import MonitorCanvasChart from './MonitorCanvasChart.vue';
import MonitorDiskDevices from './MonitorDiskDevices.vue';
import MonitorProcesses from './MonitorProcesses.vue';
import { NONE, useMonitorFormat, useMonitorNames } from './meta';
import { METRIC_COLOR_VARS } from './monitorTheme';
import type { MonitorRange } from './useModuleView';

const props = withDefaults(
  defineProps<{
    device: DisplayModule;
    range: MonitorRange;
    paused?: boolean;
  }>(),
  { paused: false }
);

const emit = defineEmits<{
  'update:device': [device: DisplayModule];
  'update:range': [range: MonitorRange];
  cleanup: [];
  jumpConnections: [];
}>();

const { t } = useI18n();
const store = useMonitorStore();
const cleanupStore = useCleanupStore();
const settings = useSettingsStore();
const f = useMonitorFormat();
const names = useMonitorNames();

const cpuMode = ref<'overview' | 'cores'>('overview');
const hoverHit = ref<CanvasHoverHit | null>(null);
const chartBoxRef = ref<HTMLElement | null>(null);
const chartBoxWidth = ref(0);
let chartBoxObserver: ResizeObserver | null = null;

watch(
  chartBoxRef,
  el => {
    chartBoxObserver?.disconnect();
    chartBoxObserver = null;
    if (!el || typeof ResizeObserver === 'undefined') {
      chartBoxWidth.value = 0;
      return;
    }
    chartBoxObserver = new ResizeObserver(entries => {
      chartBoxWidth.value = entries[0]?.contentRect.width ?? 0;
    });
    chartBoxObserver.observe(el);
  },
  { flush: 'post' }
);

const tooltipStyle = computed(() => {
  const hit = hoverHit.value;
  if (!hit) return undefined;
  const boxW = chartBoxWidth.value > 0 ? chartBoxWidth.value : 360;
  const left = hit.x + 188 > boxW ? Math.max(10, hit.x - 176) : Math.max(10, hit.x + 12);
  return {
    left: `${left}px`,
    top: `${Math.max(24, hit.y - 26)}px`
  };
});
const rangeOptions = computed(() => [
  { value: 'minute' as const, label: t('monitor.detail.range60') },
  { value: 'hour' as const, label: t('monitor.detail.range1h') }
]);

const cadenceMs = computed(() => settings.value?.monitorIntervalMs ?? 1000);
const isHour = computed(() => props.range === 'hour');
const s = computed(() => store.sample);
const sys = computed(() => store.system);
const fans = computed(() => store.fans ?? []);

// Maintain detail subscription for the active device so Rust samples power/SMART/fan details.
watch(
  () => props.device,
  dev => {
    hoverHit.value = null;
    void store.subscribe('detail', [dev]).catch(() => undefined);
  },
  { immediate: true }
);
watch(
  () => props.range,
  next => {
    if (next === 'hour') void store.loadTrend().catch(() => undefined);
  },
  { immediate: true }
);
onBeforeUnmount(() => {
  chartBoxObserver?.disconnect();
  chartBoxObserver = null;
  void store.unsubscribe('detail');
});

const uptime = computed(() =>
  sys.value ? f.span(Math.max(0, ((s.value?.at ?? Date.now()) - sys.value.bootedAt) / 1000)) : NONE
);
const hottestTemp = computed(() => {
  const sensors = s.value?.sensors ?? [];
  return sensors.length ? Math.max(...sensors.map(r => r.celsius)) : null;
});
const sortedSensors = computed(() =>
  [...(s.value?.sensors ?? [])].sort((a, b) => (b.celsius ?? -Infinity) - (a.celsius ?? -Infinity))
);
const primaryVolume = computed(() => {
  const vols = s.value?.disk.volumes ?? [];
  return vols.find(v => v.mountPoint === '/') ?? vols.find(v => v.internal) ?? vols[0] ?? null;
});
const primaryDisk = computed(() => s.value?.disk.devices?.[0] ?? null);
const cleanupHint = computed(() =>
  cleanupStore.summary?.scannedAt != null && cleanupStore.summary.reclaimableBytes > 0
    ? t('monitor.disk.cleanup', { size: f.bytes(cleanupStore.summary.reclaimableBytes) })
    : t('monitor.disk.cleanupNever')
);

const fanRanges = computed(() => {
  if (!fans.value.length) return [];
  const first = fans.value[0]!;
  const shared = fans.value.every(fan => fan.minRpm === first.minRpm && fan.maxRpm === first.maxRpm);
  return (shared ? [first] : fans.value).map(fan => ({
    key: shared ? 'range' : `range-${fan.id}`,
    label: shared ? t('monitor.fans.rangeLabel') : names.fan(fan, fans.value.length),
    value: t('monitor.fans.range', { min: f.rpm(fan.minRpm), max: f.rpm(fan.maxRpm) })
  }));
});

/** Per-core 40-sample history derived from `store.history`. */
const coreSeriesList = computed(() => {
  const count = s.value?.cpu.cores.length ?? sys.value?.logicalCores ?? 0;
  const perfCount = sys.value?.performanceCores ?? 0;
  const recent = store.history.slice(-40);
  return Array.from({ length: count }, (_, idx) => {
    const isEfficiency = perfCount > 0 && idx >= perfCount;
    const values = recent.map(sample => sample.cpu.cores[idx] ?? null);
    const current = s.value?.cpu.cores[idx] ?? null;
    const tag = perfCount > 0 ? (isEfficiency ? `E${idx - perfCount}` : `P${idx}`) : `#${idx}`;
    return { idx, isEfficiency, tag, values, current };
  });
});

function railSub(mod: DisplayModule): string {
  const sample = s.value;
  if (!sample) return t('monitor.waiting');
  switch (mod) {
    case 'cpu': {
      const parts = [f.percent(sample.cpu.usage)];
      if (sample.cpu.powerWatts != null) parts.push(f.watts(sample.cpu.powerWatts));
      if (hottestTemp.value != null) parts.push(f.celsius(hottestTemp.value));
      return parts.join(' · ');
    }
    case 'gpu': {
      const parts = [f.percent(sample.gpu?.usage)];
      if (sample.gpu?.powerWatts != null) parts.push(f.watts(sample.gpu.powerWatts));
      return parts.join(' · ');
    }
    case 'memory': {
      const pct = sample.memory.totalBytes > 0 ? sample.memory.usedBytes / sample.memory.totalBytes : 0;
      return `${f.bytes(sample.memory.usedBytes)} / ${f.bytes(sample.memory.totalBytes)} (${f.percent(pct)})`;
    }
    case 'disk':
      return f.speed(sample.disk.readBytesPerSec + sample.disk.writeBytesPerSec);
    case 'network':
      return `↓ ${f.speed(sample.network.downBytesPerSec)} · ↑ ${f.speed(sample.network.upBytesPerSec)}`;
    case 'battery':
      return sample.battery ? f.percent(sample.battery.percent) : NONE;
    case 'sensors':
    default: {
      const parts: string[] = [];
      if (hottestTemp.value != null) parts.push(f.celsius(hottestTemp.value));
      if (fans.value.length) parts.push(f.rpm(fans.value[0]!.rpm));
      return parts.join(' · ') || NONE;
    }
  }
}

function maxSeriesPeak(floor: number, a: readonly (number | null)[], b?: readonly (number | null)[]): number {
  let peak = floor;
  for (let i = 0; i < a.length; i += 1) {
    const v = a[i];
    if (v != null && v > peak) peak = v;
  }
  if (b) {
    for (let i = 0; i < b.length; i += 1) {
      const v = b[i];
      if (v != null && v > peak) peak = v;
    }
  }
  return peak;
}

const railSeriesByModule = computed<Record<DisplayModule, { values: (number | null)[]; max?: number }>>(() => ({
  cpu: { values: store.series(e => e.cpu.usage), max: 1 },
  gpu: { values: store.series(e => e.gpu?.usage), max: 1 },
  memory: {
    values: store.series(e => (e.memory.totalBytes > 0 ? e.memory.usedBytes / e.memory.totalBytes : 0)),
    max: 1
  },
  disk: { values: store.series(e => e.disk.readBytesPerSec + e.disk.writeBytesPerSec) },
  network: { values: store.series(e => e.network.downBytesPerSec + e.network.upBytesPerSec) },
  battery: { values: store.series(e => e.battery?.percent), max: 1 },
  sensors: {
    values: store.series(e => (e.sensors?.length ? Math.max(...e.sensors.map(r => r.celsius)) : null)),
    max: 100
  }
}));

function railSeries(mod: DisplayModule): { values: (number | null)[]; max?: number } {
  return railSeriesByModule.value[mod];
}

const mainChart = computed(() => {
  const mod = props.device;
  const maxFanRpm = Math.max(1, ...fans.value.map(fan => fan.maxRpm));
  const seriesPair = (
    live: (e: NonNullable<typeof s.value>) => number | null | undefined,
    long: (p: NonNullable<typeof store.trend>[number]) => number | null
  ) => (isHour.value ? store.trendSeries(long) : store.series(live));

  switch (mod) {
    case 'cpu':
      return {
        values: seriesPair(
          e => e.cpu.usage,
          p => p.cpu
        ),
        secondary: isHour.value ? undefined : store.series(e => e.cpu.system),
        color: METRIC_COLOR_VARS.cpu,
        secondaryColor: METRIC_COLOR_VARS.cpu,
        max: 1,
        topLeft: t('monitor.perf.utilization'),
        topRight: '100%',
        primaryLabel: t('monitor.perf.totalUsage'),
        secondaryLabel: t('monitor.perf.systemKernel'),
        fmt: (v: number) => f.percent(v)
      };
    case 'gpu':
      return {
        values: seriesPair(
          e => e.gpu?.usage,
          p => p.gpu
        ),
        secondary: undefined,
        color: METRIC_COLOR_VARS.gpu,
        secondaryColor: undefined,
        max: 1,
        topLeft: t('monitor.perf.gpuUsage'),
        topRight: '100%',
        primaryLabel: t('monitor.modules.gpu'),
        secondaryLabel: '',
        fmt: (v: number) => f.percent(v)
      };
    case 'memory':
      return {
        values: seriesPair(
          e => (e.memory.totalBytes > 0 ? e.memory.usedBytes / e.memory.totalBytes : null),
          p => p.memory
        ),
        secondary: undefined,
        color: METRIC_COLOR_VARS.memory,
        secondaryColor: undefined,
        max: 1,
        topLeft: t('monitor.perf.memoryUsage'),
        topRight: f.bytes(sys.value?.memoryBytes),
        primaryLabel: t('monitor.modules.memory'),
        secondaryLabel: '',
        fmt: (v: number) => f.percent(v)
      };
    case 'disk': {
      const read = seriesPair(
        e => e.disk.readBytesPerSec,
        p => p.diskRead
      );
      const write = seriesPair(
        e => e.disk.writeBytesPerSec,
        p => p.diskWrite
      );
      const peak = maxSeriesPeak(10 * 1e6, read, write) * 1.15;
      return {
        values: read,
        secondary: write,
        color: METRIC_COLOR_VARS.disk,
        secondaryColor: METRIC_COLOR_VARS.temp,
        max: peak,
        topLeft: t('monitor.perf.throughput'),
        topRight: f.speed(peak),
        primaryLabel: t('monitor.disk.read'),
        secondaryLabel: t('monitor.disk.write'),
        fmt: (v: number) => f.speed(v)
      };
    }
    case 'network': {
      const down = seriesPair(
        e => e.network.downBytesPerSec,
        p => p.netDown
      );
      const up = seriesPair(
        e => e.network.upBytesPerSec,
        p => p.netUp
      );
      const peak = maxSeriesPeak(2 * 1e6, down, up) * 1.15;
      return {
        values: down,
        secondary: up,
        color: METRIC_COLOR_VARS.network,
        secondaryColor: METRIC_COLOR_VARS.temp,
        max: peak,
        topLeft: t('monitor.perf.throughput'),
        topRight: f.speed(peak),
        primaryLabel: t('monitor.network.down'),
        secondaryLabel: t('monitor.network.up'),
        fmt: (v: number) => f.speed(v)
      };
    }
    case 'battery':
      return {
        values: seriesPair(
          e => e.battery?.percent,
          p => p.battery
        ),
        secondary: undefined,
        color: METRIC_COLOR_VARS.battery,
        secondaryColor: undefined,
        max: 1,
        topLeft: t('monitor.perf.batteryCurve'),
        topRight: '100%',
        primaryLabel: t('monitor.modules.battery'),
        secondaryLabel: '',
        fmt: (v: number) => f.percent(v)
      };
    case 'sensors':
    default: {
      const temps = seriesPair(
        e => (e.sensors?.length ? Math.max(...e.sensors.map(r => r.celsius)) : null),
        p => p.temperature
      );
      const fanPct = fans.value.length
        ? seriesPair(
            e =>
              e.fans?.length ? (e.fans.reduce((sum, fan) => sum + fan.rpm, 0) / e.fans.length / maxFanRpm) * 100 : null,
            p => (p.fanRpm != null ? (p.fanRpm / maxFanRpm) * 100 : null)
          )
        : undefined;
      return {
        values: temps,
        secondary: fanPct,
        color: METRIC_COLOR_VARS.temp,
        secondaryColor: METRIC_COLOR_VARS.cpu,
        max: 100,
        topLeft: t('monitor.perf.thermalCurve'),
        topRight: '100 °C',
        primaryLabel: t('monitor.sensors.temperatures'),
        secondaryLabel: t('monitor.perf.fanLoadPct'),
        fmt: (v: number) => f.celsius(v)
      };
    }
  }
});

const hoverAgoText = computed(() => {
  const hit = hoverHit.value;
  if (!hit) return '';
  if (isHour.value) {
    const secsAgo = (TREND_POINTS - 1 - hit.index) * 5;
    return secsAgo <= 5 ? t('monitor.detail.now') : f.span(secsAgo);
  }
  const secsAgo = HISTORY - 1 - hit.index;
  return secsAgo <= 0 ? t('monitor.detail.now') : t('monitor.perf.secondsAgo', { count: secsAgo });
});

const cpuModeOptions = computed(() => [
  { value: 'overview' as const, label: t('monitor.perf.cpuOverview') },
  {
    value: 'cores' as const,
    label:
      sys.value?.performanceCores != null
        ? t('monitor.perf.cpuCoresPe', { p: sys.value.performanceCores, e: sys.value.efficiencyCores ?? 0 })
        : t('monitor.perf.cpuPerCore')
  }
]);

const batteryStatus = computed(() => {
  const bat = s.value?.battery;
  if (!bat) return '';
  const time = bat.minutesRemaining != null ? f.span(bat.minutesRemaining * 60) : null;
  if (bat.charging) return time ? t('monitor.battery.chargingTime', { time }) : t('monitor.battery.charging');
  if (bat.onAc) return t('monitor.battery.onAc');
  return time ? t('monitor.battery.onBatteryTime', { time }) : t('monitor.battery.onBattery');
});

const networkLink = computed(() => {
  const net = s.value?.network;
  if (!net) return NONE;
  if (net.kind) {
    return net.interface
      ? t('monitor.network.link', { kind: t(`monitor.network.kinds.${net.kind}`), name: net.interface })
      : t(`monitor.network.kinds.${net.kind}`);
  }
  return net.interface ?? NONE;
});
</script>

<template>
  <div class="grid min-h-0 flex-1 grid-cols-[232px_minmax(0,1fr)] gap-12px" data-testid="monitor-performance">
    <!-- Left Device Rail -->
    <div
      class="flex flex-col gap-5px overflow-y-auto pr-2px"
      role="listbox"
      :aria-label="t('monitor.tabs.performance')"
    >
      <button
        v-for="mod in store.modules"
        :key="mod"
        type="button"
        role="option"
        :aria-selected="device === mod"
        :data-device="mod"
        class="relative grid cursor-pointer grid-cols-[minmax(0,1fr)_70px] items-center gap-8px rounded-default border border-solid px-11px py-9px text-left transition-colors duration-fast ease-standard focus-visible:shadow-focus-ring focus-visible:outline-none"
        :class="
          device === mod
            ? 'border-line-strong bg-surface-raised'
            : 'border-line-subtle bg-surface-card hover:border-line-default hover:bg-surface-card-alt'
        "
        @click="emit('update:device', mod)"
      >
        <span
          v-if="device === mod"
          class="absolute bottom-9px left-0 top-9px w-3px rounded-r-[3px]"
          :style="{ background: `var(${METRIC_COLOR_VARS[mod]})` }"
        />
        <div class="min-w-0">
          <div class="truncate text-12.5px font-600 text-ink-primary">{{ t(`monitor.modules.${mod}`) }}</div>
          <div class="mt-2px truncate text-11px tabular-nums text-ink-tertiary">{{ railSub(mod) }}</div>
        </div>
        <div class="overflow-hidden rounded-[5px] border border-solid border-line-subtle bg-surface-inset">
          <MonitorCanvasChart
            :values="railSeries(mod).values"
            :color="METRIC_COLOR_VARS[mod]"
            :max="railSeries(mod).max"
            :height="34"
            :line-width="1.3"
            :cadence-ms="cadenceMs"
            :paused="paused"
          />
        </div>
      </button>
    </div>

    <!-- Right Detail Performance Canvas Card -->
    <section
      class="flex min-h-0 flex-col gap-12px overflow-y-auto rounded-panel border border-solid border-line-subtle bg-surface-card px-18px py-16px"
      data-testid="monitor-detail"
    >
      <!-- Device Header -->
      <header class="flex shrink-0 flex-wrap items-center justify-between gap-12px">
        <div class="flex items-center gap-10px">
          <h2 class="m-0 text-19px font-650 tracking-[-0.02em] text-ink-primary">
            {{ t(`monitor.modules.${device}`) }}
          </h2>
          <OnSegmented
            v-if="device === 'cpu'"
            v-model="cpuMode"
            :options="cpuModeOptions"
            size="sm"
            :aria-label="t('monitor.perf.cpuViewMode')"
          />
          <OnChip v-else-if="device === 'memory' && s" :tone="s.memory.pressure === 'normal' ? 'success' : 'warning'">
            {{ t(`monitor.memory.pressure.${s.memory.pressure}`) }}
          </OnChip>
          <OnChip
            v-else-if="device === 'disk' && primaryDisk"
            :tone="
              primaryDisk.smart === 'failing' ? 'danger' : primaryDisk.smart === 'verified' ? 'success' : 'neutral'
            "
          >
            {{ t(`monitor.disk.smart.${primaryDisk.smart}`) }}
          </OnChip>
          <OnChip v-else-if="device === 'battery' && batteryStatus" tone="success">{{ batteryStatus }}</OnChip>
          <OnChip
            v-else-if="device === 'sensors' && fans.length"
            :tone="fans.some(fan => fan.mode === 'manual') ? 'warning' : 'success'"
          >
            {{
              fans.some(fan => fan.mode === 'manual') ? t('monitor.perf.fanManualActive') : t('monitor.fans.modeAuto')
            }}
          </OnChip>
        </div>
        <div class="flex flex-wrap items-center gap-10px">
          <OnSegmented
            v-if="!(device === 'cpu' && cpuMode === 'cores')"
            :model-value="range"
            :options="rangeOptions"
            size="sm"
            :aria-label="t('monitor.detail.rangeLabel')"
            @update:model-value="value => emit('update:range', value)"
          />
          <span class="text-12.5px font-500 text-ink-secondary">
            <template v-if="device === 'cpu'"
              >{{ sys?.chip }} · {{ sys?.logicalCores }} {{ t('monitor.cpu.coresLabel') }}</template
            >
            <template v-else-if="device === 'gpu'">{{
              sys?.gpuCores ? t('monitor.gpu.cores', { chip: sys.chip, count: sys.gpuCores }) : sys?.chip
            }}</template>
            <template v-else-if="device === 'memory'">{{ f.bytes(sys?.memoryBytes) }}</template>
            <template v-else-if="device === 'disk'">{{ primaryDisk?.name ?? primaryVolume?.name ?? '' }}</template>
            <template v-else-if="device === 'network'">{{ s?.network.localIp ?? networkLink }}</template>
            <template v-else-if="device === 'battery'">{{ sys?.modelName }}</template>
            <template v-else-if="device === 'sensors'">{{ sys?.chip }}</template>
          </span>
        </div>
      </header>

      <!-- Per-Core 60fps Sparkline Grid (CPU Cores Mode) -->
      <template v-if="device === 'cpu' && cpuMode === 'cores'">
        <div class="grid grid-cols-4 gap-8px" data-testid="monitor-core-grid">
          <div
            v-for="core in coreSeriesList"
            :key="core.idx"
            class="flex flex-col gap-3px rounded-[8px] border border-solid border-line-subtle bg-surface-inset px-8px pb-4px pt-6px"
          >
            <div class="flex items-center justify-between text-10.5px">
              <span
                class="font-600"
                :style="{ color: `var(${core.isEfficiency ? METRIC_COLOR_VARS.cpuE : METRIC_COLOR_VARS.cpu})` }"
              >
                {{ core.tag }}
              </span>
              <span class="tabular-nums text-ink-secondary">{{ f.percent(core.current) }}</span>
            </div>
            <MonitorCanvasChart
              :values="core.values"
              :color="core.isEfficiency ? METRIC_COLOR_VARS.cpuE : METRIC_COLOR_VARS.cpu"
              :max="1"
              :height="34"
              :line-width="1.35"
              :pad-t="2"
              :pad-b="1"
              :cadence-ms="cadenceMs"
              :paused="paused"
            />
          </div>
        </div>
        <div class="flex items-center justify-between text-11.5px text-ink-tertiary">
          <div class="flex items-center gap-14px">
            <span v-if="sys?.performanceCores != null" class="inline-flex items-center gap-6px">
              <i class="block h-7px w-7px rounded-full" style="background: var(--on-m-cpu)" />
              {{ t('monitor.perf.pCoreLegend', { count: sys.performanceCores }, { plural: sys.performanceCores }) }}
            </span>
            <span v-if="sys?.efficiencyCores != null" class="inline-flex items-center gap-6px">
              <i class="block h-7px w-7px rounded-full" style="background: var(--on-m-cpu-e)" />
              {{ t('monitor.perf.eCoreLegend', { count: sys.efficiencyCores }, { plural: sys.efficiencyCores }) }}
            </span>
          </div>
          <span>{{ t('monitor.detail.minuteAgo') }} → {{ t('monitor.detail.now') }}</span>
        </div>
      </template>

      <!-- Main Interactive Canvas Chart -->
      <template v-else>
        <div
          ref="chartBoxRef"
          class="relative shrink-0 overflow-hidden rounded-default border border-solid border-line-subtle bg-surface-inset"
        >
          <div
            class="pointer-events-none absolute inset-x-10px top-7px z-1 flex justify-between text-11px text-ink-tertiary"
          >
            <span>{{ mainChart.topLeft }}</span>
            <span class="tabular-nums">{{ mainChart.topRight }}</span>
          </div>
          <MonitorCanvasChart
            :values="mainChart.values"
            :secondary="mainChart.secondary"
            :color="mainChart.color"
            :secondary-color="mainChart.secondaryColor"
            :max="mainChart.max"
            :height="device === 'sensors' ? 150 : 200"
            :line-width="1.9"
            :pad-t="24"
            :pad-b="6"
            grid
            interactive
            :animate="!isHour"
            :cadence-ms="cadenceMs"
            :paused="paused"
            @hover="hit => (hoverHit = hit)"
          />
          <div
            v-if="hoverHit"
            class="pointer-events-none absolute z-10 whitespace-nowrap rounded-[7px] border border-solid border-line-default bg-surface-popover px-8px py-5px text-11.5px shadow-popover"
            :style="tooltipStyle"
          >
            <div class="text-10.5px text-ink-tertiary">{{ hoverAgoText }}</div>
            <div>
              {{ mainChart.primaryLabel }}:
              <b class="tabular-nums text-ink-primary">{{ mainChart.fmt(hoverHit.value) }}</b>
            </div>
            <div v-if="hoverHit.secondaryValue != null && mainChart.secondaryLabel">
              {{ mainChart.secondaryLabel }}:
              <b class="tabular-nums text-ink-primary">{{
                device === 'sensors'
                  ? `${Math.round(hoverHit.secondaryValue)}%`
                  : mainChart.fmt(hoverHit.secondaryValue)
              }}</b>
            </div>
          </div>
        </div>

        <div class="flex flex-wrap items-center justify-between gap-8px text-11.5px text-ink-tertiary">
          <div class="flex items-center gap-14px">
            <span class="inline-flex items-center gap-6px">
              <i class="block h-2px w-12px rounded-full" :style="{ background: `var(${mainChart.color})` }" />
              {{ mainChart.primaryLabel }}
            </span>
            <span v-if="mainChart.secondary && mainChart.secondaryLabel" class="inline-flex items-center gap-6px">
              <i
                class="block w-12px border-t-2px border-t-dashed"
                :style="{ borderColor: `var(${mainChart.secondaryColor || mainChart.color})` }"
              />
              {{ mainChart.secondaryLabel }}
            </span>
          </div>
          <div class="flex items-center gap-10px">
            <span
              >{{ isHour ? t('monitor.detail.hourAgo') : t('monitor.detail.minuteAgo') }} →
              {{ t('monitor.detail.now') }}</span
            >
            <OnButton
              v-if="device === 'disk'"
              variant="ghost"
              size="xs"
              data-testid="monitor-cleanup"
              @click="emit('cleanup')"
            >
              {{ cleanupHint }}
            </OnButton>
            <OnButton v-if="device === 'network'" variant="ghost" size="xs" @click="emit('jumpConnections')">
              {{
                t(
                  'monitor.perf.viewConnections',
                  { count: store.connections.length },
                  { plural: store.connections.length }
                )
              }}
            </OnButton>
          </div>
        </div>
      </template>

      <!-- CPU KPIs & Specs -->
      <div v-if="device === 'cpu' && s" class="grid grid-cols-[1.2fr_1fr] gap-18px pt-4px">
        <div class="grid grid-cols-3 gap-x-14px gap-y-12px">
          <div>
            <div class="text-11.5px text-ink-tertiary">{{ t('monitor.perf.totalUsage') }}</div>
            <div class="mt-2px text-19px font-600 tabular-nums text-ink-primary">{{ f.percent(s.cpu.usage) }}</div>
          </div>
          <div>
            <div class="text-11.5px text-ink-tertiary">{{ t('monitor.perf.userSystem') }}</div>
            <div class="mt-2px text-15px font-600 tabular-nums text-ink-primary">
              {{ f.percent(s.cpu.user) }} / {{ f.percent(s.cpu.system) }}
            </div>
          </div>
          <div v-if="s.cpu.powerWatts != null">
            <div class="text-11.5px text-ink-tertiary">{{ t('monitor.cpu.power') }}</div>
            <div class="mt-2px text-19px font-600 tabular-nums text-ink-primary">{{ f.watts(s.cpu.powerWatts) }}</div>
          </div>
          <div v-if="hottestTemp != null">
            <div class="text-11.5px text-ink-tertiary">{{ t('monitor.perf.hottestTemp') }}</div>
            <div class="mt-2px text-19px font-600 tabular-nums text-ink-primary">{{ f.celsius(hottestTemp) }}</div>
          </div>
          <div>
            <div class="text-11.5px text-ink-tertiary">{{ t('monitor.cpu.load') }}</div>
            <div class="mt-2px text-14px font-600 tabular-nums text-ink-primary">
              {{ s.cpu.load.map(v => f.decimal(v)).join(' · ') }}
            </div>
          </div>
          <div>
            <div class="text-11.5px text-ink-tertiary">{{ t('monitor.cpu.uptime') }}</div>
            <div class="mt-2px text-14px font-600 tabular-nums text-ink-primary">{{ uptime }}</div>
          </div>
        </div>
        <dl class="m-0 grid grid-cols-[110px_1fr] content-start gap-x-10px gap-y-6px text-12.5px">
          <dt class="text-ink-tertiary">{{ t('monitor.gpu.model') }}</dt>
          <dd class="m-0 text-ink-primary">{{ sys?.chip ?? NONE }}</dd>
          <template v-if="sys?.performanceCores != null">
            <dt class="text-ink-tertiary">{{ t('monitor.cpu.coresLabel') }}</dt>
            <dd class="m-0 text-ink-primary">
              {{ t('monitor.cpu.cores', { p: sys.performanceCores, e: sys.efficiencyCores ?? 0 }) }}
            </dd>
          </template>
          <dt class="text-ink-tertiary">{{ t('monitor.cpu.uptime') }}</dt>
          <dd class="m-0 tabular-nums text-ink-primary">{{ uptime }}</dd>
          <template v-if="s.cpu.powerWatts != null">
            <dt class="text-ink-tertiary">{{ t('monitor.cpu.power') }}</dt>
            <dd class="m-0 tabular-nums text-ink-primary">{{ f.watts(s.cpu.powerWatts) }}</dd>
          </template>
        </dl>
      </div>

      <!-- Memory Composition + KPIs -->
      <template v-else-if="device === 'memory' && s">
        <div
          class="flex flex-col gap-10px rounded-default border border-solid border-line-subtle bg-surface-card-alt px-14px py-12px"
        >
          <div class="flex items-center justify-between text-13px font-600 text-ink-primary">
            <span>{{ t('monitor.perf.memoryBreakdown') }}</span>
            <span class="text-12px font-400 tabular-nums text-ink-secondary">
              {{ f.bytes(s.memory.usedBytes) }} / {{ f.bytes(s.memory.totalBytes) }}
            </span>
          </div>
          <div class="flex h-10px gap-2px overflow-hidden rounded-[5px] bg-surface-inset">
            <i class="block h-full rounded-[2px]" :style="{ flex: s.memory.appBytes, background: 'var(--on-m-mem)' }" />
            <i
              class="block h-full rounded-[2px]"
              :style="{ flex: s.memory.wiredBytes, background: 'var(--on-m-cpu)' }"
            />
            <i
              class="block h-full rounded-[2px]"
              :style="{ flex: s.memory.compressedBytes, background: 'var(--on-m-temp)' }"
            />
            <i
              class="block h-full rounded-[2px] bg-surface-raised"
              :style="{ flex: Math.max(0, s.memory.totalBytes - s.memory.usedBytes) }"
            />
          </div>
          <div class="flex flex-wrap gap-14px text-11.5px text-ink-secondary">
            <span class="inline-flex items-center gap-6px">
              <i class="block h-7px w-7px rounded-full" style="background: var(--on-m-mem)" />
              {{ t('monitor.memory.app') }} {{ f.bytes(s.memory.appBytes) }}
            </span>
            <span class="inline-flex items-center gap-6px">
              <i class="block h-7px w-7px rounded-full" style="background: var(--on-m-cpu)" />
              {{ t('monitor.memory.wired') }} {{ f.bytes(s.memory.wiredBytes) }}
            </span>
            <span class="inline-flex items-center gap-6px">
              <i class="block h-7px w-7px rounded-full" style="background: var(--on-m-temp)" />
              {{ t('monitor.memory.compressed') }} {{ f.bytes(s.memory.compressedBytes) }}
            </span>
            <span class="inline-flex items-center gap-6px">
              <i class="block h-7px w-7px rounded-full bg-ink-tertiary" />
              {{ t('monitor.memory.cached') }} {{ f.bytes(s.memory.cachedBytes) }}
            </span>
          </div>
        </div>

        <div class="grid grid-cols-3 gap-14px pt-4px">
          <div>
            <div class="text-11.5px text-ink-tertiary">{{ t('monitor.memory.app') }}</div>
            <div class="mt-2px text-19px font-600 tabular-nums text-ink-primary">{{ f.bytes(s.memory.appBytes) }}</div>
          </div>
          <div>
            <div class="text-11.5px text-ink-tertiary">{{ t('monitor.memory.cached') }}</div>
            <div class="mt-2px text-19px font-600 tabular-nums text-ink-primary">
              {{ f.bytes(s.memory.cachedBytes) }}
            </div>
          </div>
          <div>
            <div class="text-11.5px text-ink-tertiary">{{ t('monitor.memory.swap') }}</div>
            <div class="mt-2px text-19px font-600 tabular-nums text-ink-primary">
              {{ f.bytes(s.memory.swapUsedBytes) }}
            </div>
          </div>
        </div>
      </template>

      <!-- Disk Volumes + NVMe SMART -->
      <div v-else-if="device === 'disk' && s" class="grid grid-cols-2 gap-12px">
        <div
          class="flex flex-col gap-10px rounded-default border border-solid border-line-subtle bg-surface-card-alt px-14px py-12px"
        >
          <div class="flex items-center justify-between text-13px font-600 text-ink-primary">
            <span>{{ t('monitor.disk.volumes') }}</span>
            <span class="text-11.5px font-400 text-ink-tertiary">{{ s.disk.volumes.length }}</span>
          </div>
          <div v-for="vol in s.disk.volumes" :key="vol.mountPoint" class="flex flex-col gap-5px">
            <div class="flex items-center justify-between gap-8px text-12px">
              <b class="truncate text-ink-primary">{{ vol.name }}</b>
              <span class="shrink-0 tabular-nums text-ink-tertiary">
                {{
                  t('monitor.disk.volumeFree', {
                    kind: vol.internal ? t('monitor.disk.internal') : t('monitor.disk.external'),
                    free: f.bytes(vol.freeBytes),
                    total: f.bytes(vol.totalBytes)
                  })
                }}
              </span>
            </div>
            <div class="flex h-7px gap-2px overflow-hidden rounded-[4px] bg-surface-inset">
              <i
                class="block h-full"
                :style="{
                  flex: Math.max(0, vol.totalBytes - vol.freeBytes),
                  background: vol.internal ? 'var(--on-m-disk)' : 'var(--on-m-cpu)'
                }"
              />
              <i class="block h-full bg-surface-raised" :style="{ flex: vol.freeBytes }" />
            </div>
          </div>
        </div>

        <div class="rounded-default border border-solid border-line-subtle bg-surface-card-alt px-14px py-12px">
          <MonitorDiskDevices />
        </div>

        <MonitorProcesses sort="disk" :limit="5" />
      </div>

      <!-- Network KPIs & Privacy Note -->
      <div v-else-if="device === 'network' && s" class="grid grid-cols-[1.2fr_1fr] gap-18px pt-4px">
        <div class="grid grid-cols-3 gap-14px">
          <div>
            <div class="text-11.5px text-ink-tertiary">{{ t('monitor.network.down') }}</div>
            <div class="mt-2px text-17px font-600 tabular-nums text-ink-primary">
              {{ f.speed(s.network.downBytesPerSec) }}
            </div>
          </div>
          <div>
            <div class="text-11.5px text-ink-tertiary">{{ t('monitor.network.up') }}</div>
            <div class="mt-2px text-17px font-600 tabular-nums text-ink-primary">
              {{ f.speed(s.network.upBytesPerSec) }}
            </div>
          </div>
          <div>
            <div class="text-11.5px text-ink-tertiary">{{ t('monitor.network.totalDown') }}</div>
            <div class="mt-2px text-17px font-600 tabular-nums text-ink-primary">
              {{ f.bytes(s.network.totalDownBytes) }}
            </div>
          </div>
        </div>
        <dl class="m-0 grid grid-cols-[110px_1fr] content-start gap-x-10px gap-y-6px text-12.5px">
          <dt class="text-ink-tertiary">{{ t('monitor.network.interface') }}</dt>
          <dd class="m-0 text-ink-primary">{{ networkLink }}</dd>
          <dt class="text-ink-tertiary">{{ t('monitor.network.localIp') }}</dt>
          <dd class="m-0 font-mono text-ink-primary">{{ s.network.localIp ?? NONE }}</dd>
          <dt class="text-ink-tertiary">{{ t('monitor.network.totalUp') }}</dt>
          <dd class="m-0 tabular-nums text-ink-primary">{{ f.bytes(s.network.totalUpBytes) }}</dd>
        </dl>
        <p class="col-span-2 m-0 text-12px leading-[1.55] text-ink-tertiary">{{ t('monitor.network.privacy') }}</p>
        <div class="col-span-2">
          <MonitorProcesses sort="network" :limit="5" />
        </div>
      </div>

      <!-- GPU KPIs -->
      <div v-else-if="device === 'gpu' && s" class="grid grid-cols-[1.2fr_1fr] gap-18px pt-4px">
        <div class="grid grid-cols-3 gap-14px">
          <div>
            <div class="text-11.5px text-ink-tertiary">{{ t('monitor.perf.gpuUsage') }}</div>
            <div class="mt-2px text-19px font-600 tabular-nums text-ink-primary">{{ f.percent(s.gpu?.usage) }}</div>
          </div>
          <div v-if="s.gpu?.powerWatts != null">
            <div class="text-11.5px text-ink-tertiary">{{ t('monitor.gpu.power') }}</div>
            <div class="mt-2px text-19px font-600 tabular-nums text-ink-primary">{{ f.watts(s.gpu.powerWatts) }}</div>
          </div>
        </div>
        <dl class="m-0 grid grid-cols-[100px_1fr] content-start gap-x-10px gap-y-6px text-12.5px">
          <dt class="text-ink-tertiary">{{ t('monitor.gpu.model') }}</dt>
          <dd class="m-0 text-ink-primary">{{ sys?.chip ?? NONE }}</dd>
        </dl>
        <p class="col-span-2 m-0 text-12px leading-[1.55] text-ink-tertiary">{{ t('monitor.gpu.noProcesses') }}</p>
      </div>

      <!-- Battery KPIs -->
      <div v-else-if="device === 'battery' && s?.battery" class="grid grid-cols-[1.2fr_1fr] gap-18px pt-4px">
        <div class="grid grid-cols-3 gap-14px">
          <div>
            <div class="text-11.5px text-ink-tertiary">{{ t('monitor.moduleHints.battery') }}</div>
            <div class="mt-2px text-19px font-600 tabular-nums text-ink-primary">
              {{ f.percent(s.battery.percent) }}
            </div>
          </div>
          <div v-if="s.battery.healthPercent != null">
            <div class="text-11.5px text-ink-tertiary">{{ t('monitor.battery.health') }}</div>
            <div class="mt-2px text-19px font-600 tabular-nums text-ink-primary">
              {{ f.percent(s.battery.healthPercent) }}
            </div>
          </div>
          <div v-if="s.battery.powerWatts != null">
            <div class="text-11.5px text-ink-tertiary">{{ t('monitor.battery.power') }}</div>
            <div class="mt-2px text-19px font-600 tabular-nums text-ink-primary">
              {{ f.watts(s.battery.powerWatts) }}
            </div>
          </div>
        </div>
        <dl class="m-0 grid grid-cols-[110px_1fr] content-start gap-x-10px gap-y-6px text-12.5px">
          <template v-if="s.battery.cycleCount != null">
            <dt class="text-ink-tertiary">{{ t('monitor.battery.cycles') }}</dt>
            <dd class="m-0 tabular-nums text-ink-primary">{{ f.count(s.battery.cycleCount) }}</dd>
          </template>
          <template v-if="s.battery.maxCapacityMah != null && s.battery.designCapacityMah != null">
            <dt class="text-ink-tertiary">{{ t('monitor.battery.maxCapacity') }}</dt>
            <dd class="m-0 tabular-nums text-ink-primary">
              {{ `${f.count(s.battery.maxCapacityMah)} / ${f.count(s.battery.designCapacityMah)} mAh` }}
            </dd>
          </template>
          <template v-if="s.battery.temperatureC != null">
            <dt class="text-ink-tertiary">{{ t('monitor.battery.temperature') }}</dt>
            <dd class="m-0 tabular-nums text-ink-primary">{{ f.celsius(s.battery.temperatureC) }}</dd>
          </template>
          <template v-if="s.battery.adapterWatts != null">
            <dt class="text-ink-tertiary">{{ t('monitor.battery.adapter') }}</dt>
            <dd class="m-0 tabular-nums text-ink-primary">{{ f.watts(s.battery.adapterWatts) }}</dd>
          </template>
        </dl>
      </div>

      <!-- Sensors & Fans Control -->
      <div v-else-if="device === 'sensors'" class="grid grid-cols-[1fr_1.15fr] gap-12px">
        <div
          v-if="fans.length"
          class="flex flex-col gap-10px rounded-default border border-solid border-line-subtle bg-surface-card-alt px-14px py-12px"
          data-testid="monitor-fans"
        >
          <h3 class="m-0 text-13px font-600 text-ink-primary">{{ t('monitor.modules.fans') }}</h3>
          <div class="flex flex-col gap-8px">
            <div
              v-for="fan in fans"
              :key="fan.id"
              class="grid grid-cols-[88px_1fr_76px] items-center gap-10px text-12px"
              data-testid="monitor-fan"
            >
              <span class="truncate text-ink-secondary">{{ names.fan(fan, fans.length) }}</span>
              <div class="h-6px overflow-hidden rounded-full bg-surface-inset">
                <div
                  class="h-full rounded-full transition-all duration-200"
                  :style="{
                    width: `${Math.min(100, (fan.rpm / Math.max(1, fan.maxRpm)) * 100)}%`,
                    background: 'var(--on-m-cpu)'
                  }"
                />
              </div>
              <span class="text-right font-600 tabular-nums text-ink-primary">{{ f.rpm(fan.rpm) }}</span>
            </div>
          </div>
          <dl v-if="fanRanges.length" class="m-0 grid grid-cols-[auto_1fr] gap-x-12px gap-y-4px text-12px">
            <template v-for="fr in fanRanges" :key="fr.key">
              <dt class="text-ink-tertiary">{{ fr.label }}</dt>
              <dd class="m-0 text-right tabular-nums text-ink-primary">{{ fr.value }}</dd>
            </template>
          </dl>
          <FanControl />
        </div>

        <div
          class="flex flex-col gap-10px rounded-default border border-solid border-line-subtle bg-surface-card-alt px-14px py-12px"
        >
          <div class="flex items-center justify-between">
            <h3 class="m-0 text-13px font-600 text-ink-primary">{{ t('monitor.sensors.temperatures') }}</h3>
            <span class="text-11px text-ink-tertiary">{{ t('monitor.sensors.note') }}</span>
          </div>
          <div class="flex flex-col gap-8px">
            <div
              v-for="sensor in sortedSensors"
              :key="sensor.key"
              class="grid grid-cols-[120px_1fr_56px] items-center gap-10px text-12px"
            >
              <span class="truncate text-ink-secondary">{{ names.sensor(sensor) }}</span>
              <div class="h-6px overflow-hidden rounded-full bg-surface-inset">
                <div
                  class="h-full rounded-full transition-all duration-200"
                  :style="{
                    width: `${Math.min(100, Math.max(0, sensor.celsius))}%`,
                    background:
                      sensor.celsius >= 80
                        ? 'var(--on-status-danger)'
                        : sensor.celsius >= 65
                          ? 'var(--on-m-temp)'
                          : 'var(--on-m-disk)'
                  }"
                />
              </div>
              <span class="text-right font-600 tabular-nums text-ink-primary">{{ f.celsius(sensor.celsius) }}</span>
            </div>
          </div>
        </div>
      </div>

      <!-- Menu Bar Toggle for Current Device -->
      <div class="mt-auto pt-4px">
        <MenuBarItemSettings :module="device" />
      </div>
    </section>
  </div>
</template>
