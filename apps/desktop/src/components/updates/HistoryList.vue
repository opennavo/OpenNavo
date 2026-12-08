<script setup lang="ts">
import { updateErrorKey } from '@/ipc/updateErrors';
import { computed, ref, watch } from 'vue';
import { useRouter } from 'vue-router';
import { useI18n } from 'vue-i18n';
import { formatDate, formatDuration, formatTime, formatVersionChange } from '@opennavo/shared';
import { OnAppIcon, OnButton, OnChip, OnIcon, OnLogViewer, OnModal } from '@opennavo/ui';
import type { Task } from '@/ipc/bindings';
import { commands, unwrap } from '@/ipc/client';
import { useAppLocale } from '@/composables/useAppLocale';
import { usePackageIdentity } from '@/composables/usePackageIdentity';
import { usePackageState } from '@/composables/usePackageState';
import { useToasts } from '@/composables/useToasts';
import { useUninstallUndo } from '@/composables/useUninstallUndo';
import { useLocalAppsStore, useTasksStore } from '@/stores';
import { useSecurityStore } from '@/stores/security';
import { useUpdatesStore } from '@/stores/updates';
import { isDeferredUpdate } from '@/stores/runningApps';
import { recheckRoute } from '@/stores/permissionPrompt';

// Local history (mockup 05, 06 §8: completed tasks), grouped by day; failures show reasons, logs, and retry (trigger=retry).
const props = defineProps<{ tasks: readonly Task[] }>();

const { t, te } = useI18n();
const { appLocale } = useAppLocale();
const { taskIcon, taskName } = usePackageIdentity();
const { errorText } = usePackageState();
const queue = useTasksStore();
const security = useSecurityStore();
const updates = useUpdatesStore();
const localApps = useLocalAppsStore();
const router = useRouter();
const toasts = useToasts();
const { undo, purge } = useUninstallUndo();

// Uninstall and clean-up runs that moved files to the Trash stay reversible here, also after a restart.
const settled = ref(new Set<string>());
const reversible = (task: Task) =>
  (task.op === 'uninstall' || task.op === 'clean') && task.outcome?.restorable === true && !settled.value.has(task.id);
async function reverse(task: Task, action: 'undo' | 'purge') {
  if (await (action === 'undo' ? undo([task.id]) : purge([task.id])))
    settled.value = new Set([...settled.value, task.id]);
}

interface HistoryRowView {
  task: Task;
  timeText: string;
  icon: ReturnType<typeof taskIcon>;
  titleText: string;
  metaText: string;
  deferred: boolean;
  failedOrDeferred: boolean;
  failureText: string | null;
  scan: { text: string; danger: boolean } | null;
  isReversible: boolean;
  hasRecheck: boolean;
  canRollback: boolean;
}

/** Clean Up runs and uninstalled apps fall back to the op or the name recorded with the task. */
function title(task: Task): string {
  return taskName(task) || t(`tasks.ops.${task.op}`);
}

function meta(task: Task): string {
  const parts: string[] = [];
  if (task.fromVersion && task.toVersion) parts.push(formatVersionChange(task.fromVersion, task.toVersion));
  else if (task.toVersion) parts.push(task.toVersion);
  if (task.op !== 'upgrade') parts.push(t(`tasks.ops.${task.op}`));
  parts.push(t(`tasks.triggers.${task.trigger}`));
  if (task.startedAt && task.finishedAt)
    parts.push(formatDuration((task.finishedAt - task.startedAt) / 1000, { locale: appLocale.value }));
  return parts.join(' · ');
}

function failure(task: Task, deferred = isDeferredUpdate(task), taskTitle?: string): string | null {
  if ((task.state !== 'failed' && !deferred) || !task.error) return null;
  // The shared running-app texts speak of an update being put off.
  if (task.op === 'rollback' && ['E_APP_RUNNING', 'E_APP_QUIT_FAILED'].includes(task.error.code))
    return t('updates.rollback.notQuit', { name: taskTitle ?? title(task) });
  const key = updateErrorKey(task.error);
  return te(key) ? t(key) : task.error.message;
}

// Homebrew installs and updates scanned before installing (S2) say what the scan covered. Downloads made later during
// the install are outside it, as Settings explains; a missing database is the setting's concern, not each row's.
const scannable = (task: Task) =>
  (task.op === 'install' || task.op === 'upgrade') && (task.target?.kind === 'formula' || task.target?.kind === 'cask');
