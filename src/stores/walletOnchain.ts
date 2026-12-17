import { currentDateStr } from "src/js/utils";
import { useMintsStore, WalletProof } from "./mints";
import { useProofsStore } from "./proofs";
import { type MutexPriority, useUiStore } from "src/stores/ui";
import {
  Wallet,
  MintQuoteOnchainResponse,
  MeltQuoteState,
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
  notifyWarning,
} from "src/js/notify";
import type { InvoiceHistory } from "./wallet";
import { PaymentMethod } from "src/stores/walletTypes";
import { mintOnPaidGeneric } from "./walletWebsocket";
import { useTransactionWorkerStore } from "./transactionWorker";
import { onchainNetwork } from "src/js/onchain";
import { type AppMeltQuote, normalizeMeltQuote } from "./walletMelt";
import { createSubpaymentHistoryQuote } from "src/js/invoice-history";
import { usePaymentHistoryStore } from "./paymentHistory";
import {
  beginCriticalWalletWrite,
  endCriticalWalletWrite,
  isVaultLockedState,
} from "./vaultState";

type AppMintQuote = Omit<
  MintQuoteOnchainResponse,
  "amount_paid" | "amount_issued"
> & {
  amount: null;
  amount_paid: number;
  amount_issued: number;
};

function normalizeMintQuote(quote: MintQuoteOnchainResponse): AppMintQuote {
  const { amount_paid, amount_issued, ...rest } = quote;
  return {
    ...rest,
    amount: null,
    amount_paid: cashuAmountToNumber(amount_paid),
    amount_issued: cashuAmountToNumber(amount_issued),
  };
}

export async function requestMintOnchain(
  this: any,
  mintWallet: Wallet,
  requestedAmount?: number
) {
  try {
    const secretKey = createRandomSecretKey();
    const privkey = bytesToHex(secretKey);
    const pubkey = bytesToHex(getPubKeyFromPrivKey(secretKey));
    const data = await mintWallet.createMintQuoteOnchain(pubkey);
    if (
      !data ||
      typeof data.quote !== "string" ||
      !data.quote.trim() ||
      typeof data.request !== "string" ||
      !this.isBitcoinAddress(data.request)
    ) {
      throw new Error("Mint returned an invalid on-chain deposit address.");
    }

    const invoice: InvoiceHistory = {
      amount: 0,
      request: data.request,
      quote: data.quote,
      memo: "",
      date: currentDateStr(),
      status: "pending",
      mint: mintWallet.mint.mintUrl,
      unit: mintWallet.unit,
      type: PaymentMethod.Onchain,
      method: PaymentMethod.Onchain,
      direction: "mint",
      mintQuote: normalizeMintQuote(data),
      privKey: privkey,
      network: onchainNetwork(data.request),
      // On-chain quotes are amountless; remember the amount for the BIP321 QR.
      requestedAmount: requestedAmount || undefined,
    };
    if (isVaultLockedState()) {
      throw new Error("Wallet is locked; refusing to create mint quote");
    }
    await this.addPaymentHistory({
      ...invoice,
      label: "On-chain",
    });
    if (!isVaultLockedState()) {
      this.invoiceData = invoice;
    }

    return data;
  } catch (error: any) {
    if (error?.message !== "Address not paid") {
      console.error(error);
    }
    notifyApiError(
      error,
      this.t("wallet.notifications.could_not_request_mint")
    );
    throw error;
  }
}

export async function mintOnPaidOnchain(
  this: any,
  quote: string,
  verbose = true,
  kickOffInvoiceChecker = true,
  hideInvoiceDetailsOnMint = true
) {
  return await mintOnPaidGeneric.call(this, quote, {
    type: PaymentMethod.Onchain,
    verbose,
    kickOffInvoiceChecker,
    hideInvoiceDetailsOnMint,
  });
}

