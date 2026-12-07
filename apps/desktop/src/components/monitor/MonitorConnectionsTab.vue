<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { OnAppIcon, OnSegmented } from '@opennavo/ui';
import type { ConnectionProtocol, ConnectionState, NetworkConnection } from '@/ipc/bindings';
import { useMonitorStore } from '@/stores/monitor';
import { NONE } from './meta';

export type ConnectionViewMode = 'flat' | 'app';

const props = withDefaults(
  defineProps<{
    viewMode: ConnectionViewMode;
    search: string;
    hideSystem: boolean;
    paused?: boolean;
    /** Exact PIDs to show after a jump from the process inspector; the search box text is only a label then. */
    pids?: number[] | null;
  }>(),
  { paused: false, pids: null }
);

const emit = defineEmits<{
  jumpProcess: [pid: number];
}>();

const { t } = useI18n();
const store = useMonitorStore();

const IPV6_TAG = 'v6';
const stateFilter = ref<'all' | 'listen' | 'established'>('all');
const protoFilter = ref<'all' | ConnectionProtocol>('all');

let pollTimer: ReturnType<typeof setInterval> | null = null;

onMounted(() => {
  if (!props.paused) void store.loadConnections().catch(() => undefined);
  pollTimer = setInterval(() => {
    if (!props.paused && document.visibilityState !== 'hidden') {
      void store.loadConnections().catch(() => undefined);
    }
  }, 3000);
});
watch(
  () => props.paused,
  (isPaused, wasPaused) => {
    if (wasPaused && !isPaused) {
      void store.loadConnections().catch(() => undefined);
    }
  }
);
onBeforeUnmount(() => {
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
});

const stateOptions = computed(() => [
  { value: 'all' as const, label: t('monitor.connections.stateAll') },
  { value: 'listen' as const, label: t('monitor.connections.stateListen') },
  { value: 'established' as const, label: t('monitor.connections.stateEstablished') }
]);

const protoOptions = computed(() => [
  { value: 'all' as const, label: t('monitor.connections.protoAll') },
  { value: 'tcp' as const, label: 'TCP' },
  { value: 'udp' as const, label: 'UDP' }
]);

const exactPids = computed(() => (props.pids?.length ? new Set(props.pids) : null));

const filtered = computed<NetworkConnection[]>(() => {
  const q = props.search.trim().toLowerCase();
  return store.connections.filter(c => {
    if (stateFilter.value !== 'all' && c.state !== stateFilter.value) return false;
    if (protoFilter.value !== 'all' && c.protocol !== protoFilter.value) return false;
    // A jump from the inspector already fixed the population; a text search could drop app-group helpers.
    if (exactPids.value) return exactPids.value.has(c.pid);
    if (props.hideSystem && c.kind === 'system' && !q) return false;
    if (q) {
      return (
        c.processName.toLowerCase().includes(q) ||
        String(c.pid).includes(q) ||
        String(c.localPort).includes(q) ||
        String(c.remotePort ?? '').includes(q) ||
        c.localAddr.toLowerCase().includes(q) ||
        (c.remoteAddr ?? '').toLowerCase().includes(q) ||
        (c.bundleId ?? '').toLowerCase().includes(q)
      );
    }
    return true;
  });
});

const grouped = computed(() => {
  const byApp = new Map<string, NetworkConnection[]>();
  for (const conn of filtered.value) {
    const bucket = byApp.get(conn.processName) ?? [];
    bucket.push(conn);
    byApp.set(conn.processName, bucket);
  }
  return [...byApp.entries()].map(([app, items]) => ({ app, items }));
});

const summaryCounts = computed(() => ({
  listen: filtered.value.filter(c => c.state === 'listen').length,
  established: filtered.value.filter(c => c.state === 'established').length,
  udp: filtered.value.filter(c => c.protocol === 'udp').length
}));

function stateDotStyle(state: ConnectionState) {
  if (state === 'listen') return { background: 'var(--on-m-cpu)' };
  if (state === 'established') return { background: 'var(--on-m-net)' };
  return { background: 'var(--on-text-tertiary)' };
}

function stateLabel(conn: NetworkConnection) {
  if (conn.protocol === 'udp') return t('monitor.connections.udpEndpoint');
  return t(`monitor.connections.states.${conn.state}`);
}
</script>

