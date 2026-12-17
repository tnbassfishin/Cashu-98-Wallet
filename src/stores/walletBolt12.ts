import { currentDateStr } from "src/js/utils";
import { useMintsStore, WalletProof } from "./mints";
import { useProofsStore } from "./proofs";
import { type MutexPriority, useUiStore } from "src/stores/ui";
import {
  Wallet,
  MintQuoteBolt12Response,
  createRandomSecretKey,
  getPubKeyFromPrivKey,
} from "@cashu/cashu-ts";
import { cashuAmountToNumber } from "src/js/cashu-amount";
import { bytesToHex } from "@noble/hashes/utils.js";
import {
  notifyApiError,
  notify,
  notifyError,
  notifySuccess,
} from "src/js/notify";
import type { InvoiceHistory } from "./wallet";
import { mintOnPaidGeneric } from "./walletWebsocket";
import { PaymentMethod } from "src/stores/walletTypes";
import { usePriceStore } from "./price";
import { type AppMeltQuote, normalizeMeltQuote } from "./walletMelt";
import { createSubpaymentHistoryQuote } from "src/js/invoice-history";
import { usePaymentHistoryStore } from "./paymentHistory";
import { useTransactionWorkerStore } from "src/stores/transactionWorker";
import { decodeBolt12Offer } from "src/js/bolt12";
import { verifyBolt11UnitAmountAgainstMsat } from "./walletBolt11";
import {
  beginCriticalWalletWrite,
  endCriticalWalletWrite,
  isVaultLockedState,
} from "./vaultState";

// BOLT12: reusable offers

type AppMintQuote = Omit<
  MintQuoteBolt12Response,
  "amount" | "amount_paid" | "amount_issued"
> & {
  amount: number | null;
  amount_paid: number;
  amount_issued: number;
};

function normalizeMintQuote(quote: MintQuoteBolt12Response): AppMintQuote {
  const { amount, amount_paid, amount_issued, ...rest } = quote;
  return {
    ...rest,
    amount: amount === null ? null : cashuAmountToNumber(amount),
    amount_paid: cashuAmountToNumber(amount_paid),
    amount_issued: cashuAmountToNumber(amount_issued),
  };
}

export async function requestMintBolt12(
  this: any,
  amount: number | undefined,
  mintWallet: Wallet,
  description?: string
) {
  try {
    // Generate new keypair (required for Bolt12 quotes in cashu-ts)
    const secretKey = createRandomSecretKey();
    const privkey = bytesToHex(secretKey);
    const pubkey = bytesToHex(getPubKeyFromPrivKey(secretKey));

    const data = await mintWallet.createMintQuoteBolt12(pubkey, {
      amount: amount || undefined,
      description,
    });
    if (
      !data ||
      typeof data.quote !== "string" ||
      !data.quote.trim() ||
      typeof data.request !== "string" ||
      !data.request.trim().toLowerCase().startsWith("lno1")
    ) {
      throw new Error("Mint returned an invalid BOLT12 offer.");
    }
    let decodedOffer;
    try {
      decodedOffer = decodeBolt12Offer(data.request.trim());
    } catch {
      throw new Error("Mint returned an invalid BOLT12 offer.");
    }
    if (
      decodedOffer.currency &&
      decodedOffer.currency.trim().toUpperCase() !== "BTC"
    ) {
      throw new Error("Mint returned a non-BTC BOLT12 offer.");
    }
    if (
      decodedOffer.absolute_expiry !== undefined &&
      Number.isFinite(decodedOffer.absolute_expiry) &&
      decodedOffer.absolute_expiry <= Math.floor(Date.now() / 1000)
    ) {
      throw new Error("Mint returned an expired BOLT12 offer.");
    }
    if (typeof amount === "number" && amount > 0 && decodedOffer.amount) {
      const offerAmountMsat = Number(decodedOffer.amount);
      if (mintWallet.unit === "sat") {
        if (offerAmountMsat !== Math.round(amount * 1000)) {
          throw new Error(
            "BOLT12 offer amount does not match requested amount."
          );
        }
      } else if (mintWallet.unit === "msat") {
        if (offerAmountMsat !== Math.round(amount)) {
          throw new Error(
            "BOLT12 offer amount does not match requested amount."
          );
        }
      } else if (mintWallet.unit === "usd" || mintWallet.unit === "eur") {
        verifyBolt11UnitAmountAgainstMsat(
          mintWallet.unit,
          amount,
          offerAmountMsat,
          { mintUrl: mintWallet.mint.mintUrl }
        );
      }
    }

    const invoice: InvoiceHistory = {
      amount: amount || 0,
      request: data.request,
      quote: data.quote,
      memo: "",
      date: currentDateStr(),
      status: "pending",
      mint: mintWallet.mint.mintUrl,
      unit: mintWallet.unit,
      type: PaymentMethod.Bolt12,
      method: PaymentMethod.Bolt12,
      direction: "mint",
      mintQuote: normalizeMintQuote(data),
      privKey: privkey,
    };
    if (isVaultLockedState()) {
      throw new Error("Wallet is locked; refusing to create mint quote");
    }
    await this.addPaymentHistory({
      ...invoice,
      label: "Lightning Bolt12",
    });
    if (!isVaultLockedState()) {
      this.invoiceData = invoice;
    }

    return data;
  } catch (error: any) {
    console.error(error);
    notifyApiError(
      error,
      this.t("wallet.notifications.could_not_request_mint")
    );
    throw error;
  }
}

