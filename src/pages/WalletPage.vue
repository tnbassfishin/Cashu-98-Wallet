<template>
  <div class="row q-col-gutter-y-md justify-center q-pt-sm q-pb-md">
    <div class="col-12 col-sm-11 col-md-8 text-center q-gutter-y-md">
      <NoMintWarnBanner v-if="mints.length == 0" />
      <BalanceView v-else :set-tab="setTab" />
      <div
        class="row items-center justify-center no-wrap q-mb-none q-mx-none q-px-none q-pt-lg q-pb-md position-relative"
      >
        <div class="col-6 q-mb-md flex justify-center items-center">
          <q-btn
            rounded
            dense
            data-testid="wallet-receive"
            class="q-px-md q-mr-md wallet-action-btn"
            color="primary"
            @click="showReceiveDialog = true"
          >
            <div class="button-content">
              <span>{{ $t("WalletPage.actions.receive.label") }}</span>
            </div>
          </q-btn>
        </div>

        <transition appear enter-active-class="animated pulse">
          <div class="scan-button-container">
            <q-btn size="lg" outline color="primary" flat @click="showCamera">
              <ScanIcon size="2em" />
            </q-btn>
          </div>
        </transition>

        <!-- button to showSendDialog -->
        <div class="col-6 q-mb-md flex justify-center items-center">
          <q-btn
            rounded
            dense
            data-testid="wallet-send"
            class="q-px-md q-ml-md wallet-action-btn"
            color="primary"
            @click="showSendDialog = true"
          >
            <div class="button-content">
              <span>{{ $t("WalletPage.actions.send.label") }}</span>
            </div>
          </q-btn>
        </div>
        <ReceiveDialog v-model="showReceiveDialog" />
        <SendDialog v-model="showSendDialog" />
      </div>
      <!-- ///////////////////////////////////////////
      ////////////////// TABLES /////////////////
      /////////////////////////////////////////// -->
      <q-expansion-item
        class="wallet-ledger-expansion"
        expand-icon-class="hidden"
        v-model="expandHistory"
        :header-style="{ minHeight: 'auto' }"
      >
        <template v-slot:header="{ expanded }">
          <q-item-section
            class="item-center text-center wallet-ledger-toggle"
            :aria-label="
              expanded ? 'Collapse wallet ledger' : 'Expand wallet ledger'
            "
          >
            <span class="wallet-ledger-chevron"
              ><q-icon
                color="primary"
                :name="expanded ? 'keyboard_arrow_up' : 'keyboard_arrow_down'"
            /></span>
          </q-item-section>
        </template>
        <q-tabs
          v-model="tab"
          no-caps
          :class="$q.dark.isActive ? 'bg-dark' : 'bg-white'"
        >
          <q-tab
            name="history"
            class="text-secondary"
            :label="$t('WalletPage.tabs.history.label')"
          ></q-tab>
          <!-- <q-tab name="tokens" label="Tokens"></q-tab> -->
          <q-tab
            name="mints"
            class="text-secondary"
            :label="$t('WalletPage.tabs.mints.label')"
          ></q-tab>
        </q-tabs>

        <q-tab-panels
          :class="$q.dark.isActive ? 'bg-dark' : 'bg-white'"
          v-model="tab"
          animated
        >
          <!-- ////////////////// UNIFIED HISTORY LIST ///////////////// -->

          <q-tab-panel name="history">
            <HistoryTable v-if="historyHydrated" />
            <q-skeleton
              v-else
              type="rect"
              height="260px"
              class="q-mx-auto"
              style="max-width: 500px"
            />
          </q-tab-panel>

          <!-- ////////////////////// SETTINGS ////////////////// -->

          <q-tab-panel name="mints" class="q-px-sm">
            <MintSettings />
          </q-tab-panel>
        </q-tab-panels>
      </q-expansion-item>

      <div style="margin-bottom: 0rem">
        <div class="row q-pt-sm">
          <div class="col-12 q-pt-xs">
            <q-btn
              class="q-mx-xs q-px-sm q-my-sm"
              outline
              size="0.6rem"
              v-if="
                getPwaDisplayMode() == 'browser' &&
                deferredPWAInstallPrompt != null
              "
              color="primary"
              @click="triggerPwaInstall()"
              ><b>{{ $t("WalletPage.install.text") }}</b
              ><q-tooltip>{{
                $t("WalletPage.install.tooltip")
              }}</q-tooltip></q-btn
            >
          </div>
        </div>
      </div>

      <iOSPWAPrompt />
      <AndroidPWAPrompt />
    </div>

    <!-- BOTTOM LIGHTNING BUTTONS -->

    <!-- DIALOGS  -->

    <!-- INPUT PARSER  -->
    <PayInvoiceDialog v-model="payInvoiceData.show" />

    <!-- QR CODE SCANNER  -->
    <q-dialog v-model="camera.show" backdrop-filter="blur(2px) brightness(60%)">
      <QrcodeReader @decode="decodeQR" />
    </q-dialog>

    <!-- WELCOME DIALOG  -->
    <WelcomeDialog
      :welcome-dialog="welcomeDialog"
      :trigger-pwa-install="triggerPwaInstall"
      :set-tab="setTab"
      :get-pwa-display-mode="getPwaDisplayMode"
      :set-welcome-dialog-seen="setWelcomeDialogSeen"
    />

    <!-- INVOICE DETAILS  -->
    <CreateInvoiceDialog v-model="showCreateInvoiceDialog" />
    <InvoiceDetailDialog v-model="showInvoiceDetails" />

    <!-- SEND TOKENS DIALOG  -->
    <SendTokenDialog v-model="showSendTokens" />

    <!-- RECEIVE TOKENS DIALOG  -->
    <ReceiveTokenDialog v-model="showReceiveTokens" />
  </div>
