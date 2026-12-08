<script setup lang="ts">
import { computed, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { formatBytes } from '@opennavo/shared';
import { OnCheckbox, OnIcon } from '@opennavo/ui';
import type { AppPlan, PlanItem } from '@/ipc/bindings';
import { useAppLocale } from '@/composables/useAppLocale';
import { planGroups, useUninstallStore } from '@/stores/uninstall';
import PlanItemRow from './PlanItemRow.vue';
import type { GroupKey, PlanGroup } from '@/stores/uninstall';

// Plan of one app grouped by category (proposal §03): small groups start collapsed; shared, required,
// low-confidence and large groups stay open so the user sees what matters.
const props = defineProps<{ app: AppPlan }>();
const emit = defineEmits<{ reveal: [item: PlanItem] }>();

const { t } = useI18n();
const { appLocale } = useAppLocale();
const store = useUninstallStore();

const groups = computed(() => planGroups(props.app));
const sizeOf = (items: readonly PlanItem[]) => items.reduce((sum, item) => sum + (item.sizeBytes ?? 0), 0);
const OPEN_FROM = 100_000_000;

function startsOpen(group: PlanGroup) {
  if (group.key === 'app' || group.key === 'maybe') return true;
  return sizeOf(group.items) >= OPEN_FROM || group.items.some(item => item.required || item.sharedWith.length > 0);
}
const collapsed = ref(new Set<GroupKey>(groups.value.filter(group => !startsOpen(group)).map(group => group.key)));

function toggleOpen(key: GroupKey) {
  const next = new Set(collapsed.value);
  if (next.has(key)) next.delete(key);
  else next.add(key);
  collapsed.value = next;
}

function state(group: PlanGroup) {
  let optionalCount = 0;
  let checkedCount = 0;
  for (const item of group.items) {
    if (item.required) continue;
    optionalCount += 1;
    if (store.isChecked(item)) checkedCount += 1;
  }
  return {
    locked: optionalCount === 0,
    all: optionalCount > 0 && checkedCount === optionalCount,
    some: checkedCount > 0 && checkedCount < optionalCount
  };
}

function size(group: PlanGroup) {
  const format = (value: number) => formatBytes(value, { locale: appLocale.value });
  let total = 0;
  let chosen = 0;
  for (const item of group.items) {
    const b = item.sizeBytes ?? 0;
    total += b;
    if (store.isChecked(item)) chosen += b;
  }
  if (chosen === total) return format(total);
  if (chosen === 0) return t('uninstall.unselected', { size: format(total) });
  return `${format(chosen)} / ${format(total)}`;
}

const groupViews = computed(() =>
  groups.value.map(group => ({
    group,
    isOpen: !collapsed.value.has(group.key),
    state: state(group),
    sizeText: size(group)
  }))
);
</script>

<template>
  <div class="overflow-hidden rounded-panel border border-solid border-line-subtle bg-surface-card">
    <section
      v-for="(gv, index) in groupViews"
      :key="gv.group.key"
      :class="index > 0 ? 'border-t border-t-solid border-line-subtle' : ''"
    >
      <div class="flex h-40px items-center gap-9px pl-8px pr-12px">
        <button
          type="button"
          class="m-0 flex h-24px w-20px shrink-0 cursor-pointer items-center justify-center rounded-small border-none bg-transparent p-0 text-ink-tertiary outline-none focus-visible:shadow-focus-ring"
          :aria-expanded="gv.isOpen"
          :aria-label="t(`uninstall.groups.${gv.group.key}`)"
          @click="toggleOpen(gv.group.key)"
        >
          <OnIcon
            name="chevron-down"
            :size="14"
            class="transition-transform duration-fast"
            :class="gv.isOpen ? '' : '-rotate-90'"
          />
        </button>
        <OnCheckbox
          :model-value="gv.state.all"
          :indeterminate="gv.state.some"
          :locked="gv.state.locked"
          :title="gv.state.locked ? t('uninstall.required') : undefined"
          @update:model-value="value => store.setItems(gv.group.items, value)"
        >
          <span class="text-13px font-600 text-ink-primary">{{ t(`uninstall.groups.${gv.group.key}`) }}</span>
        </OnCheckbox>
        <span class="shrink-0 text-12px text-ink-tertiary">{{
          t('uninstall.itemCount', { count: gv.group.items.length }, { plural: gv.group.items.length })
        }}</span>
        <span class="min-w-0 flex-1 truncate text-11.5px text-ink-disabled">{{
          gv.group.key === 'app' ? '' : t(`uninstall.groupHints.${gv.group.key}`)
        }}</span>
        <span class="shrink-0 text-12.5px tabular-nums text-ink-secondary">{{ gv.sizeText }}</span>
      </div>
      <div v-if="gv.isOpen">
        <PlanItemRow
          v-for="item in gv.group.items"
          :key="item.id"
          :item="item"
          :checked="store.isChecked(item)"
          @toggle="value => store.setItem(item.id, value)"
          @reveal="emit('reveal', item)"
        />
      </div>
    </section>
  </div>
</template>