export async function mintOnPaidBolt12(
  this: any,
  quote: string,
  verbose = true,
  kickOffInvoiceChecker = true,
  hideInvoiceDetailsOnMint = true
) {
  return await mintOnPaidGeneric.call(this, quote, {
    type: PaymentMethod.Bolt12,
    verbose,
    kickOffInvoiceChecker,
    hideInvoiceDetailsOnMint,
  });
}

export async function checkOfferAndMintBolt12(
  this: any,
  quoteId: string,
  verbose = true,
  hideInvoiceDetailsOnMint = true
) {
  const uIStore = useUiStore();
  const proofsStore = useProofsStore();
  const mintStore = useMintsStore();
  const invoice = this.invoiceHistory.find(
    (i: InvoiceHistory) => i.quote === quoteId
  );
  if (!invoice) throw new Error("offer not found");

  const mintWallet = await this.mintWallet(invoice.mint, invoice.unit);
  const mint = mintStore.mints.find((m: any) => m.url === invoice.mint);
  if (!mint) throw new Error("mint not found");

  const transactionWorkerStore = useTransactionWorkerStore();
  while (true) {
    await transactionWorkerStore.waitForMintQuoteRelease(
      invoice.mint,
      invoice.quote
    );
    await uIStore.lockMutex("background");
    if (
      !transactionWorkerStore.mintQuoteIsClaimed(invoice.mint, invoice.quote)
    ) {
      break;
    }
    uIStore.unlockMutex();
  }
  let criticalWriteStarted = false;
  try {
    if (isVaultLockedState()) {
      throw new Error("Wallet is locked; refusing to mint proofs");
    }
    beginCriticalWalletWrite();
    criticalWriteStarted = true;
    const updated = await mintWallet.checkMintQuoteBolt12(quoteId);

    const paid = cashuAmountToNumber(updated.amount_paid);
    const issued = cashuAmountToNumber(updated.amount_issued);
    if (
      !Number.isSafeInteger(paid) ||
      paid < 0 ||
      !Number.isSafeInteger(issued) ||
      issued < 0 ||
      paid < issued
    ) {
      throw new Error("Mint returned invalid BOLT12 quote amounts.");
    }
    const delta = paid - issued;
    // Nothing new to mint
    if (!Number.isSafeInteger(delta) || delta <= 0) {
      if (verbose) notify(this.t("wallet.notifications.invoice_still_pending"));
      throw new Error("no new funds to mint");
    }

    const proofs = await this.retryOnceOnRecoverableError(
      mintWallet.keysetId,
      async () =>
        mintWallet.ops
          .mintBolt12(delta, updated)
          .keyset(mintWallet.keysetId)
          .asDeterministic()
          .proofsWeHave(mintStore.mintUnitProofs(mint, invoice.unit))
          .privkey(invoice.privKey)
          .run(),
      verbose
    );
    const mintedAmount = proofsStore.sumProofs(proofs);
    if (mintedAmount !== delta) {
      throw new Error(
        `Mint returned proofs summing to ${mintedAmount}, expected ${delta}.`
      );
    }
    await proofsStore.addMissingProofs(proofs);

    // Best-effort post-mint quote refresh so transient network errors cannot
    // prevent recording the already-minted proofs in payment history.
    let normalizedMintQuote = {
      ...normalizeMintQuote(updated),
      amount_issued: paid,
    };
    try {
      const meltQuoteAfterMint = await mintWallet.checkMintQuoteBolt12(quoteId);
      normalizedMintQuote = normalizeMintQuote(meltQuoteAfterMint);
    } catch (refreshError) {
      console.warn(
        "Could not refresh BOLT12 mint quote after minting:",
        refreshError
      );
    }
    invoice.mintQuote = normalizedMintQuote;
    const paymentHistoryStore = usePaymentHistoryStore();
    await paymentHistoryStore.upsertMintQuote(
      normalizedMintQuote,
      PaymentMethod.Bolt12,
      invoice.quote
    );
    if (
      paymentHistoryStore.paymentHistory.some((p) => p.quote === invoice.quote)
    ) {
      this.syncPaymentHistoryCache?.();
    }

    const latestInvoice =
      this.invoiceHistory.find((i: InvoiceHistory) => i.quote === quoteId) ??
      invoice;
    if (latestInvoice.status === "paid") {
      // If already paid, this is a reusable offer sub-payment.
      // Create a NEW history entry for this specific payment event.
      await this.addPaymentHistory({
        ...latestInvoice,
        id: createSubpaymentHistoryQuote(),
        amount: delta,
        quote: latestInvoice.quote,
        parentQuote: latestInvoice.quote,
        date: currentDateStr(),
        status: "paid",
        mintQuote: normalizedMintQuote,
        label: "Bolt12 Subpayment",
        type: PaymentMethod.Bolt12Subpayment,
      });
    } else {
      // First payment: update the original offer entry
      await this.setInvoicePaid(latestInvoice.quote, {
        amount: delta,
        mintQuote: normalizedMintQuote,
      });
    }

    if (hideInvoiceDetailsOnMint) {
      this.hideInvoiceDetailsAfterReceiveSuccess(invoice.quote);
    }

    useUiStore().vibrate();
    if (verbose) {
      notifySuccess(
        this.t("wallet.notifications.received_lightning", {
          amount: uIStore.formatCurrency(delta, invoice.unit),
        })
      );
    }
    return proofs;
  } catch (error: any) {
    if (verbose) {
      console.error(error);
    }
    if (verbose) notifyApiError(error);
    throw error;
  } finally {
    if (criticalWriteStarted) {
      endCriticalWalletWrite();
    }
    uIStore.unlockMutex();
  }
}