<template>
  <div class="flex min-h-0 flex-1 flex-col gap-10px" data-testid="monitor-connections">
    <div class="flex shrink-0 flex-wrap items-center justify-between gap-10px">
      <div class="flex flex-wrap items-center gap-8px">
        <OnSegmented
          v-model="stateFilter"
          :options="stateOptions"
          size="sm"
          :aria-label="t('monitor.connections.filterState')"
        />
        <OnSegmented
          v-model="protoFilter"
          :options="protoOptions"
          size="sm"
          :aria-label="t('monitor.connections.filterProto')"
        />
      </div>
      <span class="text-11.5px text-ink-tertiary">{{ t('monitor.connections.portSearchHint') }}</span>
    </div>

    <div
      class="flex min-h-0 flex-1 flex-col overflow-hidden rounded-panel border border-solid border-line-subtle bg-surface-card"
    >
      <div class="min-h-0 flex-1 overflow-auto">
        <table class="w-full table-fixed border-collapse">
          <colgroup>
            <col style="width: 24%" />
            <col style="width: 8%" />
            <col style="width: 9%" />
            <col style="width: 15%" />
            <col style="width: 10%" />
            <col style="width: 15%" />
            <col style="width: 9%" />
            <col style="width: 10%" />
          </colgroup>
          <thead class="sticky top-0 z-10 border-b border-b-solid border-line-subtle bg-surface-card">
            <tr>
              <th class="py-7px pl-14px pr-10px text-left text-11px font-500 text-ink-tertiary">
                {{ t('monitor.connections.colProcess') }}
              </th>
              <th class="px-10px py-7px text-right text-11px font-500 text-ink-tertiary">
                {{ t('monitor.table.colPid') }}
              </th>
              <th class="px-10px py-7px text-left text-11px font-500 text-ink-tertiary">
                {{ t('monitor.connections.colProto') }}
              </th>
              <th class="px-10px py-7px text-left text-11px font-500 text-ink-tertiary">
                {{ t('monitor.connections.colLocalAddr') }}
              </th>
              <th class="px-10px py-7px text-right text-11px font-500 text-ink-tertiary">
                {{ t('monitor.connections.colLocalPort') }}
              </th>
              <th class="px-10px py-7px text-left text-11px font-500 text-ink-tertiary">
                {{ t('monitor.connections.colRemoteAddr') }}
              </th>
              <th class="px-10px py-7px text-right text-11px font-500 text-ink-tertiary">
                {{ t('monitor.connections.colRemotePort') }}
              </th>
              <th class="px-10px py-7px text-left text-11px font-500 text-ink-tertiary">
                {{ t('monitor.connections.colState') }}
              </th>
            </tr>
          </thead>

          <tbody>
            <template v-if="viewMode === 'app'">
              <template v-for="group in grouped" :key="group.app">
                <tr
                  class="on-mon-group-app border-b border-b-solid border-line-subtle text-12px font-600 text-ink-secondary"
                >
                  <td colspan="8" class="h-31px pl-12px pr-10px">
                    <div class="flex items-center gap-7px">
                      <i class="block h-7px w-7px rounded-[2px]" style="background: var(--on-m-net)" />
                      <span>{{ group.app }}</span>
                      <span class="rounded-full bg-surface-raised px-6px text-10.5px leading-16px tabular-nums">
                        {{ group.items.length }}
                      </span>
                    </div>
                  </td>
                </tr>
                <tr
                  v-for="(conn, idx) in group.items"
                  :key="`${conn.pid}-${conn.localPort}-${conn.remotePort ?? 0}-${idx}`"
                  class="on-mon-proc-row cursor-pointer text-12.5px"
                  :title="t('monitor.connections.doubleClickHint')"
                  @dblclick="emit('jumpProcess', conn.pid)"
                >
                  <td class="h-34px overflow-hidden text-ellipsis whitespace-nowrap pl-14px pr-10px">
                    <div class="flex min-w-0 items-center gap-8px">
                      <OnAppIcon
                        kind="cask"
                        :token="conn.bundleId ?? conn.processName"
                        :name="conn.processName"
                        :size="20"
                      />
                      <span class="truncate font-500 text-ink-primary">{{ conn.processName }}</span>
                    </div>
                  </td>
                  <td class="h-34px px-10px text-right font-mono text-11.5px tabular-nums text-ink-tertiary">
                    {{ conn.pid }}
                  </td>
                  <td class="h-34px px-10px font-mono text-11.5px uppercase text-ink-secondary">
                    {{ conn.protocol }}
                    <span
                      v-if="conn.ipv6"
                      class="ml-4px rounded-[4px] border border-solid border-line-default px-4px text-9.5px text-ink-tertiary"
                    >
                      {{ IPV6_TAG }}
                    </span>
                  </td>
                  <td
                    class="h-34px overflow-hidden text-ellipsis whitespace-nowrap px-10px font-mono text-12px text-ink-primary"
                  >
                    {{ conn.localAddr }}
                  </td>
                  <td class="h-34px px-10px text-right font-mono font-500 tabular-nums text-ink-primary">
                    {{ conn.localPort }}
                  </td>
                  <td
                    class="h-34px overflow-hidden text-ellipsis whitespace-nowrap px-10px font-mono text-11.5px text-ink-tertiary"
                  >
                    {{ conn.remoteAddr ?? NONE }}
                  </td>
                  <td class="h-34px px-10px text-right font-mono tabular-nums text-ink-tertiary">
                    {{ conn.remotePort ?? NONE }}
                  </td>
                  <td class="h-34px whitespace-nowrap px-10px text-12px text-ink-secondary">
                    <i class="mr-6px inline-block h-7px w-7px rounded-full" :style="stateDotStyle(conn.state)" />
                    {{ stateLabel(conn) }}
                  </td>
                </tr>
              </template>
            </template>

            <template v-else>
              <tr
                v-for="(conn, idx) in filtered"
                :key="`${conn.pid}-${conn.localPort}-${conn.remotePort ?? 0}-${idx}`"
                class="on-mon-proc-row cursor-pointer text-12.5px"
                :title="t('monitor.connections.doubleClickHint')"
                @dblclick="emit('jumpProcess', conn.pid)"
              >
                <td class="h-34px overflow-hidden text-ellipsis whitespace-nowrap pl-14px pr-10px">
                  <div class="flex min-w-0 items-center gap-8px">
                    <OnAppIcon
                      kind="cask"
                      :token="conn.bundleId ?? conn.processName"
                      :name="conn.processName"
                      :size="20"
                    />
                    <span class="truncate font-500 text-ink-primary">{{ conn.processName }}</span>
                  </div>
                </td>
                <td class="h-34px px-10px text-right font-mono text-11.5px tabular-nums text-ink-tertiary">
                  {{ conn.pid }}
                </td>
                <td class="h-34px px-10px font-mono text-11.5px uppercase text-ink-secondary">
                  {{ conn.protocol }}
                  <span
                    v-if="conn.ipv6"
                    class="ml-4px rounded-[4px] border border-solid border-line-default px-4px text-9.5px text-ink-tertiary"
                  >
                    {{ IPV6_TAG }}
                  </span>
                </td>
                <td
                  class="h-34px overflow-hidden text-ellipsis whitespace-nowrap px-10px font-mono text-12px text-ink-primary"
                >
                  {{ conn.localAddr }}
                </td>
                <td class="h-34px px-10px text-right font-mono font-500 tabular-nums text-ink-primary">
                  {{ conn.localPort }}
                </td>
                <td
                  class="h-34px overflow-hidden text-ellipsis whitespace-nowrap px-10px font-mono text-11.5px text-ink-tertiary"
                >
                  {{ conn.remoteAddr ?? NONE }}
                </td>
                <td class="h-34px px-10px text-right font-mono tabular-nums text-ink-tertiary">
                  {{ conn.remotePort ?? NONE }}
                </td>
                <td class="h-34px whitespace-nowrap px-10px text-12px text-ink-secondary">
                  <i class="mr-6px inline-block h-7px w-7px rounded-full" :style="stateDotStyle(conn.state)" />
                  {{ stateLabel(conn) }}
                </td>
              </tr>
            </template>

            <tr v-if="!filtered.length">
              <td colspan="8" class="px-16px py-28px text-center text-12.5px text-ink-tertiary">
                {{ store.connectionsLoading ? t('monitor.waiting') : t('monitor.connections.empty') }}
              </td>
            </tr>
          </tbody>
        </table>
      </div>

      <div
        class="flex shrink-0 items-center justify-between gap-10px border-t border-t-solid border-line-subtle bg-surface-card-alt px-14px py-5px text-11.5px text-ink-tertiary"
      >
        <span class="tabular-nums">
          {{ t('monitor.connections.summary', summaryCounts) }}
        </span>
        <span>{{ t('monitor.connections.doubleClickHint') }}</span>
      </div>
    </div>
  </div>
</template>
