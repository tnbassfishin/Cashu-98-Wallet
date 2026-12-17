import { defineStore } from "pinia";
import {
  PaymentRequest,
  Token,
  MeltQuoteBolt11Response,
} from "@cashu/cashu-ts";
import { MintClass, StoredMint, useMintsStore } from "./mints";
import { useWalletStore } from "./wallet";
import { useProofsStore } from "./proofs";
import { useP2PKStore } from "./p2pk";
import { notifyError, notifyWarning } from "../js/notify";
import { useTransactionWorkerStore } from "./transactionWorker";
import token from "src/js/token";
import { i18n } from "../boot/i18n";
import * as bolt11Decoder from "light-bolt11-decoder";
import { verifyBolt11UnitAmountAgainstMsat } from "./walletBolt11";
import { cashuDb } from "./dexie";

export const MAX_SWAP_FEE_RESERVE_RATIO = 0.05;
export const MIN_SWAP_FEE_RESERVE_FLOOR = 10;

/**
 * The tokens store handles everything related to tokens and proofs
 */

type SwapAmountData = {
  fromUrl: string | undefined;
  toUrl: string | undefined;
  amount: number;
};

export type HistoryToken = {
  status: "paid" | "pending";
  amount: number;
  date: string;
  token?: string;
  mint: string;
  unit: string;
  paymentRequest?: PaymentRequest;
  fee?: number;
  meltQuote?: MeltQuoteBolt11Response;
  paidDate?: string;
};

