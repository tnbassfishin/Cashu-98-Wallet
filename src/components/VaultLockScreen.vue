<template>
  <div class="vault-lock-overlay flex flex-center q-pa-md">
    <q-card class="vault-lock-card q-pa-lg">
      <div class="win98-vault-titlebar" aria-hidden="true">
        <span class="win98-vault-titlebar-icon">
          <svg
            width="14"
            height="14"
            viewBox="0 0 16 16"
            shape-rendering="crispEdges"
          >
            <rect x="5" y="2" width="6" height="2" fill="#ffff00" />
            <rect x="4" y="4" width="2" height="3" fill="#ffff00" />
            <rect x="10" y="4" width="2" height="3" fill="#ffff00" />
            <rect x="2" y="7" width="12" height="8" fill="#000000" />
            <rect x="3" y="8" width="10" height="6" fill="#ffff00" />
            <rect x="7" y="10" width="2" height="3" fill="#804000" />
          </svg>
        </span>
        <span class="win98-vault-titlebar-text">Enter Vault Password</span>
      </div>
      <div class="vault-lock-body">
        <div class="text-center q-mb-md">
          <q-icon name="lock" size="42px" color="primary" />
          <div class="text-h6 q-mt-sm">Wallet Vault Locked</div>
          <div class="text-caption text-grey-6 q-mt-xs">
            Enter your vault passphrase to decrypt your wallet keys.
          </div>
        </div>

        <q-form @submit.prevent="handleUnlock">
          <q-input
            v-model="passphrase"
            :type="showPassphrase ? 'text' : 'password'"
            outlined
            dense
            autofocus
            autocomplete="off"
            autocapitalize="off"
            autocorrect="off"
            spellcheck="false"
            label="Vault Passphrase"
            :disable="unlocking"
            :error="Boolean(errorMessage)"
            :error-message="errorMessage"
          >
            <template v-slot:append>
              <q-icon
                :name="showPassphrase ? 'visibility_off' : 'visibility'"
                class="cursor-pointer"
                @click="showPassphrase = !showPassphrase"
              />
            </template>
          </q-input>

          <q-btn
            type="submit"
            color="primary"
            unelevated
            rounded
            class="full-width q-mt-md"
            :loading="unlocking"
            :disable="!passphrase"
            label="Unlock Wallet"
          />
        </q-form>
      </div>
    </q-card>
  </div>
</template>

<script lang="ts">
import { defineComponent } from "vue";
import { useVaultStore } from "src/stores/vault";

export default defineComponent({
  name: "VaultLockScreen",
  data() {
    return {
      passphrase: "",
      showPassphrase: false,
      unlocking: false,
      errorMessage: "",
    };
  },
  methods: {
    async handleUnlock() {
      if (!this.passphrase || this.unlocking) return;
      this.unlocking = true;
      this.errorMessage = "";
      try {
        await useVaultStore().unlockVault(this.passphrase);
        this.passphrase = "";
      } catch {
        this.errorMessage = "Incorrect passphrase or corrupted vault.";
      } finally {
        this.unlocking = false;
      }
    },
  },
});
</script>

<style scoped>
.vault-lock-overlay {
  position: fixed;
  inset: 0;
  z-index: 9000;
  background: rgba(0, 0, 0, 0.85);
}
.vault-lock-card {
  width: 100%;
  max-width: 380px;
}
.win98-vault-titlebar {
  display: none;
}
</style>
