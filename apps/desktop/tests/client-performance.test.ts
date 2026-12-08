import { flushPromises, mount } from '@vue/test-utils';
import { describe, expect, it, vi } from 'vitest';
import { computed, defineComponent, isProxy } from 'vue';
import type { ComputedRef } from 'vue';
import MonitorCanvasChart from '@/components/monitor/MonitorCanvasChart.vue';
import MonitorPerformanceTab from '@/components/monitor/MonitorPerformanceTab.vue';
import MonitorProcessTable from '@/components/monitor/MonitorProcessTable.vue';
import { usePackageState } from '@/composables/usePackageState';
import type { PackageState } from '@/composables/usePackageState';
import { i18n } from '@/i18n';
import type { CleanupItem, CleanupReport, InstalledItem, MonitorSample, ProcessInfo, Task } from '@/ipc/bindings';
import { commands, events, unwrap } from '@/ipc/client';
import type { LocalItem } from '@/ipc/client';
import { startLocalState, useLibraryStore, useTasksStore } from '@/stores';
import { useCleanupStore } from '@/stores/cleanup';
import { useMonitorStore } from '@/stores/monitor';
import { useNamesStore } from '@/stores/names';
import { setup } from './helpers';

function makeTask(id: string, token: string, percent: number, state: Task['state'] = 'running'): Task {
  return {
    id,
    op: 'install',
    target: { kind: 'cask', token },
    targetName: token,
    options: {},
    trigger: 'manual',
    state,
    phase: 'downloading',
    percent,
    bytesDone: percent * 1000,
    bytesTotal: 100_000,
    speedBps: 1_000_000,
    stepIndex: 1,
    stepCount: 2,
    fromVersion: null,
    toVersion: '1.0.0',
    error: null,
    exitCode: null,
    logPath: null,
    outcome: null,
    createdAt: 1_000,
    startedAt: 1_000,
    finishedAt: state === 'succeeded' ? 2_000 : null
  };
}

function makeProcess(template: ProcessInfo, pid: number): ProcessInfo {
  return {
    ...template,
    pid,
    ppid: 1,
    name: `App-${pid}`,
    bundleId: `com.example.app${pid % 40}`,
    groupKey: `bundle:com.example.app${pid % 40}`,
    executablePath: `/Applications/App-${pid}.app/Contents/MacOS/App-${pid}`,
    kind: pid % 5 === 0 ? 'system' : 'app',
    count: 1,
    cpu: (pid % 37) / 100,
    memoryBytes: (pid + 1) * 1024 * 1024
  };
}

function makeSampleFromBase(base: MonitorSample, at: number, processCount: number): MonitorSample {
  const template = base.processes?.[0] ?? {
    pid: 100,
    ppid: 1,
    name: 'Base',
    bundleId: 'com.example.base',
    executablePath: '/Applications/Base.app/Contents/MacOS/Base',
    iconPath: null,
    kind: 'app',
    quittable: true,
    isSelf: false,
    count: 1,
    cpu: 0.1,
    memoryBytes: 64 * 1024 * 1024,
    diskReadBytesPerSec: 0,
    diskWriteBytesPerSec: 0,
    netDownBytesPerSec: 0,
    netUpBytesPerSec: 0
  };
  const processes = Array.from({ length: processCount }, (_, idx) => makeProcess(template, idx + 100));
  return {
    ...base,
    at,
    processes,
    processGroups: processes.slice(0, Math.min(30, processes.length))
  };
}

