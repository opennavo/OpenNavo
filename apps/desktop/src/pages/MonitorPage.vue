<script setup lang="ts">
import '@/components/monitor/monitor.css';
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { useRoute, useRouter } from 'vue-router';
import { OnButton, OnChip, OnIcon, OnSegmented, OnTabs } from '@opennavo/ui';
import type { HealthIssue } from '@/ipc/bindings';
import PermissionGate from '@/components/permissions/PermissionGate.vue';
import MonitorConnectionsTab from '@/components/monitor/MonitorConnectionsTab.vue';
import type { ConnectionViewMode } from '@/components/monitor/MonitorConnectionsTab.vue';
import MonitorHistoryTab from '@/components/monitor/MonitorHistoryTab.vue';
import type { HistoryMode } from '@/components/monitor/MonitorHistoryTab.vue';
import MonitorOverviewStrip from '@/components/monitor/MonitorOverviewStrip.vue';
import MonitorPerformanceTab from '@/components/monitor/MonitorPerformanceTab.vue';
import MonitorProcessTable from '@/components/monitor/MonitorProcessTable.vue';
import type { ProcessSortKey, ProcessViewMode } from '@/components/monitor/MonitorProcessTable.vue';
import MonitorStatusBar from '@/components/monitor/MonitorStatusBar.vue';
import { useMonitorFormat } from '@/components/monitor/meta';
import { PROCESS_VIEW_KEY } from '@/components/monitor/useProcessView';
import type { MonitorRange } from '@/components/monitor/useModuleView';
import { MODULES, useMonitorStore } from '@/stores/monitor';
import type { DisplayModule } from '@/stores/monitor';
import { usePermissionGateStore } from '@/stores/permissionGate';
import { usePermissionsStore } from '@/stores/permissions';

export type MonitorTab = 'processes' | 'performance' | 'history' | 'connections';

// Computer monitoring (Argus-inspired 4-tab workspace): Processes, Performance, History Time-Travel, Connections & Ports.
const { t } = useI18n();
const route = useRoute();
const router = useRouter();
const store = useMonitorStore();
const permissions = usePermissionsStore();
const gate = usePermissionGateStore();
const f = useMonitorFormat();

const tab = ref<MonitorTab>('processes');
const perfDevice = ref<DisplayModule>('cpu');
const perfRange = ref<MonitorRange>('minute');
const historyMode = ref<HistoryMode>('moment');
const TREE_VIEW_KEY = 'opennavo.monitor.processTree';

function readSavedProcView(): ProcessViewMode {
  try {
    if (localStorage.getItem(TREE_VIEW_KEY) === '1') return 'tree';
    const saved = localStorage.getItem(PROCESS_VIEW_KEY);
    if (saved === 'process') return 'flat';
    if (saved === 'app') return 'app';
  } catch {
    // ignore storage errors
  }
  return 'app';
}

const procView = ref<ProcessViewMode>(readSavedProcView());
watch(procView, next => {
  try {
    if (next === 'tree') {
      // Keep the shared `opennavo.monitor.processView` key strictly two-state ('app' | 'process') for TrayMonitorPage.
      localStorage.setItem(TREE_VIEW_KEY, '1');
    } else {
      localStorage.removeItem(TREE_VIEW_KEY);
      localStorage.setItem(PROCESS_VIEW_KEY, next === 'flat' ? 'process' : 'app');
    }
  } catch {
    // ignore storage errors
  }
});
function onStorageView(event: StorageEvent) {
  if (event.key !== PROCESS_VIEW_KEY) return;
  try {
    localStorage.removeItem(TREE_VIEW_KEY);
  } catch {
    // ignore storage errors
  }
  procView.value = readSavedProcView();
}
const hideSystem = ref(true);
const inspectorOpen = ref(true);
const selectedPid = ref<number | null>(null);
const sortKey = ref<ProcessSortKey>('cpu');
const sortDir = ref<'asc' | 'desc'>('desc');
const connView = ref<ConnectionViewMode>('flat');
const search = ref('');
/** Exact PIDs from a process-inspector jump; cleared as soon as the user edits the search box. */
const connPids = ref<number[] | null>(null);
const paused = ref(false);
watch(paused, next => store.setPaused(next));
const searchInputRef = ref<HTMLInputElement | null>(null);

/** Validate ?detail=<module> for both the Performance tab and the permission prompt. */
const moduleOf = (value: unknown): DisplayModule | null =>
  typeof value === 'string' && (MODULES as readonly string[]).includes(value) ? (value as DisplayModule) : null;
const requested = computed(() => moduleOf(route.query.detail));
const activeDetail = computed<DisplayModule | null>(() => (gate.ready ? requested.value : null));

