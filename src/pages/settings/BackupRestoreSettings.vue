<template>
  <SettingsPageShell
    :title="$t('Settings.menu.backup.title')"
    :caption="$t('Settings.menu.backup.caption')"
  >
    <!-- seed phrase -->
    <SettingsSection
      :title="$t('Settings.backup_restore.backup_seed.title')"
      :caption="$t('Settings.backup_restore.backup_seed.description')"
    >
      <q-item class="settings-control-item">
        <q-item-section>
          <q-input
            outlined
            readonly
            v-model="hiddenMnemonic"
            :label="$t('Settings.backup_restore.backup_seed.seed_phrase_label')"
            autogrow
          >
            <template v-slot:append>
              <q-btn
                flat
                dense
                round
                icon="visibility"
                color="primary"
                data-testid="reveal-seed"
                @click="toggleMnemonicVisibility"
              ></q-btn>
              <q-btn
                flat
                dense
                round
                icon="content_copy"
                color="primary"
                data-testid="copy-seed"
                @click="confirmCopyMnemonic"
              ></q-btn>
            </template>
          </q-input>
        </q-item-section>
      </q-item>
    </SettingsSection>

    <!-- restore -->
    <SettingsSection
      :title="$t('Settings.backup_restore.restore_ecash.title')"
      :caption="$t('Settings.backup_restore.restore_ecash.description')"
    >
      <q-item>
        <q-item-section>
          <q-item-label>{{
            $t("Settings.backup_restore.restore_ecash.title")
          }}</q-item-label>
        </q-item-section>
        <q-item-section side>
          <q-btn
            class="q-px-md tap-target"
            color="primary"
            size="sm"
            rounded
            outline
            to="/restore"
            >{{ $t("Settings.backup_restore.restore_ecash.button") }}</q-btn
          >
        </q-item-section>
      </q-item>
    </SettingsSection>
  </SettingsPageShell>
</template>

<script lang="ts">
import { defineComponent } from "vue";
import { mapState } from "pinia";
import { useWalletStore } from "src/stores/wallet";
import SettingsPageShell from "./SettingsPageShell.vue";
import SettingsSection from "./SettingsSection.vue";

export default defineComponent({
  name: "BackupRestoreSettings",
  mixins: [windowMixin],
  components: {
    SettingsPageShell,
    SettingsSection,
  },
  data: function () {
    return {
      hideMnemonic: true,
    };
  },
  computed: {
    ...mapState(useWalletStore, ["mnemonic"]),
    hiddenMnemonic() {
      if (this.hideMnemonic) {
        return this.mnemonic
          .split(" ")
          .map((w) => "*".repeat(6))
          .join(" ");
      } else {
        return this.mnemonic;
      }
    },
  },
  mounted: function () {
    if (typeof document !== "undefined") {
      document.addEventListener(
        "visibilitychange",
        this.handleVisibilityChange
      );
    }
  },
  beforeUnmount: function () {
    this.hideMnemonic = true;
    if (typeof document !== "undefined") {
      document.removeEventListener(
        "visibilitychange",
        this.handleVisibilityChange
      );
    }
  },
  methods: {
    handleVisibilityChange: function () {
      if (typeof document !== "undefined" && document.hidden) {
        this.hideMnemonic = true;
      }
    },
    toggleMnemonicVisibility: function () {
      this.hideMnemonic = !this.hideMnemonic;
    },
    confirmCopyMnemonic: function () {
      if (!this.mnemonic) return;
      if (
        this.hideMnemonic &&
        typeof window !== "undefined" &&
        !window.confirm(
          "Your recovery seed phrase is currently hidden. Copy it to the system clipboard anyway? Any app with clipboard access can read it."
        )
      ) {
        return;
      }
      this.copyText(this.mnemonic);
    },
  },
});
</script>
