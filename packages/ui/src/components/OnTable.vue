<script setup lang="ts" generic="Row">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { interpolate } from '@opennavo/shared';
import OnCheckbox from './OnCheckbox.vue';
import { useUiMessages } from '../composables/locale';

export interface OnTableColumn {
  key: string;
  label: string;
  /** Numeric column: right-aligned tabular numerals. */
  numeric?: boolean;
  /** Monospace, e.g. version numbers. */
  mono?: boolean;
  sortable?: boolean;
  /** CSS width. */
  width?: string;
  /** Screen-reader-only header for actions. */
  hideLabel?: boolean;
}

export type OnTableSortOrder = 'asc' | 'desc';

export interface OnTableSort {
  key: string;
  order: OnTableSortOrder;
}

export interface OnTableProps<R> {
  columns: readonly OnTableColumn[];
  /** Data already sorted by sort; component only displays sort state. */
  rows: readonly R[];
  rowKey: (row: R) => string;
  /** Default cell content, otherwise read the column key. */
  cellValue?: (row: R, key: string) => unknown;
  sort?: OnTableSort | null;
  selectedKey?: string | null;
  /** De-emphasized dependency rows at 55% opacity. */
  dimmed?: (row: R) => boolean;
  caption?: string;
  /** Fixed-height scrolling with sticky header; virtualize above 200 rows. */
  height?: number;
  /** fixed honors column widths and lets the flexible column truncate, so wide tables never scroll sideways. */
  layout?: 'auto' | 'fixed';
  /** Leading checkbox column; selected row keys use v-model:selected. */
  selectable?: boolean;
  /** Selected row keys; keys of rows filtered out of `rows` are kept. */
  selected?: readonly string[];
  /** Rows that cannot be selected, e.g. protected apps; all rows by default. */
  canSelect?: (row: R) => boolean;
  /** Accessible name of the header checkbox. */
  selectAllLabel?: string;
  /** Accessible name of a row checkbox. */
  selectRowLabel?: (row: R) => string;
}

const props = defineProps<OnTableProps<Row>>();

const emit = defineEmits<{
  'update:sort': [sort: OnTableSort];
  'update:selected': [keys: string[]];
  rowClick: [key: string, row: Row];
}>();

// Custom cells: #cell-{column key}="{ row, value }".
defineSlots<Record<string, (props: { row: Row; value: unknown }) => unknown>>();

const messages = useUiMessages();

const ROW_HEIGHT = 44;
const OVERSCAN = 10;
const VIRTUAL_FROM = 200;
const FALLBACK_VIEWPORT_HEIGHT = 660;

const root = ref<HTMLElement>();
const scrollTop = ref(0);
const mounted = ref(false);
const containerViewportHeight = ref(FALLBACK_VIEWPORT_HEIGHT);

const viewportHeight = computed(() => props.height ?? (mounted.value ? containerViewportHeight.value : undefined));
const virtual = computed(() => props.rows.length > VIRTUAL_FROM && viewportHeight.value !== undefined);

const range = computed(() => {
  const viewHeight = viewportHeight.value;
  const total = props.rows.length;
  if (!virtual.value || viewHeight === undefined) return { start: 0, end: total };
  const maxScrollTop = Math.max(0, total * ROW_HEIGHT - viewHeight);
  const effectiveScrollTop = Math.min(scrollTop.value, maxScrollTop);
  const start = Math.max(0, Math.floor(effectiveScrollTop / ROW_HEIGHT) - OVERSCAN);
  const end = Math.min(total, Math.ceil((effectiveScrollTop + viewHeight) / ROW_HEIGHT) + OVERSCAN);
  return { start, end };
});

function valueOf(row: Row, key: string): unknown {
  if (props.cellValue) return props.cellValue(row, key);
  return (row as Record<string, unknown>)[key];
}

// Selection works on every row, not only the virtualized window; the header box reflects selectable rows.
const selectedSet = computed(() => new Set(props.selected ?? []));