let prompted: DisplayModule | null = null;
watch(
  [requested, () => permissions.status, () => gate.ready],
  ([module, status, ready]) => {
    if (!module) prompted = null;
    if (!module || ready) return;
    if (!status || prompted === module) return;
    prompted = module;
    gate.show('monitor', true);
  },
  { immediate: true }
);

watch(
  activeDetail,
  (mod, prev) => {
    if (mod) {
      perfDevice.value = mod;
      tab.value = 'performance';
    } else if (prev && tab.value === 'performance') {
      tab.value = 'processes';
    }
  },
  { immediate: true }
);

watch(
  () => store.modules,
  mods => {
    if (mods.length && !mods.includes(perfDevice.value)) {
      perfDevice.value = mods[0]!;
    }
  },
  { immediate: true }
);

const subtitle = computed(() => {
  const system = store.system;
  if (!system) return gate.ready ? t('monitor.subtitleLoading') : undefined;
  return t('monitor.subtitle', {
    model: system.modelName,
    chip: system.chip,
    memory: f.bytes(system.memoryBytes),
    os: system.osVersion,
    uptime: f.span(Math.max(0, ((store.sample?.at ?? Date.now()) - system.bootedAt) / 1000))
  });
});

watch(
  () => gate.ready,
  ready => {
    if (ready) {
      void store.subscribe('page', [...MODULES]).catch(() => undefined);
      void store.loadConnections().catch(() => undefined);
    } else {
      // Losing permission removes the pause control: never resume authorized monitoring frozen.
      paused.value = false;
      store.setPaused(false);
      connPids.value = null;
      void store
        .unsubscribe('page')
        .then(() => store.loadAvailable())
        .catch(() => undefined);
    }
  },
  { immediate: true }
);
onBeforeUnmount(() => {
  // Drop the page outlet before clearing pause, so a stale buffer is discarded instead of replayed.
  void store.unsubscribe('page');
  store.setPaused(false);
  store.connections = [];
});

// Health summary (compact pill when Good; expandable banner when attention/critical or info issues exist)
const health = computed(() => store.sample?.health ?? null);
const healthIssues = computed(() => health.value?.issues ?? []);
const alertIssues = computed(() => healthIssues.value.filter(issue => issue.level !== 'info'));
const fansAvailable = computed(() => store.available.includes('fans'));

function issueText(issue: HealthIssue) {
  switch (issue.key) {
    case 'cpu_busy':
      return t('monitor.health.issues.cpuBusy');
    case 'memory_pressure':
      return issue.level === 'critical'
        ? t('monitor.health.issues.memoryCritical')
        : t('monitor.health.issues.memoryPressure');
    case 'disk_low':
      return t('monitor.health.issues.diskLow', { size: f.bytes(issue.value) });
    case 'battery_health':
      return t('monitor.health.issues.batteryHealth', { percent: f.percent(issue.value) });
    case 'battery_hot':
      return t('monitor.health.issues.batteryHot', { temp: f.celsius(issue.value) });
    case 'temperature':
      return t('monitor.health.issues.temperature', { temp: f.celsius(issue.value) });
    case 'disk_smart':
      return t('monitor.health.issues.diskSmart', { name: issue.subject ?? t('monitor.modules.disk') });
    case 'uptime': {
      const days = Math.round(issue.value ?? 0);
      return t('monitor.health.issues.uptime', { count: days }, { plural: days });
    }
  }
  return '';
}

const cleanup = () => void router.push('/cleanup');
const openFirewall = () => void router.push('/firewall');

function issueActions(issue: HealthIssue) {
  switch (issue.key) {
    case 'cpu_busy':
      return [{ key: 'cpu', label: t('monitor.health.actions.processes'), run: () => focusProcesses('cpu') }];
    case 'memory_pressure':
      return [{ key: 'memory', label: t('monitor.health.actions.processes'), run: () => focusProcesses('memory') }];
    case 'disk_low':
      return [{ key: 'cleanup', label: t('monitor.health.actions.cleanup'), run: cleanup }];
    case 'disk_smart':
      return [
        {
          key: 'disk',
          label: t('monitor.detail.open', { name: t('monitor.modules.disk') }),
          run: () => openDevice('disk')
        }
      ];
    case 'temperature':
      return [
        { key: 'cpu', label: t('monitor.health.actions.processes'), run: () => focusProcesses('cpu') },
        ...(fansAvailable.value
          ? [{ key: 'fans', label: t('monitor.health.actions.fans'), run: () => openDevice('sensors') }]
          : [])
      ];
  }
  return [];
}

