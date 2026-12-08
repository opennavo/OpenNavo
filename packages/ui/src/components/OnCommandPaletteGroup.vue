<script setup lang="ts">
import { computed } from 'vue';
import OnAppIcon from './OnAppIcon.vue';
import OnChip from './OnChip.vue';
import OnIcon from './OnIcon.vue';
import type { OnCommandGroup, OnCommandItem } from './OnCommandPalette.vue';

const props = defineProps<{
  group: OnCommandGroup;
  groupIndex: number;
  offset: number;
  activeIndex: number;
  listId: string;
}>();

const emit = defineEmits<{
  hover: [event: MouseEvent, index: number];
  choose: [item: OnCommandItem, meta: boolean];
}>();

const entries = computed(() =>
  props.group.items.map((item, itemIndex) => ({
    item,
    index: props.offset + itemIndex
  }))
);

const optionId = (index: number) => `${props.listId}-option-${index}`;
</script>

<template>
  <div
    v-show="group.items.length"
    role="group"
    :aria-labelledby="`${listId}-group-${groupIndex}`"
    class="p-8px"
    :class="groupIndex > 0 ? 'pt-0' : ''"
  >
    <div
      :id="`${listId}-group-${groupIndex}`"
      class="px-10px pb-4px pt-6px text-11px font-600 uppercase tracking-[0.06em] text-ink-tertiary"
    >
      {{ group.label }}
    </div>
    <div
      v-for="entry in entries"
      :id="optionId(entry.index)"
      :key="entry.item.key"
      v-memo="[
        entry.index === activeIndex,
        entry.index,
        entry.item,
        entry.item.label,
        entry.item.description,
        entry.item.hint,
        entry.item.badge,
        entry.item.badgeTone,
        entry.item.icon,
        entry.item.iconTone,
        entry.item.app?.kind,
        entry.item.app?.token,
        entry.item.app?.name,
        entry.item.app?.src,
        entry.item.app?.accent
      ]"
      role="option"
      :aria-selected="entry.index === activeIndex ? 'true' : 'false'"
      class="flex h-42px cursor-pointer items-center gap-10px rounded-default px-10px text-13px"
      :class="entry.index === activeIndex ? 'bg-component-item-active' : ''"
      @mousemove="emit('hover', $event, entry.index)"
      @click="emit('choose', entry.item, $event.metaKey || $event.ctrlKey)"
    >
      <OnAppIcon
        v-if="entry.item.app"
        :kind="entry.item.app.kind"
        :token="entry.item.app.token"
        :name="entry.item.app.name"
        :src="entry.item.app.src"
        :accent="entry.item.app.accent"
        :size="26"
      />
      <span v-else-if="entry.item.icon" class="inline-flex w-26px shrink-0 justify-center">
        <OnIcon
          :name="entry.item.icon"
          :size="18"
          :class="entry.item.iconTone === 'accent' ? 'text-brand-salmon' : 'text-ink-secondary'"
        />
      </span>
      <span class="min-w-0 truncate font-600 text-ink-primary" :title="entry.item.label">{{ entry.item.label }}</span>
      <span v-if="entry.item.description" class="min-w-0 truncate text-12px text-ink-tertiary">{{
        entry.item.description
      }}</span>
      <span class="flex-1"></span>
      <OnChip v-if="entry.item.badge" class="shrink-0" :tone="entry.item.badgeTone ?? 'accent'">{{
        entry.item.badge
      }}</OnChip>
      <kbd
        v-if="entry.item.hint"
        class="shrink-0 rounded-tiny bg-surface-chip px-6px py-2px font-sans text-11px text-ink-tertiary"
      >
        {{ entry.item.hint }}
      </kbd>
    </div>
  </div>
</template>
