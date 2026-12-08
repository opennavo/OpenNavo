<script setup lang="ts">
import { defineAsyncComponent } from 'vue';
import { RouterView, useRoute } from 'vue-router';

// Lazy-load AppShell so lightweight bare windows (tray, tray-monitor, firewall-alert, mcp-confirm, guide)
// never parse or instantiate the 23 main-window shell modals, sidebars, and background notifiers.
const AppShell = defineAsyncComponent(() => import('@/layouts/AppShell.vue'));

// Welcome and menu-bar popovers render independently; mount the app shell only on regular pages.
const route = useRoute();
</script>

<template>
  <RouterView v-if="route.meta.bare" />
  <AppShell v-else />
</template>