export async function meltQuoteInvoiceDataBolt12(this: any) {
  // choose active wallet with active mint and unit
  const mintWallet: Wallet = await this.activeWallet();
  if (this.payInvoiceData.blocking)
    throw new Error("already processing an melt quote.");
  this.payInvoiceData.blocking = true;
  this.payInvoiceData.meltQuote.error = "";
  this.payInvoiceData.meltQuote.response = {
    quote: "",
    amount: 0,
    fee_reserve: 0,
  };
  try {
    const mintStore = useMintsStore();
    const offer = this.payInvoiceData.invoice?.bolt12;
    if (!offer) throw new Error("no offer provided.");

    let amountMsat: number | undefined;
    if (this.payInvoiceData.invoice?.msat > 0) {
      // Fixed-amount offer: let mint read amount from offer (same as Bolt11).
      amountMsat = undefined;
    } else {
      const inputAmount = this.payInvoiceData.input.amount;
      if (!inputAmount || inputAmount <= 0) {
        throw new Error("no amount provided");
      }
      const unit = mintStore.activeUnit;
      if (unit === "msat") {
        amountMsat = Math.round(inputAmount);
      } else if (unit === "sat") {
        amountMsat = Math.round(inputAmount * 1000);
      } else if (unit === "usd" || unit === "eur") {
        const prices = usePriceStore().bitcoinPrices;
        const rate = Number(
          prices[unit.toUpperCase()] ?? prices[unit.toLowerCase()]
        );
        if (!Number.isFinite(rate) || rate <= 0) {
          throw new Error(`no price data for ${unit.toUpperCase()}`);
        }
        const satPrice = 1 / (rate / 1e8);
        amountMsat = Math.floor(inputAmount * satPrice) * 1000;
      } else {
        throw new Error(`unsupported unit for BOLT12 amount: ${unit}`);
      }
      if (!Number.isSafeInteger(amountMsat) || amountMsat <= 0) {
        throw new Error("invalid amount provided");
      }
    }

    const data = await mintWallet.createMeltQuoteBolt12(offer, amountMsat);
    mintStore.assertMintError(data);
    const quote = normalizeMeltQuote(data);
    if (
      !quote ||
      typeof quote.quote !== "string" ||
      !quote.quote.trim() ||
      !Number.isFinite(quote.amount) ||
      quote.amount <= 0 ||
      !Number.isFinite(quote.fee_reserve) ||
      quote.fee_reserve < 0
    ) {
      throw new Error("Mint returned an invalid BOLT12 melt quote.");
    }
    const expectedMsat =
      amountMsat ??
      (Number.isSafeInteger(Number(this.payInvoiceData.invoice?.msat)) &&
      Number(this.payInvoiceData.invoice?.msat) > 0
        ? Number(this.payInvoiceData.invoice.msat)
        : undefined);
    const activeUnit = mintStore.activeUnit;
    if (activeUnit === "sat" || activeUnit === "msat") {
      if (expectedMsat !== undefined) {
        if (
          activeUnit === "sat" &&
          quote.amount !== Math.ceil(expectedMsat / 1000)
        ) {
          throw new Error(
            "Mint BOLT12 melt quote amount does not match requested amount"
          );
        }
        if (activeUnit === "msat" && quote.amount !== expectedMsat) {
          throw new Error(
            "Mint BOLT12 melt quote amount does not match requested amount"
          );
        }
      }
    } else if (activeUnit === "usd" || activeUnit === "eur") {
      let expectedFiatBase: number | undefined;
      if (this.payInvoiceData.invoice?.msat > 0 && expectedMsat !== undefined) {
        const prices = usePriceStore().bitcoinPrices;
        const rate = Number(
          prices[activeUnit.toUpperCase()] ?? prices[activeUnit.toLowerCase()]
        );
        if (!Number.isFinite(rate) || rate <= 0) {
          throw new Error(`no price data for ${activeUnit.toUpperCase()}`);
        }
        expectedFiatBase = Math.round(
          (expectedMsat / 1e11) * rate * mintStore.activeUnitCurrencyMultiplyer
        );
      } else if (Number(this.payInvoiceData.input.amount) > 0) {
        expectedFiatBase = Math.round(
          Number(this.payInvoiceData.input.amount) *
            mintStore.activeUnitCurrencyMultiplyer
        );
      }
      if (expectedFiatBase !== undefined && expectedFiatBase > 0) {
        const maxAllowedDiff = Math.max(2, Math.ceil(expectedFiatBase * 0.05));
        if (Math.abs(quote.amount - expectedFiatBase) > maxAllowedDiff) {
          throw new Error(
            "Mint BOLT12 melt quote amount does not match requested amount"
          );
        }
      }
    } else {
      throw new Error(`unsupported unit for BOLT12 quote: ${activeUnit}`);
    }
    this.payInvoiceData.meltQuote.response = quote;
    return quote;
  } catch (error: any) {
    this.payInvoiceData.meltQuote.error = String(error?.message || error);
    console.error(error);
    notifyApiError(error);
    throw error;
  } finally {
    this.payInvoiceData.blocking = false;
  }
}

