<template>
  <q-card class="q-ma-lg bg-dark q-pa-md no-mint-warn-card">
    <div class="win98-notice-titlebar" aria-hidden="true">
      <svg
        width="14"
        height="14"
        viewBox="0 0 16 16"
        shape-rendering="crispEdges"
      >
        <rect x="7" y="1" width="2" height="2" fill="#000" />
        <rect x="6" y="3" width="4" height="2" fill="#000" />
        <rect x="5" y="5" width="6" height="2" fill="#000" />
        <rect x="4" y="7" width="8" height="2" fill="#000" />
        <rect x="3" y="9" width="10" height="2" fill="#000" />
        <rect x="2" y="11" width="12" height="2" fill="#000" />
        <rect x="1" y="13" width="14" height="2" fill="#000" />
        <rect x="7" y="3" width="2" height="2" fill="#ffff00" />
        <rect x="6" y="5" width="4" height="2" fill="#ffff00" />
        <rect x="5" y="7" width="6" height="2" fill="#ffff00" />
        <rect x="4" y="9" width="8" height="2" fill="#ffff00" />
        <rect x="3" y="11" width="10" height="2" fill="#ffff00" />
        <rect x="7" y="6" width="2" height="4" fill="#000" />
        <rect x="7" y="11" width="2" height="2" fill="#000" />
      </svg>
      <span>Mint Connection Required</span>
    </div>
    <q-card-section class="no-mint-warn-body">
      <div class="row items-center justify-center">
        <q-icon
          color="primary"
          class="q-pb-md"
          name="account_balance"
          size="50px"
        />
      </div>
      <div class="row items-center justify-center">
        <div class="text-h6">{{ $t("NoMintWarnBanner.title") }}</div>
      </div>
      <div class="row items-center justify-center">
        <div class="text-subtitle2">
          {{ $t("NoMintWarnBanner.subtitle") }}
        </div>
      </div>
      <div class="row items-center justify-center q-pt-lg">
        <q-btn
          rounded
          color="primary"
          class="q-px-md"
          :label="$t('NoMintWarnBanner.actions.add_mint.label')"
          @click="handleAddMintClick"
        />
      </div>
      <div class="row items-center justify-center q-pt-md">
        <q-btn
          outline
          rounded
          color="primary"
          class="q-px-md"
          :label="$t('NoMintWarnBanner.actions.receive.label')"
          @click="handleReceiveEcash"
        />
      </div>
    </q-card-section>
  </q-card>
</template>
<script lang="ts">
import { defineComponent, ref } from "vue";
import { getShortUrl } from "src/js/wallet-helpers";
import { useUiStore } from "src/stores/ui";
import { mapWritableState } from "pinia";
import { useReceiveTokensStore } from "src/stores/receiveTokensStore";
import { EventBus } from "../js/eventBus";
import { sumProofAmounts } from "src/js/proofs";

export default defineComponent({
  name: "NoMintWarnBanner",
  mixins: [windowMixin],
  props: {
    proofs: Array,
    activeProofs: Array,
    mints: Array,
    tickerShort: String,
    activeMintUrl: String,
  },
  computed: {
    ...mapWritableState(useUiStore, [
      "tab",
      "expandHistory",
      "showReceiveEcashDrawer",
    ]),
    ...mapWritableState(useReceiveTokensStore, [
      "showReceiveTokens",
      "receiveData",
    ]),
    balance: function () {
      return sumProofAmounts(this.activeProofs.flat());
    },
    getActiveMintUrlShort: function () {
      return getShortUrl(this.activeMintUrl);
    },
    getBalance: function () {
      return sumProofAmounts(this.activeProofs.flat());
    },
  },
  methods: {
    // showReceiveTokensDialog: function () {
    //   this.receiveData.tokensBase64 = "";
    //   this.showReceiveTokens = true;
    // },
    handleReceiveEcash: function () {
      this.showReceiveEcashDrawer = true;
    },
    handleAddMintClick: function () {
      this.expandHistory = true;
      this.tab = "mints";
      EventBus.emit("scrollToAddMintDiv");
    },
  },
});
</script>
<style scoped>
.q-dialog__inner {
  height: 100%;
  width: 100%;
  margin: 0; /* Align dialog to cover the entire viewport */
}

.q-card {
  border-radius: 20px;
  display: flex;
  flex-direction: column;
  border: 2px solid var(--q-primary);
}

.win98-notice-titlebar {
  display: none;
}
</style>
