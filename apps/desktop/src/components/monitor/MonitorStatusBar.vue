<script setup lang="ts">
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import { OnIcon } from '@opennavo/ui';
import type { ProcessInfo } from '@/ipc/bindings';
import { useAppLocale } from '@/composables/useAppLocale';
import { useMonitorStore } from '@/stores/monitor';
import { useSettingsStore } from '@/stores/settings';
import { useMonitorFormat } from './meta';

type IntervalMs = 1000 | 2000 | 5000;

const props = defineProps<{
  paused: boolean;
  listedRows: ProcessInfo[];
}>();

const emit = defineEmits<{
  'update:paused': [value: boolean];
}>();

const { t } = useI18n();
const { appLocale } = useAppLocale();
const store = useMonitorStore();
const settings = useSettingsStore();
const f = useMonitorFormat();

const processCount = computed(() => {
  const s = store.sample;
  if (!s) return 0;
  return s.processCount || s.processes?.length || 0;
});

const breakdown = computed(() => {
  const bd = store.sample?.cpuBreakdown;
  if (!bd || bd.usage < 0.01) return null;
  const listed = props.listedRows.reduce((sum, entry) => sum + entry.cpu, 0);
  const shown = props.listedRows.reduce((sum, entry) => sum + (entry.cpu >= 0.001 ? entry.count : 0), 0);
  const rest = Math.max(0, bd.readable - listed);
  const restCount = Math.max(0, bd.activeCount - shown);
  const finished = bd.finished;
  const other = bd.other;
  const total = Math.max(0.001, listed + rest + finished + other);
  const names = new Intl.ListFormat(appLocale.value, { type: 'conjunction' }).format(
    bd.finishedFrom.map(parent => parent.name)
  );
  return {
    listed,
    rest,
    restCount,
    finished,
    other,
    names,
    wListed: (listed / total) * 100,
    wRest: (rest / total) * 100,
    wFinished: (finished / total) * 100,
    wOther: (other / total) * 100,
    restPlusOther: rest + finished + other
  };
});

const thermalText = computed(() => {
  const parts: string[] = [];
  const sensors = store.sample?.sensors ?? [];
  if (sensors.length) {
    const hottest = Math.max(...sensors.map(s => s.celsius));
    parts.push(t('monitor.statusBar.hottest', { temp: f.celsius(hottest) }));
  }
  const fans = store.fans ?? [];
  if (fans.length) {
    const rpm = Math.round(fans.reduce((sum, fan) => sum + fan.rpm, 0) / fans.length);
    const manual = fans.some(fan => fan.mode === 'manual');
    parts.push(
      t('monitor.statusBar.fan', {
        rpm: f.rpm(rpm),
        mode: t(manual ? 'monitor.fans.manual' : 'monitor.fans.auto')
      })
    );
  }
  return parts.join(' · ');
});

const cadence = computed<number>(() => settings.value?.monitorIntervalMs ?? 2000);
function onCadenceChange(event: Event) {
  const val = Number((event.target as HTMLSelectElement).value) as IntervalMs;
  if (val === 1000 || val === 2000 || val === 5000) {
    void store.setMonitorSetting('monitorIntervalMs', val).catch(() => undefined);
  }
}
</script>