const visible = computed(() => {
  const { start, end } = range.value;
  const selectedKeys = selectedSet.value;
  const activeKey = props.selectedKey;
  const dimmedFn = props.dimmed;
  const canSelectFn = props.canSelect;
  const isSelectableTable = Boolean(props.selectable);
  const cols = props.columns;
  return props.rows.slice(start, end).map((row, offset) => {
    const key = props.rowKey(row);
    const isSelected = key === activeKey;
    const isChecked = selectedKeys.has(key);
    return {
      row,
      index: start + offset,
      key,
      isSelected,
      isChecked,
      isHighlighted: isSelected || isChecked,
      isDimmed: Boolean(dimmedFn?.(row)),
      isSelectable: isSelectableTable ? (canSelectFn?.(row) ?? true) : true,
      cells: cols.map(column => valueOf(row, column.key))
    };
  });
});

function display(value: unknown): string {
  return value === null || value === undefined ? '' : String(value);
}

function ariaSort(column: OnTableColumn) {
  if (props.sort?.key !== column.key) return column.sortable ? 'none' : undefined;
  return props.sort.order === 'asc' ? 'ascending' : 'descending';
}

// Click current column to reverse; new numeric columns default descending.
function toggleSort(column: OnTableColumn) {
  const order: OnTableSortOrder =
    props.sort?.key === column.key ? (props.sort.order === 'asc' ? 'desc' : 'asc') : column.numeric ? 'desc' : 'asc';
  emit('update:sort', { key: column.key, order });
}

let scrollFrame = 0;
let scrollBurst = false;
let pendingScrollReader: (() => number) | null = null;

function applyScrollTop(next: number) {
  if (scrollTop.value !== next) scrollTop.value = next;
}

function coalesceScroll(readTop: () => number) {
  if (!scrollBurst) {
    scrollBurst = true;
    applyScrollTop(readTop());
    queueMicrotask(() => {
      scrollBurst = false;
    });
    if (scrollFrame === 0 && typeof requestAnimationFrame === 'function') {
      scrollFrame = requestAnimationFrame(() => {
        scrollFrame = 0;
        if (pendingScrollReader) {
          const reader = pendingScrollReader;
          pendingScrollReader = null;
          applyScrollTop(reader());
        }
      });
    }
  } else {
    pendingScrollReader = readTop;
  }
}

function cancelScrollFrame() {
  if (scrollFrame !== 0 && typeof cancelAnimationFrame === 'function') {
    cancelAnimationFrame(scrollFrame);
    scrollFrame = 0;
  }
  pendingScrollReader = null;
  scrollBurst = false;
}

function onScroll(event: Event) {
  if (props.height === undefined) return;
  const target = event.target as HTMLElement;
  coalesceScroll(() => target.scrollTop);
}

function findScrollAncestor(element: HTMLElement | undefined): HTMLElement | Window | null {
  if (typeof window === 'undefined' || !element) return null;
  let current = element.parentElement;
  while (current && current !== document.body && current !== document.documentElement) {
    const overflowY = window.getComputedStyle(current).overflowY;
    if (overflowY === 'auto' || overflowY === 'scroll' || overflowY === 'overlay') {
      return current;
    }
    current = current.parentElement;
  }
  return window;
}

let cleanupContainer: (() => void) | null = null;

function detachContainer() {
  cleanupContainer?.();
  cleanupContainer = null;
}