watch(
  () =>
    props.tasks
      .filter(scannable)
      .slice(0, 30)
      .map(task => task.id),
  ids => void security.loadInstallScans(ids),
  { immediate: true }
);
function scanLine(task: Task): { text: string; danger: boolean } | null {
  const result = security.installScans.get(task.id);
  if (result?.state === 'threat')
    return { text: t('security.installScan.threat', { names: result.threats.join(' · ') }), danger: true };
  if (result?.state === 'clean')
    return {
      text: t('security.installScan.clean', { count: result.filesScanned }, { plural: result.filesScanned }),
      danger: false
    };
  const reason = result?.state === 'skipped' ? result.avSkipped : null;
  if (!result || !reason || reason === 'no_database' || reason === 'no_consent') return null;
  const named = { count: result.filesScanned, reason: t(`security.avSkipped.${reason}`) };
  // Most of an installer can be scanned while one encrypted or oversized file inside it is not.
  return {
    text: result.filesScanned
      ? t('security.installScan.skippedPartial', named, { plural: result.filesScanned })
      : t('security.installScan.skipped', named),
    danger: false
  };
}

const groups = computed(() => {
  const loc = appLocale.value;
  const now = new Date();
  const y = now.getFullYear();
  const m = now.getMonth();
  const day = now.getDate();
  const todayStart = new Date(y, m, day).getTime();
  const yesterdayStart = new Date(y, m, day - 1).getTime();
  const tomorrowStart = new Date(y, m, day + 1).getTime();
  let todayLabel: string | null = null;
  let yesterdayLabel: string | null = null;
  let cachedDayStart = 0;
  let cachedDayEnd = 0;
  let cachedDayLabel = '';

  const labelFor = (at: number): string => {
    if (at >= todayStart && at < tomorrowStart) {
      todayLabel ??= t('updates.history.today', { date: formatDate(at, { locale: loc }) });
      return todayLabel;
    }
    if (at >= yesterdayStart && at < todayStart) {
      yesterdayLabel ??= t('updates.history.yesterday', { date: formatDate(at, { locale: loc }) });
      return yesterdayLabel;
    }
    if (at >= cachedDayStart && at < cachedDayEnd) return cachedDayLabel;
    const d = new Date(at);
    const cy = d.getFullYear();
    const cm = d.getMonth();
    const cd = d.getDate();
    cachedDayStart = new Date(cy, cm, cd).getTime();
    cachedDayEnd = new Date(cy, cm, cd + 1).getTime();
    const rawDate = formatDate(at, { locale: loc });
    cachedDayLabel = at >= todayStart ? t('updates.history.today', { date: rawDate }) : rawDate;
    return cachedDayLabel;
  };

  const map = new Map<string, HistoryRowView[]>();
  const rollbackSet = updates.rollbackable;
  for (const task of props.tasks) {
    const at = task.finishedAt ?? task.createdAt;
    const label = labelFor(at);
    const titleText = title(task);
    const deferred = isDeferredUpdate(task);
    const failedOrDeferred = task.state === 'failed' || deferred;
    const row: HistoryRowView = {
      task,
      timeText: formatTime(at),
      icon: taskIcon(task),
      titleText,
      metaText: meta(task),
      deferred,
      failedOrDeferred,
      failureText: failure(task, deferred, titleText),
      scan: scanLine(task),
      isReversible: reversible(task),
      hasRecheck: failedOrDeferred ? Boolean(recheckRoute(task)) : false,
      canRollback: !failedOrDeferred && rollbackSet.has(task.id)
    };
    const bucket = map.get(label);
    if (bucket) bucket.push(row);
    else map.set(label, [row]);
  }
  return [...map.entries()].map(([label, items]) => ({ label, items }));
});

// An update from a source other than Homebrew or the App Store kept the version it replaced (plan §7, P2). Rust says
// which entries can still go back to it: the newest update of an app that has not changed since. Rust needs the local
// app list for that, so a new list asks again.
const updatedApp = (task: Task) => task.op === 'upgrade' && task.target?.kind === 'app' && task.state === 'succeeded';
watch(
  () =>
    [
      props.tasks
        .filter(updatedApp)
        .slice(0, 50)
        .map(task => task.id),
      localApps.items
    ] as const,
  ([ids]) => void updates.loadRollbacks(ids).catch(() => undefined),
  { immediate: true }
);
const rollbackTask = ref<Task | null>(null);
const rollbackOpen = computed({
  get: () => rollbackTask.value !== null,
  set: open => {
    if (!open) rollbackTask.value = null;
  }
});
const rollbackText = computed(() => {
  const task = rollbackTask.value;
  if (!task) return { title: '', body: '', skip: '' };
  const named = { name: title(task), version: task.fromVersion ?? '' };
  return {
    title: t('updates.rollback.title', named),
    body: t('updates.rollback.body', named),
    skip: t('updates.rollback.skip', { version: task.toVersion ?? '' })
  };
});
async function rollback() {
  const task = rollbackTask.value;
  rollbackTask.value = null;
  if (!task) return;
  try {
    await updates.rollback(task);
  } catch (error) {
    toasts.push({ tone: 'danger', title: t('errors.actionFailed'), description: errorText(error) });
  }
}

const logOpen = ref(false);
const logTitle = ref('');
const logLines = ref<string[]>([]);

