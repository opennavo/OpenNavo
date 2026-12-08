import { i18n } from '@/i18n';
import { IpcError } from '@/ipc/client';
import { updateChallenge, updateErrorKey } from '@/ipc/updateErrors';
import { useUpdateReviewConfirmStore } from './updateReviewConfirm';
import { retryOptions } from './permissionPrompt';
import { confirmationRefused } from '@/ipc/confirmation';
import { useToasts } from '@/composables/useToasts';
import { computed, markRaw, ref, shallowReactive, watch } from 'vue';
import { defineStore } from 'pinia';
import { usePermissionGateStore } from './permissionGate';
import type {
  HistoryCleared,
  RunningApp,
  Task,
  TaskKind,
  TaskLogEvent,
  TaskOp,
  TaskOptions,
  TaskTarget,
  TaskTrigger
} from '@/ipc/bindings';
import { commands, packageKey, unwrap } from '@/ipc/client';
import { useInstallConfirmStore } from './installConfirm';
import { useUnsignedUpdateConfirmStore } from './unsignedUpdateConfirm';
import { useTapConfirmStore } from './tapConfirm';
import { useLibraryStore } from './library';
import { useLocalAppsStore } from './localApps';
import { useUpdatesStore } from './updates';
import { useRunningAppsStore } from './runningApps';

/** Log lines retained per task in the UI (full logs remain in task log files, 06 §6.4). */
const LOG_LIMIT = 200;
const LOG_CHAR_LIMIT = 64 * 1024;
const FINISHED_LIMIT = 20;