function attachContainer() {
  detachContainer();
  if (!mounted.value || props.height !== undefined || props.rows.length <= VIRTUAL_FROM) return;
  const target = findScrollAncestor(root.value);
  if (!target) return;

  const readViewportHeight = () => {
    if (target instanceof HTMLElement) {
      return target.clientHeight > 0
        ? target.clientHeight
        : window.innerHeight > 0
          ? window.innerHeight
          : FALLBACK_VIEWPORT_HEIGHT;
    }
    return window.innerHeight > 0 ? window.innerHeight : FALLBACK_VIEWPORT_HEIGHT;
  };

  const readScrollOffset = () => {
    const el = root.value;
    if (!el) return 0;
    const rootRect = el.getBoundingClientRect();
    if (target instanceof HTMLElement) {
      const targetRect = target.getBoundingClientRect();
      if (rootRect.height > 0 || rootRect.top !== targetRect.top) {
        return Math.max(0, targetRect.top - rootRect.top);
      }
      return Math.max(0, target.scrollTop - el.offsetTop);
    }
    if (rootRect.height > 0 || rootRect.top !== 0) {
      return Math.max(0, -rootRect.top);
    }
    return Math.max(0, window.scrollY - el.offsetTop);
  };

  const syncViewport = () => {
    const nextHeight = readViewportHeight();
    if (containerViewportHeight.value !== nextHeight) containerViewportHeight.value = nextHeight;
    applyScrollTop(readScrollOffset());
  };

  const onContainerScroll = () => {
    coalesceScroll(readScrollOffset);
  };

  syncViewport();
  target.addEventListener('scroll', onContainerScroll, { passive: true });

  let observer: ResizeObserver | null = null;
  if (target instanceof HTMLElement && typeof ResizeObserver !== 'undefined') {
    observer = new ResizeObserver(syncViewport);
    observer.observe(target);
  } else {
    window.addEventListener('resize', syncViewport, { passive: true });
  }

  cleanupContainer = () => {
    target.removeEventListener('scroll', onContainerScroll);
    if (observer) observer.disconnect();
    else window.removeEventListener('resize', syncViewport);
  };
}

onMounted(() => {
  mounted.value = true;
  attachContainer();
});

watch([() => props.height === undefined && props.rows.length > VIRTUAL_FROM, () => props.height], () => {
  if (props.height !== undefined) scrollTop.value = 0;
  attachContainer();
});

onBeforeUnmount(() => {
  detachContainer();
  cancelScrollFrame();
});

const sticky = computed(() => props.height !== undefined);

const selectableKeys = computed(() =>
  props.rows.filter(row => props.canSelect?.(row) ?? true).map(row => props.rowKey(row))
);
const selectedCount = computed(() => selectableKeys.value.filter(key => selectedSet.value.has(key)).length);
const allSelected = computed(
  () => selectableKeys.value.length > 0 && selectedCount.value === selectableKeys.value.length
);
const columnCount = computed(() => props.columns.length + (props.selectable ? 1 : 0));

function toggleAll() {
  const next = new Set(selectedSet.value);
  for (const key of selectableKeys.value) {
    if (allSelected.value) next.delete(key);
    else next.add(key);
  }
  emit('update:selected', [...next]);
}

function toggleRow(key: string, value: boolean) {
  const next = new Set(selectedSet.value);
  if (value) next.add(key);
  else next.delete(key);
  emit('update:selected', [...next]);
}
</script>