function openDevice(mod: DisplayModule) {
  perfDevice.value = mod;
  tab.value = 'performance';
  void router.replace({ query: { ...route.query, detail: mod } });
}

function onTabChange(next: MonitorTab) {
  tab.value = next;
  // The exact-PID jump applies to one visit of the Connections tab; leaving it restores the full list.
  if (next !== 'connections') connPids.value = null;
  if (next !== 'performance' && route.query.detail) {
    const query = { ...route.query };
    delete query.detail;
    void router.replace({ query });
  }
  if (next === 'history') void store.loadTrend().catch(() => undefined);
}

function focusProcesses(nextSort: 'cpu' | 'memory') {
  sortKey.value = nextSort;
  sortDir.value = 'desc';
  onTabChange('processes');
}

function jumpToProcess(pid: number) {
  const target = store.sample?.processes?.find(p => p.pid === pid);
  if (target?.kind === 'system' && hideSystem.value) {
    hideSystem.value = false;
  }
  search.value = '';
  selectedPid.value = pid;
  inspectorOpen.value = true;
  onTabChange('processes');
}

function jumpToConnections(jump?: { query?: string; pids?: number[] }) {
  connPids.value = jump?.pids?.length ? [...jump.pids] : null;
  search.value = jump?.query ?? '';
  onTabChange('connections');
}

/** Typing in the shared search box abandons an exact-PID jump. */
function onSearchInput() {
  connPids.value = null;
}

function clearSearch() {
  search.value = '';
  connPids.value = null;
}

const processTabCount = computed(() =>
  gate.ready ? store.sample?.processCount || store.sample?.processes?.length || undefined : undefined
);
const connectionTabCount = computed(() =>
  gate.ready && store.connections.length ? store.connections.length : undefined
);

const tabItems = computed(() => [
  { value: 'processes' as const, label: t('monitor.tabs.processes'), count: processTabCount.value },
  { value: 'performance' as const, label: t('monitor.tabs.performance') },
  { value: 'history' as const, label: t('monitor.tabs.history') },
  { value: 'connections' as const, label: t('monitor.tabs.connections'), count: connectionTabCount.value }
]);

const procViewOptions = computed(() => [
  { value: 'app' as const, label: t('monitor.table.viewApp') },
  { value: 'tree' as const, label: t('monitor.table.viewTree') },
  { value: 'flat' as const, label: t('monitor.table.viewFlat') }
]);

const historyModeOptions = computed(() => [
  { value: 'moment' as const, label: t('monitor.history.modeMoment') },
  { value: 'range' as const, label: t('monitor.history.modeRange') }
]);

const connViewOptions = computed(() => [
  { value: 'flat' as const, label: t('monitor.table.viewFlat') },
  { value: 'app' as const, label: t('monitor.table.viewApp') }
]);

const listedRowsForBreakdown = computed(() =>
  procView.value === 'app'
    ? (store.sample?.processGroups ?? store.sample?.processes ?? [])
    : (store.sample?.processes ?? [])
);

function onKeydown(event: KeyboardEvent) {
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'f') {
    if (tab.value === 'processes' || tab.value === 'connections') {
      event.preventDefault();
      searchInputRef.value?.focus();
      searchInputRef.value?.select();
    }
    return;
  }
  if ((event.metaKey || event.ctrlKey) && ['1', '2', '3', '4'].includes(event.key)) {
    event.preventDefault();
    const order: MonitorTab[] = ['processes', 'performance', 'history', 'connections'];
    onTabChange(order[Number(event.key) - 1]!);
  }
}

onMounted(() => {
  window.addEventListener('keydown', onKeydown);
  window.addEventListener('storage', onStorageView);
});
onBeforeUnmount(() => {
  window.removeEventListener('keydown', onKeydown);
  window.removeEventListener('storage', onStorageView);
});
</script>

