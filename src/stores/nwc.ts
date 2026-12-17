import { defineStore } from "pinia";
import NDK, {
  NDKEvent,
  NDKFilter,
  NDKPrivateKeySigner,
  NDKKind,
  NDKSubscription,
} from "@nostr-dev-kit/ndk";
import { useLocalStorage } from "@vueuse/core";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js"; // already an installed dependency
import { nip44, generateSecretKey, getPublicKey } from "nostr-tools";
import { useMintsStore } from "./mints";
import { useWalletStore, InvoiceHistory } from "./wallet";
import { useProofsStore } from "./proofs";
import { cashuDb } from "./dexie";
import { notifyWarning } from "../js/notify";
import { useNostrStore } from "./nostr";
import { decode as decodeBolt11 } from "light-bolt11-decoder";
import { MeltQuoteState } from "@cashu/cashu-ts";
import { createVerifiedNdk, verifyNdkEventSignature } from "src/js/nostr-utils";
import { filterSafeWssRelayUrls } from "src/js/url-validation";
import { MAX_SWAP_FEE_RESERVE_RATIO, MIN_SWAP_FEE_RESERVE_FLOOR } from "./swap";
import {
  beginCriticalWalletWrite,
  endCriticalWalletWrite,
  isVaultLockedState,
  markVaultEnvelopeDirty,
} from "./vaultState";

type ProcessedNWCRequest = {
  id: string;
  seenAt: number;
  createdAt?: number;
};

type NWCConnection = {
  walletPublicKey: string;
  walletPrivateKey: string;
  connectionSecret: string;
  connectionPublicKey: string;
  allowanceLeft: number;
  processedRequestIds?: string[];
  processedRequests?: ProcessedNWCRequest[];
};

const inFlightNwcEventIds = new Set<string>();

type NWCCommand = {
  method: string;
  params: any;
};

type NWCTransaction = {
  type: string;
  invoice: string;
  description: string | null;
  preimage: string | null;
  payment_hash: string | null;
  amount: number;
  fees_paid: number | null;
  created_at: number;
  settled_at: number | null;
  expires_at: number | null;
};

type NWCResult = {
  result_type: string;
  result: any;
};

type NWCError = {
  result_type: string;
  error: {
    code: string;
    message: string;
  };
};

const NWCKind = {
  NWCInfo: 13194,
  NWCRequest: 23194,
  NWCResponse: 23195,
};

const NWC_SUBSCRIPTION_WINDOW_SECONDS = 86400; // 24 hours
const NWC_MAX_FUTURE_SKEW_SECONDS = 300; // 5 minutes
const NWC_MAX_TRACKED_REQUEST_IDS = 1000;

