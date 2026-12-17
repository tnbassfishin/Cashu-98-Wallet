<template>
  <VaultLockScreen v-if="vaultLocked" />
  <router-view v-else v-slot="{ Component }">
    <transition name="layout-fade" mode="out-in">
      <component :is="Component" />
    </transition>
  </router-view>
  <SecretPromptDialog />
</template>

<script lang="ts">
import { defineComponent } from "vue";
import { mapState } from "pinia";
import { useVaultStore } from "src/stores/vault";
import VaultLockScreen from "src/components/VaultLockScreen.vue";
import SecretPromptDialog from "src/components/SecretPromptDialog.vue";

export default defineComponent({
  name: "App",
  components: {
    VaultLockScreen,
    SecretPromptDialog,
  },
  computed: {
    ...mapState(useVaultStore, { vaultLocked: "locked" }),
  },
  mounted() {
    useVaultStore().registerLifecycleHooks();
    const splash = document.getElementById("app-splash");
    if (!splash) return;
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        splash.classList.add("app-splash-fade");
        window.setTimeout(() => splash.remove(), 500);
      });
    });
  },
});
</script>

<style>
.layout-fade-enter-active,
.layout-fade-leave-active {
  transition: opacity 0.15s ease;
}

.layout-fade-enter-from,
.layout-fade-leave-to {
  opacity: 0;
}
</style>
