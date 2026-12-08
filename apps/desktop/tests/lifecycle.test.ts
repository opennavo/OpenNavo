import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, describe, expect, it, vi } from 'vitest';
import RunningAppsConfirm from '@/components/shell/RunningAppsConfirm.vue';
import QuitConfirm from '@/components/shell/QuitConfirm.vue';
import RestorePrompt from '@/components/shell/RestorePrompt.vue';
import { i18n } from '@/i18n';
import type { Task } from '@/ipc/bindings';
import { commands, events, unwrap } from '@/ipc/client';
import TrayPage from '@/pages/TrayPage.vue';
import { startLocalState, startTrayState, useTasksStore } from '@/stores';
import { setup } from './helpers';

// M5-01 / M5-02 UI: menu-bar popover, quit confirmation, and queued-task recovery at startup (06 §4.2, §4.3).
afterEach(() => {
  document.body.innerHTML = '';
});

describe('Menu-bar popover', () => {
  it('List updates and enqueue individual/all updates', async () => {
    const context = await setup('/tray', { tickMs: 1000 });
    await startTrayState();
    const trayOpenSpy = vi.spyOn(commands, 'trayOpenInMain');
    const mainPrompt = mount(RunningAppsConfirm, {
      global: { plugins: [context.pinia, context.router, i18n] }
    });
    const wrapper = mount(TrayPage, { global: { plugins: [context.pinia, context.router, i18n] } });
    await flushPromises();
    // The simulated machine has 6 updates, including 2 command-line tools; the Cask-only catalog (ADR-018) shows only 4 apps.
    expect(wrapper.text()).toContain('4 个可用更新');
    expect(wrapper.findAll('li').length).toBeGreaterThanOrEqual(4);

    const openBtn = wrapper.findAll('footer button')[0];
    await openBtn?.trigger('click');
    await flushPromises();
    expect(trayOpenSpy).toHaveBeenCalledWith('/discover', null);

    const settingsBtn = wrapper.findAll('footer button')[1];
    await settingsBtn?.trigger('click');
    await flushPromises();
    expect(trayOpenSpy).toHaveBeenCalledWith('/settings', null);

    const update = wrapper.findAll('button').find(button => button.text() === '更新');
    await update?.trigger('click');
    await flushPromises();
    expect(await unwrap(commands.taskListActive())).toHaveLength(1);

    await wrapper
      .findAll('button')
      .find(button => button.text().startsWith('全部更新'))
      ?.trigger('click');
    await flushPromises();
    expect((await unwrap(commands.taskListActive())).length).toBe(4);

    // Tray bare window renders inline role="alert" feedback when opening main fails (including empty error text).
    trayOpenSpy.mockResolvedValueOnce({
      status: 'error',
      error: { code: 'E_UNKNOWN', message: 'main_window_show', detail: null }
    });
    await openBtn?.trigger('click');
    await flushPromises();
    const alert = wrapper.find('[data-testid="tray-open-error"]');
    expect(alert.exists()).toBe(true);
    expect(alert.attributes('role')).toBe('alert');
    expect(alert.text()).toContain('操作没有完成');

    trayOpenSpy.mockRejectedValueOnce(new Error(''));
    await settingsBtn?.trigger('click');
    await flushPromises();
    const emptyAlert = wrapper.find('[data-testid="tray-open-error"]');
    expect(emptyAlert.exists()).toBe(true);
    expect(emptyAlert.text()).toBe('操作没有完成');

    trayOpenSpy.mockRestore();
    mainPrompt.unmount();
    wrapper.unmount();

    // Once RunningAppsConfirm is unmounted, startTrayState() alone must NOT listen to updates:requested,
    // and auxiliary bare windows (`data-opennavo-window`) must no-op listenRequested() defensively.
    const beforeCount = (await unwrap(commands.taskListActive())).length;
    await events.updatesRequested.emit([{ kind: 'cask', token: 'zed' }]);
    await flushPromises();
    expect((await unwrap(commands.taskListActive())).length).toBe(beforeCount);

    const { useUpdatesStore } = await import('@/stores/updates');
    const updates = useUpdatesStore();
    document.documentElement.dataset.opennavoWindow = 'tray';
    try {
      const stopBare = await updates.listenRequested();
      await events.updatesRequested.emit([{ kind: 'cask', token: 'zed' }]);
      await flushPromises();
      expect((await unwrap(commands.taskListActive())).length).toBe(beforeCount);
      stopBare();
    } finally {
      delete document.documentElement.dataset.opennavoWindow;
    }

    // If events.updatesRequested.listen rejects, listenRequested() rolls back state so a retry succeeds.
    const listenSpy = vi.spyOn(events.updatesRequested, 'listen').mockRejectedValueOnce(new Error('listen_failed'));
    await expect(updates.listenRequested()).rejects.toThrow('listen_failed');
    listenSpy.mockRestore();
    const stopRecovered = await updates.listenRequested();
    stopRecovered();
  });

  it('Queues non-Homebrew app updates on cold start before RunningAppsConfirm mounts or updates finish loading', async () => {
    history.replaceState(null, '', '/?mock=update-sources');
    try {
      await setup('/updates', { tickMs: 1000 });
      const { useUpdatesStore } = await import('@/stores/updates');
      const updates = useUpdatesStore();

      // Delay updatesList so updates.loaded is still false when updates:requested arrives during cold start.
      const origUpdatesList = commands.updatesList.bind(commands);
      const sampleRows = await origUpdatesList();
      expect(sampleRows.status).toBe('ok');
      const baseNative =
        sampleRows.status === 'ok'
          ? sampleRows.data.find(row => row.source !== 'homebrew' && row.source !== 'mas' && row.appId)
          : undefined;
      expect(baseNative).toBeDefined();
      const nativeApp = { ...baseNative!, major: false, running: false };

      let releaseUpdatesList!: () => void;
      const gate = new Promise<void>(resolve => {
        releaseUpdatesList = resolve;
      });
      const listSpy = vi.spyOn(commands, 'updatesList').mockImplementation(async () => {
        await gate;
        return { status: 'ok', data: [nativeApp] };
      });

      await startLocalState();
      expect(updates.loaded).toBe(false);

      // Emit a native Sparkle app target (`kind: 'app'`) before RunningAppsConfirm mounts or updates finish loading.
      await events.updatesRequested.emit([{ kind: 'app', token: nativeApp.appId! }]);
      releaseUpdatesList();
      await vi.waitFor(async () => {
        const active = await unwrap(commands.taskListActive());
        expect(active).toHaveLength(1);
        expect(active[0]?.target).toEqual({ kind: 'app', token: nativeApp.appId! });
        expect(active[0]?.options.source).toBe(nativeApp.source);
      });
      listSpy.mockRestore();
    } finally {
      history.replaceState(null, '', '/');
    }
  });
});