export const useNWCStore = defineStore("nwc", {
  state: () => ({
    nwcEnabled: useLocalStorage<boolean>("cashu.nwc.enabled", false),
    connections: useLocalStorage<NWCConnection[]>("cashu.nwc.connections", [], {
      listenToStorageChanges: false,
      writeDefaults: false,
    }),
    seenCommandsUntil: useLocalStorage<number>(
      "cashu.nwc.seenCommandsUntil",
      0
    ),
    supportedMethods: [
      "pay_invoice",
      "make_invoice",
      "get_balance",
      "get_info",
      "list_transactions",
      "lookup_invoice",
    ],
    blocking: false,
    listeningInFlight: false,
    ndk: createVerifiedNdk(),
    subscriptions: [] as NDKSubscription[],
    showNWCDialog: false,
    showNWCData: { connection: {} as NWCConnection, connectionString: "" },
  }),
  getters: {},
  actions: {
    // ––––---------- NWC Command Handlers ––––----------
    handleGetInfo: async function (
      nwcCommand: NWCCommand,
      conn?: NWCConnection
    ) {
      const activeConn = conn ?? this.connections[0];
      return {
        result_type: "get_info",
        result: {
          alias: "Cashu.me",
          color: "#FF0000",
          pubkey: activeConn.walletPublicKey,
          network: "mainnet",
          block_height: 1,
          block_hash: "blockchain disrespectoor",
          methods: this.supportedMethods,
        },
      };
    },
    handleGetBalance: async function (nwcCommand: NWCCommand) {
      const mintsStore = useMintsStore() as any;
      if (mintsStore.activeUnit !== "sat") {
        return {
          result_type: nwcCommand.method,
          error: { code: "INTERNAL", message: "Your active unit must be sats" },
        } as NWCError;
      }
      return {
        result_type: "get_balance",
        result: {
          // Report only the active mint's sat balance (matching handlePayInvoice scope)
          // to avoid disclosing balances held on unrelated mints.
          balance: mintsStore.activeBalance * 1000,
        },
      };
    },
    handlePayInvoice: async function (
      nwcCommand: NWCCommand,
      conn?: NWCConnection
    ) {
      const activeConn = conn ?? this.connections[0];
      if (!activeConn) {
        return {
          result_type: nwcCommand.method,
          error: { code: "UNAUTHORIZED", message: "No active NWC connection" },
        } as NWCError;
      }
      const invoice = nwcCommand.params?.invoice;
      const amountMsat = nwcCommand.params?.amount;
      if (typeof invoice !== "string" || !invoice.trim()) {
        return {
          result_type: nwcCommand.method,
          error: { code: "INTERNAL", message: "Invalid invoice" },
        } as NWCError;
      }
      const trimmedInvoice = invoice.trim();
      const lowerInvoice = trimmedInvoice.toLowerCase();
      if (
        !(
          lowerInvoice.startsWith("lnbc") ||
          lowerInvoice.startsWith("lntb") ||
          lowerInvoice.startsWith("lntbs") ||
          lowerInvoice.startsWith("lnbcrt")
        )
      ) {
        return {
          result_type: nwcCommand.method,
          error: {
            code: "INTERNAL",
            message: "Only BOLT11 invoices are supported",
          },
        } as NWCError;
      }
      let decodedInvoice: any;
      try {
        decodedInvoice = decodeBolt11(trimmedInvoice);
      } catch {
        return {
          result_type: nwcCommand.method,
          error: { code: "INTERNAL", message: "Invalid invoice" },
        } as NWCError;
      }
      const invoiceAmountSection = decodedInvoice.sections?.find(
        (s: any) => s.name === "amount"
      );
      const decodedMsat = invoiceAmountSection
        ? parseInt(invoiceAmountSection.value, 10)
        : 0;
      if (!Number.isSafeInteger(decodedMsat) || decodedMsat <= 0) {
        return {
          result_type: nwcCommand.method,
          error: {
            code: "INTERNAL",
            message: "Amountless BOLT11 invoices are not supported",
          },
        } as NWCError;
      }
      if (
        amountMsat !== undefined &&
        amountMsat !== null &&
        Number(amountMsat) !== decodedMsat
      ) {
        return {
          result_type: nwcCommand.method,
          error: { code: "INTERNAL", message: "Invoice amount mismatch" },
        } as NWCError;
      }
      // Reject already-expired BOLT11 invoices upfront
      const timestampSection = decodedInvoice.sections?.find(
        (s: any) => s.name === "timestamp"
      );
      const expirySection = decodedInvoice.sections?.find(
        (s: any) => s.name === "expiry"
      );
      if (timestampSection && Number.isFinite(Number(timestampSection.value))) {
        const ts = Number(timestampSection.value);
        const expiry =
          expirySection && Number.isFinite(Number(expirySection.value))
            ? Number(expirySection.value)
            : 3600;
        if (Math.floor(Date.now() / 1000) > ts + expiry) {
          return {
            result_type: nwcCommand.method,
            error: { code: "INTERNAL", message: "Invoice has expired" },
          } as NWCError;
        }
      }

      const walletStore = useWalletStore();
      const proofsStore = useProofsStore();
      const mintStore = useMintsStore();
      if (mintStore.activeUnit != "sat") {
        notifyWarning("NWC: Active unit must be sats");
        return {
          result_type: nwcCommand.method,
          error: { code: "INTERNAL", message: "Your active unit must be sats" },
        } as NWCError;
      }
      const decodedPaymentHash = decodedInvoice.sections?.find(
        (s: any) => s.name === "payment_hash"
      )?.value;
      if (
        walletStore.invoiceHistory.find((i: InvoiceHistory) => {
          if (
            i.amount >= 0 ||
            (i.status !== "paid" && i.status !== "pending") ||
            !i.request
          ) {
            return false;
          }
          if (i.request.trim().toLowerCase() === lowerInvoice) return true;
          if (!decodedPaymentHash) return false;
          try {
            const histDecoded: any = decodeBolt11(i.request.trim());
            const histHash = histDecoded?.sections?.find(
              (s: any) => s.name === "payment_hash"
            )?.value;
            return histHash && histHash === decodedPaymentHash;
          } catch {
            return false;
          }
        })
      ) {
        return {
          result_type: nwcCommand.method,
          error: {
            code: "INTERNAL",
            message: "Invoice already paid or pending",
          },
        } as NWCError;
      }

      let mintWallet;
      let meltQuote;
      try {
        mintWallet = await walletStore.mintWallet(
          mintStore.activeMintUrl,
          mintStore.activeUnit,
          true
        );
        meltQuote = await walletStore.meltQuoteBolt11(
          mintWallet,
          trimmedInvoice
        );
        if (meltQuote && !meltQuote.request) {
          meltQuote = { ...meltQuote, request: trimmedInvoice };
        }
      } catch {
        notifyWarning("NWC: Error requesting melt quote");
        return {
          result_type: nwcCommand.method,
          error: { code: "INTERNAL", message: "Error requesting melt quote" },
        } as NWCError;
      }
      if (isVaultLockedState()) {
        return {
          result_type: nwcCommand.method,
          error: { code: "INTERNAL", message: "Wallet is locked" },
        } as NWCError;
      }
      if (
        !meltQuote ||
        !Number.isFinite(meltQuote.amount) ||
        meltQuote.amount <= 0 ||
        !Number.isFinite(meltQuote.fee_reserve) ||
        meltQuote.fee_reserve < 0
      ) {
        notifyWarning("NWC: Error requesting melt quote");
        return {
          result_type: nwcCommand.method,
          error: { code: "INTERNAL", message: "Error requesting melt quote" },
        } as NWCError;
      }
      const expectedQuoteSats = Math.ceil(decodedMsat / 1000);
      if (meltQuote.amount !== expectedQuoteSats) {
        notifyWarning("NWC: Mint melt quote amount mismatch");
        return {
          result_type: nwcCommand.method,
          error: {
            code: "INTERNAL",
            message: "Mint quote amount does not match invoice amount",
          },
        } as NWCError;
      }
      const maxAllowedFeeReserve = Math.max(
        MIN_SWAP_FEE_RESERVE_FLOOR,
        Math.ceil(meltQuote.amount * MAX_SWAP_FEE_RESERVE_RATIO)
      );
      if (meltQuote.fee_reserve > maxAllowedFeeReserve) {
        notifyWarning("NWC: Mint melt quote fee reserve exceeds safety limit");
        return {
          result_type: nwcCommand.method,
          error: {
            code: "INTERNAL",
            message: "Mint quote fee reserve exceeds safety limit",
          },
        } as NWCError;
      }
      let estimatedInputFees = 0;
      const toNumericFee = (rawFee: any): number => {
        const numericFee =
          typeof rawFee === "number"
            ? rawFee
            : typeof rawFee?.toNumber === "function"
            ? rawFee.toNumber()
            : 0;
        return Number.isFinite(numericFee) && numericFee > 0 ? numericFee : 0;
      };
      try {
        if (typeof mintWallet?.getFeesForProofs === "function") {
          const baseMeltAmount = meltQuote.amount + meltQuote.fee_reserve;
          let exactMatch: any[] = [];
          if (typeof mintWallet.selectProofsToSend === "function") {
            try {
              exactMatch =
                mintWallet.selectProofsToSend(
                  mintStore.activeProofs,
                  baseMeltAmount,
                  true,
                  true
                )?.send ?? [];
            } catch {
              exactMatch = [];
            }
          }
          if (Array.isArray(exactMatch) && exactMatch.length > 0) {
            estimatedInputFees = toNumericFee(
              mintWallet.getFeesForProofs(exactMatch)
            );
          } else {
            // Non-exact match requires a /v1/swap followed by /v1/melt, incurring
            // both swap input fees and post-swap melt output input fees.
            let meltOutputInputFees = 0;
            if (typeof mintWallet.getFeesToInclude === "function") {
              meltOutputInputFees = toNumericFee(
                mintWallet.getFeesToInclude(baseMeltAmount)
              );
            }
            const swapSelected =
              typeof mintWallet.selectProofsToSend === "function"
                ? mintWallet.selectProofsToSend(
                    mintStore.activeProofs,
                    baseMeltAmount + meltOutputInputFees,
                    true
                  )?.send ?? []
                : mintStore.activeProofs;
            const swapInputFees =
              Array.isArray(swapSelected) && swapSelected.length > 0
                ? toNumericFee(mintWallet.getFeesForProofs(swapSelected))
                : 0;
            estimatedInputFees = swapInputFees + meltOutputInputFees;
          }
        }
      } catch {
        estimatedInputFees = 0;
      }
      const maximumAmount =
        meltQuote.amount + meltQuote.fee_reserve + estimatedInputFees;
      const allowanceLeft = Number(activeConn.allowanceLeft);
      if (
        !Number.isFinite(maximumAmount) ||
        maximumAmount <= 0 ||
        !Number.isFinite(allowanceLeft) ||
        allowanceLeft <= 0 ||
        maximumAmount > allowanceLeft
      ) {
        notifyWarning("NWC: Allowance exceeded");
        return {
          result_type: nwcCommand.method,
          error: { code: "QUOTA_EXCEEDED", message: "Your quota has exceeded" },
        } as NWCError;
      }
      const activeMintObj = mintStore.mints.find(
        (m) => m.url === mintStore.activeMintUrl
      );
      const activeUnitKeysetIds = new Set(
        (activeMintObj?.keysets ?? [])
          .filter((k) => k.unit === mintStore.activeUnit)
          .map((k) => k.id)
      );
      const readActiveMintTotalFromDb = async (): Promise<number | null> => {
        if (activeUnitKeysetIds.size === 0) return null;
        try {
          const allDbProofs = await cashuDb.proofs.toArray();
          const unitProofs = allDbProofs.filter((p) =>
            activeUnitKeysetIds.has(p.id)
          );
          return proofsStore.sumProofs(unitProofs);
        } catch {
          return null;
        }
      };
      const balanceBeforeMelt = await readActiveMintTotalFromDb();
      if (isVaultLockedState()) {
        return {
          result_type: nwcCommand.method,
          error: { code: "INTERNAL", message: "Wallet is locked" },
        } as NWCError;
      }
      // Re-resolve live connection & allowance after awaiting IndexedDB so a
      // concurrent lock/revocation cannot be bypassed.
      const liveConnBeforeReserve = this.connections.find(
        (c) => c.connectionPublicKey === activeConn.connectionPublicKey
      );
      if (!liveConnBeforeReserve) {
        return {
          result_type: nwcCommand.method,
          error: { code: "INTERNAL", message: "NWC connection unavailable" },
        } as NWCError;
      }
      const liveAllowanceLeft = Number(liveConnBeforeReserve.allowanceLeft);
      if (
        !Number.isFinite(liveAllowanceLeft) ||
        liveAllowanceLeft <= 0 ||
        maximumAmount > liveAllowanceLeft
      ) {
        notifyWarning("NWC: Allowance exceeded");
        return {
          result_type: nwcCommand.method,
          error: { code: "QUOTA_EXCEEDED", message: "Your quota has exceeded" },
        } as NWCError;
      }
      // Hold the critical write barrier across allowance reservation, melt, and
      // refund reconciliation so lockVault() cannot snapshot a mid-flight
      // deducted allowance and clear this.connections before refund runs.
      beginCriticalWalletWrite();
      try {
        // Reserve maximumAmount upfront so PENDING / timed-out hold-invoice melts
        // cannot bypass the configured NWC spending allowance.
        const expectedAfterReserve = Math.max(
          0,
          liveAllowanceLeft - maximumAmount
        );
        const connectionKey = liveConnBeforeReserve.connectionPublicKey;
        liveConnBeforeReserve.allowanceLeft = expectedAfterReserve;
        markVaultEnvelopeDirty();
        this.connections = [...this.connections];
        const restoreAllowanceSafely = (refundAmount: number) => {
          if (isVaultLockedState()) return;
          if (!Number.isFinite(refundAmount) || refundAmount <= 0) return;
          const liveConn = this.connections.find(
            (c) => c.connectionPublicKey === connectionKey
          );
          if (!liveConn) return;
          const current = Number(liveConn.allowanceLeft);
          if (!Number.isFinite(current)) return;
          // If the user explicitly reduced or revoked allowance while the melt
          // was in flight, never resurrect the revoked quota.
          let nextAllowance: number;
          if (current < expectedAfterReserve) {
            if (current <= 0) return;
            const userReduction = expectedAfterReserve - current;
            const maxAllowed = Math.max(0, liveAllowanceLeft - userReduction);
            nextAllowance = Math.min(maxAllowed, current + refundAmount);
          } else {
            const userIncrease = current - expectedAfterReserve;
            nextAllowance = Math.min(
              liveAllowanceLeft + userIncrease,
              current + refundAmount
            );
          }
          if (nextAllowance === current) return;
          liveConn.allowanceLeft = nextAllowance;
          markVaultEnvelopeDirty();
          this.connections = [...this.connections];
        };
        try {
          const meltData = await walletStore.meltBolt11(
            mintStore.activeProofs,
            meltQuote,
            mintWallet,
            true
          );
          // Cap change credit to meltQuote.fee_reserve so a malicious mint cannot
          // refund the principal payment against NWC allowance via inflated change proofs.
          const rawChange = Math.max(
            0,
            proofsStore.sumProofs(meltData.change ?? [])
          );
          const boundedChange = Math.min(meltQuote.fee_reserve, rawChange);
          const paidAmount = Math.max(
            meltQuote.amount,
            maximumAmount - boundedChange
          );
          const unusedReservation = Math.max(0, maximumAmount - paidAmount);
          if (unusedReservation > 0) {
            restoreAllowanceSafely(unusedReservation);
          }
          return {
            result_type: nwcCommand.method,
            result: {
              preimage: meltData.quote?.payment_preimage ?? undefined,
            },
          };
        } catch {
          // Refund the allowance reservation ONLY if the mint confirms the quote is strictly UNPAID,
          // minus any real swap input fees burned before the melt failed.
          if (!isVaultLockedState()) {
            try {
              const quoteStatus = await mintWallet.mint.checkMeltQuoteBolt11(
                meltQuote.quote
              );
              if (
                !isVaultLockedState() &&
                quoteStatus?.state === MeltQuoteState.UNPAID
              ) {
                let burnedSwapFees = 0;
                if (balanceBeforeMelt !== null) {
                  const balanceAfterMelt = await readActiveMintTotalFromDb();
                  if (balanceAfterMelt !== null) {
                    burnedSwapFees = Math.min(
                      maximumAmount,
                      Math.max(0, balanceBeforeMelt - balanceAfterMelt)
                    );
                  }
                }
                const refundable = Math.max(0, maximumAmount - burnedSwapFees);
                if (refundable > 0) {
                  restoreAllowanceSafely(refundable);
                }
              }
            } catch {
              // Status unknown or still pending: keep allowance reserved conservatively.
            }
          }
          return {
            result_type: nwcCommand.method,
            error: { code: "INTERNAL", message: "Could not pay invoice" },
          } as NWCError;
        }
      } finally {
        endCriticalWalletWrite();
      }
    },
    handleMakeInvoice: async function (nwcCommand: NWCCommand) {
      if (isVaultLockedState()) {
        return {
          result_type: nwcCommand.method,
          error: { code: "INTERNAL", message: "Wallet is locked" },
        } as NWCError;
      }
      const mintStore = useMintsStore();
      if (mintStore.activeUnit !== "sat") {
        notifyWarning("NWC: Active unit must be sats");
        return {
          result_type: nwcCommand.method,
          error: { code: "INTERNAL", message: "Your active unit must be sats" },
        } as NWCError;
      }
      const { amount, description } = nwcCommand.params ?? {};
      const MAX_NWC_MAKE_INVOICE_MSAT = 1_000_000_000_000; // 10 BTC in msat
      if (
        typeof amount !== "number" ||
        !Number.isSafeInteger(amount) ||
        amount < 1000 ||
        amount > MAX_NWC_MAKE_INVOICE_MSAT ||
        amount % 1000 !== 0
      ) {
        return {
          result_type: nwcCommand.method,
          error: {
            code: "OTHER",
            message: "amount must be a positive integer multiple of 1000 msats",
          },
        } as NWCError;
      }
      // make invoice
      const walletStore = useWalletStore();
      let quote;
      try {
        const wallet = await walletStore.activeWallet();
        if (isVaultLockedState()) {
          return {
            result_type: nwcCommand.method,
            error: { code: "INTERNAL", message: "Wallet is locked" },
          } as NWCError;
        }
        quote = await walletStore.requestMintBolt11(amount / 1000, wallet);
      } catch {
        quote = null;
      }
      if (!quote || isVaultLockedState()) {
        return {
          result_type: nwcCommand.method,
          error: {
            code: "INTERNAL",
            message: "failed to request mint invoice",
          },
        } as NWCError;
      }

      walletStore.mintOnPaidBolt11(quote.quote, false, true);

      return {
        result_type: nwcCommand.method,
        result: {
          type: "incoming",
          invoice: quote?.request,
          description:
            typeof description === "string" ? description.slice(0, 1024) : "",
          amount,
        },
      };
    },
    handleListTransactions: async function (nwcCommand: NWCCommand) {
      console.log("### list_transactions", nwcCommand.method);
      const walletStore = useWalletStore();
      const mintStore = useMintsStore();
      const activeMintUrl = mintStore.activeMintUrl;
      const params =
        nwcCommand.params && typeof nwcCommand.params === "object"
          ? nwcCommand.params
          : {};
      const from = Number.isFinite(Number(params.from))
        ? Math.max(0, Math.floor(Number(params.from)))
        : 0;
      const until = Number.isFinite(Number(params.until))
        ? Math.max(0, Math.floor(Number(params.until)))
        : Math.floor(Date.now() / 1000);
      const rawLimit = Number(params.limit);
      const limit =
        Number.isFinite(rawLimit) && rawLimit > 0
          ? Math.min(100, Math.floor(rawLimit))
          : 10;
      const rawOffset = Number(params.offset);
      const offset =
        Number.isFinite(rawOffset) && rawOffset >= 0
          ? Math.floor(rawOffset)
          : 0;
      const unpaid = Boolean(params.unpaid);
      const type =
        params.type === "incoming" || params.type === "outgoing"
          ? params.type
          : undefined;

      const invoiceHistory = walletStore.invoiceHistory;
      const filteredHistory = invoiceHistory.filter((invoice) => {
        if (activeMintUrl && invoice.mint && invoice.mint !== activeMintUrl) {
          return false;
        }
        if (invoice.type && invoice.type !== "bolt11") {
          return false;
        }
        if (invoice.unit && invoice.unit !== "sat" && invoice.unit !== "msat") {
          return false;
        }
        const date = new Date(invoice.date);
        const created_at = Math.floor(date.getTime() / 1000);
        if (from && created_at < from) {
          return false;
        }
        if (until && created_at > until) {
          return false;
        }
        if (type && type == "incoming" && invoice.amount < 0) {
          return false;
        }
        if (type && type == "outgoing" && invoice.amount > 0) {
          return false;
        }
        if (unpaid && invoice.status == "paid") {
          return false;
        }
        return true;
      });

      // According to the NWC spec (NIP47): "Transactions are returned in descending order of creation time."
      const transactions = filteredHistory
        .map(this.mapToNwcTransaction)
        .sort((a, b) => b.created_at - a.created_at)
        .slice(offset, offset + limit);

      return {
        result_type: "list_transactions",
        result: {
          transactions: transactions,
        },
      };
    },
    handleLookupInvoice: async function (nwcCommand: NWCCommand) {
      let hash = nwcCommand.params?.payment_hash;
      if (!hash) {
        const bolt11 = nwcCommand.params?.invoice;
        try {
          const decoded = bolt11 ? decodeBolt11(bolt11) : null;
          // @ts-ignore
          hash = decoded?.sections.find(
            (s) => s.name === "payment_hash"
          )?.value;
        } catch {
          hash = undefined;
        }
      }
      if (!hash) {
        return {
          result_type: nwcCommand.method,
          error: { code: "OTHER", message: "invoice or payment_hash required" },
        };
      }

      const walletStore = useWalletStore();
      const mintStore = useMintsStore();
      const activeMintUrl = mintStore.activeMintUrl;
      const invoiceHistory = walletStore.invoiceHistory;

      for (const inv of invoiceHistory) {
        if (!inv.request) continue;
        if (activeMintUrl && inv.mint && inv.mint !== activeMintUrl) continue;
        if (inv.type && inv.type !== "bolt11") continue;
        if (inv.unit && inv.unit !== "sat" && inv.unit !== "msat") continue;
        try {
          const decoded = decodeBolt11(inv.request);
          // @ts-ignore
          const invHash = decoded.sections.find(
            (s) => s.name === "payment_hash"
          )?.value;
          if (invHash === hash) {
            return {
              result_type: nwcCommand.method,
              result: this.mapToNwcTransaction(inv),
            };
          }
        } catch {
          continue;
        }
      }

      return {
        result_type: nwcCommand.method,
        error: {
          code: "NOT_FOUND",
          message: "invoice not found",
        },
      };
    },
    mapToNwcTransaction(invoice: InvoiceHistory): NWCTransaction {
      const type = invoice.amount > 0 ? "incoming" : "outgoing";
      const amount =
        invoice.unit === "msat"
          ? Math.abs(invoice.amount)
          : Math.abs(invoice.amount) * 1000;
      const created_at = Math.floor(new Date(invoice.date).getTime() / 1000);
      const settled_at =
        invoice.status == "paid"
          ? Math.floor(new Date(invoice.date).getTime() / 1000)
          : null;
      return {
        type: type,
        invoice: invoice.request,
        description: invoice.memo,
        amount: amount,
        fees_paid: 0,
        created_at: created_at,
        settled_at: settled_at,
      } as NWCTransaction;
    },
    // ––––---------- NWC Connection ––––----------
    replyNWC: async function (
      result: NWCResult | NWCError,
      event: NDKEvent,
      conn: NWCConnection,
      _encryption: "nip44_v2" = "nip44_v2"
    ) {
      if (isVaultLockedState()) {
        return;
      }
      // reply to NWC with result (always authenticated NIP-44 v2)
      const replyEvent = new NDKEvent(event.ndk);
      replyEvent.kind = 23195;
      const serialized = JSON.stringify(result);
      const conversationKey = nip44.v2.utils.getConversationKey(
        hexToBytes(conn.walletPrivateKey),
        conn.connectionPublicKey
      );
      replyEvent.content = nip44.v2.encrypt(serialized, conversationKey);
      replyEvent.tags = [
        ["p", conn.connectionPublicKey],
        ["e", event.id],
      ];
      await replyEvent.publish();
    },
    parseNWCCommand: async function (
      command: string,
      event: NDKEvent,
      conn: NWCConnection,
      encryption?: "nip44_v2"
    ) {
      // parse command to JSON object {method: 'pay_invoice', params: {invoice: '1234'}}
      let nwcCommand: NWCCommand;
      try {
        nwcCommand = JSON.parse(command);
      } catch {
        return;
      }
      if (!nwcCommand || typeof nwcCommand.method !== "string") {
        return;
      }
      let result: NWCResult | NWCError;
      // parse "get_info" without params
      if (nwcCommand.method == "get_info") {
        result = await this.handleGetInfo(nwcCommand, conn);
      } else if (nwcCommand.method == "get_balance") {
        result = await this.handleGetBalance(nwcCommand);
      } else if (nwcCommand.method == "pay_invoice") {
        if (this.blocking) {
          result = {
            result_type: nwcCommand.method,
            error: {
              code: "INTERNAL",
              message: "Already processing a payment.",
            },
          } as NWCError;
        } else {
          this.blocking = true;
          try {
            result = await this.handlePayInvoice(nwcCommand, conn);
          } catch {
            result = {
              result_type: nwcCommand.method,
              error: {
                code: "INTERNAL",
                message: "Could not pay invoice",
              },
            } as NWCError;
          } finally {
            this.blocking = false;
          }
        }
      } else if (nwcCommand.method === "make_invoice") {
        result = await this.handleMakeInvoice(nwcCommand);
      } else if (nwcCommand.method == "list_transactions") {
        result = await this.handleListTransactions(nwcCommand);
      } else if (nwcCommand.method === "lookup_invoice") {
        result = await this.handleLookupInvoice(nwcCommand);
      } else {
        result = {
          result_type: nwcCommand.method,
          error: { code: "NOT_IMPLEMENTED", message: "Method not supported" },
        } as NWCError;
      }
      if (isVaultLockedState()) {
        return;
      }
      if (encryption === "nip44_v2") {
        await this.replyNWC(result, event, conn, encryption);
      } else {
        await this.replyNWC(result, event, conn);
      }
    },
    getConnectionString: function (connection: NWCConnection) {
      const walletPublicKeyHex = connection.walletPublicKey;
      const connectionSecretHex = connection.connectionSecret;
      const nostrStore = useNostrStore();
      const safeRelays = filterSafeWssRelayUrls(nostrStore.relays);
      const encodedRelays = safeRelays
        .map((relay) => encodeURIComponent(relay))
        .join("&relay=");
      return `nostr+walletconnect://${walletPublicKeyHex}?relay=${encodedRelays}&secret=${connectionSecretHex}`;
    },
    generateNWCConnection: async function () {
      let conn: NWCConnection;
      // NOTE: we only support one connection for now
      if (!this.connections.length) {
        const sk = generateSecretKey(); // `sk` is a Uint8Array
        const walletPublicKeyHex = getPublicKey(sk); // `pk` is a hex string
        const walletPrivateKeyHex = bytesToHex(sk);

        const connectionSecret = generateSecretKey();
        const connectionPublicKeyHex = getPublicKey(connectionSecret);
        const connectionSecretHex = bytesToHex(connectionSecret);
        conn = {
          walletPublicKey: walletPublicKeyHex,
          walletPrivateKey: walletPrivateKeyHex,
          connectionSecret: connectionSecretHex,
          connectionPublicKey: connectionPublicKeyHex,
          allowanceLeft: 1000,
        } as NWCConnection;
        markVaultEnvelopeDirty();
        this.connections = this.connections.concat(conn);
      } else {
        conn = this.connections[0];
      }

      const walletSigner = new NDKPrivateKeySigner(conn.walletPrivateKey);
      // close and delete all old subscriptions
      this.unsubscribeNWC();
      const nostrStore = useNostrStore();
      const safeRelays = filterSafeWssRelayUrls(nostrStore.relays);
      this.ndk = createVerifiedNdk({
        explicitRelayUrls: safeRelays,
        signer: walletSigner,
      });
      this.ndk.connect();

      const nip47InfoEvent = new NDKEvent(this.ndk as NDK);
      nip47InfoEvent.kind = NWCKind.NWCInfo;
      nip47InfoEvent.content = this.supportedMethods.join(" ");
      nip47InfoEvent.tags = [["encryption", "nip44_v2"]];
      try {
        // let's fetch the info event from the relay to see if we need to republish it
        // use NWCKind.NWCInfo as an integer here
        const filterInfoEvent: NDKFilter = {
          kinds: [NWCKind.NWCInfo],
          authors: [conn.walletPublicKey],
        };
        const eventsInfoEvent = await this.ndk.fetchEvents(filterInfoEvent);
        if (eventsInfoEvent.size === 0) {
          await nip47InfoEvent.publish();
          console.log("### published nip47InfoEvent", nip47InfoEvent.id);
        } else {
          console.log("### nip47InfoEvent already published");
        }
      } catch (e) {
        console.log("### could not publish nip47InfoEvent", nip47InfoEvent.id);
        console.log("### error", e instanceof Error ? e.message : String(e));
      }
    },
    listenToNWCCommands: async function () {
      if (this.listeningInFlight) {
        return;
      }
      // Defense-in-depth: never start NWC or generate a new keypair while vault is locked.
      try {
        const { useVaultStore } = await import("./vault");
        if (useVaultStore().locked) {
          return;
        }
      } catch {}
      this.listeningInFlight = true;
      let conn: NWCConnection | undefined;
      try {
        await this.generateNWCConnection();
        // we only support one connection for now
        conn = this.connections[0];
        if (!conn) {
          return;
        }
      } finally {
        this.listeningInFlight = false;
      }

      const currentUnitTime = Math.floor(Date.now() / 1000);
      const subscribeSince = currentUnitTime - NWC_SUBSCRIPTION_WINDOW_SECONDS; // 24 hours
      const filter = {
        kinds: [NWCKind.NWCRequest as NDKKind],
        since: subscribeSince,
        authors: [conn.connectionPublicKey],
        "#p": [conn.walletPublicKey],
      } as NDKFilter;
      const sub = this.ndk.subscribe(filter);
      this.subscriptions.push(sub);

      sub.on("eose", () =>
        console.log("All relays have reached the end of the event stream")
      );
      sub.on("close", () => console.log("Subscription closed"));

      sub.on("event", async (event) => {
        if (event.kind != NWCKind.NWCRequest) {
          return; // ignore non-NWC events
        }
        if (!this.nwcEnabled || isVaultLockedState()) {
          return;
        }
        // Explicitly verify sender pubkey, target tag, and Schnorr signature client-side
        if (
          event.pubkey !== conn.connectionPublicKey ||
          event.tagValue("p") !== conn.walletPublicKey
        ) {
          return;
        }
        if (!verifyNdkEventSignature(event)) {
          return;
        }

        const nowSeconds = Math.floor(Date.now() / 1000);
        if (
          !event.created_at ||
          event.created_at < nowSeconds - NWC_SUBSCRIPTION_WINDOW_SECONDS ||
          event.created_at > nowSeconds + NWC_MAX_FUTURE_SKEW_SECONDS
        ) {
          return; // ignore stale (>24h) or future-dated (>5m) events
        }

        // Prune replay-tracking records only once both receipt time and event timestamp
        // are outside the replay acceptance window (prevents future-dated replay attacks).
        const retentionWindow =
          NWC_SUBSCRIPTION_WINDOW_SECONDS + NWC_MAX_FUTURE_SKEW_SECONDS;
        if (!conn.processedRequests) {
          conn.processedRequests = (conn.processedRequestIds ?? []).map(
            (id) => ({ id, seenAt: nowSeconds, createdAt: nowSeconds })
          );
          conn.processedRequestIds = undefined;
        }
        conn.processedRequests = conn.processedRequests.filter((entry) => {
          const anchor = Math.max(
            entry.seenAt,
            entry.createdAt ?? entry.seenAt
          );
          return nowSeconds - anchor <= retentionWindow;
        });

        // Synchronous in-flight + persisted replay check before any async decryption
        if (
          inFlightNwcEventIds.has(event.id) ||
          conn.processedRequests.some((entry) => entry.id === event.id)
        ) {
          return;
        }
        if (conn.processedRequests.length >= NWC_MAX_TRACKED_REQUEST_IDS) {
          return;
        }
        inFlightNwcEventIds.add(event.id);

        // Decrypt and validate payload BEFORE persisting to processedRequests
        // so unauthenticated/malformed events cannot consume replay-tracking capacity.
        let decryptedContent: string;
        const encryption: "nip44_v2" = "nip44_v2";
        try {
          const encryptionTag = event.tagValue("encryption");
          const useNip44 =
            encryptionTag === "nip44_v2" ||
            (!event.content.includes("?iv=") && encryptionTag !== "nip04");
          if (!useNip44) {
            // Reject legacy unauthenticated NIP-04 NWC requests
            inFlightNwcEventIds.delete(event.id);
            return;
          }
          const conversationKey = nip44.v2.utils.getConversationKey(
            hexToBytes(conn.walletPrivateKey),
            conn.connectionPublicKey
          );
          decryptedContent = nip44.v2.decrypt(event.content, conversationKey);
          JSON.parse(decryptedContent);
        } catch {
          inFlightNwcEventIds.delete(event.id);
          return;
        }

        try {
          if (isVaultLockedState()) {
            return;
          }
          // Track the authenticated processed request ID
          conn.processedRequests.push({
            id: event.id,
            seenAt: nowSeconds,
            createdAt: event.created_at,
          });
          // Re-assign to trigger Vue/Pinia LocalStorage watch
          markVaultEnvelopeDirty();
          this.connections = [...this.connections];

          await this.parseNWCCommand(decryptedContent, event, conn, encryption);
        } finally {
          inFlightNwcEventIds.delete(event.id);
        }
      });
    },
    unsubscribeNWC: function () {
      console.log("### unsubscribing from NWC");
      for (const sub of this.subscriptions) {
        sub.stop();
      }
      this.subscriptions = [];
      try {
        for (const relay of this.ndk?.pool?.relays?.values?.() ?? []) {
          relay.disconnect?.();
        }
      } catch {}
      this.ndk = createVerifiedNdk();
    },
    resetNWCConnection: async function () {
      this.unsubscribeNWC();
      markVaultEnvelopeDirty();
      this.connections = [];
      this.showNWCDialog = false;
      this.showNWCData = {
        connection: {} as NWCConnection,
        connectionString: "",
      };
      if (this.nwcEnabled) {
        await this.listenToNWCCommands();
      }
    },
  },
});
