import { onBeforeUnmount, onMounted } from 'vue';
import type { Ref } from 'vue';
import { isTauri } from '@tauri-apps/api/core';
import { getCurrentWindow, LogicalSize } from '@tauri-apps/api/window';

/** Size the tray window from content, not viewport height, or empty states will always fill the window. */
export function useTrayWindowSize(content: Ref<HTMLElement | null>) {
  let observer: ResizeObserver | undefined;

  onMounted(() => {
    if (!isTauri() || !content.value) return;
    const window = getCurrentWindow();
    // The updates popover, the shared monitoring popover and the firewall's question all size themselves to content.
    if (!['tray', 'tray-monitor', 'firewall-alert'].includes(window.label)) return;
    let previous = '';
    observer = new ResizeObserver((entries?: ResizeObserverEntry[]) => {
      if (!content.value) return;
      const entry = entries?.[0];
      const box = entry?.borderBoxSize?.[0];
      let rawW = box ? box.inlineSize : 0;
      let rawH = box ? box.blockSize : 0;
      if (!rawW || !rawH) {
        const bounds = content.value.getBoundingClientRect();
        rawW = bounds.width;
        rawH = bounds.height;
      }
      const width = Math.ceil(rawW);
      const height = Math.ceil(rawH);
      const key = `${width}/${height}`;
      if (!width || !height || key === previous) return;
      previous = key;
      // DOM dimensions are logical pixels; do not multiply by the Retina scale factor again.
      void window.setSize(new LogicalSize(width, height)).catch(error => {
        previous = '';
        console.error('Failed to resize the menu-bar window', error);
      });
    });
    observer.observe(content.value);
  });

  onBeforeUnmount(() => observer?.disconnect());
}