export async function meltInvoiceDataBolt12(
  this: any,
  silent?: boolean,
  mutexPriority: MutexPriority = "normal"
) {
  if (!this.payInvoiceData.invoice) throw new Error("no invoice provided.");
  const quote: AppMeltQuote = this.payInvoiceData.meltQuote.response;
  if (
    !quote ||
    typeof quote.quote !== "string" ||
    !quote.quote.trim() ||
    !Number.isFinite(quote.amount) ||
    quote.amount <= 0 ||
    !Number.isFinite(quote.fee_reserve) ||
    quote.fee_reserve < 0
  ) {
    throw new Error("no quote found.");
  }
  const duplicate = this.invoiceHistory.find(
    (i: InvoiceHistory) =>
      i.quote === quote.quote &&
      i.amount < 0 &&
      (i.status === "paid" || i.status === "pending")
  );
  if (duplicate) {
    notifyError(
      duplicate.status === "pending"
        ? "Invoice payment is already pending."
        : "Invoice already paid."
    );
    throw new Error(
      duplicate.status === "pending"
        ? "invoice payment already pending."
        : "invoice already paid."
    );
  }
  const mintStore = useMintsStore();
  const mintWallet = await this.mintWallet(
    mintStore.activeMintUrl,
    mintStore.activeUnit,
    true
  );
  return await this.meltBolt12(
    mintStore.activeProofs,
    quote,
    mintWallet,
    silent,
    mutexPriority
  );
}

export async function meltBolt12(
  this: any,
  proofs: WalletProof[],
  quote: AppMeltQuote,
  mintWallet: Wallet,
  silent?: boolean,
  mutexPriority: MutexPriority = "normal"
) {
  return this.meltGeneric(
    proofs,
    quote,
    mintWallet,
    silent,
    (id: string) => mintWallet.mint.checkMeltQuoteBolt12(id),
    PaymentMethod.Bolt12,
    undefined,
    false,
    mutexPriority
  );
}

export async function checkOutgoingInvoiceBolt12(
  this: any,
  quote: string,
  verbose = true
) {
  return this.checkOutgoingInvoiceGeneric(
    quote,
    verbose,
    (wallet: Wallet, quoteId: string) =>
      wallet.mint.checkMeltQuoteBolt12(quoteId)
  );
}
