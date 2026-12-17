import { defineStore } from "pinia";
import { currentDateStr } from "src/js/utils";
import {
  useMintsStore,
  WalletProof,
  MintClass,
  StoredMint,
  isValidVerifiedMintKeys,
  MAX_KEYSETS_PER_MINT,
} from "./mints";
import { useLocalStorage } from "@vueuse/core";
import { useProofsStore } from "./proofs";
import { HistoryToken, useTokensStore } from "./tokens";
import { useReceiveTokensStore } from "./receiveTokensStore";
import { type MutexPriority, useUiStore } from "src/stores/ui";
import { useP2PKStore } from "src/stores/p2pk";
import { useSendTokensStore } from "src/stores/sendTokensStore";
import { usePRStore } from "./payment-request";
import { useTransactionWorkerStore } from "./transactionWorker";

import {
  requestMintBolt11,
  mintBolt11,
  meltQuoteInvoiceDataBolt11,
  meltQuoteBolt11,
  meltInvoiceDataBolt11,
  meltBolt11,
  checkInvoiceBolt11,
  checkOutgoingInvoiceBolt11,
  mintOnPaidBolt11,
  handleBolt11InvoiceBolt11,
} from "./walletBolt11";
import {
  requestMintBolt12,
  checkOfferAndMintBolt12,
  checkOutgoingInvoiceBolt12,
  meltQuoteInvoiceDataBolt12,
  meltInvoiceDataBolt12,
  meltBolt12,
  mintOnPaidBolt12,
} from "./walletBolt12";
import {
  requestMintOnchain,
  checkOnchainAndMint,
  checkOutgoingOnchain,
  meltQuoteInvoiceDataOnchain,
  meltInvoiceDataOnchain,
  meltOnchain,
  mintOnPaidOnchain,
} from "./walletOnchain";
import {
  type AppMeltQuote,
  checkOutgoingInvoiceGeneric,
  clearMeltChangeOutputData,
  finalizePaidMeltInvoice,
  meltGeneric,
  setMeltChangeOutputData,
} from "./walletMelt";

import _ from "underscore";
import token from "src/js/token";
import { sumProofAmounts } from "src/js/proofs";
import {
  notifyApiError,
  notifyError,
  notifySuccess,
  notifyWarning,
  notify,
} from "src/js/notify";
import {
  Amount,
  Wallet,
  Proof,
  type ProofLike,
  MintQuoteBolt11Request,
  MeltQuoteBolt11Request,
  MintQuoteBolt11Response,
  MintQuoteBolt12Response,
  MintQuoteOnchainResponse,
  CheckStateEnum,
  MintQuoteState,
  PaymentRequest,
  PaymentRequestTransportType,
  PaymentRequestTransport,
  decodePaymentRequest,
  ProofState,
  KeyChain,
  type CounterSource,
  createEphemeralCounterSource,
  StaleKeysetError,
  // ConsoleLogger,
} from "@cashu/cashu-ts";
import { cashuAmountOrZero } from "src/js/cashu-amount";
// @ts-ignore
import * as bolt11Decoder from "light-bolt11-decoder";
import { bech32 } from "bech32";
import { date } from "quasar";

// bip39 requires Buffer
// import { Buffer } from 'buffer';
// window.Buffer = Buffer;
import {
  generateMnemonic,
  mnemonicToSeedSync,
  validateMnemonic,
} from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english.js";
import {
  beginCriticalWalletWrite,
  endCriticalWalletWrite,
  isVaultLockedState,
  markVaultEnvelopeDirty,
} from "./vaultState";
import { useSettingsStore } from "./settings";
import { usePriceStore } from "./price";
import { usePaymentHistoryStore } from "./paymentHistory";
import { i18n } from "src/boot/i18n";
import { decodeBolt12Offer } from "src/js/bolt12";
import { ensurePaymentMethodMintActive } from "src/js/mint-payment-methods";
import {
  isLegacyRetailQR,
  translateLegacyQRToLightningAddress,
} from "src/js/legacy-qr";
import { isValidBitcoinAddress, onchainNetwork } from "src/js/onchain";
import {
  assertSafeHttpsUrl,
  assertValidHttpsOriginHost,
  safeHttpsImageUrl,
} from "src/js/url-validation";
import { isValidCompressedSecp256k1Pubkey } from "src/js/crypto-utils";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { PaymentMethod } from "src/stores/walletTypes";

type Invoice = {
  amount: number;
  request: string;
  quote: string;
  memo: string;
  type?: PaymentMethod;
};

const MAX_BIP32_COUNTER = 0x7fffffff;

function isVaultCurrentlyLocked(): boolean {
  return isVaultLockedState();
}

const activeSentTokenSubscriptions = new Map<string, () => void>();

export function clearAllSentTokenSubscriptions(): void {
  const cleanups = Array.from(activeSentTokenSubscriptions.values());
  activeSentTokenSubscriptions.clear();
  for (const cleanup of cleanups) {
    try {
      cleanup();
    } catch {}
  }
}

// The app uses number-typed amounts (strategy b). These types represent
// cashu-ts quote responses with top-level Amount fields converted to number.
type AppMintQuote = Omit<
  MintQuoteBolt11Response | MintQuoteBolt12Response | MintQuoteOnchainResponse,
  "amount" | "amount_paid" | "amount_issued"
> & {
  amount: number | null;
  amount_paid?: number;
  amount_issued?: number;
};

export type InvoiceHistory = Invoice & {
  id?: string;
  date: string;
  status: "pending" | "paid";
  mint: string;
  unit: string;
  mintQuote?: AppMintQuote;
  meltQuote?: AppMeltQuote;
  label?: string;
  privKey?: string;
  paidDate?: string;
  meltChangeOutputData?: any[];
  // Legacy persisted name; keep readable until old pending melts have cleared.
  meltOutputData?: any[];
  network?: string;
  // Amount entered when creating an on-chain address, in `unit`.
  requestedAmount?: number;
  parentQuote?: string;
  method?: PaymentMethod;
  direction?: "mint" | "melt";
};

function createIncomingInvoiceDraft(
  method: PaymentMethod = PaymentMethod.Bolt11
): InvoiceHistory {
  return {
    amount: 0,
    request: "",
    quote: "",
    memo: "",
    date: "",
    status: "pending",
    mint: "",
    unit: "",
    type: method,
    method,
    direction: "mint",
  };
}

type KeysetCounter = {
  id: string;
  counter: number;
};

const RECEIVE_SUCCESS_HIDE_DELAY_MS = 5000;

function normalizeMintQuote(
  quote:
    | MintQuoteBolt11Response
    | MintQuoteBolt12Response
    | MintQuoteOnchainResponse
): AppMintQuote {
  const amount = "amount" in quote ? quote.amount : null;
  const rest = { ...quote } as any;
  delete rest.amount;
  return {
    ...rest,
    amount: amount === null ? null : cashuAmountOrZero(amount),
    amount_paid:
      "amount_paid" in quote ? cashuAmountOrZero(quote.amount_paid) : undefined,
    amount_issued:
      "amount_issued" in quote
        ? cashuAmountOrZero(quote.amount_issued)
        : undefined,
  };
}
/**
 * Convert WalletProofs to Proof[] with Amount for cashu-ts APIs that
 * require Proof[] (e.g. selectProofsToSend). Strips app-local fields
 * (`reserved`, `quote`) so the result is a clean Proof.
 */
function toProofs(proofs: WalletProof[]): Proof[] {
  return proofs.map(({ reserved, quote, amount, ...rest }) => ({
    ...rest,
    amount: Amount.from(amount),
  }));
}