</template>
<style>
* {
  touch-action: manipulation;
}

.keypad {
  display: grid;
  grid-gap: 8px;
  grid-template-columns: repeat(4, 1fr);
  grid-template-rows: repeat(4, 1fr);
}

.keypad .btn {
  height: 100%;
}

.keypad .btn-confirm {
  grid-area: 1 / 4 / 5 / 4;
}

.wallet-action-btn {
  min-width: 140px;
  width: auto;
  white-space: nowrap;
  font-size: 1.2rem;
}

.button-content {
  display: flex;
  align-items: center;
  white-space: nowrap;
}

/* Apply equal widths to wallet action buttons after render */
.equal-width-buttons {
  display: flex;
  justify-content: space-between;
}

.scan-button-container {
  position: absolute;
  z-index: 1;
  padding-bottom: 15px;
}
</style>
<script lang="ts">
import { date } from "quasar";
import * as _ from "underscore";
import { shortenString } from "src/js/string-utils";
import { sumProofAmounts } from "src/js/proofs";
import token from "src/js/token";

// Vue components
import BalanceView from "components/BalanceView.vue";
import MintSettings from "components/MintSettings.vue";
import HistoryTable from "components/HistoryTable.vue";
import NoMintWarnBanner from "components/NoMintWarnBanner.vue";
import WelcomeDialog from "components/WelcomeDialog.vue";
import SendTokenDialog from "components/SendTokenDialog.vue";
import PayInvoiceDialog from "components/PayInvoiceDialog.vue";
import InvoiceDetailDialog from "components/InvoiceDetailDialog.vue";
import CreateInvoiceDialog from "components/CreateInvoiceDialog.vue";
import SendDialog from "components/SendDialog.vue";
import ReceiveDialog from "components/ReceiveDialog.vue";
import QrcodeReader from "components/QrcodeReader.vue";
import iOSPWAPrompt from "components/iOSPWAPrompt.vue";
import AndroidPWAPrompt from "components/AndroidPWAPrompt.vue";

// pinia stores
import { mapActions, mapState, mapWritableState } from "pinia";
import { assertSafeHttpsUrl } from "src/js/url-validation";
import { useMintsStore } from "src/stores/mints";
import { useSendTokensStore } from "src/stores/sendTokensStore";
import { useReceiveTokensStore } from "src/stores/receiveTokensStore";
import { useTokensStore } from "src/stores/tokens";
import { useWalletStore } from "src/stores/wallet";
import { useUiStore } from "src/stores/ui";
import { useProofsStore } from "src/stores/proofs";
import { useCameraStore } from "src/stores/camera";
import { useP2PKStore } from "src/stores/p2pk";
import { useNWCStore } from "src/stores/nwc";
// @ts-ignore
import { useNpubCashStore } from "src/stores/npubcash";
import { useNostrStore } from "src/stores/nostr";
import { usePRStore } from "src/stores/payment-request";
import { useDexieStore } from "src/stores/dexie";