<template>
  <div
    ref="root"
    class="box-border overflow-hidden rounded-big border border-solid border-line-subtle bg-surface-card font-sans"
  >
    <div
      class="overflow-auto"
      :style="height === undefined ? undefined : { maxHeight: `${height}px` }"
      :tabindex="height === undefined ? undefined : 0"
      @scroll.passive="onScroll"
    >
      <table
        class="w-full border-separate border-spacing-0 text-12.5px"
        :class="layout === 'fixed' ? 'table-fixed' : ''"
      >
        <caption v-if="caption" class="sr-only">
          {{
            caption
          }}
        </caption>
        <thead>
          <tr>
            <th
              v-if="selectable"
              scope="col"
              class="box-border h-38px w-40px border-b border-b-solid border-line-subtle pl-14px pr-0 text-left"
              :class="sticky ? 'sticky top-0 z-sticky bg-surface-card' : ''"
            >
              <OnCheckbox
                :model-value="allSelected"
                :indeterminate="selectedCount > 0 && !allSelected"
                :disabled="!selectableKeys.length"
                :aria-label="selectAllLabel"
                @update:model-value="toggleAll"
              />
            </th>
            <th
              v-for="column in columns"
              :key="column.key"
              scope="col"
              class="box-border h-38px whitespace-nowrap border-b border-b-solid border-line-subtle px-12px font-500 text-11.5px text-ink-tertiary"
              :class="[
                column.numeric ? 'text-right' : 'text-left',
                sticky ? 'sticky top-0 z-sticky bg-surface-card' : ''
              ]"
              :style="column.width ? { width: column.width } : undefined"
              :aria-sort="ariaSort(column)"
            >
              <span v-if="column.hideLabel" class="sr-only">{{ column.label }}</span>
              <button
                v-else-if="column.sortable"
                type="button"
                class="m-0 inline-flex items-center gap-2px rounded-tiny border-none bg-transparent p-0 font-sans font-500 text-11.5px text-ink-tertiary outline-none transition-colors duration-fast hover:text-ink-secondary focus-visible:shadow-focus-ring"
                :aria-label="interpolate(messages.table.sortBy, { label: column.label })"
                @click="toggleSort(column)"
              >
                {{ column.label }}
                <span v-if="sort?.key === column.key" class="text-ink-secondary" aria-hidden="true">{{
                  sort.order === 'asc' ? '▴' : '▾'
                }}</span>
              </button>
              <template v-else>{{ column.label }}</template>
            </th>
          </tr>
        </thead>
        <tbody>
          <tr v-if="virtual && range.start > 0" aria-hidden="true">
            <td :colspan="columnCount" :style="{ height: `${range.start * ROW_HEIGHT}px` }" class="p-0"></td>
          </tr>
          <tr
            v-for="item in visible"
            :key="item.key"
            class="cursor-default"
            :class="[!virtual ? 'on-table-row-static' : '', item.isSelected ? 'on-table-selected' : '']"
            :aria-selected="selectable ? item.isChecked : undefined"
            @click="emit('rowClick', item.key, item.row)"
          >
            <td
              v-if="selectable"
              class="box-border h-44px w-40px pl-14px pr-0"
              :class="[
                item.index > 0 ? 'border-t border-t-solid border-surface-card-alt' : '',
                item.isHighlighted ? 'bg-surface-card-alt' : ''
              ]"
            >
              <OnCheckbox
                :model-value="item.isChecked"
                :disabled="!item.isSelectable"
                :aria-label="selectRowLabel?.(item.row)"
                @update:model-value="value => toggleRow(item.key, value)"
              />
            </td>
            <td
              v-for="(column, colIndex) in columns"
              :key="column.key"
              class="box-border h-44px whitespace-nowrap px-12px text-ink-secondary"
              :class="[
                item.index > 0 ? 'border-t border-t-solid border-surface-card-alt' : '',
                column.numeric ? 'text-right tabular-nums' : '',
                column.mono ? 'font-mono text-11.5px text-component-mono-text' : '',
                item.isDimmed ? 'opacity-55' : '',
                item.isHighlighted ? 'bg-surface-card-alt' : ''
              ]"
            >
              <slot :name="`cell-${column.key}`" :row="item.row" :value="item.cells[colIndex]">
                {{ display(item.cells[colIndex]) }}
              </slot>
            </td>
          </tr>
          <tr v-if="virtual && range.end < rows.length" aria-hidden="true">
            <td
              :colspan="columnCount"
              :style="{ height: `${(rows.length - range.end) * ROW_HEIGHT}px` }"
              class="p-0"
            ></td>
          </tr>
        </tbody>
      </table>
    </div>
  </div>
</template>

<style>
.on-table-row-static {
  content-visibility: auto;
  contain-intrinsic-size: auto 44px;
}
</style>