export const useWalletStore = defineStore("wallet", {
  state: () => {
    // Purge legacy plaintext archive of rotated mnemonics from localStorage
    if (typeof localStorage !== "undefined") {
      localStorage.removeItem("cashu.oldMnemonicCounters");
    }
    return {
      // Use the global i18n instance: useI18n() only works inside a component
      // setup, and this store may first be created from another store's action.
      t: i18n.global.t,
      mnemonic: useLocalStorage("cashu.mnemonic", "", {
        listenToStorageChanges: false,
        writeDefaults: false,
      }),
      invoiceHistory: [] as InvoiceHistory[],
      paymentHistoryUnsubscribe: null as null | (() => void),
      keysetCounters: useLocalStorage(
        "cashu.keysetCounters",
        [] as KeysetCounter[]
      ),
      // Kept empty for backwards compatibility; rotated mnemonics are never persisted.
      oldMnemonicCounters: [] as {
        mnemonic: string;
        keysetCounters: KeysetCounter[];
      }[],
      sharedCounterSource: null as CounterSource | null,
      invoiceData: createIncomingInvoiceDraft(),
      activeWebsocketConnections: 0,
      payInvoiceData: {
        blocking: false,
        paying: false,
        request: "",
        show: false,
        fee_paid: 0,
        meltQuote: {
          payload: {
            unit: "",
            request: "",
          } as MeltQuoteBolt11Request,
          response: {
            quote: "",
            amount: 0,
            fee_reserve: 0,
          } as AppMeltQuote,
          error: "",
        },
        invoice: {
          sat: 0,
          memo: "",
          request: "",
        } as {
          sat: number;
          memo: string;
          request: string;
          bolt12?: string;
        } | null,
        lnurlpay: {
          domain: "",
          callback: "",
          minSendable: 0,
          maxSendable: 0,
          metadata: {},
          successAction: {},
          routes: [],
          tag: "",
          lightningAddress: "",
        },
        lnurlauth: {},
        input: {
          request: "",
          amount: undefined,
          comment: "",
          quote: "",
        } as {
          request: string;
          amount: number | undefined;
          comment: string;
          quote: string;
        },
        paymentMethod: null as PaymentMethod | null,
      },
    };
  },
  getters: {
    seed(): Uint8Array {
      if (isVaultCurrentlyLocked()) {
        throw new Error("Wallet is locked; unlock vault before accessing seed");
      }
      if (!this.mnemonic || !this.mnemonic.trim()) {
        throw new Error("Wallet mnemonic not initialized");
      }
      return mnemonicToSeedSync(this.mnemonic);
    },
  },
  actions: {
    async initPaymentHistory() {
      const paymentHistoryStore = usePaymentHistoryStore();
      await paymentHistoryStore.init();
      if (!this.paymentHistoryUnsubscribe) {
        this.paymentHistoryUnsubscribe = paymentHistoryStore.$subscribe(
          (_mutation, state) => {
            if (isVaultLockedState()) {
              return;
            }
            this.invoiceHistory = state.invoiceHistory as InvoiceHistory[];
          },
          { detached: true }
        );
      }
      this.syncPaymentHistoryCache();
    },
    syncPaymentHistoryCache(options?: { allowWhileLocked?: boolean }) {
      if (!options?.allowWhileLocked && isVaultLockedState()) {
        return;
      }
      const paymentHistoryStore = usePaymentHistoryStore();
      this.invoiceHistory =
        paymentHistoryStore.invoiceHistory as InvoiceHistory[];
    },
    resetInvoiceData(method: PaymentMethod = PaymentMethod.Bolt11) {
      this.invoiceData = createIncomingInvoiceDraft(method);
    },
    async addPaymentHistory(invoice: InvoiceHistory) {
      if (isVaultLockedState()) {
        throw new Error("Wallet is locked; refusing to write payment history");
      }
      const paymentHistoryStore = usePaymentHistoryStore();
      await paymentHistoryStore.addPayment(invoice);
      if (isVaultLockedState()) {
        return;
      }
      this.syncPaymentHistoryCache();
    },
    setMnemonicFromUser: function (mnemonic: string) {
      const normalized = mnemonic.trim().toLowerCase().replace(/\s+/g, " ");
      if (!validateMnemonic(normalized, wordlist)) {
        throw new Error("Invalid BIP-39 mnemonic");
      }
      if (this.mnemonic !== normalized) {
        this.keysetCounters = [];
        this.sharedCounterSource = null;
        import("./nostrMintBackup")
          .then(({ useNostrMintBackupStore }) => {
            try {
              useNostrMintBackupStore().clearBackupKeys();
            } catch {}
          })
          .catch(() => {});
      }
      markVaultEnvelopeDirty();
      this.mnemonic = normalized;
    },
    /**
     * Returns a fully initialised Wallet for the active mint.
     * Calls loadMint internally, so is safe for all wallet operations.
     */
    async activeWallet(updateKeysets: boolean = false): Promise<Wallet> {
      const mints = useMintsStore();
      return this.mintWallet(
        mints.activeMintUrl,
        mints.activeUnit,
        updateKeysets
      );
    },
    async mintWallet(
      url: string,
      unit: string,
      updateKeysets: boolean = false
    ): Promise<Wallet> {
      // short-lived wallet for mint operations
      // note: the unit of the wallet will be activeUnit by default,
      // overwrite wallet.unit if needed
      const mints = useMintsStore();
      let storedMint = mints.mints.find((m) => m.url === url);
      if (!storedMint) {
        throw new Error("mint not found");
      }
      // if updateKeysets is true and keysetsLastFetched is older than 1 hour, fetch the keysets for the mint
      const ONE_HOUR = 60 * 60 * 1000;
      const lastUpdated = storedMint.lastKeysetsUpdated
        ? new Date(storedMint.lastKeysetsUpdated).getTime()
        : 0;
      const mintNeedsUpdate =
        updateKeysets && lastUpdated < Date.now() - ONE_HOUR;
      if (mintNeedsUpdate) {
        console.log("updating mint info and keys for mint", storedMint.url);
        try {
          await mints.updateMintInfoAndKeys(storedMint);
          // Re-fetch mint after update to get fresh keysets
          storedMint = mints.mints.find((m) => m.url === url) ?? storedMint;
        } catch (error: any) {
          console.error("Failed to update mint info/keys:", error);
          // Continue with potentially stale keysets rather than failing
        }
      }
      return this.createWalletInstance(storedMint, url, unit);
    },
    // Synchronous wallet creation for non-critical operations (e.g., fee calculation display)
    // Use mintWallet() with updateKeysets=true for critical operations
    mintWalletSync(url: string, unit: string): Wallet {
      const mints = useMintsStore();
      const storedMint = mints.mints.find((m) => m.url === url);
      if (!storedMint) {
        throw new Error("mint not found");
      }
      return this.createWalletInstance(storedMint, url, unit);
    },
    getOrCreateCounterSource(): CounterSource {
      if (!this.sharedCounterSource) {
        const initial = Object.fromEntries(
          this.keysetCounters.map(({ id, counter }) => [id, counter])
        );
        this.sharedCounterSource = createEphemeralCounterSource(initial);
      }
      return this.sharedCounterSource;
    },
    syncCounterToStorage(keysetId: string, next: number) {
      if (!Number.isSafeInteger(next) || next < 0 || next > MAX_BIP32_COUNTER) {
        throw new RangeError(
          `Keyset counter out of BIP-32 bounds: ${String(next)}`
        );
      }
      const entry = this.keysetCounters.find((c) => c.id === keysetId);
      if (entry) {
        entry.counter = Math.max(entry.counter, next);
      } else {
        this.keysetCounters.push({ id: keysetId, counter: next });
      }
    },
    keysetCounter(id: string): number {
      return this.keysetCounters.find((c) => c.id === id)?.counter ?? 0;
    },
    async increaseKeysetCounter(id: string, by: number) {
      if (!Number.isSafeInteger(by) || by <= 0) {
        throw new RangeError(`Invalid keyset counter increment: ${String(by)}`);
      }
      const next = this.keysetCounter(id) + by;
      if (!Number.isSafeInteger(next) || next > MAX_BIP32_COUNTER) {
        throw new RangeError(
          `Keyset counter would exceed BIP-32 limit: ${String(next)}`
        );
      }
      const src = this.getOrCreateCounterSource();
      await src.advanceToAtLeast(id, next);
      this.syncCounterToStorage(id, next);
    },
    createWalletInstance(
      storedMint: StoredMint,
      url: string,
      unit: string
    ): Wallet {
      const mints = useMintsStore();
      if (this.mnemonic == "") {
        if (isVaultCurrentlyLocked()) {
          throw new Error(
            "Wallet is locked; unlock vault before accessing keys"
          );
        }
        const existingStoredMnemonic =
          typeof localStorage !== "undefined" &&
          localStorage.getItem("cashu.vault.enabled") !== "true"
            ? localStorage.getItem("cashu.mnemonic")
            : null;
        if (existingStoredMnemonic && existingStoredMnemonic.trim()) {
          this.mnemonic = existingStoredMnemonic;
        } else {
          markVaultEnvelopeDirty();
          this.mnemonic = generateMnemonic(wordlist);
        }
      }
      const bip39seed = mnemonicToSeedSync(this.mnemonic);
      const wallet = new Wallet(url, {
        unit,
        bip39seed,
        counterSource: this.getOrCreateCounterSource(),
        // logger: new ConsoleLogger("debug"),
      });
      wallet.on.countersReserved(({ keysetId, next }) => {
        this.syncCounterToStorage(keysetId, next);
      });
      wallet.on.keychainUpdated(({ cache }) => {
        const mint = mints.mints.find((m) => m.url === url);
        if (!mint) return;

        // Cashu TS repairs its short-lived wallet snapshot after a keyset
        // rejection. Enforce the same collision, unit-immutability, count,
        // and NUT-02 keyset ID derivation checks before persisting.
        const { keysets, keys } = KeyChain.cacheToMintDTO(cache);
        try {
          mints.validateKeysetsForMint(mint, keysets);
        } catch (error) {
          console.warn(
            "Rejected unsafe keychain update from mint:",
            url,
            error
          );
          return;
        }
        const nextKeysets = [
          ...mint.keysets.filter((existing) =>
            keysets.every((updated) => updated.id !== existing.id)
          ),
          ...keysets,
        ];
        if (nextKeysets.length > MAX_KEYSETS_PER_MINT) {
          console.warn(
            "Rejected keychain update exceeding max keyset count from mint:",
            url
          );
          return;
        }
        const keysetById = new Map(keysets.map((k) => [k.id, k]));
        const verifiedKeys = keys.filter((entry) => {
          const meta =
            keysetById.get(entry.id) ??
            mint.keysets.find((k) => k.id === entry.id);
          return Boolean(meta) && isValidVerifiedMintKeys(entry, meta);
        });
        mint.keysets = nextKeysets;
        mint.keys = [
          ...mint.keys.filter((existing) =>
            verifiedKeys.every((updated) => updated.id !== existing.id)
          ),
          ...verifiedKeys,
        ];
      });
      // Load the caches
      const keychainCache = KeyChain.mintToCacheDTO(
        url,
        storedMint.keysets,
        storedMint.keys
      );
      if (storedMint.info) {
        wallet.loadMintFromCache(storedMint.info, keychainCache);
      }
      return wallet;
    },
    mnemonicToSeedSync: function (mnemonic: string): Uint8Array {
      return mnemonicToSeedSync(mnemonic);
    },
    newMnemonic: function () {
      // Do not retain rotated mnemonics in plaintext storage.
      if (typeof localStorage !== "undefined") {
        localStorage.removeItem("cashu.oldMnemonicCounters");
      }
      this.oldMnemonicCounters = [];
      this.keysetCounters = [];
      this.sharedCounterSource = null; // force re-creation on next wallet init
      markVaultEnvelopeDirty();
      this.mnemonic = generateMnemonic(wordlist);
      // Clear cached seed-derived backup keys so future backups use the new seed
      import("./nostrMintBackup")
        .then(({ useNostrMintBackupStore }) => {
          try {
            useNostrMintBackupStore().clearBackupKeys();
          } catch {}
        })
        .catch(() => {});
    },
    retryOnceOnRecoverableError: async function <T>(
      keysetId: string,
      operation: () => Promise<T>,
      notifyUser = true
    ): Promise<T> {
      try {
        return await operation();
      } catch (error: any) {
        // Cashu TS v4.9.0+ refreshes the wallet snapshot when a mint rejects
        // outputs on a retired keyset, then asks the caller to retry.
        if (error instanceof StaleKeysetError && error.repaired) {
          if (notifyUser) {
            notify(this.t("wallet.notifications.trying_again"));
          }
          return await operation();
        }
        const handled = await this.handleOutputsHaveAlreadyBeenSignedError(
          keysetId,
          error,
          notifyUser
        );
        if (!handled) {
          throw error;
        }
        // Counter source is shared — the bump from handleOutputsHaveAlreadyBeenSignedError
        // is already visible to the wallet, so just retry.
        return await operation();
      }
    },
    getKeyset(
      mintUrl: string | null = null,
      unit: string | null = null
    ): string {
      unit = unit || useMintsStore().activeUnit;
      mintUrl = mintUrl || useMintsStore().activeMintUrl;
      const mint = useMintsStore().mints.find((m) => m.url === mintUrl);
      if (!mint) {
        throw new Error("mint not found");
      }
      const mintClass = new MintClass(mint);
      // const mintStore = useMintsStore();
      const keysets = mint.keysets;
      if (keysets == null || keysets.length == 0) {
        throw new Error("no keysets found.");
      }
      const unitKeysets = mintClass.unitKeysets(unit);
      if (unitKeysets == null || unitKeysets.length == 0) {
        console.error("no keysets found for unit", unit);
        throw new Error("no keysets found for unit");
      }
      // select the keyset id
      // const keyset_id = unitKeysets[0].id;
      // rules for selection:
      // - filter all keysets that are active=true
      // - order by id (whether it is hex or base64)
      // - order by input_fee_ppk (ascending) TODO: this is not implemented yet
      // - select the first one
      const activeKeysets = unitKeysets.filter((k) => k.active);
      const hexKeysets = activeKeysets.filter((k) => k.id.startsWith("00"));
      const base64Keysets = activeKeysets.filter((k) => !k.id.startsWith("00"));
      const sortedKeysets = hexKeysets.concat(base64Keysets);
      // const sortedKeysets = _.sortBy(activeKeysets, k => [k.id, k.input_fee_ppk])
      if (sortedKeysets.length == 0) {
        console.error("no active keysets found for unit", unit);
        throw new Error("no active keysets found for unit");
      }
      return sortedKeysets[0].id;
    },
    /**
     * Sets an invoice status to paid
     */
    async setInvoicePaid(
      quoteId: string,
      updates?: { amount?: number; mintQuote?: any }
    ) {
      const invoice = this.invoiceHistory.find((i) => i.quote === quoteId);
      if (!invoice) return;
      invoice.status = "paid";
      invoice.paidDate = currentDateStr();
      if (updates?.amount !== undefined) invoice.amount = updates.amount;
      if (updates?.mintQuote) invoice.mintQuote = updates.mintQuote;

      // Update invoiceData if it matches the paid invoice
      if (this.invoiceData.quote === quoteId) {
        this.invoiceData.status = "paid";
        this.invoiceData.paidDate = invoice.paidDate;
        if (updates?.amount !== undefined) {
          this.invoiceData.amount = updates.amount;
        }
        if (updates?.mintQuote) this.invoiceData.mintQuote = updates.mintQuote;
      }
      try {
        const paymentHistoryStore = usePaymentHistoryStore();
        const paidDate = await paymentHistoryStore.setPaymentPaid(
          quoteId,
          updates
        );
        if (paidDate) {
          this.syncPaymentHistoryCache();
        }
      } catch (error) {
        console.error("Could not persist paid payment history", error);
      }
    },

    hideInvoiceDetailsAfterReceiveSuccess(
      quoteId: string,
      delayMs = RECEIVE_SUCCESS_HIDE_DELAY_MS
    ) {
      setTimeout(() => {
        if (this.invoiceData?.quote === quoteId) {
          useUiStore().showInvoiceDetails = false;
        }
      }, delayMs);
    },

    splitAmount: function (value: number) {
      // returns optimal 2^n split using BigInt to avoid 32-bit signed bitwise overflow
      if (!Number.isSafeInteger(value) || value <= 0) {
        return [];
      }
      const chunks: Array<number> = [];
      let remaining = BigInt(value);
      for (let i = 0n; remaining > 0n; i++) {
        if ((remaining & 1n) !== 0n) {
          chunks.push(Number(1n << i));
        }
        remaining >>= 1n;
      }
      return chunks;
    },
    coinSelect: function (
      proofs: WalletProof[],
      wallet: Wallet,
      amount: number,
      includeFees: boolean = false
    ): WalletProof[] {
      if (sumProofAmounts(proofs) < amount) {
        // there are not enough proofs to pay the amount
        return [];
      }
      const { send: selectedProofs, keep: _ } = wallet.selectProofsToSend(
        toProofs(proofs),
        amount,
        includeFees
      );
      const selectedWalletProofs = selectedProofs.map((p) => {
        return {
          ...p,
          amount: cashuAmountOrZero(p.amount),
          reserved: false,
        } as WalletProof;
      });
      return selectedWalletProofs;
    },
    spendableProofs: function (
      proofs: WalletProof[],
      amount: number
    ): WalletProof[] {
      const proofsStore = useProofsStore();
      const spendableProofs = proofsStore.getUnreservedProofs(proofs);
      if (proofsStore.sumProofs(spendableProofs) < amount) {
        throw Error(this.t("wallet.notifications.balance_too_low"));
      }
      return spendableProofs;
    },
    getFeesForProofs: function (
      proofs: Array<Pick<ProofLike, "id">>,
      mintUrl?: string,
      unit?: string
    ): number {
      const mints = useMintsStore();
      const wallet = this.mintWalletSync(
        mintUrl ?? mints.activeMintUrl,
        unit ?? mints.activeUnit
      );
      return cashuAmountOrZero(wallet.getFeesForProofs(proofs));
    },
    sendToLock: async function (
      proofs: WalletProof[],
      wallet: Wallet,
      amount: number,
      receiverPubkey: string,
      mutexPriority: MutexPriority = "normal"
    ) {
      const p2pkStore = useP2PKStore();
      let normalizedPubkey = String(receiverPubkey || "").trim();
      try {
        normalizedPubkey = p2pkStore.maybeConvertNpub(normalizedPubkey);
      } catch {
        throw new Error("Invalid receiver P2PK public key");
      }
      if (!isValidCompressedSecp256k1Pubkey(normalizedPubkey)) {
        throw new Error("Invalid receiver P2PK public key");
      }
      const uiStore = useUiStore();
      await uiStore.lockMutex(mutexPriority);
      let criticalWriteStarted = false;
      try {
        if (isVaultLockedState()) {
          throw new Error("Wallet is locked; refusing to send proofs");
        }
        beginCriticalWalletWrite();
        criticalWriteStarted = true;
        const proofsStore = useProofsStore();
        const freshProofs =
          typeof proofsStore.filterUnreservedInDb === "function"
            ? await proofsStore.filterUnreservedInDb(proofs)
            : proofs;
        const spendableProofs = this.spendableProofs(freshProofs, amount);
        const proofsToSend = this.coinSelect(
          spendableProofs,
          wallet,
          amount,
          true
        );
        if (!proofsToSend.length) {
          throw new Error(this.t("wallet.notifications.balance_too_low"));
        }
        const { keep, send: sendProofs } =
          await this.retryOnceOnRecoverableError(wallet.keysetId, async () =>
            wallet.ops
              .send(amount, toProofs(proofsToSend))
              .keyset(wallet.keysetId)
              .asLocked({ pubkey: normalizedPubkey })
              .run()
          );
        // keep may mix fresh change proofs with unselected passthrough inputs
        // already stored in Dexie. Diff secrets to avoid ConstraintError and
        // preserve non-deterministic P2PK-locked sendProofs.
        const inputSecrets = new Set(proofsToSend.map((p) => p.secret));
        const keptSecrets = new Set(keep.map((p) => p.secret));
        const keepProofs = keep.filter((p) => !inputSecrets.has(p.secret));
        const swappedProofs = proofsToSend.filter(
          (p) => !keptSecrets.has(p.secret)
        );
        // Persist change proofs BEFORE removing spent inputs so a crash
        // between IndexedDB writes cannot destroy change proofs.
        await proofsStore.addProofs(keepProofs);
        await proofsStore.removeProofs(swappedProofs);
        return { keepProofs, sendProofs };
      } finally {
        if (criticalWriteStarted) {
          endCriticalWalletWrite();
        }
        uiStore.unlockMutex();
      }
    },
    sendToRequest: async function (
      proofs: WalletProof[],
      wallet: Wallet,
      request: PaymentRequest,
      amount?: number,
      mutexPriority: MutexPriority = "normal"
    ): Promise<{ keepProofs: ProofLike[]; sendProofs: ProofLike[] }> {
      // cashu-ts applies the request's mint, unit, fee and lock terms (NUT-18).
      // Pass `amount` only for amountless requests; the caller owns sendProofs.
      const uiStore = useUiStore();
      await uiStore.lockMutex(mutexPriority);
      let criticalWriteStarted = false;
      try {
        if (isVaultLockedState()) {
          throw new Error("Wallet is locked; refusing to send proofs");
        }
        beginCriticalWalletWrite();
        criticalWriteStarted = true;
        const proofsStore = useProofsStore();
        const freshProofs =
          typeof proofsStore.filterUnreservedInDb === "function"
            ? await proofsStore.filterUnreservedInDb(proofs)
            : proofs;
        const spendableProofs = toProofs(
          this.spendableProofs(
            freshProofs,
            amount ?? cashuAmountOrZero(request.amount)
          )
        );
        // Hand over an exact match without a swap, as send() does. A lock always needs a swap.
        if (!request.nut10) {
          const exact = wallet.ops
            .sendToRequest(request, spendableProofs, amount)
            .offlineExactOnly();
          let matched = new Set<string>();
          try {
            matched = new Set((await exact.run()).send.map((p) => p.secret));
          } catch {
            // exact-match search timed out; the swap will handle it
          }
          // Send our stored proofs, as the offline result drops their DLEQ.
          const exactMatch = spendableProofs.filter((p) =>
            matched.has(p.secret)
          );
          if (exactMatch.length > 0) {
            await proofsStore.removeProofs(exactMatch);
            return { keepProofs: [], sendProofs: exactMatch };
          }
        }
        const { keep, send } = await this.retryOnceOnRecoverableError(
          wallet.keysetId,
          async () => {
            const builder = wallet.ops
              .sendToRequest(request, spendableProofs, amount)
              .keyset(wallet.keysetId)
              .proofsWeHave(spendableProofs);
            // A locked request fixes its own send outputs.
            return (request.nut10 ? builder : builder.asDeterministic()).run();
          }
        );
        // keep mixes fresh proofs with un-selected passthrough proofs.
        const spendableSecrets = new Set(spendableProofs.map((p) => p.secret));
        const keptSecrets = new Set(keep.map((p) => p.secret));
        const keepProofs = keep.filter((p) => !spendableSecrets.has(p.secret));
        await proofsStore.addProofs(keepProofs);
        await proofsStore.removeProofs(
          spendableProofs.filter((p) => !keptSecrets.has(p.secret))
        );
        return { keepProofs, sendProofs: send };
      } finally {
        if (criticalWriteStarted) {
          endCriticalWalletWrite();
        }
        uiStore.unlockMutex();
      }
    },
    send: async function (
      proofs: WalletProof[],
      wallet: Wallet,
      amount: number,
      invalidate: boolean = false,
      includeFees: boolean = false,
      mutexPriority: MutexPriority = "normal",
      options?: { skipMutex?: boolean; reserveQuote?: string }
    ): Promise<{ keepProofs: ProofLike[]; sendProofs: ProofLike[] }> {
      // Returns sendProofs summing to `amount` (plus input fees when
      // includeFees=true). Tries an offline exact-match first; otherwise
      // swaps via the mint. Reserves sendProofs in proofsStore on success,
      // or removes them if `invalidate` is true (caller takes ownership).
      const proofsStore = useProofsStore();
      const uIStore = useUiStore();
      const skipMutex = Boolean(options?.skipMutex);
      if (!skipMutex) {
        await uIStore.lockMutex(mutexPriority);
      }
      let criticalWriteStarted = false;
      try {
        if (isVaultLockedState()) {
          throw new Error("Wallet is locked; refusing to send proofs");
        }
        beginCriticalWalletWrite();
        criticalWriteStarted = true;
        const freshProofs =
          typeof proofsStore.filterUnreservedInDb === "function"
            ? await proofsStore.filterUnreservedInDb(proofs)
            : proofs;
        const spendableProofs: Proof[] = toProofs(
          this.spendableProofs(freshProofs, amount)
        );

        let keepProofs: ProofLike[] = [];
        let sendProofs: ProofLike[] = [];

        // Try to avoid a swap by selecting an exact match. selectProofsToSend
        // returns { send: [] } when no subset is found and throws if exact-match
        // search exceeds MAX_TIMEMS. Fall through to swap in either case.
        let exactMatch: ProofLike[] = [];
        try {
          exactMatch = wallet.selectProofsToSend(
            spendableProofs,
            amount,
            includeFees,
            true // exact match
          ).send;
        } catch {
          // exact-match search timed out; the swap will handle it
        }
        if (exactMatch.length > 0) {
          sendProofs = exactMatch;
        } else {
          // we need to swap!
          // get a new wallet with potentially updated keysets / info
          const swapWallet = await this.mintWallet(
            wallet.mint.mintUrl,
            wallet.unit,
            true // update keysets
          );
          // includeFees=true inflates send outputs so sendProofs sum to
          // amount + fees(sendProofs): required for melt and includeFees sends.
          const swapResult = await this.retryOnceOnRecoverableError(
            swapWallet.keysetId,
            async () =>
              swapWallet.ops
                .send(amount, spendableProofs)
                .asDeterministic()
                .keyset(swapWallet.keysetId)
                .proofsWeHave(spendableProofs)
                .includeFees(includeFees)
                .run()
          );
          // swapResult.keep mixes fresh proofs (new secrets) with any
          // un-selected passthrough proofs (already in spendableProofs).
          const spendableSecrets = new Set(
            spendableProofs.map((p) => p.secret)
          );
          const returnedKeepSecrets = new Set(
            swapResult.keep.map((k) => k.secret)
          );
          sendProofs = swapResult.send;
          keepProofs = swapResult.keep.filter(
            (k) => !spendableSecrets.has(k.secret)
          );
          const swappedProofs = spendableProofs.filter(
            (p) => !returnedKeepSecrets.has(p.secret)
          );
          await proofsStore.addProofs(keepProofs);
          await proofsStore.addProofs(sendProofs);
          await proofsStore.removeProofs(swappedProofs);
        }
        // Proofs are being sent externally, remove from store
        if (invalidate) {
          await proofsStore.removeProofs(sendProofs);
        }
        // Finally, reserve sendProofs as nothing above threw.
        await proofsStore.setReserved(sendProofs, true, options?.reserveQuote);
        return { keepProofs, sendProofs };
      } catch (error: any) {
        console.error(error);
        notifyApiError(error);
        throw error;
      } finally {
        if (criticalWriteStarted) {
          endCriticalWalletWrite();
        }
        if (!skipMutex) {
          uIStore.unlockMutex();
        }
      }
    },
    redeem: async function (
      encodedToken?: string,
      p2pkPrivateKey?: string | string[]
    ) {
      /*
      Receives a token that is prepared in the receiveToken – it is not yet in the history
      */
      const uIStore = useUiStore();
      const mintStore = useMintsStore();
      const p2pkStore = useP2PKStore();
      const receiveStore = useReceiveTokensStore();
      const tokenStore = useTokensStore();
      const proofsStore = useProofsStore();
      const wasReceiveDialogVisible = receiveStore.showReceiveTokens;
      const tokenStr = encodedToken ?? receiveStore.receiveData.tokensBase64;
      const privkey = p2pkPrivateKey ?? receiveStore.receiveData.p2pkPrivateKey;
      // Clear shared reactive private key state immediately to avoid lingering secret exposure
      receiveStore.receiveData.p2pkPrivateKey = "";

      if (!tokenStr || tokenStr.length == 0) {
        throw new Error("no tokens provided.");
      }
      const tokenJson = await token.decodeFull(tokenStr, {
        allowUntrustedMintFetch: true,
      });
      if (tokenJson == undefined) {
        throw new Error("no tokens provided.");
      }
      const proofs = token.getProofs(tokenJson);
      if (proofs.length == 0) {
        throw new Error("no proofs found.");
      }
      const inputAmount = sumProofAmounts(proofs);
      let fee = 0;
      const mintInToken = token.getMint(tokenJson);
      const unitInToken = token.getUnit(tokenJson);

      const historyToken = {
        amount: inputAmount,
        token: tokenStr,
        unit: unitInToken,
        mint: mintInToken,
        fee: fee,
      };
      const mintWallet = await this.mintWallet(
        historyToken.mint,
        historyToken.unit,
        true
      );
      const mint = mintStore.mints.find((m) => m.url === historyToken.mint);
      if (!mint) {
        throw new Error("mint not found");
      }
      await uIStore.lockMutex();
      let criticalWriteStarted = false;
      let outputAmount: number;
      try {
        if (isVaultLockedState()) {
          throw new Error("Wallet is locked; refusing to redeem token");
        }
        beginCriticalWalletWrite();
        criticalWriteStarted = true;
        // redeem
        let proofs: Proof[];
        try {
          proofs = await this.retryOnceOnRecoverableError(
            mintWallet.keysetId,
            async () =>
              mintWallet.ops
                .receive(tokenStr)
                .asDeterministic()
                .privkey(privkey)
                .proofsWeHave(mintStore.mintUnitProofs(mint, historyToken.unit))
                .run()
          );
          const receivedAmount = proofsStore.sumProofs(proofs);
          if (
            !Number.isSafeInteger(receivedAmount) ||
            receivedAmount <= 0 ||
            receivedAmount > inputAmount
          ) {
            throw new Error(
              `Mint returned invalid redeemed proof sum: ${receivedAmount} (input ${inputAmount})`
            );
          }
          await proofsStore.addMissingProofs(proofs);
        } catch (error: any) {
          console.error(error);
          throw new Error("Error receiving tokens: " + error);
        }

        p2pkStore.setPrivateKeyUsed(privkey);

        outputAmount = proofsStore.sumProofs(proofs);
      } catch (error: any) {
        console.error(error);
        notifyApiError(error);
        throw error;
      } finally {
        if (criticalWriteStarted) {
          endCriticalWalletWrite();
        }
        uIStore.unlockMutex();
      }

      // The proofs are stored. The history writes below do not need the
      // wallet mutex, and a failed write must not report the receive as
      // failed, nor skip the other history write.
      const receivedToken = historyToken.token;
      const saveToHistory = async <T>(
        write: () => Promise<T>
      ): Promise<T | undefined> => {
        try {
          return await write();
        } catch (error: any) {
          notifyApiError(
            error,
            this.t("wallet.notifications.history_save_failed")
          );
          return undefined;
        }
      };
      // if token is already in history, set to paid, else add to history
      let recorded = false;
      if (
        tokenStore.historyTokens.find(
          (t) => t.token === receivedToken && t.amount > 0
        )
      ) {
        // false means there is no stored row to update (its first write
        // failed), so a paid row is added below instead
        recorded =
          (await saveToHistory(() =>
            tokenStore.setTokenPaid(receivedToken)
          )) !== false;
      }
      if (!recorded) {
        // if this is a self-sent token, we will find an outgoing token with the inverse amount
        if (
          tokenStore.historyTokens.find(
            (t) => t.token === receivedToken && t.amount < 0
          )
        ) {
          await saveToHistory(() => tokenStore.setTokenPaid(receivedToken));
        }
        fee = inputAmount - outputAmount;
        historyToken.fee = fee;
        historyToken.amount = outputAmount;
        await saveToHistory(() => tokenStore.addPaidToken(historyToken));
      }
      useUiStore().vibrate();
      let message = this.t("wallet.notifications.received", {
        amount: uIStore.formatCurrency(outputAmount, historyToken.unit),
      });
      if (fee > 0) {
        message += this.t("wallet.notifications.fee", {
          fee: uIStore.formatCurrency(fee, historyToken.unit),
        });
      }
      notifySuccess(message);
      // Another token may have been opened meanwhile; only close the receive
      // view if it still shows this one.
      if (
        wasReceiveDialogVisible &&
        receiveStore.receiveData.tokensBase64 === receivedToken
      ) {
        receiveStore.showReceiveTokens = false;
        uIStore.closeDialogs();
      }
    },

    // Minting and melting
    requestMint: requestMintBolt11,
    mint: mintBolt11,
    // Dispatch to Bolt11 or Bolt12 depending on parsed input
    meltQuoteInvoiceData: async function () {
      if (
        this.payInvoiceData?.invoice &&
        (this.payInvoiceData.invoice as any).onchain
      ) {
        return await meltQuoteInvoiceDataOnchain.call(this);
      } else if (
        this.payInvoiceData?.invoice &&
        (this.payInvoiceData.invoice as any).bolt12
      ) {
        return await meltQuoteInvoiceDataBolt12.call(this);
      } else {
        return await meltQuoteInvoiceDataBolt11.call(this);
      }
    },
    meltQuote: meltQuoteBolt11,
    meltInvoiceData: async function (
      silent?: boolean,
      mutexPriority: MutexPriority = "normal"
    ) {
      if (
        this.payInvoiceData?.invoice &&
        (this.payInvoiceData.invoice as any).onchain
      ) {
        return await meltInvoiceDataOnchain.call(this, silent, mutexPriority);
      } else if (
        this.payInvoiceData?.invoice &&
        (this.payInvoiceData.invoice as any).bolt12
      ) {
        return await meltInvoiceDataBolt12.call(this, silent, mutexPriority);
      } else {
        return await meltInvoiceDataBolt11.call(this, silent, mutexPriority);
      }
    },
    meltGeneric: meltGeneric,
    melt: meltBolt11,

    // Alias functions for bolt11 compatibility
    requestMintBolt11: requestMintBolt11,
    mintBolt11: mintBolt11,
    meltQuoteInvoiceDataBolt11: meltQuoteInvoiceDataBolt11,
    meltQuoteBolt11: meltQuoteBolt11,
    meltInvoiceDataBolt11: meltInvoiceDataBolt11,
    meltBolt11: meltBolt11,
    // Bolt12 explicit aliases
    requestMintBolt12: requestMintBolt12,
    meltQuoteInvoiceDataBolt12: meltQuoteInvoiceDataBolt12,
    meltInvoiceDataBolt12: meltInvoiceDataBolt12,
    meltBolt12: meltBolt12,
    mintOnPaidBolt12: mintOnPaidBolt12,
    // On-chain explicit aliases
    requestMintOnchain: requestMintOnchain,
    meltQuoteInvoiceDataOnchain: meltQuoteInvoiceDataOnchain,
    meltInvoiceDataOnchain: meltInvoiceDataOnchain,
    meltOnchain: meltOnchain,
    mintOnPaidOnchain: mintOnPaidOnchain,
    // /check
    checkProofsSpendable: async function (
      proofs: WalletProof[],
      wallet: Wallet,
      update_history = false
    ) {
      /*
      checks with the mint whether an array of proofs is still
      spendable or already invalidated
      */
      const uIStore = useUiStore();
      const proofsStore = useProofsStore();
      const tokenStore = useTokensStore();
      if (proofs.length == 0) {
        return;
      }
      try {
        const { spent: spentProofs } = await wallet.groupProofsByState(
          toProofs(proofs)
        );
        if (spentProofs.length) {
          await proofsStore.removeProofs(spentProofs);
          // update UI
          const serializedProofs = proofsStore.serializeProofs(spentProofs);
          if (serializedProofs == null) {
            throw new Error("could not serialize proofs.");
          }
          if (update_history) {
            // The spent proofs are already removed: a failed history write
            // must not abort the check (or a caller's remaining batches).
            try {
              await tokenStore.addPaidToken({
                amount: -proofsStore.sumProofs(spentProofs),
                token: serializedProofs,
                unit: wallet.unit,
                mint: wallet.mint.mintUrl,
              });
            } catch (error: any) {
              notifyApiError(
                error,
                this.t("wallet.notifications.history_save_failed")
              );
            }
          }
        }
        // return spent proofs
        return spentProofs;
      } catch (error: any) {
        console.error(error);
        notifyApiError(error);
        throw error;
      }
    },
    checkTokenSpendable: async function (
      historyToken: HistoryToken,
      verbose: boolean = true
    ) {
      /*
      checks whether a base64-encoded token (from the history table) has been spent already.
      if it is spent, the appropraite entry in the history table is set to paid.
      */
      const uIStore = useUiStore();
      const mintStore = useMintsStore();
      const tokenStore = useTokensStore();
      const proofsStore = useProofsStore();

      let proofs: WalletProof[];
      let mintWallet: Wallet;
      try {
        const tokenJson = await token.decodeFull(historyToken.token);
        if (tokenJson == undefined) {
          throw new Error("no tokens provided.");
        }
        proofs = token.getProofs(tokenJson);
        mintWallet = await this.mintWallet(
          historyToken.mint,
          historyToken.unit
        );

        const mint = mintStore.mints.find((m) => m.url === historyToken.mint);
        if (!mint) {
          throw new Error("mint not found");
        }
      } catch (error: any) {
        // checkProofsSpendable reports its own errors; report these here
        if (verbose) notifyApiError(error);
        throw error;
      }
      const spentProofs = await this.checkProofsSpendable(proofs, mintWallet);
      // Report a failed history write here (checks the user started are
      // verbose), then rethrow so the transaction worker retries the token.
      const saveToHistory = async (write: () => Promise<unknown>) => {
        try {
          await write();
        } catch (error: any) {
          if (verbose) {
            notifyApiError(
              error,
              this.t("wallet.notifications.history_save_failed")
            );
          }
          throw error;
        }
      };
      if (spentProofs != undefined && spentProofs.length == proofs.length) {
        // all proofs are spent, set token to paid
        await saveToHistory(() => tokenStore.setTokenPaid(historyToken.token));
      } else if (
        spentProofs != undefined &&
        spentProofs.length &&
        spentProofs.length < proofs.length
      ) {
        // not all proofs are spent, we remove the spent part of the token from the history
        const spentAmount = proofsStore.sumProofs(spentProofs);
        const serializedSpentProofs = proofsStore.serializeProofs(spentProofs);
        const unspentProofs = proofs.filter(
          (p) => !spentProofs.find((sp) => sp.secret === p.secret)
        );
        const unspentAmount = proofsStore.sumProofs(unspentProofs);
        const serializedUnspentProofs =
          proofsStore.serializeProofs(unspentProofs);

        if (serializedSpentProofs && serializedUnspentProofs) {
          // mark the spent part as paid and add the unspent proofs back to the
          // history as a pending entry, in one write
          await saveToHistory(() =>
            tokenStore.splitHistoryToken(
              historyToken.token,
              { amount: spentAmount, token: serializedSpentProofs },
              { amount: unspentAmount, token: serializedUnspentProofs }
            )
          );
        }
      }
      if (spentProofs != undefined && spentProofs.length) {
        useUiStore().vibrate();
        const proofStore = useProofsStore();
        notifySuccess(
          this.t("wallet.notifications.sent", {
            amount: uIStore.formatCurrency(
              proofStore.sumProofs(spentProofs),
              historyToken.unit
            ),
          })
        );
      } else {
        console.log("### token not paid yet");
        if (verbose) {
          notify(this.t("wallet.notifications.token_still_pending"));
        }
        return false;
      }
      return true;
    },
    checkInvoiceBolt11: async function (
      quote: string,
      verbose = true,
      hideInvoiceDetailsOnMint = true
    ) {
      return await checkInvoiceBolt11.call(
        this,
        quote,
        verbose,
        hideInvoiceDetailsOnMint
      );
    },
    checkOutgoingInvoiceGeneric: checkOutgoingInvoiceGeneric,
    finalizePaidMeltInvoice: finalizePaidMeltInvoice,
    checkOutgoingInvoiceBolt11: async function (quote: string, verbose = true) {
      return await checkOutgoingInvoiceBolt11.call(this, quote, verbose);
    },
    checkOutgoingInvoiceBolt12: async function (quote: string, verbose = true) {
      return await checkOutgoingInvoiceBolt12.call(this, quote, verbose);
    },
    checkOutgoingOnchain: async function (quote: string, verbose = true) {
      return await checkOutgoingOnchain.call(this, quote, verbose);
    },
    checkOutgoingInvoice: async function (quote: string, verbose = true) {
      const invoice = this.invoiceHistory.find((i) => i.quote === quote);
      if (!invoice) {
        throw new Error("invoice not found");
      }
      if (invoice.type === PaymentMethod.Onchain) {
        return await this.checkOutgoingOnchain(quote, verbose);
      }
      if (invoice.type === PaymentMethod.Bolt12) {
        return await this.checkOutgoingInvoiceBolt12(quote, verbose);
      }
      return await this.checkOutgoingInvoiceBolt11(quote, verbose);
    },
    checkOfferAndMintBolt12: async function (
      quote: string,
      verbose = true,
      hideInvoiceDetailsOnMint = true
    ) {
      return await checkOfferAndMintBolt12.call(
        this,
        quote,
        verbose,
        hideInvoiceDetailsOnMint
      );
    },
    checkOnchainAndMint: async function (
      quote: string,
      verbose = true,
      hideInvoiceDetailsOnMint = true
    ) {
      return await checkOnchainAndMint.call(
        this,
        quote,
        verbose,
        hideInvoiceDetailsOnMint
      );
    },
    onTokenPaid: async function (historyToken: HistoryToken) {
      const sendTokensStore = useSendTokensStore();
      const uIStore = useUiStore();
      const mintStore = useMintsStore();
      const settingsStore = useSettingsStore();
      if (!settingsStore.checkSentTokens) {
        console.log(
          "settingsStore.checkSentTokens is disabled, skipping token check"
        );
        return;
      }
      useTransactionWorkerStore().addOutgoingTokenToChecker?.(
        historyToken.token,
        true
      );
      const mint = mintStore.mints.find((m) => m.url === historyToken.mint);
      if (!mint) {
        throw new Error("mint not found");
      }
      if (
        !settingsStore.useWebsockets ||
        !mint.info?.nuts[17]?.supported ||
        !mint.info?.nuts[17]?.supported.find(
          (s) =>
            s.method === PaymentMethod.Bolt11 &&
            s.unit == historyToken.unit &&
            s.commands.indexOf("proof_state") != -1
        )
      ) {
        console.log(
          "Websockets not supported; the transaction worker will continue checking the token."
        );
        return;
      }

      const subscriptionKey = bytesToHex(
        sha256(new TextEncoder().encode(historyToken.token))
      );
      if (activeSentTokenSubscriptions.has(subscriptionKey)) {
        console.log("Proof-state listener already active for sent token.");
        return;
      }

      let unsubscribe: (() => void) | undefined;
      let cleanupRequested = false;
      let cleanedUp = false;
      let incrementedConnections = false;
      const cleanup = () => {
        if (cleanedUp) {
          if (unsubscribe && cleanupRequested) {
            const fn = unsubscribe;
            unsubscribe = undefined;
            fn();
          }
          return;
        }
        cleanedUp = true;
        if (unsubscribe) {
          const fn = unsubscribe;
          unsubscribe = undefined;
          fn();
        } else {
          cleanupRequested = true;
        }
        activeSentTokenSubscriptions.delete(subscriptionKey);
        if (incrementedConnections) {
          incrementedConnections = false;
          this.activeWebsocketConnections = Math.max(
            0,
            this.activeWebsocketConnections - 1
          );
        }
      };
      activeSentTokenSubscriptions.set(subscriptionKey, cleanup);

      try {
        console.log("onTokenPaid kicking off websocket");
        const tokenJson = await token.decodeFull(historyToken.token);
        if (tokenJson == undefined) {
          throw new Error("no tokens provided.");
        }
        const proofs = token.getProofs(tokenJson);
        const oneProof = [proofs[0]];
        this.activeWebsocketConnections++;
        incrementedConnections = true;
        const wallet = await this.mintWallet(
          historyToken.mint,
          historyToken.unit
        );
        let proofCheckInProgress = false;
        unsubscribe = await wallet.on.proofStateUpdates(
          toProofs(oneProof),
          async (proofState: ProofState & { proof: Proof }) => {
            if (!proofState || typeof proofState !== "object") {
              return;
            }
            console.log(`Websocket: proof state updated: ${proofState.state}`);
            if (
              proofState.state == CheckStateEnum.SPENT &&
              !proofCheckInProgress
            ) {
              proofCheckInProgress = true;
              try {
                const tokenSpent = await this.checkTokenSpendable(
                  historyToken,
                  false
                );
                if (tokenSpent) {
                  sendTokensStore.showSendTokens = false;
                  cleanup();
                }
              } catch (error) {
                // No further update will arrive for a spent proof, so release
                // the subscription; the transaction worker keeps checking.
                cleanup();
                console.error(
                  "Could not check sent token after proof state update. The transaction worker remains active.",
                  error
                );
              } finally {
                proofCheckInProgress = false;
              }
            }
          },
          async (error: any) => {
            cleanup();
            console.error(error);
            notifyApiError(error);
            throw error;
          }
        );
        if (cleanupRequested) {
          cleanup();
        }
      } catch (error) {
        cleanup();
        console.error(
          "Error in websocket subscription. The transaction worker remains active.",
          error
        );
      }
    },
    mintOnPaid: mintOnPaidBolt11,
    mintOnPaidBolt11: async function (
      quote: string,
      verbose = true,
      kickOffInvoiceChecker = true,
      hideInvoiceDetailsOnMint = true
    ) {
      return await mintOnPaidBolt11.call(
        this,
        quote,
        verbose,
        kickOffInvoiceChecker,
        hideInvoiceDetailsOnMint
      );
    },
    ////////////// UI HELPERS //////////////
    addOutgoingPendingInvoiceToHistory: async function (
      quote: AppMeltQuote,
      mint: string,
      unit: string,
      method: PaymentMethod = PaymentMethod.Bolt11
    ) {
      // Prefer quote.request so NWC, swap, and Multinut melts record the exact
      // invoice being paid rather than a stale/empty payInvoiceData.input.request.
      const resolvedRequest =
        typeof quote.request === "string" && quote.request.trim()
          ? quote.request.trim()
          : this.payInvoiceData.input.request || "";
      const invoice = {
        amount: -(quote.amount + quote.fee_reserve),
        request: resolvedRequest,
        quote: quote.quote,
        memo: "Outgoing invoice",
        date: currentDateStr(),
        status: "pending",
        mint: mint,
        unit: unit,
        meltQuote: quote,
        type: method,
        network:
          method === PaymentMethod.Onchain
            ? onchainNetwork(resolvedRequest || quote.request)
            : undefined,
      };
      this.invoiceHistory.push(invoice);
      try {
        await usePaymentHistoryStore().addPayment(invoice);
        this.syncPaymentHistoryCache();
      } catch (error) {
        const idx = this.invoiceHistory.indexOf(invoice);
        if (idx >= 0) {
          this.invoiceHistory.splice(idx, 1);
        }
        console.error("Could not persist outgoing payment history", error);
        throw error;
      }
    },
    removeOutgoingInvoiceFromHistory: async function (quote: string) {
      const index = this.invoiceHistory.findIndex(
        (i) => i.quote === quote && (i.amount < 0 || Boolean(i.meltQuote))
      );
      if (index >= 0) {
        this.invoiceHistory.splice(index, 1);
      }
      try {
        const updated = await usePaymentHistoryStore().removePaymentByQuote(
          quote,
          { direction: "melt" }
        );
        if (updated) {
          this.syncPaymentHistoryCache();
        }
      } catch (error) {
        console.error("Could not remove payment history", error);
      }
    },
    updateOutgoingInvoiceInHistory: async function (
      quote: AppMeltQuote,
      options?: { status?: "pending" | "paid"; amount?: number }
    ) {
      // Preserve originally approved quote amount and fee_reserve so post-hoc
      // mint responses cannot forge inflated history amounts before finalization.
      let anchoredQuote: AppMeltQuote = quote;
      const existingEntry = this.invoiceHistory.find(
        (i) => i.quote === quote.quote
      );
      if (existingEntry?.meltQuote) {
        const storedAmount = Number(existingEntry.meltQuote.amount);
        const storedFeeReserve = Number(existingEntry.meltQuote.fee_reserve);
        if (Number.isFinite(storedAmount) && storedAmount > 0) {
          anchoredQuote = {
            ...quote,
            amount: storedAmount,
            fee_reserve:
              Number.isFinite(storedFeeReserve) && storedFeeReserve >= 0
                ? storedFeeReserve
                : quote.fee_reserve,
          };
        }
      }
      this.invoiceHistory
        .filter((i) => i.quote === quote.quote)
        .forEach((i) => {
          if (options) {
            if (options.status) {
              i.status = options.status;
              if (options.status === "paid") {
                i.paidDate = currentDateStr();
              }
            }
            if (options.amount !== undefined) {
              i.amount = options.amount;
            }
          }
          i.meltQuote = anchoredQuote;
          if (i.type === PaymentMethod.Onchain && !i.network) {
            i.network = onchainNetwork(i.request || anchoredQuote.request);
          }
        });
      try {
        const updates: any = {
          meltQuote: anchoredQuote,
        };
        if (options?.status) {
          updates.status = options.status;
          if (options.status === "paid") {
            updates.paidDate = currentDateStr();
          }
        }
        if (options?.amount !== undefined) {
          updates.amount = options.amount;
        }
        const updated = await usePaymentHistoryStore().updatePayment(
          quote.quote,
          updates,
          { direction: "melt" }
        );
        if (updated) {
          this.syncPaymentHistoryCache();
        }
      } catch (error) {
        console.error("Could not update payment history", error);
      }
    },
    setMeltChangeOutputData: setMeltChangeOutputData,
    clearMeltChangeOutputData: clearMeltChangeOutputData,
    checkPendingTokens: async function (verbose: boolean = true) {
      const tokenStore = useTokensStore();
      const last_n = 5;
      let i = 0;
      // invert for loop
      for (const t of tokenStore.historyTokens.slice().reverse()) {
        if (i >= last_n) {
          break;
        }
        if (t.status === "pending" && t.amount < 0 && t.token) {
          this.checkTokenSpendable(t, verbose);
          i += 1;
        }
      }
    },
    handleBolt11InvoiceBolt11: async function () {
      return await handleBolt11InvoiceBolt11.call(this);
    },
    handleCashuToken: function () {
      this.payInvoiceData.show = false;
      useReceiveTokensStore().showReceiveTokens = true;
    },
    handleP2PK: function (req: string) {
      const sendTokenStore = useSendTokensStore();
      sendTokenStore.sendData.p2pkPubkey = req;
      sendTokenStore.showSendTokens = true;
    },
    handlePaymentRequest: async function (req: string) {
      const prStore = usePRStore();
      try {
        await prStore.decodePaymentRequest(req);
        this.payInvoiceData.show = false;
      } catch (error: any) {
        notifyError(`${error?.message ?? error}`, "Could not pay request");
      }
    },
    handleBolt12Offer: async function (offer: string) {
      const mintStore = useMintsStore();
      this.payInvoiceData.show = true;
      this.payInvoiceData.input.amount = undefined;
      this.payInvoiceData.input.quote = "";
      this.payInvoiceData.meltQuote.error = "";
      this.payInvoiceData.meltQuote.response = {
        quote: "",
        amount: 0,
        fee_reserve: 0,
      };
      let decoded;
      try {
        decoded = decodeBolt12Offer(offer);
      } catch (e) {
        console.error("Failed to decode BOLT12 offer", e);
        notifyWarning(
          this.t("wallet.notifications.failed_to_decode_invoice"),
          undefined,
          3000
        );
        this.payInvoiceData.show = false;
        throw e;
      }

      if (decoded.currency && decoded.currency.toUpperCase() !== "BTC") {
        notifyWarning(
          `Unsupported BOLT12 offer currency: ${decoded.currency}`,
          undefined,
          3000
        );
        this.payInvoiceData.show = false;
        throw new Error(
          `Unsupported BOLT12 offer currency: ${decoded.currency}`
        );
      }
      if (
        decoded.absolute_expiry !== undefined &&
        Number.isFinite(decoded.absolute_expiry) &&
        decoded.absolute_expiry <= Math.floor(Date.now() / 1000)
      ) {
        notifyWarning("BOLT12 offer has expired", undefined, 3000);
        this.payInvoiceData.show = false;
        throw new Error("BOLT12 offer has expired");
      }

      let amountMsat = 0;
      if (decoded.amount !== undefined && decoded.amount !== "") {
        if (!/^\d+$/.test(String(decoded.amount).trim())) {
          this.payInvoiceData.show = false;
          throw new Error("Invalid BOLT12 offer amount");
        }
        const parsedAmount = Number(String(decoded.amount).trim());
        if (!Number.isSafeInteger(parsedAmount) || parsedAmount < 0) {
          this.payInvoiceData.show = false;
          throw new Error("Invalid BOLT12 offer amount");
        }
        amountMsat = parsedAmount;
      }

      const cleanOffer = {
        request: offer,
        bolt12: offer,
        memo: decoded.description || "",
        msat: amountMsat,
        sat: Math.ceil(amountMsat / 1000),
        fsat: amountMsat / 1000,
        description: decoded.description || "",
      } as any;

      const mintResult = await ensurePaymentMethodMintActive(
        mintStore.mints,
        mintStore.activeMintUrl,
        mintStore.selectMintUrl.bind(mintStore),
        PaymentMethod.Bolt12,
        "melt",
        mintStore.activeUnit
      );
      if (!mintResult.ok) {
        this.payInvoiceData.meltQuote.error = this.t(mintResult.errorKey);
        this.payInvoiceData.invoice = Object.freeze(cleanOffer);
        return;
      }

      this.payInvoiceData.invoice = Object.freeze(cleanOffer);
      if (cleanOffer.msat > 0) {
        // If offer has fixed amount, convert it for the active wallet unit
        if (mintStore.activeUnit === "msat") {
          this.payInvoiceData.input.amount = cleanOffer.msat;
        } else if (mintStore.activeUnit === "sat") {
          this.payInvoiceData.input.amount = cleanOffer.sat;
        } else if (
          mintStore.activeUnit === "usd" ||
          mintStore.activeUnit === "eur"
        ) {
          const prices = usePriceStore().bitcoinPrices;
          const rate = Number(
            prices[mintStore.activeUnit.toUpperCase()] ??
              prices[mintStore.activeUnit.toLowerCase()]
          );
          if (Number.isFinite(rate) && rate > 0) {
            this.payInvoiceData.input.amount = (cleanOffer.msat / 1e11) * rate;
          }
        }
        await this.meltQuoteInvoiceData();
      }
    },
    isBitcoinAddress: function (value: string): boolean {
      return isValidBitcoinAddress(value);
    },
    handleOnchainAddress: async function (address: string) {
      const mintStore = useMintsStore();
      this.payInvoiceData.show = true;
      this.payInvoiceData.input.amount = undefined;
      this.payInvoiceData.input.quote = "";
      this.payInvoiceData.meltQuote.error = "";
      this.payInvoiceData.meltQuote.response = {
        quote: "",
        amount: 0,
        fee_reserve: 0,
      };

      const cleanAddress = {
        request: address,
        onchain: address,
        network: onchainNetwork(address),
        memo: "",
        msat: 0,
        sat: 0,
        fsat: 0,
        description: "",
      } as any;

      const mintResult = await ensurePaymentMethodMintActive(
        mintStore.mints,
        mintStore.activeMintUrl,
        mintStore.selectMintUrl.bind(mintStore),
        PaymentMethod.Onchain,
        "melt",
        mintStore.activeUnit
      );
      if (!mintResult.ok) {
        this.payInvoiceData.meltQuote.error =
          "None of your mints support on-chain payments";
        this.payInvoiceData.invoice = Object.freeze(cleanAddress);
        return;
      }

      this.payInvoiceData.invoice = Object.freeze(cleanAddress);
    },
    decodeRequest: async function (req: string) {
      const MAX_CASHU_TOKEN_CHARS = 256 * 1024;
      const MAX_PAYMENT_REQUEST_CHARS = 16 * 1024;
      const p2pkStore = useP2PKStore();
      if (typeof req !== "string") {
        return;
      }
      req = req.trim();
      const isCashuToken =
        req.startsWith("cashuA") ||
        req.startsWith("cashuB") ||
        req.includes("token=cashu");
      const maxLen = isCashuToken
        ? MAX_CASHU_TOKEN_CHARS
        : MAX_PAYMENT_REQUEST_CHARS;
      if (req.length > maxLen) {
        notifyWarning("Input exceeds maximum allowed length.");
        return;
      }
      this.payInvoiceData.input.request = req;
      if (
        req.toLowerCase().startsWith("lnbc") ||
        req.toLowerCase().startsWith("lntb") ||
        req.toLowerCase().startsWith("lntbs") ||
        req.toLowerCase().startsWith("lnbcrt")
      ) {
        this.payInvoiceData.input.request = req;
        await this.handleBolt11InvoiceBolt11();
      } else if (req.toLowerCase().startsWith("lightning:")) {
        const ln = req.slice(10).trim();
        if (ln.toLowerCase().startsWith("lno1")) {
          await this.handleBolt12Offer(ln);
        } else if (ln.toLowerCase().startsWith("lnurl1")) {
          this.payInvoiceData.input.request = ln;
          await this.lnurlPayFirst(ln);
        } else {
          this.payInvoiceData.input.request = ln;
          await this.handleBolt11InvoiceBolt11();
        }
      } else if (req.toLowerCase().startsWith("bitcoin:")) {
        const safeDecodeParam = (raw: string): string => {
          try {
            return decodeURIComponent(raw);
          } catch {
            return raw;
          }
        };
        try {
          const url = new URL(
            req.replace(/^bitcoin:/i, "bitcoin://placeholder/")
          );
          const address = url.pathname.replace(/^\//, "");
          // BIP-321 query keys are case-insensitive (per RFC 3986 / BIP-21).
          // Encoders may emit fully uppercase URIs to enable QR alphanumeric
          // mode for denser codes (e.g. CDK, cashu-for-woocommerce).
          const getParamCI = (name: string): string | null => {
            for (const [k, v] of url.searchParams) {
              if (k.toLowerCase() === name) return v;
            }
            return null;
          };
          const creq = getParamCI("creq");
          const lightning = getParamCI("lightning");
          if (creq) {
            this.payInvoiceData.input.request = creq;
            await this.handlePaymentRequest(creq);
          } else if (lightning) {
            this.payInvoiceData.input.request = lightning;
            if (lightning.toLowerCase().startsWith("lno1")) {
              await this.handleBolt12Offer(lightning);
            } else if (lightning.toLowerCase().startsWith("lnurl1")) {
              await this.lnurlPayFirst(lightning);
            } else {
              await this.handleBolt11InvoiceBolt11();
            }
          } else if (address && this.isBitcoinAddress(address)) {
            this.payInvoiceData.input.request = address;
            await this.handleOnchainAddress(address);
          }
        } catch {
          const addressMatch = req.match(/^bitcoin:([^?]+)/i);
          const creqMatch = req.match(/[?&]creq=([^&]+)/i);
          const lightningMatch = req.match(/[?&]lightning=([^&]+)/i);
          if (creqMatch) {
            const creqVal = safeDecodeParam(creqMatch[1]);
            this.payInvoiceData.input.request = creqVal;
            await this.handlePaymentRequest(creqVal);
          } else if (lightningMatch) {
            const lm = safeDecodeParam(lightningMatch[1]);
            this.payInvoiceData.input.request = lm;
            if (lm.toLowerCase().startsWith("lno1")) {
              await this.handleBolt12Offer(lm);
            } else if (lm.toLowerCase().startsWith("lnurl1")) {
              await this.lnurlPayFirst(lm);
            } else {
              await this.handleBolt11InvoiceBolt11();
            }
          } else if (addressMatch) {
            const addr = safeDecodeParam(addressMatch[1]);
            if (this.isBitcoinAddress(addr)) {
              this.payInvoiceData.input.request = addr;
              await this.handleOnchainAddress(addr);
            }
          }
        }
      } else if (this.isBitcoinAddress(req)) {
        await this.handleOnchainAddress(req);
      } else if (req.toLowerCase().startsWith("lno1")) {
        await this.handleBolt12Offer(req);
      } else if (req.toLowerCase().startsWith("lnurl:")) {
        this.payInvoiceData.input.request = req.slice(6);
        await this.lnurlPayFirst(this.payInvoiceData.input.request);
      } else if (req.indexOf("lightning=lnurl1") !== -1) {
        this.payInvoiceData.input.request = req
          .split("lightning=")[1]
          .split("&")[0];
        await this.lnurlPayFirst(this.payInvoiceData.input.request);
      } else if (
        req.toLowerCase().startsWith("lnurl1") ||
        /^[a-z0-9._+-]{1,64}@[a-z0-9.-]+\.[a-z]{2,}$/i.test(req)
      ) {
        this.payInvoiceData.input.request = req;
        await this.lnurlPayFirst(this.payInvoiceData.input.request);
      } else if (req.startsWith("cashuA") || req.startsWith("cashuB")) {
        // parse cashu tokens from a pasted token
        useReceiveTokensStore().receiveData.tokensBase64 = req;
        this.handleCashuToken();
      } else if (req.indexOf("token=cashu") !== -1) {
        // parse cashu tokens from a URL like https://example.com#token=cashu...
        const extractedToken = req
          .slice(req.indexOf("token=cashu") + 6)
          .split(/[&#\s]/)[0]
          .trim();
        if (
          extractedToken.startsWith("cashuA") ||
          extractedToken.startsWith("cashuB")
        ) {
          useReceiveTokensStore().receiveData.tokensBase64 = extractedToken;
          this.handleCashuToken();
        }
      } else if (p2pkStore.isValidPubkey(req)) {
        this.handleP2PK(req);
      } else if (req.startsWith("http")) {
        // Scanned/pasted mint URL: validate and open the add-mint confirmation sheet
        // without triggering an automatic zero-click outbound network probe.
        try {
          const validatedMintUrl = assertSafeHttpsUrl(req, {
            allowLocalHttp: true,
            allowOnionHttp: true,
          })
            .toString()
            .replace(/\/+$/, "");
          const mintStore = useMintsStore();
          mintStore.addMintData = {
            url: validatedMintUrl,
            nickname: "",
            skipAutoPreview: true,
          };
          useUiStore().setTab("mints");
          mintStore.showAddMintDialog = true;
        } catch {
          notifyError("Invalid or insecure mint URL");
        }
      } else if (
        req.toLowerCase().startsWith("creqa") ||
        req.toLowerCase().startsWith("creqb")
      ) {
        await this.handlePaymentRequest(req);
      } else if (isLegacyRetailQR(req)) {
        // Try to convert legacy retail QR code (EMV format) to Lightning Address
        const lightningAddress = translateLegacyQRToLightningAddress(req);
        if (lightningAddress) {
          // Process as Lightning Address (LNURL)
          this.payInvoiceData.input.request = lightningAddress;
          await this.lnurlPayFirst(lightningAddress);
        } else {
          // Not a supported merchant QR code
          notifyWarning(
            this.t("wallet.notifications.unsupported_legacy_qr"),
            this.t("wallet.notifications.legacy_qr_not_supported")
          );
        }
      }
      const uiStore = useUiStore();
      uiStore.closeDialogs();
    },
    lnurlPayFirst: async function (address: string) {
      let hostUrl: URL | undefined;
      let data: any;
      try {
        if (address.split("@").length == 2) {
          const [rawUser, rawHost] = address.split("@");
          const user = rawUser.trim();
          if (!user || /[/\\?#\s]/.test(user)) {
            throw new Error("Invalid Lightning Address username");
          }
          const validatedHost = assertValidHttpsOriginHost(rawHost);
          hostUrl = assertSafeHttpsUrl(
            `https://${validatedHost}/.well-known/lnurlp/${encodeURIComponent(
              user
            )}`,
            { disallowPrivateHosts: true }
          );
          const resp = await fetch(hostUrl.toString(), {
            headers: { Accept: "application/json" },
            redirect: "error",
          });
          if (!resp.ok) {
            throw new Error(`LNURL server error: ${resp.status}`);
          }
          data = await resp.json();
        } else if (address.toLowerCase().slice(0, 6) === "lnurl1") {
          const decoded = bech32.decode(address, 20000);
          const words = bech32.fromWords(decoded.words);
          const uint8Array = new Uint8Array(words);
          const decodedUrl = new TextDecoder().decode(uint8Array);
          hostUrl = assertSafeHttpsUrl(decodedUrl, {
            allowOnionHttp: true,
            disallowPrivateHosts: true,
          });

          const resp = await fetch(hostUrl.toString(), {
            headers: { Accept: "application/json" },
            redirect: "error",
          });
          if (!resp.ok) {
            throw new Error(`LNURL server error: ${resp.status}`);
          }
          data = await resp.json();
        }
      } catch (error: any) {
        notifyError(
          error?.message || this.t("wallet.notifications.invalid_lnurl"),
          this.t("wallet.notifications.lnurl_error")
        );
        return;
      }
      if (hostUrl == undefined || !data || typeof data !== "object") {
        notifyError(
          this.t("wallet.notifications.invalid_lnurl"),
          this.t("wallet.notifications.lnurl_error")
        );
        return;
      }
      if (data.tag == "payRequest") {
        let safeCallbackUrl: string;
        try {
          safeCallbackUrl = assertSafeHttpsUrl(data.callback, {
            allowOnionHttp: true,
            disallowPrivateHosts: true,
          }).toString();
        } catch {
          notifyError(
            this.t("wallet.notifications.invalid_lnurl"),
            this.t("wallet.notifications.lnurl_error")
          );
          return;
        }
        const minSendable = Number(data.minSendable);
        const maxSendable = Number(data.maxSendable);
        if (
          !Number.isSafeInteger(minSendable) ||
          minSendable <= 0 ||
          !Number.isSafeInteger(maxSendable) ||
          maxSendable < minSendable ||
          typeof data.metadata !== "string" ||
          !data.metadata.length
        ) {
          notifyError(
            this.t("wallet.notifications.invalid_lnurl"),
            this.t("wallet.notifications.lnurl_error")
          );
          return;
        }
        const commentAllowed =
          Number.isSafeInteger(Number(data.commentAllowed)) &&
          Number(data.commentAllowed) >= 0
            ? Math.min(1000, Number(data.commentAllowed))
            : 0;
        this.payInvoiceData.lnurlpay = {
          domain: hostUrl.hostname,
          callback: safeCallbackUrl,
          minSendable,
          maxSendable,
          metadata: data.metadata,
          successAction: {},
          routes: [],
          tag: "payRequest",
          lightningAddress: address.split("@").length == 2 ? address : "",
          commentAllowed,
          image: safeHttpsImageUrl(data.image),
        } as any;
        this.payInvoiceData.invoice = null;
        const mintStore = useMintsStore();
        let fixedInputAmount: number | undefined = undefined;
        if (
          this.payInvoiceData.lnurlpay.maxSendable ==
            this.payInvoiceData.lnurlpay.minSendable &&
          this.payInvoiceData.lnurlpay.maxSendable > 0
        ) {
          const fixedMsat = this.payInvoiceData.lnurlpay.maxSendable;
          if (mintStore.activeUnit === "msat") {
            fixedInputAmount = fixedMsat;
          } else if (mintStore.activeUnit === "sat") {
            fixedInputAmount = fixedMsat / 1000;
          } else if (
            mintStore.activeUnit === "usd" ||
            mintStore.activeUnit === "eur"
          ) {
            const prices = usePriceStore().bitcoinPrices;
            const rate = Number(
              prices[mintStore.activeUnit.toUpperCase()] ??
                prices[mintStore.activeUnit.toLowerCase()]
            );
            if (Number.isFinite(rate) && rate > 0) {
              fixedInputAmount = (fixedMsat / 1000) * (rate / 1e8);
            }
          }
        }
        this.payInvoiceData.input = {
          request: "",
          amount: fixedInputAmount,
          comment: "",
          quote: "",
        };
        this.payInvoiceData.show = true;
      }
    },
    lnurlPaySecond: async function () {
      if (this.payInvoiceData.blocking) {
        return;
      }
      this.payInvoiceData.blocking = true;
      try {
        const mintStore = useMintsStore();
        const amount = this.payInvoiceData.input.amount;
        if (amount == null || !Number.isFinite(amount) || amount <= 0) {
          notifyError(
            this.t("wallet.notifications.no_amount"),
            this.t("wallet.notifications.lnurl_error")
          );
          return;
        }
        if (this.payInvoiceData.lnurlpay == null) {
          notifyError(
            this.t("wallet.notifications.no_lnurl_data"),
            this.t("wallet.notifications.lnurl_error")
          );
          return;
        }
        if (this.payInvoiceData.lnurlpay.tag !== "payRequest") {
          return;
        }

        const unit = mintStore.activeUnit;
        let expectedAmountMsat: number;
        if (
          this.payInvoiceData.lnurlpay.minSendable > 0 &&
          this.payInvoiceData.lnurlpay.minSendable ===
            this.payInvoiceData.lnurlpay.maxSendable
        ) {
          expectedAmountMsat = Math.round(
            this.payInvoiceData.lnurlpay.minSendable
          );
        } else if (unit === "msat") {
          expectedAmountMsat = Math.round(amount);
        } else if (unit === "sat") {
          expectedAmountMsat = Math.round(amount * 1000);
        } else if (unit === "usd" || unit === "eur") {
          const prices = usePriceStore().bitcoinPrices;
          const rate = Number(
            prices[unit.toUpperCase()] ?? prices[unit.toLowerCase()]
          );
          if (!Number.isFinite(rate) || rate <= 0) {
            notifyError(
              this.t("wallet.notifications.no_price_data"),
              this.t("wallet.notifications.lnurl_error")
            );
            return;
          }
          const satPrice = 1 / (rate / 1e8);
          expectedAmountMsat = Math.floor(amount * satPrice) * 1000;
        } else {
          notifyError(
            this.t("wallet.notifications.invalid_lnurl"),
            this.t("wallet.notifications.lnurl_error")
          );
          return;
        }
        if (
          !Number.isSafeInteger(expectedAmountMsat) ||
          expectedAmountMsat <= 0 ||
          this.payInvoiceData.lnurlpay.minSendable > expectedAmountMsat ||
          this.payInvoiceData.lnurlpay.maxSendable < expectedAmountMsat
        ) {
          notifyError(
            this.t("wallet.notifications.invalid_lnurl"),
            this.t("wallet.notifications.lnurl_error")
          );
          return;
        }

        let callbackUrl: URL;
        try {
          callbackUrl = assertSafeHttpsUrl(
            this.payInvoiceData.lnurlpay.callback,
            { allowOnionHttp: true, disallowPrivateHosts: true }
          );
        } catch {
          notifyError(
            this.t("wallet.notifications.invalid_lnurl"),
            this.t("wallet.notifications.lnurl_error")
          );
          return;
        }
        callbackUrl.searchParams.set("amount", String(expectedAmountMsat));

        let data: any;
        try {
          const resp = await fetch(callbackUrl.toString(), {
            headers: { Accept: "application/json" },
            redirect: "error",
          });
          if (!resp.ok) {
            throw new Error(`LNURL callback error: ${resp.status}`);
          }
          data = await resp.json();
        } catch (error: any) {
          notifyError(
            error?.message || this.t("wallet.notifications.invalid_lnurl"),
            this.t("wallet.notifications.lnurl_error")
          );
          return;
        }
        if (!data || typeof data !== "object") {
          notifyError(
            this.t("wallet.notifications.invalid_lnurl"),
            this.t("wallet.notifications.lnurl_error")
          );
          return;
        }
        // check http error
        if (data.status == "ERROR") {
          notifyError(data.reason, this.t("wallet.notifications.lnurl_error"));
          return;
        }
        const pr = typeof data?.pr === "string" ? data.pr.trim() : "";
        const prLower = pr.toLowerCase();
        if (
          !pr ||
          !(
            prLower.startsWith("lnbc") ||
            prLower.startsWith("lntb") ||
            prLower.startsWith("lntbs") ||
            prLower.startsWith("lnbcrt")
          )
        ) {
          notifyError(
            "LNURL server did not return a valid BOLT11 invoice",
            this.t("wallet.notifications.lnurl_error")
          );
          return;
        }

        // LUD-06 verification: verify decoded BOLT11 amount & description_hash
        let decodedInvoice: any;
        try {
          decodedInvoice = bolt11Decoder.decode(pr);
        } catch {
          notifyError(
            "LNURL server returned a malformed BOLT11 invoice",
            this.t("wallet.notifications.lnurl_error")
          );
          return;
        }
        const amountSection = decodedInvoice.sections?.find(
          (s: any) => s.name === "amount"
        );
        const invoiceAmountMsat = amountSection
          ? parseInt(amountSection.value, 10)
          : NaN;
        if (invoiceAmountMsat !== expectedAmountMsat) {
          notifyError(
            "LNURL invoice amount does not match requested amount",
            this.t("wallet.notifications.lnurl_error")
          );
          return;
        }
        // LUD-06 verification: description_hash is mandatory and MUST equal sha256(metadata)
        const descHashSection = decodedInvoice.sections?.find(
          (s: any) => s.name === "description_hash"
        );
        if (
          typeof this.payInvoiceData.lnurlpay.metadata !== "string" ||
          !this.payInvoiceData.lnurlpay.metadata.length ||
          !descHashSection ||
          typeof descHashSection.value !== "string"
        ) {
          notifyError(
            "LNURL invoice is missing required description hash",
            this.t("wallet.notifications.lnurl_error")
          );
          return;
        }
        const expectedHash = bytesToHex(
          sha256(
            new TextEncoder().encode(this.payInvoiceData.lnurlpay.metadata)
          )
        );
        if (
          descHashSection.value.toLowerCase() !== expectedHash.toLowerCase()
        ) {
          notifyError(
            "LNURL invoice description hash mismatch",
            this.t("wallet.notifications.lnurl_error")
          );
          return;
        }
        // Reject already-expired BOLT11 invoices from LNURL servers
        const timestampSection = decodedInvoice.sections?.find(
          (s: any) => s.name === "timestamp"
        );
        const expirySection = decodedInvoice.sections?.find(
          (s: any) => s.name === "expiry"
        );
        if (
          timestampSection &&
          Number.isFinite(Number(timestampSection.value))
        ) {
          const ts = Number(timestampSection.value);
          const parsedExpiry = Number(expirySection?.value);
          const expiry =
            expirySection && Number.isFinite(parsedExpiry) && parsedExpiry >= 0
              ? parsedExpiry
              : 3600;
          if (Math.floor(Date.now() / 1000) > ts + expiry) {
            notifyError(
              "LNURL server returned an expired invoice",
              this.t("wallet.notifications.lnurl_error")
            );
            return;
          }
        }

        this.payInvoiceData.input.request = pr;
        // Release blocking before invoking handleBolt11InvoiceBolt11 -> meltQuoteInvoiceDataBolt11
        // which acquires payInvoiceData.blocking itself.
        this.payInvoiceData.blocking = false;
        await this.handleBolt11InvoiceBolt11();
      } finally {
        this.payInvoiceData.blocking = false;
      }
    },
    initializeMnemonic: function () {
      if (this.mnemonic == "") {
        if (isVaultCurrentlyLocked()) {
          return "";
        }
        const existingStoredMnemonic =
          typeof localStorage !== "undefined" &&
          localStorage.getItem("cashu.vault.enabled") !== "true"
            ? localStorage.getItem("cashu.mnemonic")
            : null;
        if (existingStoredMnemonic && existingStoredMnemonic.trim()) {
          this.mnemonic = existingStoredMnemonic;
          return this.mnemonic;
        }
        markVaultEnvelopeDirty();
        this.mnemonic = generateMnemonic(wordlist);
      }
      return this.mnemonic;
    },
    async handleOutputsHaveAlreadyBeenSignedError(
      keysetId: string,
      error: any,
      notifyUser = true
    ) {
      if (error?.message?.includes("outputs have already been signed")) {
        const next = this.keysetCounter(keysetId) + 10;
        if (!Number.isSafeInteger(next) || next > MAX_BIP32_COUNTER) {
          return false;
        }
        if (notifyUser) {
          console.warn(
            `[wallet] outputs already signed for keyset ${keysetId}, advancing counter and trying again`
          );
        }
        await this.getOrCreateCounterSource().advanceToAtLeast(keysetId, next);
        this.syncCounterToStorage(keysetId, next);
        if (notifyUser) {
          notify(this.t("wallet.notifications.trying_again"));
        }
        return true;
      }
      return false;
    },
  },
});