import { useStorageStore } from "src/stores/storage";
import ReceiveTokenDialog from "src/components/ReceiveTokenDialog.vue";
import { useWelcomeStore } from "../stores/welcome";
import { useTransactionWorkerStore } from "src/stores/transactionWorker";
import { notifyError, notify } from "../js/notify";

import {
  X as XIcon,
  Banknote as BanknoteIcon,
  Zap as ZapIcon,
  Scan as ScanIcon,
} from "@lucide/vue";

import { useMigrationsStore } from "src/stores/migrations";
import { useVaultStore } from "src/stores/vault";

declare const windowMixin: any;
declare const GIT_COMMIT: string;

export default {
  mixins: [windowMixin],
  components: {
    BalanceView,
    MintSettings,
    HistoryTable,
    NoMintWarnBanner,
    WelcomeDialog,
    SendTokenDialog,
    ReceiveTokenDialog,
    PayInvoiceDialog,
    InvoiceDetailDialog,
    CreateInvoiceDialog,
    QrcodeReader,
    SendDialog,
    ReceiveDialog,
    iOSPWAPrompt,
    AndroidPWAPrompt,
    ScanIcon,
  },
  data: function () {
    return {
      name: "",
      mintId: "",
      mintName: "",
      deferredPWAInstallPrompt: null as any,
      action: "main",
      payments: [] as any[],
      paymentsChart: {
        show: false,
      },
      historyHydrated: false,
      welcomeDialog: {
        show: false,
      },
      baseHost: location.protocol + "//" + location.host,
      baseURL: location.protocol + "//" + location.host + location.pathname,
      credit: 0,
      newName: "",
    };
  },
  computed: {
    ...mapState(useUiStore, ["tickerShort"]),
    ...mapWritableState(useUiStore, [
      "showInvoiceDetails",
      "showBolt12OfferDetails",
      "showCreateInvoiceDialog",
      "tab",
      "showSendDialog",
      "showReceiveDialog",
    ]),
    ...mapWritableState(useUiStore, ["expandHistory"]),
    ...mapWritableState(useReceiveTokensStore, [
      "showReceiveTokens",
      "receiveData",
    ]),
    ...mapWritableState(useSendTokensStore, ["showSendTokens", "sendData"]),
    ...mapState(useMintsStore, [
      "activeMintUrl",
      "activeProofs",
      "keys",
      "mints",
      "activeMint",
    ]),
    ...mapWritableState(useWalletStore, [
      "invoiceHistory",
      "invoiceData",
      "payInvoiceData",
    ]),
    ...mapWritableState(useMintsStore, ["addMintData", "showAddMintDialog"]),
    ...mapState(useWalletStore, ["mnemonic"]),
    ...mapState(useTokensStore, ["historyTokens"]),
    ...mapState(usePRStore, ["enablePaymentRequest"]),
    ...mapWritableState(useCameraStore, ["camera", "hasCamera"]),
    ...mapWritableState(useP2PKStore, ["showP2PKDialog"]),
    ...mapWritableState(useNWCStore, ["showNWCDialog", "nwcEnabled"]),
    pendingPaymentsExist: function () {
      return this.payments.findIndex((payment) => payment.pending) !== -1;
    },

    balance: function () {
      return sumProofAmounts(this.activeProofs.flat());
    },
  },
  methods: {
    ...mapActions(useProofsStore, [
      "serializeProofs",
      "getProofsMint",
      "serializeProofsV2",
      "sumProofs",
      "deleteProofs",
    ]),
    ...mapActions(useMintsStore, [
      "activateMintUrl",
      "addMint",
      "assertMintError",
      "getBalance",
      "setActiveProofs",
      "setProofs",
      "getKeysForKeyset",
    ]),
    ...mapActions(useTokensStore, ["setTokenPaid", "initEcashHistory"]),
    ...mapActions(useWalletStore, [
      "setInvoicePaid",
      "mint",
      "checkPendingTokens",
      "decodeRequest",
      "initializeMnemonic",
      "initPaymentHistory",
    ]),
    ...mapActions(useCameraStore, ["closeCamera", "showCamera"]),
    ...mapActions(useNWCStore, ["listenToNWCCommands"]),
    ...mapActions(useNpubCashStore, ["initializeNpubCash"]),
    ...mapActions(useNostrStore, [
      "sendNip04DirectMessage",
      "sendNip17DirectMessage",
      "subscribeToNip04DirectMessages",
      "subscribeToNip17DirectMessages",
      "sendNip17DirectMessageToNprofile",
      "initSigner",
    ]),
    ...mapActions(useDexieStore, ["migrateToDexie"]),
    ...mapActions(useStorageStore, ["checkLocalStorage"]),
    ...mapActions(usePRStore, ["createPaymentRequest"]),
    ...mapActions(useTransactionWorkerStore, [
      "startTransactionWorker",
      "checkPendingTransactions",
    ]),
    // TOKEN METHODS
    getProofs: function (decoded_token) {
      return token.getProofs(decoded_token);
    },
    getMint: function (decoded_token) {
      return token.getMint(decoded_token);
    },
    //
    shortenString: function (s) {
      return shortenString(s, 20, 10);
    },
    getTokenList: function () {
      const amounts = this.activeProofs.map((t) => t.amount);
      const counts = {} as any;

      for (const num of amounts) {
        counts[num] = counts[num] ? counts[num] + 1 : 1;
      }
      return Object.keys(counts).map((k) => ({
        value: parseInt(k),
        count: parseInt(counts[k]),
        sum: Number(k) * counts[k],
      }));
    },

    paymentTableRowKey: function (row) {
      return row.payment_hash + row.amount;
    },
    showChart: function () {
      this.paymentsChart.show = true;
      this.$nextTick(() => {
        // generateChart(this.$refs.canvas, this.payments);
      });
    },
    focusInput(el) {
      // TODO: fix this
      // this.$nextTick(() => this.$refs[el].focus());
    },
    showParseDialog: function () {
      this.payInvoiceData.show = true;
      this.payInvoiceData.invoice = null;
      this.payInvoiceData.lnurlpay = null;
      this.payInvoiceData.domain = "";
      this.payInvoiceData.lnurlauth = null;
      this.payInvoiceData.input.request = "";
      this.payInvoiceData.input.comment = "";
      this.camera.show = false;
      this.focusInput("parseDialogInput");
    },
    showWelcomePage: function () {
      if (!useWelcomeStore().termsAccepted) {
        useWelcomeStore().showWelcome = true;
      }
      if (useWelcomeStore().showWelcome) {
        const currentQuery = window.location.search;
        const currentHash = window.location.hash;
        this.$router.push("/welcome" + currentQuery + currentHash);
      }
    },
    setTab: function (to) {
      this.tab = to;
    },
    decodeQR: function (res) {
      this.camera.data = res;
      this.camera.show = false;
      this.decodeRequest(res);
    },
    /////////////////////////////////// WALLET ///////////////////////////////////
    showInvoiceCreateDialog: async function () {
      console.log("##### showInvoiceCreateDialog");
      this.invoiceData.amount = "";
      this.invoiceData.request = "";
      this.invoiceData.hash = "";
      this.invoiceData.memo = "";
      this.showCreateInvoiceDialog = true;
    },
    showSendTokensDialog: function () {
      console.log("##### showSendTokensDialog");
      this.sendData.tokens = "";
      this.sendData.tokensBase64 = "";
      this.sendData.amount = null;
      this.sendData.memo = "";
      this.showSendTokens = true;
    },
    hideSendTokensDialog: function () {
      this.showSendTokens = false;
    },
    showReceiveTokensDialog: function () {
      this.receiveData.tokensBase64 = "";
      this.showReceiveTokens = true;
    },

    //////////////////////// MINT //////////////////////////////////////////

    // ////////////// UI HELPERS //////////////

    ////////////// WORKERS //////////////

    ////////////// UI HELPERS /////////////
    registerPWAEventHook: function () {
      // register event listener for PWA install prompt
      window.addEventListener("beforeinstallprompt", (e) => {
        // Prevent the mini-infobar from appearing on mobile
        // e.preventDefault()
        // Stash the event so it can be triggered later.
        this.deferredPWAInstallPrompt = e;
        console.log(
          `'beforeinstallprompt' event was fired.`,
          this.getPwaDisplayMode()
        );
      });
    },
    getPwaDisplayMode: function () {
      const isStandalone = window.matchMedia(
        "(display-mode: standalone)"
      ).matches;
      // @ts-ignore
      if (document.referrer.startsWith("android-app://")) {
        return "twa";
      } else if ((navigator as any).standalone || isStandalone) {
        return "standalone";
      }
      return "browser";
    },
    triggerPwaInstall: function () {
      // Show the install prompt
      // Note: this doesn't work with IOS, we do it with iOSPWAPrompt
      this.deferredPWAInstallPrompt.prompt();
      // Wait for the user to respond to the prompt
      this.deferredPWAInstallPrompt.userChoice.then((choiceResult) => {
        if (choiceResult.outcome === "accepted") {
          console.log("User accepted the install prompt");
          // @ts-ignore
          this.setWelcomeDialogSeen();
        } else {
          console.log("User dismissed the install prompt");
        }
      });
    },
    registerBroadcastChannel: async function () {
      // uses session storage to identify the tab so we can ignore incoming messages from the same tab
      if (!sessionStorage.getItem("tabId")) {
        const tabId = globalThis.crypto?.randomUUID
          ? globalThis.crypto.randomUUID()
          : Array.from(
              globalThis.crypto.getRandomValues(new Uint8Array(16)),
              (b) => b.toString(16).padStart(2, "0")
            ).join("");
        sessionStorage.setItem("tabId", tabId);
      }
      const tabId = sessionStorage.getItem("tabId");
      const channel = new BroadcastChannel("app_channel");
      channel.postMessage({ type: "new_tab_opened", senderId: tabId });
      channel.onmessage = async (event) => {
        // console.log("Received message in tab " + tabId, event.data);
        if (event.data.senderId === tabId) {
          return; // Ignore the message if it comes from the same tab
        }
        if (event.data.type == "new_tab_opened") {
          channel.postMessage({ type: "already_running", senderId: tabId });
        } else if (event.data.type == "already_running") {
          this.$router.push("/already-running");
        }
      };
    },
    equalizeButtonWidths: function () {
      this.$nextTick(() => {
        const actionBtns = document.querySelectorAll(".wallet-action-btn");
        if (actionBtns.length >= 2) {
          // Reset widths first
          actionBtns.forEach((btn) => {
            (btn as HTMLElement).style.width = "auto";
          });

          // Get the maximum width
          let maxWidth = 0;
          actionBtns.forEach((btn) => {
            maxWidth = Math.max(maxWidth, (btn as HTMLElement).offsetWidth);
          });

          // Apply the maximum width to all buttons
          actionBtns.forEach((btn) => {
            (btn as HTMLElement).style.width = `${maxWidth}px`;
          });
        }
      });
    },
    handleVisibilityChange: function () {
      if (document.visibilityState === "visible") {
        // Never spin up NWC or generate replacement keypairs while the encrypted vault is locked.
        if (useVaultStore().locked) {
          return;
        }
        console.log("### App brought to foreground, checking NWC...");
        if (this.nwcEnabled) {
          this.listenToNWCCommands();
        }
      }
    },
  },
  watch: {},

  mounted: function () {
    // Ensure wallet action buttons have equal width
    this.$nextTick(this.equalizeButtonWidths);
    // Add window resize listener to handle responsive layouts
    window.addEventListener("resize", this.equalizeButtonWidths);
    document.addEventListener("visibilitychange", this.handleVisibilityChange);
  },

  beforeUnmount: function () {
    // Remove event listener when component is destroyed
    window.removeEventListener("resize", this.equalizeButtonWidths);
    document.removeEventListener(
      "visibilitychange",
      this.handleVisibilityChange
    );
  },

  created: async function () {
    // @ts-ignore
    if (typeof GIT_COMMIT !== "undefined") {
      console.log(`Git commit: ${GIT_COMMIT}`);
    }

    // Initialize and run migrations
    const migrationsStore = useMigrationsStore();
    migrationsStore.initMigrations();
    await migrationsStore.runMigrations();
    await Promise.all([this.initPaymentHistory(), this.initEcashHistory()]);
    this.historyHydrated = true;

    // check if another tab is open
    this.registerBroadcastChannel();

    const params = new URL(document.location as any).searchParams;
    const hash = new URL(document.location as any).hash;

    // mint url
    if (params.get("mint")) {
      const addMintUrl = params.get("mint") as string;
      try {
        const validated = assertSafeHttpsUrl(addMintUrl, {
          allowLocalHttp: true,
          allowOnionHttp: true,
        })
          .toString()
          .replace(/\/+$/, "");
        await this.setTab("mints");
        this.addMintData = {
          url: validated,
          nickname: "",
          skipAutoPreview: true,
        };
        this.showAddMintDialog = true;
      } catch {
        console.warn("Ignored unsafe mint URL query parameter");
      }
    }
    if (!localStorage.getItem("cashu.activeMintUrl")) {
      this.setTab("mints");
    }

    console.log("Mint URL " + this.activeMintUrl);
    console.log("Wallet URL " + this.baseURL);

    // get token to receive tokens from a link
    const MAX_DEEP_LINK_TOKEN_CHARS = 256 * 1024;
    const MAX_DEEP_LINK_LIGHTNING_CHARS = 16 * 1024;
    if (params.get("token") || hash.includes("token")) {
      let rawToken = (params.get("token") ||
        hash.split("token=")[1] ||
        "") as string;
      if (!params.get("token") && rawToken) {
        try {
          rawToken = decodeURIComponent(rawToken);
        } catch {}
      }
      const tokenBase64 = rawToken.split(/[&#\s]/)[0].trim();
      const isValidTokenPrefix =
        tokenBase64.startsWith("cashuA") || tokenBase64.startsWith("cashuB");
      if (tokenBase64.length > MAX_DEEP_LINK_TOKEN_CHARS) {
        console.warn("Ignored oversized token deep-link parameter");
      } else if (isValidTokenPrefix) {
        // make sure to react only to tokens not in the users history
        let seen = false;
        for (let i = 0; i < this.historyTokens.length; i++) {
          const thisToken = this.historyTokens[i].token;
          if (thisToken == tokenBase64 && this.historyTokens[i].amount > 0) {
            seen = true;
          }
        }
        if (tokenBase64 && !seen) {
          // show receive token dialog
          this.receiveData.tokensBase64 = tokenBase64;
          this.showReceiveTokens = true;
        }
      }
    }

    // get lightning invoice from a link
    if (params.get("lightning")) {
      const rawLightning = (params.get("lightning") as string).trim();
      if (rawLightning.length > MAX_DEEP_LINK_LIGHTNING_CHARS) {
        console.warn("Ignored oversized lightning deep-link parameter");
      } else if (rawLightning) {
        this.showParseDialog();
        this.payInvoiceData.input.request = rawLightning;
      }
    }

    // Scrub bearer tokens and sensitive query/hash parameters from browser URL/history
    if (
      params.has("token") ||
      params.has("mint") ||
      params.has("lightning") ||
      hash.includes("token")
    ) {
      window.history.replaceState(
        {},
        document.title,
        window.location.href.split("?")[0].split("#")[0]
      );
    }

    // startup tasks

    // debug console
    useUiStore().enableDebugConsole();

    // migrate to dexie
    await this.migrateToDexie();

    // check local storage
    this.checkLocalStorage();

    // PWA install hook
    this.registerPWAEventHook();

    // generate mnemonic only if onboarding is finished or path is 'new'
    try {
      const welcome = useWelcomeStore();
      if (!welcome.showWelcome || welcome.onboardingPath === "new") {
        this.initializeMnemonic();
      }
    } catch (e) {
      // fallback safe
      this.initializeMnemonic();
    }

    // Nostr keys are derived from the wallet seed, which does not exist yet
    // while onboarding is still pending or while the encrypted vault is locked.
    const vaultLocked = useVaultStore().locked;
    const hasSeed = !!this.mnemonic && !vaultLocked;
    if (hasSeed) {
      await this.initSigner();
      await this.initializeNpubCash();
    }

    // show welcome dialog
    this.showWelcomePage();

    // listen to NWC commands if enabled (only when encrypted vault is unlocked)
    if (this.nwcEnabled && !vaultLocked) {
      this.listenToNWCCommands();
    }

    if (this.enablePaymentRequest && hasSeed && !vaultLocked) {
      this.subscribeToNip17DirectMessages();
    }

    // Start background transaction reconciliation.
    this.startTransactionWorker();

    // reconnect all websockets
    this.checkPendingTransactions();
  },
};
</script>