<template>
  <footer
    class="flex h-34px shrink-0 items-center justify-between gap-12px rounded-default border border-solid border-line-subtle bg-surface-sidebar px-14px text-11.5px text-ink-tertiary"
    data-testid="monitor-status-bar"
  >
    <div class="flex min-w-0 items-center gap-12px">
      <span class="whitespace-nowrap tabular-nums">
        {{ t('monitor.statusBar.processes', { count: f.count(processCount) }, { plural: processCount }) }}
      </span>

      <template v-if="breakdown">
        <span class="h-12px w-1px shrink-0 bg-line-subtle" />
        <div
          class="group/attrib relative inline-flex cursor-help items-center gap-7px rounded-[6px] px-7px py-2px transition-colors hover:bg-surface-raised hover:text-ink-primary"
          tabindex="0"
          data-testid="monitor-cpu-breakdown"
        >
          <span>{{ t('monitor.statusBar.cpuAttribution') }}</span>
          <span
            class="flex h-6px w-64px overflow-hidden rounded-[3px] bg-surface-inset"
            role="img"
            :aria-label="t('monitor.processes.breakdown.title')"
          >
            <i class="block h-full" :style="{ width: `${breakdown.wListed}%`, background: 'var(--on-m-cpu)' }" />
            <i
              class="block h-full opacity-45"
              :style="{ width: `${breakdown.wRest}%`, background: 'var(--on-m-cpu)' }"
            />
            <i class="block h-full" :style="{ width: `${breakdown.wFinished}%`, background: 'var(--on-m-temp)' }" />
            <i class="block h-full" :style="{ width: `${breakdown.wOther}%`, background: 'var(--on-text-tertiary)' }" />
          </span>
          <span class="hidden whitespace-nowrap tabular-nums xl:inline">
            {{
              t('monitor.statusBar.cpuAttributionSummary', {
                listed: f.percent(breakdown.listed),
                other: f.percent(breakdown.restPlusOther)
              })
            }}
          </span>

          <div
            class="pointer-events-none absolute bottom-[calc(100%+8px)] left-0 z-popover w-290px rounded-default border border-solid border-line-default bg-surface-popover px-12px py-10px text-ink-secondary opacity-0 shadow-popover transition-opacity duration-fast group-focus-within/attrib:pointer-events-auto group-focus-within/attrib:opacity-100 group-hover/attrib:pointer-events-auto group-hover/attrib:opacity-100"
          >
            <div class="mb-6px text-12px font-600 text-ink-primary">
              {{ t('monitor.processes.breakdown.title') }}
            </div>
            <ul class="m-0 list-none p-0">
              <li class="mt-4px flex items-center justify-between gap-8px text-11.5px">
                <span class="inline-flex items-center gap-6px">
                  <i class="block h-7px w-7px rounded-full" style="background: var(--on-m-cpu)" />
                  {{ t('monitor.statusBar.breakdownListed') }}
                </span>
                <b class="tabular-nums text-ink-primary">{{ f.percent(breakdown.listed) }}</b>
              </li>
              <li
                class="mt-4px flex items-center justify-between gap-8px text-11.5px"
                :title="t('monitor.processes.breakdown.hintRest')"
              >
                <span class="inline-flex items-center gap-6px">
                  <i class="block h-7px w-7px rounded-full opacity-45" style="background: var(--on-m-cpu)" />
                  {{
                    breakdown.restCount
                      ? t('monitor.processes.breakdown.rest', { count: breakdown.restCount })
                      : t('monitor.processes.breakdown.restAny')
                  }}
                </span>
                <b class="tabular-nums text-ink-primary">{{ f.percent(breakdown.rest) }}</b>
              </li>
              <li
                class="mt-4px flex items-center justify-between gap-8px text-11.5px"
                :title="t('monitor.processes.breakdown.hintFinished')"
              >
                <span class="inline-flex min-w-0 items-center gap-6px">
                  <i class="block h-7px w-7px shrink-0 rounded-full" style="background: var(--on-m-temp)" />
                  <span class="truncate">
                    {{ t('monitor.processes.breakdown.finished')
                    }}<template v-if="breakdown.names">
                      · {{ t('monitor.processes.breakdown.finishedFrom', { names: breakdown.names }) }}</template
                    >
                  </span>
                </span>
                <b class="shrink-0 tabular-nums text-ink-primary">{{ f.percent(breakdown.finished) }}</b>
              </li>
              <li
                class="mt-4px flex items-center justify-between gap-8px text-11.5px"
                :title="t('monitor.processes.breakdown.hintOther')"
              >
                <span class="inline-flex items-center gap-6px">
                  <i class="block h-7px w-7px rounded-full" style="background: var(--on-text-tertiary)" />
                  {{ t('monitor.processes.breakdown.other') }}
                </span>
                <b class="tabular-nums text-ink-primary">{{ f.percent(breakdown.other) }}</b>
              </li>
            </ul>
          </div>
        </div>
      </template>

      <template v-if="thermalText">
        <span class="hidden h-12px w-1px shrink-0 bg-line-subtle lg:block" />
        <span class="hidden truncate tabular-nums lg:inline">{{ thermalText }}</span>
      </template>
    </div>

    <div class="flex shrink-0 items-center gap-10px">
      <span class="hidden opacity-80 xl:inline">{{ t('monitor.statusBar.localOnly') }}</span>
      <span class="hidden h-12px w-1px bg-line-subtle xl:block" />
      <label class="inline-flex items-center gap-6px">
        <i
          class="block h-6px w-6px rounded-full"
          :class="paused ? 'bg-status-warning' : ''"
          :style="paused ? undefined : { background: 'var(--on-m-cpu)', boxShadow: '0 0 8px var(--on-m-cpu)' }"
        />
        <select
          :value="cadence"
          class="cursor-pointer rounded-[6px] border border-solid border-line-subtle bg-surface-card px-7px py-2px text-11.5px text-ink-primary outline-none focus-visible:shadow-focus-ring"
          :aria-label="t('monitor.settings.interval')"
          data-testid="monitor-cadence-select"
          @change="onCadenceChange"
        >
          <option :value="1000">{{ t('monitor.statusBar.refreshEvery', { count: 1 }) }}</option>
          <option :value="2000">{{ t('monitor.statusBar.refreshEvery', { count: 2 }) }}</option>
          <option :value="5000">{{ t('monitor.statusBar.refreshEvery', { count: 5 }) }}</option>
        </select>
      </label>
      <button
        type="button"
        class="inline-flex h-24px w-24px cursor-pointer items-center justify-center rounded-[6px] border border-solid border-transparent bg-transparent text-ink-secondary transition-colors hover:bg-surface-raised hover:text-ink-primary focus-visible:shadow-focus-ring focus-visible:outline-none"
        :title="paused ? t('monitor.statusBar.resume') : t('monitor.statusBar.pause')"
        :aria-label="paused ? t('monitor.statusBar.resume') : t('monitor.statusBar.pause')"
        data-testid="monitor-pause-btn"
        @click="emit('update:paused', !paused)"
      >
        <OnIcon :name="paused ? 'arrow-right' : 'circle-stop'" :size="13" />
      </button>
    </div>
  </footer>
</template>