export async function checkOnchainAndMint(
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
  if (!invoice) throw new Error("on-chain quote not found");

  const mintWallet = await this.mintWallet(invoice.mint, invoice.unit);
  const mint = mintStore.mints.find((m: any) => m.url === invoice.mint);
  if (!mint) throw new Error("mint not found");
  if (!invoice.network) {
    invoice.network = onchainNetwork(invoice.request);
    const networkUpdated = await usePaymentHistoryStore().updatePayment(
      invoice.quote,
      {
        network: invoice.network,
      }
    );
    if (networkUpdated) {
      this.syncPaymentHistoryCache?.();
    }
  }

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
    const updated = await mintWallet.checkMintQuoteOnchain(quoteId);
    const paid = cashuAmountToNumber(updated.amount_paid);
    const issued = cashuAmountToNumber(updated.amount_issued);
    if (
      !Number.isSafeInteger(paid) ||
      paid < 0 ||
      !Number.isSafeInteger(issued) ||
      issued < 0 ||
      paid < issued
    ) {
      throw new Error("Mint returned invalid on-chain quote amounts.");
    }
    const delta = paid - issued;

    invoice.mintQuote = normalizeMintQuote(updated);
    const paymentHistoryStore = usePaymentHistoryStore();
    await paymentHistoryStore.upsertMintQuote(
      invoice.mintQuote,
      PaymentMethod.Onchain,
      invoice.quote
    );
    if (
      paymentHistoryStore.paymentHistory.some((p) => p.quote === invoice.quote)
    ) {
      this.syncPaymentHistoryCache?.();
    }
    if (this.invoiceData.quote === invoice.quote) {
      this.invoiceData.mintQuote = invoice.mintQuote;
    }

    if (!Number.isSafeInteger(delta) || delta <= 0) {
      throw new Error("Address not paid");
    }

    const proofs = await this.retryOnceOnRecoverableError(
      mintWallet.keysetId,
      async () =>
        mintWallet.ops
          .mintOnchain(delta, updated)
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
      ...invoice.mintQuote,
      amount_issued: paid,
    };
    try {
      const mintQuoteAfterMint = await mintWallet.checkMintQuoteOnchain(
        quoteId
      );
      normalizedMintQuote = normalizeMintQuote(mintQuoteAfterMint);
    } catch (refreshError) {
      console.warn(
        "Could not refresh on-chain mint quote after minting:",
        refreshError
      );
    }
    invoice.mintQuote = normalizedMintQuote;
    await paymentHistoryStore.upsertMintQuote(
      normalizedMintQuote,
      PaymentMethod.Onchain,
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
      await this.addPaymentHistory({
        ...latestInvoice,
        id: createSubpaymentHistoryQuote(),
        amount: delta,
        quote: latestInvoice.quote,
        parentQuote: latestInvoice.quote,
        date: currentDateStr(),
        paidDate: currentDateStr(),
        status: "paid",
        mintQuote: normalizedMintQuote,
        label: "On-chain Subpayment",
        type: PaymentMethod.OnchainSubpayment,
      });
    } else {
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
        this.t("wallet.notifications.received", {
          amount: uIStore.formatCurrency(delta, invoice.unit),
        })
      );
    }
    return proofs;
  } catch (error: any) {
    if (verbose) {
      console.error(error);
    }
    if (verbose) {
      if (error?.message === "Address not paid") {
        notify("Address not paid");
      } else {
        notifyApiError(error);
      }
    }
    throw error;
  } finally {
    if (criticalWriteStarted) {
      endCriticalWalletWrite();
    }
    uIStore.unlockMutex();
  }
}

