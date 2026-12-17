<template>
  <SettingsPageShell
    :title="$t('Settings.menu.nwc.title')"
    :caption="$t('Settings.menu.nwc.caption')"
  >
    <SettingsSection
      :title="$t('Settings.nostr_wallet_connect.title')"
      :caption="$t('Settings.nostr_wallet_connect.description')"
    >
      <q-item tag="label">
        <q-item-section>
          <q-item-label>{{
            $t("Settings.nostr_wallet_connect.enable_toggle")
          }}</q-item-label>
        </q-item-section>
        <q-item-section side>
          <q-toggle v-model="enableNwc" color="primary" />
        </q-item-section>
      </q-item>
      <template v-if="enableNwc">
        <q-item class="q-pt-none">
          <q-item-section>
            <q-item-label caption>{{
              $t("Settings.nostr_wallet_connect.payments_note")
            }}</q-item-label>
          </q-item-section>
        </q-item>
        <q-item
          v-for="connection in connections"
          :key="getConnectionString(connection)"
          class="settings-control-item"
        >
          <q-item-section>
            <q-input
              type="number"
              outlined
              rounded
              dense
              :min="0"
              :max="maxNwcAllowance"
              :step="1"
              :model-value="connection.allowanceLeft"
              @update:model-value="
                updateConnectionAllowance(connection, $event)
              "
              :label="
                $t('Settings.nostr_wallet_connect.connection.allowance_label')
              "
            >
            </q-input>
          </q-item-section>
          <q-item-section side>
            <div class="row items-center no-wrap q-gutter-sm">
              <q-icon
                name="content_copy"
                @click="copyText(getConnectionString(connection))"
                size="xs"
                color="grey"
                class="cursor-pointer tap-target"
                ><q-tooltip>{{
                  $t("Settings.nostr_wallet_connect.connection.copy_tooltip")
                }}</q-tooltip></q-icon
              >
              <q-icon
                name="qr_code"
                @click="showNWCEntry(connection)"
                size="xs"
                color="grey"
                class="cursor-pointer tap-target"
              >
                <q-tooltip>{{
                  $t("Settings.nostr_wallet_connect.connection.qr_tooltip")
                }}</q-tooltip>
              </q-icon>
              <q-icon
                name="refresh"
                @click="confirmRevokeNWC"
                size="xs"
                color="negative"
                class="cursor-pointer tap-target"
              >
                <q-tooltip>Revoke &amp; rotate NWC secret</q-tooltip>
              </q-icon>
            </div>
          </q-item-section>
        </q-item>
      </template>
    </SettingsSection>

    <!-- NWC DIALOG -->
    <NWCDialog v-model="showNWCDialog" />
  </SettingsPageShell>
</template>

<script lang="ts">
import { defineComponent } from "vue";
import { mapActions, mapWritableState } from "pinia";
import { useNWCStore } from "src/stores/nwc";
import NWCDialog from "src/components/NWCDialog.vue";
import SettingsPageShell from "./SettingsPageShell.vue";
import SettingsSection from "./SettingsSection.vue";

export default defineComponent({
  name: "NwcSettings",
  mixins: [windowMixin],
  components: {
    SettingsPageShell,
    SettingsSection,
    NWCDialog,
  },
  data: function () {
    return {
      maxNwcAllowance: 2100000000000000,
    };
  },
  computed: {
    ...mapWritableState(useNWCStore, [
      "nwcEnabled",
      "connections",
      "showNWCDialog",
      "showNWCData",
    ]),
    enableNwc: {
      get() {
        return this.nwcEnabled;
      },
      set(value) {
        this.nwcEnabled = value;
      },
    },
  },
  watch: {
    enableNwc: function () {
      if (this.enableNwc) {
        this.listenToNWCCommands();
      } else {
        this.unsubscribeNWC();
      }
    },
  },
  methods: {
    ...mapActions(useNWCStore, [
      "generateNWCConnection",
      "listenToNWCCommands",
      "unsubscribeNWC",
      "resetNWCConnection",
      "getConnectionString",
    ]),
    updateConnectionAllowance: function (
      connection: { allowanceLeft: number },
      rawValue: string | number | null
    ) {
      const parsed = Number(rawValue);
      if (!Number.isFinite(parsed) || parsed <= 0) {
        connection.allowanceLeft = 0;
        return;
      }
      connection.allowanceLeft = Math.min(
        Math.floor(parsed),
        this.maxNwcAllowance
      );
    },
    confirmRevokeNWC: async function () {
      if (
        typeof window !== "undefined" &&
        !window.confirm(
          "Revoke this NWC connection and generate a new secret? Connected apps will lose access."
        )
      ) {
        return;
      }
      await this.resetNWCConnection();
    },
    showNWCEntry: async function (connection) {
      this.showNWCData = {
        connection,
        connectionString: this.getConnectionString(connection),
      };
      this.showNWCDialog = true;
    },
  },
});
</script>
