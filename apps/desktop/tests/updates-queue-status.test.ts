import { flushPromises, mount } from '@vue/test-utils';
import { createOnUi } from '@opennavo/ui';
import { describe, expect, it } from 'vitest';
import { ref } from 'vue';
import RunningTask from '@/components/updates/RunningTask.vue';
import { i18n } from '@/i18n';
import { finishedTask } from '@/ipc/mock-data/fixtures';
import { useTasksStore } from '@/stores';
import { setup } from './helpers';

const ui = createOnUi({ locale: ref('zh-CN' as const) });

// Download-ahead (06 §6.3): queued Homebrew cask and direct app updates say whether they are waiting, downloading or cached.
describe('queued update downloads', () => {
  it('labels queued cask and direct app updates by download state and omits others', async () => {
    const context = await setup('/updates');
    const tasks = useTasksStore();
    const now = Date.now();
    const running = finishedTask({
      op: 'upgrade',
      state: 'running',
      target: { kind: 'cask', token: 'running-app' },
      createdAt: now - 50
    });
    tasks.active = [
      running,
      finishedTask({
        op: 'upgrade',
        state: 'queued',
        target: { kind: 'cask', token: 'waiting-app' },
        download: 'pending',
        createdAt: now - 40
      }),
      finishedTask({
        op: 'upgrade',
        state: 'queued',
        target: { kind: 'cask', token: 'downloading-app' },
        download: 'downloading',
        createdAt: now - 30
      }),
      finishedTask({
        op: 'upgrade',
        state: 'queued',
        target: { kind: 'cask', token: 'ready-app' },
        download: 'ready',
        createdAt: now - 20
      }),
      finishedTask({
        op: 'upgrade',
        state: 'queued',
        target: { kind: 'app', token: 'native-app' },
        options: { source: 'electron' },
        download: 'downloading',
        createdAt: now - 15
      }),
      finishedTask({
        op: 'upgrade',
        state: 'queued',
        target: { kind: 'app', token: 'sparkle-app' },
        options: { source: 'sparkle' },
        download: 'ready',
        createdAt: now - 10
      }),
      // App Store updates run inside the store helper batch, so the queue shows no download-ahead stage for them.
      finishedTask({
        op: 'upgrade',
        state: 'queued',
        target: { kind: 'mas', token: '123456' },
        options: { source: 'mas' },
        download: 'ready',
        createdAt: now - 5
      })
    ];
    const wrapper = mount(RunningTask, {
      props: { task: running },
      global: { plugins: [context.pinia, context.router, i18n, ui] }
    });
    await flushPromises();
    expect(wrapper.text()).toContain('任务按顺序依次执行');
    expect(wrapper.text()).not.toContain('brew');
    expect(wrapper.text()).toContain('等待下载');
    expect(wrapper.text()).toContain('正在下载');
    expect(wrapper.text()).toContain('已下载，等待安装');
    expect(wrapper.text().match(/等待下载/g)).toHaveLength(1);
    expect(wrapper.text().match(/正在下载/g)).toHaveLength(2);
    expect(wrapper.text().match(/已下载，等待安装/g)).toHaveLength(2);
    wrapper.unmount();
  });
});
