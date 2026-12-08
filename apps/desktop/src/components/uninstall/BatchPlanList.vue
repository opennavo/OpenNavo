<script setup lang="ts">
import { computed, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { formatBytes } from '@opennavo/shared';
import { OnAppIcon, OnCheckbox, OnIcon } from '@opennavo/ui';
import type { AppPlan, PlanItem } from '@/ipc/bindings';
import { useAppLocale } from '@/composables/useAppLocale';
import { usePackageIdentity } from '@/composables/usePackageIdentity';
import { useLocalAppsStore } from '@/stores/localApps';
import { useUninstallStore } from '@/stores/uninstall';
import PlanGroups from './PlanGroups.vue';

// Batch review (proposal §03 scenario 11): one row per app with its total; expand to adjust items,
// untick an app to leave it out of this run.
const props = defineProps<{ apps: readonly AppPlan[] }>();
const emit = defineEmits<{ reveal: [item: PlanItem] }>();

const { t } = useI18n();
const { appLocale } = useAppLocale();
const store = useUninstallStore();
const localApps = useLocalAppsStore();
const { icon, localApp } = usePackageIdentity();

const expanded = ref(new Set<string>());
function toggle(appId: string) {
  const next = new Set(expanded.value);
  if (next.has(appId)) next.delete(appId);
  else next.add(appId);
  expanded.value = next;
}

const excludedSet = computed(() => new Set(store.excluded));

const appViews = computed(() => {
  const exc = excludedSet.value;
  const exp = expanded.value;
  const loc = appLocale.value;
  return props.apps.map(app => {
    const included = !exc.has(app.appId);
    const isOpen = included && exp.has(app.appId);
    const local = localApps.find(app.appId);
    const localIdentity = local ? localApp(local) : null;
    const name = localIdentity ? localIdentity.name : app.name;
    const appIcon = localIdentity ? localIdentity.icon : icon('app', app.appId, app.name);
    let totalBytes = 0;
    let related = 0;
    let needsAdmin = false;
    for (const item of app.items) {
      if (!store.isChecked(item)) continue;
      totalBytes += item.sizeBytes ?? 0;
      if (item.category !== 'app') related += 1;
      if (item.needsAdmin) needsAdmin = true;
    }
    const parts = [
      t(`library.sources.${app.source}`),
      t('uninstall.batch.meta', { count: related }, { plural: related })
    ];
    if (app.running) parts.push(t('library.running'));
    if (needsAdmin) parts.push(t('uninstall.batch.admin'));
    return {
      app,
      included,
      isOpen,
      name,
      icon: appIcon,
      metaText: parts.join(' · '),
      sizeText: included ? formatBytes(totalBytes, { locale: loc }) : t('uninstall.batch.skipped')
    };
  });
});
</script>

<template>
  <div class="flex flex-col gap-8px">
    <section
      v-for="av in appViews"
      :key="av.app.appId"
      class="overflow-hidden rounded-panel border border-solid border-line-subtle bg-surface-card"
    >
      <div class="flex items-center gap-10px px-12px py-10px" :class="av.included ? '' : 'opacity-55'">
        <OnCheckbox
          :model-value="av.included"
          :aria-label="av.included ? t('uninstall.batch.exclude') : t('uninstall.batch.include')"
          @update:model-value="store.toggleApp(av.app.appId)"
        />
        <OnAppIcon v-bind="av.icon" :size="30" />
        <span class="min-w-0 flex-1">
          <span class="block truncate text-13px font-600 text-ink-primary">{{ av.name }}</span>
          <span class="block truncate text-12px text-ink-tertiary">{{ av.metaText }}</span>
        </span>
        <span class="shrink-0 text-12.5px tabular-nums text-ink-secondary">{{ av.sizeText }}</span>
        <button
          type="button"
          class="m-0 flex h-26px w-26px shrink-0 cursor-pointer items-center justify-center rounded-small border-none bg-transparent p-0 text-ink-tertiary outline-none hover:text-ink-primary focus-visible:shadow-focus-ring disabled:cursor-not-allowed"
          :aria-expanded="av.isOpen"
          :aria-label="av.name"
          :disabled="!av.included"
          @click="toggle(av.app.appId)"
        >
          <OnIcon
            name="chevron-down"
            :size="14"
            class="transition-transform duration-fast"
            :class="av.isOpen ? '' : '-rotate-90'"
          />
        </button>
      </div>
      <div v-if="av.isOpen" class="px-10px pb-10px">
        <PlanGroups :app="av.app" @reveal="item => emit('reveal', item)" />
      </div>
    </section>
  </div>
</template>