export const useSwapStore = defineStore("swap", {
  state: () => ({
    swapAmountData: {} as SwapAmountData,
    swapBlocking: false,
  }),
  actions: {
    //
    mintAmountSwap: async function (swapAmountData: SwapAmountData) {
      const walletStore = useWalletStore();
      const mintStore = useMintsStore();
      if (this.swapBlocking) {
        notifyWarning(i18n.global.t("swap.in_progress_warning_text"));
        return;
      }
      if (
        !swapAmountData.fromUrl ||
        !swapAmountData.toUrl ||
        swapAmountData.fromUrl === swapAmountData.toUrl ||
        !Number.isSafeInteger(swapAmountData.amount) ||
        swapAmountData.amount <= 0
      ) {
        notifyError(i18n.global.t("swap.invalid_swap_data_error_text"));
        return;
      }
      this.swapBlocking = true;
      try {
        // get invoice
        // await mintStore.activateMintUrl(swapAmountData.toUrl);
        const toWallet = await walletStore.mintWallet(
          swapAmountData.toUrl,
          mintStore.activeUnit,
          true
        );
        const mintQuote = await walletStore.requestMintBolt11(
          // changed by refactor: requestMint -> requestMintBolt11

          swapAmountData.amount,
          toWallet
        );
        if (!mintQuote?.request || typeof mintQuote.request !== "string") {
          throw new Error("Destination mint did not return a BOLT11 invoice");
        }
        // Verify destination mint's BOLT11 invoice matches the requested swap amount
        const decodedMintInvoice: any = bolt11Decoder.decode(mintQuote.request);
        const amountSection = decodedMintInvoice?.sections?.find(
          (s: any) => s.name === "amount"
        );
        const invoiceMsat = amountSection
          ? parseInt(amountSection.value, 10)
          : NaN;
        if (!Number.isSafeInteger(invoiceMsat) || invoiceMsat <= 0) {
          throw new Error(
            "Destination mint returned an amountless or invalid BOLT11 invoice"
          );
        }
        verifyBolt11UnitAmountAgainstMsat(
          toWallet.unit,
          swapAmountData.amount,
          invoiceMsat,
          { mintUrl: swapAmountData.toUrl, bolt11: mintQuote.request }
        );
        // pay invoice
        const fromWallet = await walletStore.mintWallet(
          swapAmountData.fromUrl,
          mintStore.activeUnit,
          true
        );
        const meltQuote = await walletStore.meltQuote(
          fromWallet,
          mintQuote.request
        );
        if (
          !meltQuote ||
          typeof meltQuote.quote !== "string" ||
          !meltQuote.quote.trim() ||
          !Number.isFinite(meltQuote.amount) ||
          meltQuote.amount <= 0 ||
          !Number.isFinite(meltQuote.fee_reserve) ||
          meltQuote.fee_reserve < 0
        ) {
          throw new Error("Source mint returned an invalid melt quote");
        }
        verifyBolt11UnitAmountAgainstMsat(
          fromWallet.unit,
          meltQuote.amount,
          invoiceMsat,
          { mintUrl: swapAmountData.fromUrl, bolt11: mintQuote.request }
        );
        if (fromWallet.unit === "sat" || fromWallet.unit === "msat") {
          if (meltQuote.amount !== swapAmountData.amount) {
            throw new Error(
              "Source mint melt quote amount does not match requested swap amount"
            );
          }
        } else if (fromWallet.unit === "usd" || fromWallet.unit === "eur") {
          const maxFiatSpread = Math.max(
            2,
            Math.ceil(swapAmountData.amount * 0.05)
          );
          if (
            Math.abs(meltQuote.amount - swapAmountData.amount) > maxFiatSpread
          ) {
            throw new Error(
              "Source mint melt quote amount does not match requested swap amount"
            );
          }
        }
        const maxAllowedFeeReserve = Math.max(
          MIN_SWAP_FEE_RESERVE_FLOOR,
          Math.ceil(meltQuote.amount * MAX_SWAP_FEE_RESERVE_RATIO)
        );
        if (meltQuote.fee_reserve > maxAllowedFeeReserve) {
          throw new Error("Swap fee reserve exceeds safety limit");
        }
        const mint = mintStore.mints.find(
          (m) => m.url === swapAmountData.fromUrl
        );
        if (!mint) {
          throw new Error("mint not found");
        }
        const mintProofs = mintStore.mintUnitProofs(mint, fromWallet.unit);
        const availableBalance = useProofsStore().sumProofs(mintProofs);
        if (meltQuote.amount + meltQuote.fee_reserve > availableBalance) {
          notifyError("Not enough balance on source mint");
          return;
        }
        // Ensure quote.request is populated for outgoing history deduplication
        if (!meltQuote.request) {
          meltQuote.request = mintQuote.request;
        }
        // Track the destination mint quote right before melting so funds are
        // recoverable if the melt succeeds and checkInvoiceBolt11 drops.
        useTransactionWorkerStore().addInvoiceToChecker(mintQuote.quote, true);
        await walletStore.melt(mintProofs, meltQuote, fromWallet);

        // settle invoice on other side
        await walletStore.checkInvoiceBolt11(mintQuote.quote);
      } catch (e) {
        console.error("Error swapping", e);
        notifyError(i18n.global.t("swap.swap_error_text"));
      } finally {
        this.swapBlocking = false;
      }
    },
    meltToMintFees: async function (tokenJson: Token) {
      const proofsStore = useProofsStore();
      const walletStore = useWalletStore();
      const fromMintUrl = token.getMint(tokenJson);
      const unit = token.getUnit(tokenJson);
      const tokenAmount = proofsStore.sumProofs(token.getProofs(tokenJson));
      let meltAmount = tokenAmount - Math.max(2, Math.ceil(tokenAmount * 0.02));
      try {
        // walletStore.mintWallet(fromMintUrl, unit); will fail if we don't have fromMintUrl yet
        const fromWallet = await walletStore.mintWallet(fromMintUrl, unit);
        const proofs = token.getProofs(tokenJson);
        meltAmount -= fromWallet.getFeesForProofs(proofs).toNumber();
      } catch (e) {}
      return tokenAmount - meltAmount;
    },
    meltProofsToMint: async function (tokenJson: Token, mint: StoredMint) {
      const proofsStore = useProofsStore();
      const walletStore = useWalletStore();
      if (this.swapBlocking) {
        notifyWarning(i18n.global.t("swap.in_progress_warning_text"));
        return;
      }

      this.swapBlocking = true;
      let newlyInsertedSecrets: string[] = [];
      let createdMintQuoteId: string | null = null;
      let createdMeltQuoteId: string | null = null;
      let meltSucceeded = false;
      try {
        const proofs = token.getProofs(tokenJson);
        if (!proofs.length) {
          throw new Error("Token contains no proofs");
        }
        const unit = token.getUnit(tokenJson);
        const fromMintUrl = token.getMint(tokenJson);
        if (!fromMintUrl || !mint?.url || fromMintUrl === mint.url) {
          throw new Error("Source and destination mint must be different");
        }
        if (!unit || !new MintClass(mint).units.includes(unit)) {
          throw new Error(
            `Destination mint does not support token unit: ${unit || "unknown"}`
          );
        }
        if (useP2PKStore().isLocked(proofs)) {
          throw new Error(
            "Locked tokens must be received before swapping to another mint"
          );
        }
        const tokenAmount = proofsStore.sumProofs(proofs);
        let meltAmount =
          tokenAmount - Math.max(2, Math.ceil(tokenAmount * 0.02));
        const fromWallet = await walletStore.mintWallet(
          fromMintUrl,
          unit,
          true
        );
        const toWallet = await walletStore.mintWallet(mint.url, unit, true);
        const inputFees = fromWallet.getFeesForProofs(proofs).toNumber();
        meltAmount -= inputFees;
        if (!Number.isSafeInteger(meltAmount) || meltAmount <= 0) {
          throw new Error("Token amount is too small to cover swap fees");
        }

        const mintQuote = await walletStore.requestMintBolt11(
          meltAmount,
          toWallet
        );
        if (!mintQuote?.request || typeof mintQuote.request !== "string") {
          throw new Error("Destination mint did not return a BOLT11 invoice");
        }
        const decodedMintInvoice: any = bolt11Decoder.decode(mintQuote.request);
        const amountSection = decodedMintInvoice?.sections?.find(
          (s: any) => s.name === "amount"
        );
        const invoiceMsat = amountSection
          ? parseInt(amountSection.value, 10)
          : NaN;
        if (!Number.isSafeInteger(invoiceMsat) || invoiceMsat <= 0) {
          throw new Error(
            "Destination mint returned an amountless or invalid BOLT11 invoice"
          );
        }
        verifyBolt11UnitAmountAgainstMsat(
          toWallet.unit,
          meltAmount,
          invoiceMsat,
          { mintUrl: mint.url, bolt11: mintQuote.request }
        );
        const meltQuote = await walletStore.meltQuote(
          fromWallet,
          mintQuote.request
        );
        if (
          !meltQuote ||
          typeof meltQuote.quote !== "string" ||
          !meltQuote.quote.trim() ||
          !Number.isFinite(meltQuote.amount) ||
          meltQuote.amount <= 0 ||
          !Number.isFinite(meltQuote.fee_reserve) ||
          meltQuote.fee_reserve < 0
        ) {
          throw new Error("Source mint returned an invalid melt quote");
        }
        verifyBolt11UnitAmountAgainstMsat(
          fromWallet.unit,
          meltQuote.amount,
          invoiceMsat,
          { mintUrl: fromMintUrl, bolt11: mintQuote.request }
        );
        if (fromWallet.unit === "sat" || fromWallet.unit === "msat") {
          if (meltQuote.amount !== meltAmount) {
            throw new Error(
              "Source mint melt quote amount does not match requested swap amount"
            );
          }
        } else if (fromWallet.unit === "usd" || fromWallet.unit === "eur") {
          const maxFiatSpread = Math.max(2, Math.ceil(meltAmount * 0.05));
          if (Math.abs(meltQuote.amount - meltAmount) > maxFiatSpread) {
            throw new Error(
              "Source mint melt quote amount does not match requested swap amount"
            );
          }
        }
        const maxAllowedFeeReserve = Math.max(
          MIN_SWAP_FEE_RESERVE_FLOOR,
          Math.ceil(meltQuote.amount * MAX_SWAP_FEE_RESERVE_RATIO)
        );
        if (meltQuote.fee_reserve > maxAllowedFeeReserve) {
          throw new Error("Swap fee reserve exceeds safety limit");
        }
        const maxRequired =
          meltQuote.amount + meltQuote.fee_reserve + inputFees;
        if (maxRequired > tokenAmount) {
          throw new Error("Melt quote exceeds available token amount");
        }
        if (!meltQuote.request) {
          meltQuote.request = mintQuote.request;
        }
        // Record which external secrets are not already in IndexedDB so a
        // failed melt rolls back unverified external proofs cleanly without
        // touching previously owned proofs or active PENDING melt reservations.
        const existingRows = await cashuDb.proofs.bulkGet(
          proofs.map((p) => p.secret)
        );
        newlyInsertedSecrets = proofs
          .filter((_, idx) => !existingRows[idx])
          .map((p) => p.secret);
        createdMintQuoteId = mintQuote.quote;
        createdMeltQuoteId = meltQuote.quote;

        // Persist external bearer proofs into IndexedDB before melting so
        // exact-match melt paths can safely reserve and recover them on failure/reload.
        await proofsStore.addMissingProofs(proofs);
        useTransactionWorkerStore().addInvoiceToChecker(mintQuote.quote, true);
        await walletStore.melt(proofs, meltQuote, fromWallet);
        meltSucceeded = true;

        await walletStore.checkInvoiceBolt11(mintQuote.quote);
        return true;
      } catch (e) {
        // Roll back newly inserted unreserved external proofs so forged/spent
        // swap tokens cannot poison the user's wallet balance or cause spend DoS.
        let keptAnyReserved = false;
        if (newlyInsertedSecrets.length > 0 && !meltSucceeded) {
          try {
            const currentRows = await cashuDb.proofs.bulkGet(
              newlyInsertedSecrets
            );
            const unreservedToRollback: any[] = [];
            for (const row of currentRows) {
              if (!row) continue;
              if (row.reserved) {
                keptAnyReserved = true;
              } else {
                unreservedToRollback.push(row);
              }
            }
            if (unreservedToRollback.length > 0) {
              await proofsStore.removeProofs(unreservedToRollback);
            }
          } catch (rollbackError) {
            console.error(
              "Failed to roll back unverified swap proofs",
              rollbackError
            );
          }
        }
        let meltStillActive = meltSucceeded || keptAnyReserved;
        if (!meltStillActive && createdMeltQuoteId) {
          try {
            const [reservedForQuote, outgoingRow] = await Promise.all([
              proofsStore.getProofsForQuote(createdMeltQuoteId),
              cashuDb.paymentHistory.get(`melt:${createdMeltQuoteId}`),
            ]);
            if (reservedForQuote.length > 0 || Boolean(outgoingRow)) {
              meltStillActive = true;
            }
          } catch {
            // Fail safe: keep destination quote recovery scheduled if DB check fails
            meltStillActive = true;
          }
        }
        if (createdMintQuoteId && !meltStillActive) {
          useTransactionWorkerStore().removeInvoiceFromChecker?.(
            createdMintQuoteId
          );
        }
        if (meltSucceeded) {
          // Source melt already settled; destination mint quote remains queued
          // in transactionWorkerStore for automatic claim once Lightning settles.
          console.warn(
            "Swap melt settled; destination mint quote queued for claim",
            e
          );
          return true;
        }
        console.error("Error swapping", e);
        notifyError(i18n.global.t("swap.swap_error_text"));
        return false;
      } finally {
        this.swapBlocking = false;
      }
    },
  },
});
