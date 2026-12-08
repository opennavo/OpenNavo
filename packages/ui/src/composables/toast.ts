// Toast queue: create separately for web/desktop, never a module singleton shared across SSR requests; use with OnToastRegion.
import { readonly, ref } from 'vue';
import type { OnToastItem } from '../components/OnToastRegion.vue';

export type OnToastInput = Omit<OnToastItem, 'id'> & { id?: string };

export interface ToastQueueOptions {
  /** Maximum buffered notifications before evicting the oldest entry (default 50). */
  max?: number;
  /** Optional callback invoked with evicted toast IDs when capacity is exceeded. */
  onEvict?: (id: string) => void;
}

export function createToastQueue(options: number | ToastQueueOptions = {}) {
  const resolved = typeof options === 'number' ? { max: options } : options;
  const limit = Math.max(1, resolved.max ?? 50);
  const items = ref<OnToastItem[]>([]);
  let sequence = 0;

  /** Add a toast and return its ID; replace existing same-ID toasts, e.g. task progress updates. */
  function push(toast: OnToastInput): string {
    sequence += 1;
    const id = toast.id ?? `toast-${sequence}`;
    const next = [...items.value.filter(item => item.id !== id), { ...toast, id }];
    if (next.length > limit) {
      const evicted = next.splice(0, next.length - limit);
      for (const item of evicted) resolved.onEvict?.(item.id);
    }
    items.value = next;
    return id;
  }

  function dismiss(id: string) {
    items.value = items.value.filter(item => item.id !== id);
  }

  function clear() {
    items.value = [];
  }

  return { items: readonly(items), push, dismiss, clear };
}

export type ToastQueue = ReturnType<typeof createToastQueue>;