async function viewLog(task: Task) {
  logTitle.value = t('updates.log.title', { name: title(task) });
  const text = await unwrap(commands.taskLog(task.id, 2000)).catch(() => '');
  logLines.value = text ? text.split('\n') : [];
  logOpen.value = true;
}

async function retry(task: Task) {
  try {
    const route = recheckRoute(task);
    if (route) await router.push(route);
    else await queue.retry(task);
  } catch (error) {
    toasts.push({ tone: 'danger', title: t('errors.actionFailed'), description: errorText(error) });
  }
}
</script>

<template>
  <div class="flex flex-col gap-18px">
    <section v-for="group in groups" :key="group.label">
      <h3 class="m-0 mb-8px text-13px font-500 text-ink-tertiary">{{ group.label }}</h3>
      <ul class="m-0 flex list-none flex-col gap-8px p-0">
        <li
          v-for="row in group.items"
          :key="row.task.id"
          class="flex items-center gap-14px rounded-big border border-solid bg-surface-card px-16px py-12px"
          :class="row.task.state === 'failed' ? 'border-status-danger' : 'border-line-subtle'"
        >
          <span class="w-44px shrink-0 font-mono text-12.5px text-ink-tertiary">{{ row.timeText }}</span>
          <OnAppIcon v-if="row.icon" v-bind="row.icon" :size="28" />
          <span
            v-else-if="row.task.op === 'clean'"
            class="grid h-28px w-28px shrink-0 place-items-center rounded-[7px] bg-surface-raised text-ink-secondary"
            aria-hidden="true"
          >
            <OnIcon name="eraser" :size="15" />
          </span>
          <span class="min-w-0 flex-1">
            <span class="block truncate text-13.5px text-ink-primary">
              <b class="font-600">{{ row.titleText }}</b>
              <span class="ml-6px text-12.5px text-ink-tertiary">{{ row.metaText }}</span>
            </span>
            <span
              v-if="row.failureText"
              class="mt-2px block text-12.5px"
              :class="row.deferred ? 'text-ink-secondary' : 'text-status-danger'"
              >{{ row.failureText }}</span
            >
            <span
              v-if="row.scan"
              class="mt-2px block truncate text-12px"
              :class="row.scan.danger ? 'text-status-danger' : 'text-ink-tertiary'"
              >{{ row.scan.text }}</span
            >
          </span>
          <template v-if="row.failedOrDeferred">
            <OnChip v-if="row.deferred">{{ t('runningApps.deferred') }}</OnChip>
            <OnButton variant="ghost" size="sm" @click="viewLog(row.task)">{{ t('updates.history.viewLog') }}</OnButton>
            <OnButton variant="secondary" size="sm" @click="retry(row.task)">{{
              t(row.hasRecheck ? 'updates.history.recheck' : 'updates.history.retry')
            }}</OnButton>
          </template>
          <!-- A partly finished uninstall can be undone as well. -->
          <template v-if="row.isReversible">
            <OnButton variant="ghost" size="sm" @click="reverse(row.task, 'purge')">{{
              t('updates.history.purge')
            }}</OnButton>
            <OnButton variant="secondary" size="sm" icon="undo-2" @click="reverse(row.task, 'undo')">{{
              t('updates.history.undo')
            }}</OnButton>
          </template>
          <template v-else-if="!row.failedOrDeferred">
            <OnButton v-if="row.canRollback" variant="ghost" size="sm" icon="undo-2" @click="rollbackTask = row.task">{{
              t('updates.history.rollback')
            }}</OnButton>
            <OnChip v-if="row.task.state === 'succeeded'" tone="success" icon="check">{{
              t('updates.history.succeeded')
            }}</OnChip>
            <OnChip v-else>{{ t('updates.history.canceled') }}</OnChip>
          </template>
        </li>
      </ul>
    </section>
    <OnModal
      v-model:open="rollbackOpen"
      size="md"
      role="alertdialog"
      initial-focus="[data-rollback-cancel]"
      :title="rollbackText.title"
      :description="rollbackText.body"
    >
      <p class="m-0 text-13px leading-relaxed text-ink-secondary">{{ rollbackText.skip }}</p>
      <template #footer>
        <OnButton variant="ghost" data-rollback-cancel @click="rollbackTask = null">{{ t('common.cancel') }}</OnButton>
        <OnButton variant="primary" data-rollback-confirm @click="rollback">{{
          t('updates.rollback.confirm')
        }}</OnButton>
      </template>
    </OnModal>
    <OnModal v-model:open="logOpen" size="lg" :title="logTitle">
      <OnLogViewer v-if="logLines.length" :lines="logLines" :height="360" :label="logTitle" />
      <p v-else class="m-0 text-13px text-ink-tertiary">{{ t('updates.log.empty') }}</p>
    </OnModal>
  </div>
</template>