<template>
  <div class="relative flex h-[calc(100vh-88px)] min-h-560px flex-col gap-10px">
    <PermissionGate feature="monitor">
      <template #header>
        <header class="flex shrink-0 flex-wrap items-center justify-between gap-12px pt-2px">
          <div class="min-w-0 flex-1">
            <div class="flex flex-wrap items-baseline gap-x-10px gap-y-2px">
              <h1 class="m-0 text-19px font-650 tracking-[-0.02em] text-ink-primary">{{ t('monitor.title') }}</h1>
              <span v-if="subtitle" class="truncate text-12px text-ink-tertiary">{{ subtitle }}</span>
            </div>
          </div>

          <div class="flex shrink-0 items-center gap-8px">
            <!-- Compact Inline Health Pill -->
            <div
              v-if="gate.ready && health"
              class="inline-flex h-28px items-center gap-6px rounded-full border border-solid px-10px text-12px font-500"
              :class="
                alertIssues.length
                  ? health.level === 'critical'
                    ? 'border-status-danger-border bg-status-danger-subtle text-status-danger'
                    : 'border-status-warning-border bg-status-warning-subtle text-status-warning'
                  : 'border-status-success-border bg-status-success-subtle text-status-success'
              "
              role="status"
              data-testid="monitor-health-pill"
            >
              <span class="h-7px w-7px rounded-full bg-current" />
              <span>
                <template v-if="alertIssues.length">
                  {{
                    health.level === 'critical'
                      ? t('monitor.health.critical', { count: alertIssues.length }, { plural: alertIssues.length })
                      : t('monitor.health.attention', { count: alertIssues.length }, { plural: alertIssues.length })
                  }}
                </template>
                <template v-else>
                  {{ t('monitor.health.good') }} ·
                  {{
                    store.available.includes('battery')
                      ? t('monitor.health.goodBody')
                      : t('monitor.health.goodBodyNoBattery')
                  }}
                </template>
              </span>
            </div>

            <OnButton variant="secondary" size="sm" icon="sliders-horizontal" @click="router.push('/settings/monitor')">
              {{ t('monitor.menuBarButton', { count: store.menuBarCount }, { plural: store.menuBarCount }) }}
            </OnButton>
          </div>
        </header>
      </template>

      <!-- Expandable Health Alert / Info Strip -->
      <section
        v-if="gate.ready && health && healthIssues.length"
        class="flex shrink-0 items-start gap-10px rounded-default border border-solid px-12px py-8px text-12.5px text-ink-secondary"
        :class="
          alertIssues.length
            ? health.level === 'critical'
              ? 'border-status-danger-border bg-status-danger-subtle'
              : 'border-status-warning-border bg-status-warning-subtle'
            : 'border-line-subtle bg-surface-card-alt'
        "
        role="status"
        data-testid="monitor-health"
      >
        <OnIcon
          :name="alertIssues.length ? 'triangle-alert' : 'info'"
          :size="15"
          class="mt-2px shrink-0"
          :class="
            alertIssues.length
              ? health.level === 'critical'
                ? 'text-status-danger'
                : 'text-status-warning'
              : 'text-status-info'
          "
        />
        <div class="flex min-w-0 flex-1 flex-wrap items-center gap-x-10px gap-y-4px">
          <b v-if="alertIssues.length" class="text-ink-primary">
            {{
              health.level === 'critical'
                ? t('monitor.health.critical', { count: alertIssues.length }, { plural: alertIssues.length })
                : t('monitor.health.attention', { count: alertIssues.length }, { plural: alertIssues.length })
            }}
          </b>
          <div v-for="issue in healthIssues" :key="issue.key" class="inline-flex flex-wrap items-center gap-6px">
            <span>· {{ issueText(issue) }}</span>
            <OnButton
              v-for="action in issueActions(issue)"
              :key="action.key"
              variant="secondary"
              size="xs"
              @click="action.run()"
            >
              {{ action.label }}
            </OnButton>
          </div>
        </div>
      </section>

      <!-- Sub-Navigation Tabs + Contextual Controls -->
      <div
        class="flex shrink-0 flex-wrap items-end justify-between gap-10px border-b border-b-solid border-line-subtle"
      >
        <OnTabs
          :model-value="tab"
          :items="tabItems"
          :aria-label="t('monitor.title')"
          class="border-b-0"
          @update:model-value="onTabChange"
        />

        <div class="flex flex-wrap items-center gap-6px pb-6px">
          <!-- Inline Monitor Search (Processes & Connections) -->
          <div
            v-if="tab === 'processes' || tab === 'connections'"
            class="flex h-28px w-220px items-center gap-6px rounded-[8px] border border-solid border-line-default bg-surface-card px-8px transition-colors focus-within:border-brand-coral"
          >
            <OnIcon name="search" :size="13" class="shrink-0 text-ink-tertiary" />
            <input
              ref="searchInputRef"
              v-model="search"
              type="text"
              class="min-w-0 flex-1 border-none bg-transparent text-12px text-ink-primary outline-none placeholder:text-ink-tertiary"
              :placeholder="t('monitor.searchPlaceholder')"
              :aria-label="t('monitor.searchPlaceholder')"
              data-testid="monitor-search"
              @input="onSearchInput"
            />
            <button
              v-if="search"
              type="button"
              class="inline-flex cursor-pointer border-none bg-transparent p-0 text-ink-tertiary hover:text-ink-primary"
              :aria-label="t('monitor.clearSearch')"
              @click="clearSearch"
            >
              <OnIcon name="x" :size="12" />
            </button>
          </div>

          <!-- Contextual Controls: Processes -->
          <template v-if="tab === 'processes'">
            <OnSegmented
              v-model="procView"
              :options="procViewOptions"
              size="sm"
              :aria-label="t('monitor.processes.view')"
              data-testid="monitor-process-view"
            />
            <button
              type="button"
              class="inline-flex h-28px w-28px cursor-pointer items-center justify-center rounded-[7px] border border-solid transition-colors"
              :class="
                hideSystem
                  ? 'border-line-default bg-surface-raised text-ink-primary'
                  : 'border-transparent bg-transparent text-ink-secondary hover:bg-surface-raised hover:text-ink-primary'
              "
              :title="hideSystem ? t('monitor.table.showSystem') : t('monitor.table.hideSystem')"
              :aria-label="hideSystem ? t('monitor.table.showSystem') : t('monitor.table.hideSystem')"
              :aria-pressed="hideSystem"
              data-testid="monitor-hide-system"
              @click="hideSystem = !hideSystem"
            >
              <OnIcon name="list-filter" :size="14" />
            </button>
            <button
              type="button"
              class="inline-flex h-28px w-28px cursor-pointer items-center justify-center rounded-[7px] border border-solid transition-colors"
              :class="
                inspectorOpen
                  ? 'border-line-default bg-surface-raised text-ink-primary'
                  : 'border-transparent bg-transparent text-ink-secondary hover:bg-surface-raised hover:text-ink-primary'
              "
              :title="t('monitor.inspector.toggle')"
              :aria-label="t('monitor.inspector.toggle')"
              :aria-pressed="inspectorOpen"
              data-testid="monitor-toggle-inspector"
              @click="inspectorOpen = !inspectorOpen"
            >
              <OnIcon name="panel-top" :size="14" />
            </button>
          </template>

          <!-- Contextual Controls: History -->
          <template v-else-if="tab === 'history'">
            <OnChip tone="success">{{ t('monitor.history.recordingBadge') }}</OnChip>
            <OnSegmented
              v-model="historyMode"
              :options="historyModeOptions"
              size="sm"
              :aria-label="t('monitor.history.modeLabel')"
            />
          </template>

          <!-- Contextual Controls: Connections -->
          <template v-else-if="tab === 'connections'">
            <OnSegmented
              v-model="connView"
              :options="connViewOptions"
              size="sm"
              :aria-label="t('monitor.processes.view')"
            />
            <OnButton variant="secondary" size="sm" icon-right="arrow-right" @click="openFirewall">
              {{ t('monitor.connections.firewallRules') }}
            </OnButton>
          </template>
        </div>
      </div>

      <!-- TAB 1: PROCESSES -->
      <div v-if="tab === 'processes'" class="flex min-h-0 flex-1 flex-col gap-10px">
        <MonitorOverviewStrip :paused="paused" :preview="!gate.ready" @select="openDevice" />
        <MonitorProcessTable
          v-if="gate.ready"
          v-model:sort-key="sortKey"
          v-model:sort-dir="sortDir"
          v-model:selected-pid="selectedPid"
          v-model:inspector-open="inspectorOpen"
          :view-mode="procView"
          :hide-system="hideSystem"
          :search="search"
          :paused="paused"
          :waiting="gate.ready"
          @select-device="openDevice"
          @jump-connections="jumpToConnections"
        />
      </div>

      <!-- TAB 2: PERFORMANCE -->
      <MonitorPerformanceTab
        v-else-if="tab === 'performance' && gate.ready"
        v-model:range="perfRange"
        :device="perfDevice"
        :paused="paused"
        @update:device="openDevice"
        @cleanup="cleanup"
        @jump-connections="jumpToConnections()"
      />

      <!-- TAB 3: HISTORY TIME-TRAVEL -->
      <MonitorHistoryTab v-else-if="tab === 'history' && gate.ready" :mode="historyMode" />

      <!-- TAB 4: CONNECTIONS & PORTS -->
      <MonitorConnectionsTab
        v-else-if="tab === 'connections' && gate.ready"
        :view-mode="connView"
        :search="search"
        :hide-system="hideSystem"
        :paused="paused"
        :pids="connPids"
        @jump-process="jumpToProcess"
      />

      <!-- Bottom Status Bar -->
      <MonitorStatusBar v-if="gate.ready" v-model:paused="paused" :listed-rows="listedRowsForBreakdown" />
    </PermissionGate>
  </div>
</template>