describe('Quit and recovery', () => {
  it('Notifies the backend only when the user cancels the quit request', async () => {
    const context = await setup('/discover', { tickMs: 1000 });
    const cancel = vi.spyOn(commands, 'appCancelQuit');
    const quit = vi.spyOn(commands, 'appQuit');
    const wrapper = mount(QuitConfirm, {
      global: { plugins: [context.pinia, i18n] },
      attachTo: document.body
    });
    await flushPromises();
    await events.appQuitRequested.emit({ running: 1, queued: 2 });
    await flushPromises();
    expect(cancel).not.toHaveBeenCalled();
    expect(quit).not.toHaveBeenCalled();
    document.body.querySelector<HTMLButtonElement>('[data-on-cancel]')!.click();
    await flushPromises();
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(quit).not.toHaveBeenCalled();
    expect(document.body.textContent).not.toContain('还有 3 个任务没有完成');
    wrapper.unmount();
    cancel.mockRestore();
    quit.mockRestore();
  });

  it('Confirm app:quit-requested before calling app_quit', async () => {
    const context = await setup('/discover', { tickMs: 1000 });
    const wrapper = mount(QuitConfirm, {
      global: { plugins: [context.pinia, i18n] },
      attachTo: document.body
    });
    await flushPromises();
    await events.appQuitRequested.emit({ running: 1, queued: 2 });
    await flushPromises();
    expect(document.body.textContent).toContain('还有 3 个任务没有完成');
    const quit = [...document.body.querySelectorAll('button')].find(button => button.textContent?.includes('仍要退出'));
    quit?.click();
    await flushPromises();
    expect(document.body.textContent).not.toContain('还有 3 个任务没有完成');
    wrapper.unmount();
  });

  it('Resume prior queued tasks with original identities; discard cancels each', async () => {
    const context = await setup('/discover', { tickMs: 1000 });
    const before = performance.timeOrigin - 60_000;
    const task = (token: string): Task => ({
      id: `old-${token}`,
      op: 'upgrade',
      target: { kind: 'formula', token },
      targetName: null,
      outcome: null,
      options: {},
      trigger: 'manual',
      state: 'queued',
      phase: null,
      download: 'pending',
      percent: null,
      bytesDone: null,
      bytesTotal: null,
      speedBps: null,
      stepIndex: null,
      stepCount: null,
      fromVersion: null,
      toVersion: null,
      error: null,
      exitCode: null,
      logPath: null,
      createdAt: before,
      startedAt: null,
      finishedAt: null
    });
    context.state.active.push(task('wget'), task('node'));
    await startLocalState();

    // Startup reads tasks in the background: the prompt mounted before they arrive still asks once they do.
    const wrapper = mount(RestorePrompt, {
      global: { plugins: [context.pinia, i18n] },
      attachTo: document.body
    });
    await vi.waitFor(() => expect(document.body.textContent).toContain('上次有 2 个任务没有完成'));
    expect(useTasksStore().queued).toHaveLength(2);
    [...document.body.querySelectorAll('button')].find(button => button.textContent?.trim() === '放弃')?.click();
    await flushPromises();
    expect(await unwrap(commands.taskListActive())).toHaveLength(0);
    wrapper.unmount();
  });
});