export async function meltQuoteInvoiceDataOnchain(this: any) {
  const mintWallet: Wallet = await this.activeWallet();
  if (this.payInvoiceData.blocking) {
    throw new Error("already processing an melt quote.");
  }
  this.payInvoiceData.blocking = true;
  this.payInvoiceData.meltQuote.error = "";
  this.payInvoiceData.meltQuote.response = {
    quote: "",
    amount: 0,
    fee_reserve: 0,
  };
  try {
    const mintStore = useMintsStore();
    const address = this.payInvoiceData.invoice?.onchain;
    if (!address) throw new Error("no on-chain address provided.");
    const inputAmount = this.payInvoiceData.input.amount;
    if (!inputAmount || inputAmount <= 0) {
      throw new Error("no amount provided");
    }
    const amount = Math.round(
      inputAmount * mintStore.activeUnitCurrencyMultiplyer
    );
    if (!Number.isSafeInteger(amount) || amount <= 0) {
      throw new Error("invalid amount provided");
    }
    const data = await mintWallet.createMeltQuoteOnchain(address, amount);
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
      throw new Error("Mint returned an invalid on-chain melt quote.");
    }
    if (quote.amount !== amount) {
      throw new Error(
        "Mint on-chain melt quote amount does not match requested amount"
      );
    }
    if (Array.isArray(quote.fee_options)) {
      for (const option of quote.fee_options) {
        if (
          !option ||
          !Number.isFinite(option.fee_reserve) ||
          option.fee_reserve < 0
        ) {
          throw new Error("Mint returned an invalid on-chain fee option.");
        }
      }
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

export async function meltInvoiceDataOnchain(
  this: any,
  silent?: boolean,
  mutexPriority: MutexPriority = "normal"
) {
  if (!this.payInvoiceData.invoice) throw new Error("no address provided.");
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
        ? "Payment is already pending."
        : "Payment already sent."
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
  return await this.meltOnchain(
    mintStore.activeProofs,
    quote,
    mintWallet,
    silent,
    mutexPriority
  );
}

export async function meltOnchain(
  this: any,
  proofs: WalletProof[],
  quote: AppMeltQuote,
  mintWallet: Wallet,
  silent?: boolean,
  mutexPriority: MutexPriority = "normal"
) {
  const feeIndex =
    quote.selected_fee_index ?? quote.fee_options?.[0]?.fee_index;
  if (feeIndex == null) {
    throw new Error("no on-chain fee option found");
  }
  if (Array.isArray(quote.fee_options) && quote.fee_options.length > 0) {
    const matchedOption = quote.fee_options.find(
      (option) => option.fee_index === feeIndex
    );
    if (!matchedOption || matchedOption.fee_reserve !== quote.fee_reserve) {
      throw new Error(
        "selected on-chain fee option does not match quote fee reserve"
      );
    }
  }
  return this.meltGeneric(
    proofs,
    quote,
    mintWallet,
    silent,
    (id: string) => mintWallet.mint.checkMeltQuoteOnchain(id),
    PaymentMethod.Onchain,
    { extraPayload: { fee_index: feeIndex } },
    false,
    mutexPriority
  );
}

export async function checkOutgoingOnchain(
  this: any,
  quote: string,
  verbose = true
) {
  const uIStore = useUiStore();
  const proofsStore = useProofsStore();
  const workerStore = useTransactionWorkerStore();
  if (workerStore.isOutgoingMeltQuoteClaimed?.(quote)) {
    throw new Error("Payment in progress");
  }
  const invoice = this.invoiceHistory.find(
    (i: InvoiceHistory) => i.quote === quote
  );
  if (!invoice) {
    throw new Error("invoice not found");
  }
  const mintWallet = await this.mintWallet(invoice.mint, invoice.unit);
  await uIStore.lockMutex("background");
  let criticalWriteStarted = false;
  try {
    if (isVaultLockedState()) {
      throw new Error("Wallet is locked; refusing to check outgoing quote");
    }
    beginCriticalWalletWrite();
    criticalWriteStarted = true;
    if (workerStore.isOutgoingMeltQuoteClaimed?.(quote)) {
      throw new Error("Payment in progress");
    }
    const proofs = await proofsStore.getProofsForQuote(quote);
    const meltQuote = normalizeMeltQuote(
      await mintWallet.mint.checkMeltQuoteOnchain(quote)
    );

    if (meltQuote.state === MeltQuoteState.PENDING) {
      await this.updateOutgoingInvoiceInHistory(meltQuote);
      if (verbose) notify("Payment pending");
      throw new Error("Payment pending");
    }

    if (meltQuote.state === MeltQuoteState.UNPAID) {
      await proofsStore.setReserved(proofs, false);
      await this.removeOutgoingInvoiceFromHistory(quote);
      workerStore.removeOutgoingInvoiceFromChecker?.(quote);
      notifyWarning(this.t("wallet.notifications.lightning_payment_failed"));
    }

    if (meltQuote.state === MeltQuoteState.PAID) {
      const finalizeData = await this.finalizePaidMeltInvoice(
        quote,
        mintWallet,
        meltQuote,
        proofs,
        true
      );
      useUiStore().vibrate();
      notifySuccess(
        this.t("wallet.notifications.sent", {
          amount: uIStore.formatCurrency(finalizeData.amountPaid, invoice.unit),
        })
      );
      workerStore.removeOutgoingInvoiceFromChecker?.(quote);
    } else if (meltQuote.state !== MeltQuoteState.UNPAID) {
      throw new Error(
        `Unexpected on-chain melt quote state: ${String(meltQuote.state)}`
      );
    }
  } catch (error: any) {
    if (verbose && error?.message !== "Payment pending") {
      notifyApiError(error);
    }
    console.log("Could not check on-chain quote", invoice.quote, error);
    throw error;
  } finally {
    if (criticalWriteStarted) {
      endCriticalWalletWrite();
    }
    uIStore.unlockMutex();
  }
}