describe('Client end-to-end performance & zero-jank guarantees', () => {
  it('isolates task progress reactivity per package key so 299 idle cards never re-evaluate on 1% ticks', async () => {
    const context = await setup('/discover');
    await startLocalState();
    const tasks = useTasksStore();

    const evalCounts = Array.from({ length: 300 }, () => 0);
    let capturedStates: ComputedRef<PackageState>[] = [];
    const Host = defineComponent({
      template: '<div />',
      setup() {
        const pkgState = usePackageState();
        capturedStates = Array.from({ length: 300 }, (_, index) =>
          computed(() => {
            evalCounts[index]! += 1;
            return pkgState.stateOf('cask', `bench-pkg-${index}`);
          })
        );
        for (const s of capturedStates) void s.value;
        return {};
      }
    });

    const wrapper = mount(Host, { global: { plugins: [context.pinia, context.router, i18n] } });
    expect(evalCounts.every(count => count === 1)).toBe(true);

    // Stream 50 rapid progress updates for bench-pkg-0 and re-read all 300 computed props each frame.
    for (let pct = 2; pct <= 100; pct += 2) {
      tasks.applyUpdate(makeTask('task-bench-0', 'bench-pkg-0', pct));
      for (const s of capturedStates) void s.value;
    }

    expect(evalCounts[0]).toBe(51);
    for (let i = 1; i < 300; i += 1) {
      expect(evalCounts[i]).toBe(1);
    }
    wrapper.unmount();
  });

  it('indexes library fullToken in O(1) and keeps monitor telemetry free of deep Vue Proxies', async () => {
    await setup('/monitor');
    const library = useLibraryStore();
    const installed: InstalledItem[] = Array.from({ length: 400 }, (_, i) => ({
      kind: 'cask',
      token: `app-${i}`,
      fullToken: `custom/tap/tap-app-${i}`,
      name: `App ${i}`,
      installedVersion: '1.0.0',
      actualVersion: null,
      latestVersion: '1.0.0',
      status: 'up_to_date',
      onRequest: true,
      requiredBy: [],
      installedAt: 1_000,
      sizeBytes: 1_000_000,
      appPaths: [],
      iconPath: null,
      autoUpdates: false,
      pinned: false
    }));
    vi.spyOn(commands, 'libraryList').mockResolvedValue({ status: 'ok', data: installed });
    await library.load();

    expect(library.find('cask', 'app-399')?.token).toBe('app-399');
    expect(library.find('cask', 'custom/tap/tap-app-399')?.token).toBe('app-399');
    expect(library.find('cask', 'uninstalled-token')).toBeUndefined();
    expect(isProxy(library.items[0]!)).toBe(false);

    const monitor = useMonitorStore();
    const snapshot = await unwrap(
      commands.monitorSubscribe('page', ['cpu', 'gpu', 'memory', 'disk', 'network', 'sensors'])
    );
    const baseSample = snapshot.history[snapshot.history.length - 1]!;
    monitor.trend = [];
    for (let tick = 1; tick <= 65; tick += 1) {
      monitor.applySample({
        ...makeSampleFromBase(baseSample, tick * 1000, 120),
        available: ['cpu', 'gpu', 'memory', 'disk', 'network', 'sensors']
      });
    }
    expect(monitor.history).toHaveLength(60);
    expect(isProxy(monitor.history[0]!)).toBe(false);
    expect(isProxy(monitor.history[0]!.cpu)).toBe(false);
    expect(isProxy(monitor.history[0]!.processes![0]!)).toBe(false);
    expect(monitor.trend!.length).toBeGreaterThan(0);
    expect(isProxy(monitor.trend![0]!)).toBe(false);
  });

  it('prevents 7 left-rail MonitorCanvasChart redraws when hovering across the main performance chart', async () => {
    const context = await setup('/monitor');
    const monitor = useMonitorStore();
    await monitor.subscribe('page', ['cpu', 'gpu', 'memory', 'disk', 'network', 'battery', 'sensors']);

    const wrapper = mount(MonitorPerformanceTab, {
      props: { device: 'cpu', range: 'minute' },
      global: { plugins: [context.pinia, context.router, i18n] },
      attachTo: document.body
    });
    await flushPromises();

    const charts = wrapper.findAllComponents(MonitorCanvasChart);
    expect(charts.length).toBeGreaterThanOrEqual(7);
    const railValuesBefore = charts.slice(0, 6).map(chart => chart.props('values'));
    const mainChart = charts[charts.length - 1]!;

    mainChart.vm.$emit('hover', { index: 3, x: 80, values: [0.25] });
    await flushPromises();
    mainChart.vm.$emit('hover', { index: 5, x: 140, values: [0.3] });
    await flushPromises();

    const railValuesAfter = charts.slice(0, 6).map(chart => chart.props('values'));
    for (let i = 0; i < railValuesBefore.length; i += 1) {
      expect(railValuesAfter[i]).toBe(railValuesBefore[i]);
    }
    wrapper.unmount();
  });

  it('virtualizes MonitorProcessTable DOM above 80 processes and decouples Cleanup reclaimable from checkbox clicks', async () => {
    window.history.replaceState(null, '', '/?mock=full_disk_access');
    const context = await setup('/monitor', { brew: true, tickMs: 5 });
    await startLocalState();
    const monitor = useMonitorStore();
    const snapshot = await unwrap(commands.monitorSubscribe('page', ['cpu', 'memory']));
    const baseSample = snapshot.history[snapshot.history.length - 1]!;
    monitor.applySample(makeSampleFromBase(baseSample, baseSample.at + 5_000, 320));

    const table = mount(MonitorProcessTable, {
      props: {
        viewMode: 'flat',
        hideSystem: false,
        inspectorOpen: false,
        search: '',
        sortKey: 'cpu',
        sortDir: 'desc',
        selectedPid: null
      },
      global: { plugins: [context.pinia, context.router, i18n] }
    });
    await flushPromises();

    const renderedProcessRows = table.findAll('tbody tr[data-pid]');
    expect(renderedProcessRows.length).toBeGreaterThan(0);
    expect(renderedProcessRows.length).toBeLessThan(120);
    expect(table.findAll('tbody tr[aria-hidden="true"]').length).toBeGreaterThan(0);
    table.unmount();

    const cleanup = useCleanupStore();
    const seedReport = await unwrap(commands.cleanupScan('seed-req', null));
    const seedItem = seedReport.categories[0]!.groups[0]!.items[0]!;
    const items: CleanupItem[] = Array.from({ length: 600 }, (_, i) => ({
      ...seedItem,
      id: `item-${i}`,
      path: `/Users/test/Library/Caches/com.example.app${i}`,
      kind: 'dir',
      command: null,
      sizeBytes: 1024 * (i + 1),
      sizeComplete: true,
      keptOpenFiles: 0,
      selected: true
    }));
    const report: CleanupReport = {
      ...seedReport,
      reportId: 'rep-perf-1',
      categories: [
        {
          ...seedReport.categories[0]!,
          key: 'app_caches',
          risk: 'rebuildable',
          bytes: items.reduce((sum, item) => sum + (item.sizeBytes ?? 0), 0),
          groups: [
            {
              id: 'caches',
              title: 'Caches',
              subtitle: null,
              appId: null,
              bundleId: null,
              items
            }
          ]
        }
      ]
    };
    vi.spyOn(commands, 'cleanupScan').mockResolvedValue({ status: 'ok', data: report });
    await cleanup.scan();
    cleanup.finishScan(cleanup.requestId!);
    const initialReclaimable = cleanup.totals.reclaimable;

    const start = performance.now();
    for (let i = 0; i < 100; i += 1) {
      cleanup.setItem(`item-${i}`, false);
    }
    const elapsed = performance.now() - start;
    expect(cleanup.totals.reclaimable).toBe(initialReclaimable);
    expect(cleanup.totals.count).toBe(500);
    expect(elapsed).toBeLessThan(150);
  });

  it('applies leading-edge IPC event immediately, coalesces intra-frame bursts, and skips unchanged names mutations', async () => {
    await setup('/discover');
    await startLocalState();
    const tasks = useTasksStore();
    tasks.applyUpdate(makeTask('log-task-1', 'raycast', 10));

    const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation(() => 777);
    const cafSpy = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});

    const appendSpy = vi.spyOn(tasks, 'appendLog');
    await events.taskLog.emit({ id: 'log-task-1', lines: ['line-1'] });
    expect(appendSpy).toHaveBeenCalledTimes(1);
    expect(tasks.logs['log-task-1']).toEqual(['line-1']);

    for (let i = 2; i <= 21; i += 1) {
      await events.taskLog.emit({ id: 'log-task-1', lines: [`line-${i}`] });
    }
    expect(appendSpy).toHaveBeenCalledTimes(1);

    await events.taskUpdated.emit(makeTask('log-task-1', 'raycast', 100, 'succeeded'));
    expect(appendSpy).toHaveBeenCalledTimes(2);
    expect(tasks.logs['log-task-1']).toHaveLength(21);
    expect(tasks.logs['log-task-1']![20]).toBe('line-21');

    rafSpy.mockRestore();
    cafSpy.mockRestore();

    const names = useNamesStore();
    const sampleItem = (i: number): LocalItem =>
      ({
        kind: 'cask',
        token: `sample-${i}`,
        name: `Sample ${i}`,
        sourceLocale: 'en-US',
        displayName: { 'en-US': `Sample ${i}` },
        summary: {},
        iconUrl: null,
        accentColor: null,
        version: '1.0',
        categories: [],
        installs30d: 0,
        rank30d: null,
        autoUpdates: false,
        deprecated: false,
        disabled: false,
        isFont: false,
        isLibrary: false,
        versionChangedAt: 0
      }) as unknown as LocalItem;

    const batch = Array.from({ length: 24 }, (_, i) => sampleItem(i));
    names.remember(batch);
    const firstRef = names.entries['cask/sample-0'];
    names.remember(batch);
    expect(names.entries['cask/sample-0']).toBe(firstRef);

    let activeCalls = 0;
    let peakConcurrency = 0;
    vi.spyOn(commands, 'catalogGet').mockImplementation(async (_kind, token) => {
      activeCalls += 1;
      peakConcurrency = Math.max(peakConcurrency, activeCalls);
      await new Promise(resolve => setTimeout(resolve, 5));
      activeCalls -= 1;
      return { status: 'ok', data: sampleItem(Number(token.replace('sample-', '')) || 0) as never };
    });
    await names.refresh();
    expect(peakConcurrency).toBeLessThanOrEqual(8);
  });

  it('enforces cross-category cleanup path exclusion, hidden-document timer flushing, firewall clear safety, and pre-subscribe theme resolution', async () => {
    window.history.replaceState(null, '', '/?mock=full_disk_access');
    await setup('/cleanup', { brew: true, tickMs: 5 });
    await startLocalState();

    // 1. Cross-category nested path mutual exclusion (project_checkouts vs project_artifacts)
    const cleanup = useCleanupStore();
    const seedReport = await unwrap(commands.cleanupScan('seed-cross', null));
    const seedItem = seedReport.categories[0]!.groups[0]!.items[0]!;
    const checkoutItem: CleanupItem = {
      ...seedItem,
      id: 'checkout-1',
      path: '/Users/test/Projects/repo-copy',
      kind: 'dir',
      command: null,
      sizeBytes: 500_000,
      sizeComplete: true,
      selected: false
    };
    const artifactItem: CleanupItem = {
      ...seedItem,
      id: 'artifact-1',
      path: '/Users/test/Projects/repo-copy/target',
      kind: 'dir',
      command: null,
      sizeBytes: 300_000,
      sizeComplete: true,
      selected: true
    };
    vi.spyOn(commands, 'cleanupScan').mockResolvedValue({
      status: 'ok',
      data: {
        ...seedReport,
        reportId: 'rep-cross-cat',
        categories: [
          {
            ...seedReport.categories[0]!,
            key: 'project_checkouts',
            groups: [
              {
                id: 'g-co',
                title: 'Checkouts',
                subtitle: null,
                appId: null,
                bundleId: null,
                items: [checkoutItem]
              }
            ]
          },
          {
            ...seedReport.categories[0]!,
            key: 'project_artifacts',
            groups: [
              {
                id: 'g-art',
                title: 'Artifacts',
                subtitle: null,
                appId: null,
                bundleId: null,
                items: [artifactItem]
              }
            ]
          }
        ]
      }
    });
    await cleanup.scan();
    cleanup.finishScan(cleanup.requestId!);
    expect(cleanup.selected['artifact-1']).toBe(true);
    cleanup.setItem('checkout-1', true);
    expect(cleanup.selected['checkout-1']).toBe(true);
    expect(cleanup.selected['artifact-1']).toBe(false);
    cleanup.setItem('artifact-1', true);
    expect(cleanup.selected['artifact-1']).toBe(true);
    expect(cleanup.selected['checkout-1']).toBe(false);

    // 2. Hidden document timer coalescing & firewall activity clear/unfollow safety
    const { useFirewallStore } = await import('@/stores/firewall');
    const firewall = useFirewallStore();
    const applyActivitySpy = vi.spyOn(firewall, 'applyActivity');
    const fwEvent = (id: string) =>
      ({
        id,
        at: 1000,
        count: 1,
        action: 'block',
        reason: 'rule',
        ruleId: null,
        blocklistId: null,
        protocol: 'tcp',
        remoteAddress: '203.0.113.1',
        remoteHost: 'example.test',
        port: 443,
        app: {
          key: 'team:T:com.example.app',
          name: 'Example',
          path: '/Applications/Example.app',
          bundlePath: '/Applications/Example.app',
          bundleId: 'com.example.app',
          signingId: 'com.example.app',
          teamId: 'T',
          teamName: null,
          signer: 'developer_id',
          iconPath: null
        }
      }) as never;

    // Unfollowed firewall activity is dropped immediately before buffering
    await events.firewallActivity.emit({ events: [fwEvent('unfollowed-1')] });
    expect(applyActivitySpy).not.toHaveBeenCalled();

    // Followed firewall activity cancels queued trailing batch on clearActivity()
    vi.spyOn(commands, 'firewallEventsClear').mockResolvedValue({ status: 'ok', data: null });
    const unfollow = firewall.follow('activity');
    firewall.activityLoaded = true;
    const visibilityGetter = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    await events.firewallActivity.emit({ events: [fwEvent('followed-1')] });
    await events.firewallActivity.emit({ events: [fwEvent('followed-2')] });
    expect(firewall.activity).toHaveLength(1);
    await firewall.clearActivity();
    expect(firewall.activity).toHaveLength(0);
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(firewall.activity).toHaveLength(0);
    visibilityGetter.mockRestore();
    unfollow();

    // 3. monitorTheme resolves system light mode before subscribeMonitorTheme() and clears cache on teardown
    const { resolveCssColor, subscribeMonitorTheme } = await import('@/components/monitor/monitorTheme');
    document.documentElement.removeAttribute('data-theme');
    document.documentElement.style.setProperty('--on-test-theme-var', '#112233');
    const origMatchMedia = window.matchMedia;
    let lightMode = true;
    window.matchMedia = vi.fn().mockImplementation(() => ({
      get matches() {
        return lightMode;
      },
      addEventListener: vi.fn(),
      removeEventListener: vi.fn()
    })) as unknown as typeof window.matchMedia;
    try {
      expect(resolveCssColor('--on-test-theme-var')).toBe('#112233');
      const unsub = subscribeMonitorTheme(() => {});
      unsub();
      lightMode = false;
      document.documentElement.style.setProperty('--on-test-theme-var', '#445566');
      expect(resolveCssColor('--on-test-theme-var')).toBe('#445566');
    } finally {
      window.matchMedia = origMatchMedia;
      document.documentElement.style.removeProperty('--on-test-theme-var');
    }
  });

  it('deduplicates multi-batch firewall activity by id, bounds links store LRU cache, and avoids duplicate updates.find in stateOf', async () => {
    const context = await setup('/discover');
    await startLocalState();

    // 1. Multi-batch firewall activity coalescing deduplicates identical event.id with latest snapshot
    const { useFirewallStore } = await import('@/stores/firewall');
    const firewall = useFirewallStore();
    const unfollow = firewall.follow('activity');
    firewall.activityLoaded = true;
    const visibilityGetter = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    const makeFw = (id: string, count: number, at: number) =>
      ({
        id,
        at,
        count,
        action: 'allow',
        reason: 'rule',
        ruleId: null,
        blocklistId: null,
        protocol: 'tcp',
        remoteAddress: '198.51.100.10',
        remoteHost: 'api.example.test',
        port: 443,
        app: {
          key: 'team:T:com.example.app',
          name: 'Example',
          path: '/Applications/Example.app',
          bundlePath: '/Applications/Example.app',
          bundleId: 'com.example.app',
          signingId: 'com.example.app',
          teamId: 'T',
          teamName: null,
          signer: 'developer_id',
          iconPath: null
        }
      }) as never;

    // Batch 1 flushes immediately and arms the 16ms hidden timer; Batches 2 & 3 coalesce in pendingFwEvents with same id 'dup-1'.
    await events.firewallActivity.emit({ events: [makeFw('dup-1', 1, 1000)] });
    await events.firewallActivity.emit({ events: [makeFw('dup-1', 2, 2000), makeFw('other-2', 1, 1500)] });
    await events.firewallActivity.emit({ events: [makeFw('dup-1', 5, 3000)] });
    await new Promise(resolve => setTimeout(resolve, 30));

    const matchingDup = firewall.activity.filter(item => item.id === 'dup-1');
    expect(matchingDup).toHaveLength(1);
    expect(matchingDup[0]?.count).toBe(5);
    expect(matchingDup[0]?.at).toBe(3000);
    expect(new Set(firewall.activity.map(item => item.id)).size).toBe(firewall.activity.length);
    visibilityGetter.mockRestore();
    unfollow();

    // 2. Links store enforces MAX_LINK_CACHE = 4_000 LRU capacity and prioritizes active cached items on refresh()
    const { useLinksStore } = await import('@/stores/links');
    const links = useLinksStore();
    const makeLink = (idx: number): LocalItem =>
      ({
        kind: 'link',
        token: `link-app-${idx}`,
        name: `Link App ${idx}`,
        sourceLocale: 'en-US',
        displayName: { 'en-US': `Link App ${idx}` },
        summary: {},
        iconUrl: null,
        accentColor: null,
        version: '1.0.0',
        categories: [],
        installs30d: 0,
        rank30d: null,
        autoUpdates: false,
        deprecated: false,
        disabled: false,
        isFont: false,
        isLibrary: false,
        versionChangedAt: 0,
        bundleIds: [],
        link: { homepage: 'https://example.test', downloadUrl: 'https://example.test/dl', github: null }
      }) as unknown as LocalItem;

    links.remember(Array.from({ length: 4_050 }, (_, i) => makeLink(i)));
    expect(Object.keys(links.items)).toHaveLength(4_000);
    expect(links.items['link-app-0']).toBeUndefined();
    expect(links.items['link-app-4049']).toBeDefined();

    // Active cached entry requested first must not be pushed out of refresh() by 4,000 subsequent misses.
    const catalogGetSpy = vi.spyOn(commands, 'catalogGet').mockImplementation(async (kind, token) => {
      if (kind === 'link' && token === 'active-link-0') {
        return { status: 'ok', data: { ...makeLink(99999), token: 'active-link-0' } as never };
      }
      return { status: 'ok', data: null };
    });
    await links.load('active-link-0');
    expect(links.items['active-link-0']).toBeDefined();
    for (let m = 0; m < 4_000; m += 1) {
      links.get(`missing-link-${m}`);
    }
    await flushPromises();
    await links.refresh();
    expect(links.items['active-link-0']).toBeDefined();
    catalogGetSpy.mockRestore();

    // 3. usePackageState.stateOf invokes updates.find only once even when no update row exists
    const { useUpdatesStore } = await import('@/stores/updates');
    const updates = useUpdatesStore();
    const findSpy = vi.spyOn(updates, 'find');
    let pkg!: ReturnType<typeof usePackageState>;
    const Probe = defineComponent({
      template: '<div />',
      setup() {
        pkg = usePackageState();
        return {};
      }
    });
    const wrapper = mount(Probe, { global: { plugins: [context.pinia, context.router, i18n] } });
    findSpy.mockClear();
    pkg.stateOf('cask', 'non-outdated-cask-token');
    expect(findSpy).toHaveBeenCalledTimes(1);
    wrapper.unmount();
  });
});
