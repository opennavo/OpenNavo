<script setup lang="ts">
import { computed, nextTick, ref, useId, watch } from 'vue';
import type { OnAppIconKind } from './OnAppIcon.vue';
import type { OnChipTone } from './OnChip.vue';
import OnCommandPaletteGroup from './OnCommandPaletteGroup.vue';
import OnDialogShell from './OnDialogShell.vue';
import OnIcon from './OnIcon.vue';
import { useUiMessages } from '../composables/locale';
import { isImeComposing } from '../utils/ime';

export interface OnCommandItem {
  key: string;
  label: string;
  /** Description after name, e.g. App · Installed 4.92.1. */
  description?: string;
  /** Package icon for apps/tools. */
  app?: { kind: OnAppIconKind; token: string; name: string; src?: string | null; accent?: string | null };
  /** 18 px Lucide icon for actions/navigation. */
  icon?: string;
  /** accent uses salmon for update actions. */
  iconTone?: 'default' | 'accent';
  /** Right badge, e.g. update available. */
  badge?: string;
  badgeTone?: OnChipTone;
  /** Right shortcut hint: Enter opens, Command-Enter installs. */
  hint?: string;
}

export interface OnCommandGroup {
  key: string;
  label: string;
  items: readonly OnCommandItem[];
}

export interface OnCommandPaletteProps {
  open: boolean;
  query: string;
  /** Host searches/groups by query into apps/tools, actions, navigation. */
  groups: readonly OnCommandGroup[];
  placeholder?: string;
  loading?: boolean;
  emptyText?: string;
  /** Footer hints; defaults to desktop selection/open/install-update/copy-command actions. */
  hints?: readonly string[];
}

const props = defineProps<OnCommandPaletteProps>();

const emit = defineEmits<{
  'update:open': [open: boolean];
  'update:query': [query: string];
  /** Enter/click; meta means Command/Ctrl-Enter for install/update. */
  select: [item: OnCommandItem, options: { meta: boolean }];
  /** Command-C copies the entry's brew command unless input text is selected. */
  copy: [item: OnCommandItem];
}>();

const messages = useUiMessages();
const listId = useId();

const flat = computed(() => props.groups.flatMap(group => group.items));
const activeIndex = ref(0);
const active = computed(() => flat.value[activeIndex.value]);

const optionId = (index: number) => `${listId}-option-${index}`;
// Each group's first flat-list index for numbering options.
const offsets = computed(() => {
  let total = 0;
  return props.groups.map(group => {
    const start = total;
    total += group.items.length;
    return start;
  });
});

const footer = computed(
  () =>
    props.hints ?? [
      messages.value.palette.hintSelect,
      messages.value.palette.hintOpen,
      messages.value.palette.hintInstall,
      messages.value.palette.hintCopy
    ]
);

// Reset to first item when results change without allocating joined key strings on every render.
let previousKeys = flat.value.map(item => item.key);

watch(flat, items => {
  const same = items.length === previousKeys.length && items.every((item, index) => item.key === previousKeys[index]);
  if (!same) {
    previousKeys = items.map(item => item.key);
    activeIndex.value = 0;
  }
});

let lastPointerX = Number.NaN;
let lastPointerY = Number.NaN;

function onOptionMousemove(event: MouseEvent, index: number) {
  if (event.clientX === lastPointerX && event.clientY === lastPointerY) return;
  lastPointerX = event.clientX;
  lastPointerY = event.clientY;
  if (activeIndex.value !== index) activeIndex.value = index;
}

watch(
  () => props.open,
  open => {
    if (open) {
      activeIndex.value = 0;
      lastPointerX = Number.NaN;
      lastPointerY = Number.NaN;
    }
  }
);

async function move(delta: number) {
  const total = flat.value.length;
  if (!total) return;
  activeIndex.value = (activeIndex.value + delta + total) % total;
  await nextTick();
  document.getElementById(optionId(activeIndex.value))?.scrollIntoView?.({ block: 'nearest' });
}

function close() {
  emit('update:open', false);
}

function onInput(event: Event) {
  emit('update:query', (event.target as HTMLInputElement).value);
}

function choose(item: OnCommandItem | undefined, meta: boolean) {
  if (item) emit('select', item, { meta });
}

function onKeydown(event: KeyboardEvent) {
  if (isImeComposing()) return;
  const meta = event.metaKey || event.ctrlKey;
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    event.preventDefault();
    void move(event.key === 'ArrowDown' ? 1 : -1);
  } else if (event.key === 'Enter') {
    event.preventDefault();
    choose(active.value, meta);
  } else if (meta && event.key.toLowerCase() === 'c') {
    // Preserve system copy when input text is selected.
    const input = event.target as HTMLInputElement;
    if (input.selectionStart !== input.selectionEnd || !active.value) return;
    event.preventDefault();
    emit('copy', active.value);
  }
}
</script>

<template>
  <OnDialogShell
    :open="open"
    placement="top"
    backdrop="clear"
    :aria-label="messages.palette.label"
    initial-focus="input"
    panel-class="on-palette box-border flex max-h-[70vh] w-560px max-w-full flex-col overflow-hidden rounded-big border border-solid border-line-default shadow-modal"
    @close="close"
  >
    <div class="flex h-52px shrink-0 items-center gap-10px border-b border-b-solid border-line-subtle px-16px">
      <OnIcon name="search" :size="18" class="shrink-0 text-ink-tertiary" />
      <input
        :value="query"
        type="text"
        role="combobox"
        aria-autocomplete="list"
        aria-expanded="true"
        :aria-controls="listId"
        :aria-activedescendant="active ? optionId(activeIndex) : undefined"
        :aria-label="placeholder ?? messages.palette.placeholder"
        :placeholder="placeholder ?? messages.palette.placeholder"
        class="m-0 box-border h-full min-w-0 flex-1 border-none bg-transparent p-0 font-sans text-16px text-ink-primary caret-brand-coral outline-none placeholder:text-ink-tertiary"
        autocomplete="off"
        spellcheck="false"
        @input="onInput"
        @keydown="onKeydown"
      />
    </div>

    <div
      :id="listId"
      role="listbox"
      :aria-label="messages.palette.results"
      class="min-h-0 min-w-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-contain"
    >
      <template v-if="flat.length">
        <OnCommandPaletteGroup
          v-for="(group, groupIndex) in groups"
          :key="group.key"
          :group="group"
          :group-index="groupIndex"
          :offset="offsets[groupIndex] ?? 0"
          :active-index="
            activeIndex >= (offsets[groupIndex] ?? 0) && activeIndex < (offsets[groupIndex] ?? 0) + group.items.length
              ? activeIndex
              : -1
          "
          :list-id="listId"
          @hover="onOptionMousemove"
          @choose="choose"
        />
      </template>
      <p v-else class="m-0 px-16px py-28px text-center text-13px text-ink-tertiary" role="status">
        {{ loading ? messages.palette.loading : (emptyText ?? messages.palette.empty) }}
      </p>
    </div>

    <div
      class="flex shrink-0 flex-wrap gap-x-16px gap-y-4px border-t border-t-solid border-line-subtle px-16px py-10px text-11px text-ink-tertiary"
      aria-hidden="true"
    >
      <span v-for="hint in footer" :key="hint">{{ hint }}</span>
    </div>
  </OnDialogShell>
</template>

<style>
.on-palette {
  background: var(--on-surface-overlay);
  backdrop-filter: blur(var(--on-effect-backdrop-blur));
  -webkit-backdrop-filter: blur(var(--on-effect-backdrop-blur));
}
</style>