/** Task queue (06 §9): task:updated pushes state, task:log pushes logs; completed tasks leave the active list. */
export const useTasksStore = defineStore('tasks', () => {
  const active = ref<Task[]>([]);
  const logs = ref<Record<string, string[]>>({});
  /** Recently completed tasks in this session, for completion notices and the Updates page's just-now section. */
  const finished = ref<Task[]>([]);
  /** The first task list arrived; startup reads it in the background (stores/index.ts). */
  const loaded = ref(false);
  /** Counts clears of the stored history: lists and totals built from it reread when it changes. */
  const historyEpoch = ref(0);

  const running = computed(() => active.value.find(task => task.state === 'running'));
  const queued = computed(() => active.value.filter(task => task.state === 'queued'));
  // Per-key reactive index: progress updates on one active task only invalidate readers of that package key,
  // avoiding O(Cards × ActiveTasks) computed re-evaluation across hundreds of idle cards.
  const activeByKey = shallowReactive(new Map<string, Task>());
  function syncActiveIndex(list: readonly Task[]) {
    const next = new Map<string, Task>();
    for (const task of list) {
      if (!task.target) continue;
      const key = packageKey(task.target.kind, task.target.token);
      if (!next.has(key)) next.set(key, task);
    }
    for (const key of activeByKey.keys()) {
      if (!next.has(key)) activeByKey.delete(key);
    }
    for (const [key, task] of next) {
      if (activeByKey.get(key) !== task) activeByKey.set(key, task);
    }
  }
  watch(active, list => syncActiveIndex(list), { flush: 'sync', deep: true });
  const forPackage = (kind: TaskKind, token: string) => activeByKey.get(packageKey(kind, token));

  // A step without measurable progress (the scan before installing) reports null mid-task; small progress rings hold
  // the last known value through it instead of dropping back to 0.
  const lastPercent = new Map<string, number>();
  /** The task's percent, else its last known one; null before any is known. */
  const knownPercent = (task: Task) => task.percent ?? lastPercent.get(task.id) ?? null;
  /** 0–100 for progress rings, which never turn into spinners. */
  const shownPercent = (task: Task) => knownPercent(task) ?? 0;

  let listRead = 0;
  const pendingReads = new Set<Map<string, Task>>();
  async function load() {
    const read = ++listRead;
    const changes = new Map<string, Task>();
    pendingReads.add(changes);
    try {
      const list = await unwrap(commands.taskListActive());
      if (read !== listRead) return;
      const current = new Map(list.map(task => [task.id, task]));
      for (const task of changes.values()) {
        if (task.state === 'queued' || task.state === 'running') current.set(task.id, task);
        else current.delete(task.id);
      }
      active.value = [...current.values()].map(item => markRaw(item));
      loaded.value = true;
      pruneLogs();
    } finally {
      pendingReads.delete(changes);
    }
  }

  /**
   * Deletes the finished records, except those that can still be undone or rolled back. Active tasks stay, and so do
   * the tasks held in memory for the screens that are showing them.
   */
  async function clearHistory(): Promise<HistoryCleared> {
    const result = await unwrap(commands.historyClear());
    historyEpoch.value += 1;
    return result;
  }

  function pruneLogs() {
    const retained = new Set([...active.value, ...finished.value].map(task => task.id));
    for (const id of Object.keys(logs.value)) {
      if (!retained.has(id)) delete logs.value[id];
    }
  }

  const promptedUpdates = new Set<string>();
  function applyUpdate(rawTask: Task | null) {
    if (!rawTask) return;
    const task = markRaw(rawTask);
    for (const changes of pendingReads) changes.set(task.id, task);
    const index = active.value.findIndex(item => item.id === task.id);
    if (task.percent !== null) lastPercent.set(task.id, task.percent);
    if (task.state === 'queued' || task.state === 'running') {
      if (index >= 0) active.value.splice(index, 1, task);
      else active.value.push(task);
      return;
    }
    if (index >= 0) active.value.splice(index, 1);
    lastPercent.delete(task.id);
    finished.value = [task, ...finished.value.filter(item => item.id !== task.id)].slice(0, FINISHED_LIMIT);
    // In the same update as the finished task, so no frame shows its target's state from before it ran.
    useUpdatesStore().settle(task);
    useLibraryStore().settle(task);
    useLocalAppsStore().settle(task);
    // Only live user-initiated tasks prompt automatically; loading history or a
    // background schedule never grants consent or opens an unexpected dialog.
    if (
      index >= 0 &&
      task.state === 'failed' &&
      updateChallenge(task.error) &&
      task.target?.kind === 'app' &&
      task.op === 'upgrade' &&
      !['schedule', 'bundle'].includes(task.trigger) &&
      !document.documentElement.dataset.opennavoWindow &&
      !promptedUpdates.has(task.id)
    ) {
      promptedUpdates.add(task.id);
      if (promptedUpdates.size > FINISHED_LIMIT) promptedUpdates.delete(promptedUpdates.values().next().value!);
      void enqueue('upgrade', task.target, 'retry', retryOptions(task)).catch(error => {
        useToasts().push({
          tone: 'danger',
          title: i18n.global.t('errors.actionFailed'),
          description:
            error instanceof IpcError && i18n.global.te(updateErrorKey(error))
              ? i18n.global.t(updateErrorKey(error))
              : error instanceof Error
                ? error.message
                : String(error)
        });
      });
    }
    pruneLogs();
  }

  function appendLog(event: TaskLogEvent) {
    // Ignore late events for evicted tasks; full logs remain available on disk.
    if (!active.value.some(task => task.id === event.id) && !finished.value.some(task => task.id === event.id)) return;
    const prev = logs.value[event.id];
    const incoming = event.lines.length > LOG_LIMIT ? event.lines.slice(-LOG_LIMIT) : event.lines;
    const combined = prev ? [...prev, ...incoming] : incoming;
    const lines = combined.length > LOG_LIMIT ? combined.slice(-LOG_LIMIT) : combined;
    const reversed: string[] = [];
    let remaining = LOG_CHAR_LIMIT;
    for (let index = lines.length - 1; index >= 0 && remaining > 0; index -= 1) {
      const raw = lines[index]!;
      const line = raw.length > remaining ? raw.slice(-remaining) : raw;
      reversed.push(line);
      remaining -= line.length;
    }
    reversed.reverse();
    logs.value[event.id] = markRaw(reversed);
  }

  let upgradeTail: Promise<unknown> = Promise.resolve();

  function requireTaskPermission(op: 'install' | 'upgrade', targets: TaskTarget[], trigger: TaskTrigger) {
    if (trigger === 'schedule' || trigger === 'retry') return Promise.resolve(true);
    return usePermissionGateStore().require(
      op === 'install'
        ? { feature: 'install', targets, resume: { op: 'install', trigger } }
        : { feature: 'updates', targets }
    );
  }

  async function upgrade(
    targets: TaskTarget[],
    trigger: TaskTrigger,
    options: TaskOptions,
    batch: boolean,
    known: readonly RunningApp[] = []
  ): Promise<Task[]> {
    if (!(await requireTaskPermission('upgrade', targets, trigger))) return [];
    // Process repeated clicks in order; never replace an unanswered confirmation.
    const result = upgradeTail.then(async () => {
      const unique = [...new Map(targets.map(target => [packageKey(target.kind, target.token), target])).values()];
      const existing = unique.flatMap(target => {
        const task = forPackage(target.kind, target.token);
        return task ? [task] : [];
      });
      let fresh = unique.filter(target => !forPackage(target.kind, target.token));
      if (!fresh.length) return existing;
      // Permission can change while a previous request owns the confirmation queue.
      if (!(await requireTaskPermission('upgrade', fresh, trigger))) return existing;
      const unattended = trigger === 'schedule' || trigger === 'bundle';
      // Read the current backend candidate for every native attempt, including
      // history retries. Never reuse consent saved in a previous task's options.
      const native = fresh.filter(target => target.kind === 'app');
      const candidates = native.length ? await unwrap(commands.updatesList()) : [];
      let verification: TaskOptions['verification'];
      if (options.verification && native.length === 1 && !unattended) {
        const item = candidates.find(row => row.appId === native[0]!.token);
        if (item && (await useUpdateReviewConfirmStore().ask(item, options.verification)))
          verification = options.verification;
        else fresh = fresh.filter(target => target.kind !== 'app' || target.token !== native[0]!.token);
      }
      const unsigned = candidates.filter(
        item => item.unsignedUpdate && fresh.some(target => target.kind === 'app' && target.token === item.appId)
      );
      const confirmations = new Map<string, string>();
      if (unsigned.length) {
        const accepted = !!verification || (!unattended && (await useUnsignedUpdateConfirmStore().ask(unsigned)));
        for (const item of unsigned) {
          if (accepted) confirmations.set(item.appId!, item.unsignedUpdate!);
          else fresh = fresh.filter(target => target.kind !== 'app' || target.token !== item.appId);
        }
      }

      // Rust finds running Homebrew apps (casks) from their installed bundles and accepts only casks. App Store and
      // directly updated apps come with their update row's running flag (known); command-line formulae have no app to
      // quit. Asking Rust about those targets would fail the whole update with E_INVALID_ARG.
      const casks = fresh.filter(target => target.kind === 'cask');
      const runningApps = unattended
        ? []
        : [
            ...(casks.length ? await unwrap(commands.appsRunning(casks)) : []),
            ...new Map(
              [
                ...known,
                ...candidates
                  .filter(item => item.running && item.appId)
                  .map(item => ({
                    target: { kind: 'app' as const, token: item.appId! },
                    name: item.name
                  }))
              ]
                .filter(app =>
                  fresh.some(target => target.kind === app.target.kind && target.token === app.target.token)
                )
                .map(app => [packageKey(app.target.kind, app.target.token), app])
            ).values()
          ];
      const choice = runningApps.length
        ? await useRunningAppsStore().ask(runningApps, batch)
        : { action: 'skip' as const, reopen: false };
      if (choice.action === 'cancel') return [];
      const runningKeys = new Set(runningApps.map(app => packageKey(app.target.kind, app.target.token)));
      const created = [...existing];
      for (const target of fresh) {
        const wasRunning = runningKeys.has(packageKey(target.kind, target.token));
        if (wasRunning && choice.action === 'skip') continue;
        // Recheck after confirmation and after each preceding enqueue, before asking Rust to quit an app.
        if (!(await requireTaskPermission('upgrade', [target], trigger))) break;
        const quitRunning = wasRunning && choice.action === 'quit' && !unattended;
        created.push(
          await unwrap(
            commands.taskEnqueue(
              'upgrade',
              target,
              {
                ...options,
                unsignedUpdate: target.kind === 'app' ? confirmations.get(target.token) : undefined,
                verification: target.kind === 'app' ? verification : undefined,
                quitRunning,
                reopen: (quitRunning && choice.reopen) || (!!verification && options.reopen === true)
              },
              trigger
            )
          )
        );
      }
      return created;
    });
    upgradeTail = result.catch(() => undefined);
    return result;
  }

  /**
   * The main window's install checks for one Homebrew target: an app Homebrew already manages refreshes the lists
   * and is skipped; a third-party tap asks every time; an app already in /Applications asks before adopting it.
   * `null` when the target is skipped or the user said no.
   */
  async function installConsent(
    target: TaskTarget,
    trigger: TaskTrigger
  ): Promise<{ adopt: boolean; tap: string | null } | null> {
    const check = await unwrap(commands.installPreflight(target));
    if (check.status === 'managed') {
      await useLibraryStore().refresh();
      await useUpdatesStore().load();
      return null;
    }
    // Homebrew has not reviewed third-party taps; installing from one is the user's call every time.
    if (check.tap) {
      if (trigger === 'schedule') return null;
      if (!(await useTapConfirmStore().ask({ name: check.name, tap: check.tap }))) return null;
    }
    let adopt = false;
    if (check.status === 'conflict' || check.status === 'blocked') {
      if (trigger === 'schedule') return null;
      adopt = await useInstallConfirmStore().ask(check);
      if (!adopt) return null;
    }
    return { adopt, tap: check.tap };
  }

  /**
   * Retry a failed task with its original arguments. A failed Homebrew uninstall goes back to Rust by task id: it
   * rebuilds the options (adding force after a Full Disk Access failure) and asks in OpenNavo's confirmation window.
   * `null` when the user said no there.
   */
  async function retry(task: Task): Promise<Task | null> {
    // Like every retry, no permission gate here: the failure prompt is the one that asked for the permission.
    if (task.op === 'uninstall' && !task.options.planId) {
      try {
        const again = await unwrap(commands.uninstallRetry(task.id));
        applyUpdate(again);
        return again;
      } catch (cause) {
        if (confirmationRefused(cause)) return null;
        throw cause;
      }
    }
    return enqueue(task.op, task.target, 'retry', retryOptions(task));
  }

  let installTail: Promise<unknown> = Promise.resolve();
  const installing = new Map<string, Promise<Task | null>>();
  function install(target: TaskTarget, trigger: TaskTrigger, options: TaskOptions): Promise<Task | null> {
    const key = packageKey(target.kind, target.token);
    const pending = installing.get(key);
    if (pending) return pending;
    // Register before any await so a restart can recover the entire queue, not only the current target.
    const stopTracking = usePermissionGateStore().trackInstall(target, trigger);
    const result = requireTaskPermission('install', [target], trigger)
      .then(allowed => {
        if (!allowed) return null;
        const request = installTail
          .then(async () => {
            const existing = forPackage(target.kind, target.token);
            if (existing) return existing;
            // This also guards App Store installs, which submit immediately once their queue slot is reached.
            if (!(await requireTaskPermission('install', [target], trigger))) return null;
            // App Store installs (store/security plan §11.3) have no Homebrew preflight: Apple's own checks run in the task.
            if (target.kind === 'mas') {
              const task = await unwrap(
                commands.taskEnqueue('install', target, { ...options, source: 'mas' }, trigger)
              );
              applyUpdate(task);
              return task;
            }
            const consent = await installConsent(target, trigger);
            if (!consent) return null;
            const { adopt } = consent;
            // Old task arguments or caller-supplied adopt cannot replace consent for this action.
            if (!(await requireTaskPermission('install', [target], trigger))) return null;
            const task = await unwrap(commands.taskEnqueue('install', target, { ...options, adopt }, trigger));
            applyUpdate(task);
            return task;
          })
          .finally(stopTracking);
        installTail = request.catch(() => undefined);
        return request;
      })
      .finally(() => {
        installing.delete(key);
        stopTracking();
      });
    installing.set(key, result);
    return result;
  }

  async function enqueue(
    op: TaskOp,
    target: TaskTarget | null,
    trigger: TaskTrigger = 'manual',
    options: TaskOptions = {}
  ) {
    if (
      trigger !== 'schedule' &&
      trigger !== 'retry' &&
      ['reinstall', 'uninstall', 'remove_leftovers', 'rollback', 'clean'].includes(op) &&
      !(await usePermissionGateStore().require({ feature: 'installed', targets: target ? [target] : [] }))
    )
      return null;
    if (op === 'install' && target) return install(target, trigger, options);
    if (op === 'upgrade' && target) return (await upgrade([target], trigger, options, false))[0] ?? null;
    return unwrap(commands.taskEnqueue(op, target, options, trigger));
  }

  async function enqueueMany(
    op: TaskOp,
    targets: TaskTarget[],
    trigger: TaskTrigger = 'manual',
    options: TaskOptions = {},
    known: readonly RunningApp[] = []
  ) {
    if (
      trigger !== 'schedule' &&
      trigger !== 'retry' &&
      ['reinstall', 'uninstall', 'remove_leftovers', 'rollback', 'clean'].includes(op) &&
      !(await usePermissionGateStore().require({ feature: 'installed', targets }))
    )
      return [];
    if (op === 'install') {
      return Promise.all(targets.map(target => install(target, trigger, options))).then(tasks =>
        tasks.filter((task): task is Task => task !== null)
      );
    }
    if (op === 'upgrade') return upgrade(targets, trigger, options, true, known);
    return unwrap(commands.taskEnqueueMany(op, targets, options, trigger));
  }

  function cancel(id: string) {
    return unwrap(commands.taskCancel(id));
  }

  return {
    active,
    logs,
    finished,
    loaded,
    historyEpoch,
    running,
    queued,
    forPackage,
    knownPercent,
    shownPercent,
    load,
    applyUpdate,
    appendLog,
    enqueue,
    enqueueMany,
    installConsent,
    retry,
    cancel,
    clearHistory
  };
});
