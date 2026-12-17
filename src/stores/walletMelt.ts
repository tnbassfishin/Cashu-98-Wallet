import {
  Amount,
  type CompleteMeltOptions,
  MeltQuoteBolt11Response,
  MeltQuoteBolt12Response,
  MeltQuoteOnchainResponse,
  MeltQuoteState,
  OutputData,
  type SerializedBlindedSignature,
  type ProofLike,
  Wallet,
} from "@cashu/cashu-ts";
import {
  notify,
  notifyApiError,
  notifySuccess,
  notifyWarning,
} from "src/js/notify";
import { useTransactionWorkerStore } from "src/stores/transactionWorker";
import {
  beginCriticalWalletWrite,
  endCriticalWalletWrite,
  isVaultLockedState,
} from "src/stores/vaultState";
import { PaymentMethod } from "src/stores/walletTypes";
import { useMintsStore, WalletProof } from "./mints";
import { usePaymentHistoryStore } from "./paymentHistory";
import { useProofsStore } from "./proofs";
import { type MutexPriority, useUiStore } from "src/stores/ui";
import { cashuAmountOrZero } from "src/js/cashu-amount";

let isUnloading = false;
if (typeof window !== "undefined") {
  window.addEventListener("beforeunload", () => {
    isUnloading = true;
  });
}

type AppOnchainFeeOption = {
  fee_index: number;
  fee_reserve: number;
  estimated_blocks: number;
};

type AppBlindedSignature = Omit<SerializedBlindedSignature, "amount"> & {
  amount: number;
};

export type AppMeltQuote = {
  quote: string;
  amount: number;
  fee_reserve: number;
  unit?: string;
  state?: MeltQuoteState;
  expiry?: number;
  request?: string;
  payment_preimage?: string | null;
  fee_paid?: number;
  fee_options?: AppOnchainFeeOption[];
  selected_fee_index?: number | null;
  outpoint?: string | null;
  change?: AppBlindedSignature[];
};

type CheckMeltQuoteFn = (quoteId: string) => Promise<
  {
    state: MeltQuoteState;
  } & (
    | MeltQuoteBolt11Response
    | MeltQuoteBolt12Response
    | MeltQuoteOnchainResponse
  )
>;

export type CheckOutgoingMeltQuoteFn = (
  wallet: Wallet,
  quoteId: string
) => Promise<
  MeltQuoteBolt11Response | MeltQuoteBolt12Response | MeltQuoteOnchainResponse
>;

export function normalizeMeltQuote(
  quote:
    | MeltQuoteBolt11Response
    | MeltQuoteBolt12Response
    | MeltQuoteOnchainResponse
): AppMeltQuote {
  const { change, ...rest } = quote as any;
  const normalized: AppMeltQuote = {
    ...(rest as any),
    amount: cashuAmountOrZero(quote.amount),
    fee_reserve:
      "fee_reserve" in quote
        ? cashuAmountOrZero(quote.fee_reserve)
        : cashuAmountOrZero(
            quote.fee_options.find(
              (option) => option.fee_index === quote.selected_fee_index
            )?.fee_reserve ?? quote.fee_options[0]?.fee_reserve
          ),
    payment_preimage:
      "payment_preimage" in quote ? quote.payment_preimage : null,
  };
  if (change) {
    normalized.change = change.map((signature) => ({
      ...signature,
      amount: cashuAmountOrZero(signature.amount),
    }));
  }
  if ("fee_options" in quote) {
    normalized.fee_options = quote.fee_options.map((option) => ({
      ...option,
      fee_reserve: cashuAmountOrZero(option.fee_reserve),
    }));
    normalized.selected_fee_index = quote.selected_fee_index;
    normalized.outpoint = quote.outpoint;
  }
  return normalized;
}

function toMeltQuote(
  quote: AppMeltQuote
):
  | MeltQuoteBolt11Response
  | MeltQuoteBolt12Response
  | MeltQuoteOnchainResponse {
  const normalized = {
    ...quote,
    amount: Amount.from(quote.amount),
  } as any;
  if (quote.fee_options) {
    delete normalized.fee_reserve;
    delete normalized.payment_preimage;
    normalized.fee_options = quote.fee_options.map((option) => ({
      ...option,
      fee_reserve: Amount.from(option.fee_reserve),
    }));
    return normalized;
  }
  return {
    ...normalized,
    fee_reserve: Amount.from(quote.fee_reserve),
  };
}

export async function meltGeneric(
  this: any,
  proofs: WalletProof[],
  quote: AppMeltQuote,
  mintWallet: Wallet,
  silent: boolean | undefined,
  checkQuote: CheckMeltQuoteFn,
  method: PaymentMethod = PaymentMethod.Bolt11,
  completeMeltOptions?: CompleteMeltOptions,
  releaseMutex = false,
  mutexPriority: MutexPriority = "normal"
) {
  const uIStore = useUiStore();
  const proofsStore = useProofsStore();
  if (
    !quote ||
    typeof quote.quote !== "string" ||
    !quote.quote.trim() ||
    !Number.isFinite(quote.amount) ||
    quote.amount <= 0 ||
    !Number.isFinite(quote.fee_reserve) ||
    quote.fee_reserve < 0
  ) {
    throw new Error("Invalid melt quote");
  }
  const amount = quote.amount + quote.fee_reserve;
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new Error("Invalid melt quote total");
  }

  if (!releaseMutex) {
    this.payInvoiceData.paying = true;
  }
  beginCriticalWalletWrite();
  const workerStore = useTransactionWorkerStore();
  workerStore.claimOutgoingMeltQuote?.(quote.quote);
  let sendProofs: ProofLike[] = [];
  let holdsMutex = false;
  await uIStore.lockMutex(mutexPriority);
  holdsMutex = true;
  let historyRowAdded = false;
  let meltAttemptStarted = false;
  try {
    if (isVaultLockedState()) {
      throw new Error("Wallet is locked; refusing to melt proofs");
    }
    try {
      const { sendProofs: _sendProofs } = await this.send(
        proofs,
        mintWallet,
        amount,
        false,
        true,
        mutexPriority,
        { skipMutex: true, reserveQuote: quote.quote }
      );
      sendProofs = _sendProofs;
      if (sendProofs.length == 0) {
        throw new Error("could not split proofs.");
      }
    } catch (error: any) {
      console.error(error);
      if (!silent) notifyApiError(error, "Payment failed");
      throw error;
    }

    await this.addOutgoingPendingInvoiceToHistory(
      quote,
      mintWallet.mint.mintUrl,
      mintWallet.unit,
      method
    );
    historyRowAdded = true;
    await proofsStore.setReserved(sendProofs, true, quote.quote);
    meltAttemptStarted = true;

    if (releaseMutex) {
      uIStore.unlockMutex();
      holdsMutex = false;
    }
    let data;
    let paidMeltQuote: AppMeltQuote | null = null;
    try {
      data = await this.retryOnceOnRecoverableError(
        mintWallet.keysetId,
        async () => {
          const preparedQuote = toMeltQuote(quote);
          const preview = await mintWallet.prepareMelt(
            method,
            preparedQuote,
            sendProofs,
            { keysetId: mintWallet.keysetId }
          );
          await this.setMeltChangeOutputData(quote.quote, preview.outputData);
          return await mintWallet.completeMelt(
            preview,
            undefined,
            completeMeltOptions
          );
        }
      );
      paidMeltQuote = normalizeMeltQuote(data.quote);
      await this.updateOutgoingInvoiceInHistory(paidMeltQuote);
      if (data.outputData?.length) {
        await this.setMeltChangeOutputData(quote.quote, data.outputData);
      }
    } catch (error) {
      throw error;
    } finally {
      if (releaseMutex) {
        await uIStore.lockMutex(mutexPriority);
        holdsMutex = true;
      }
    }

    if (data.quote.state != MeltQuoteState.PAID) {
      throw new Error("Invoice not paid.");
    }

    if (data.change != null) {
      await proofsStore.addMissingProofs(data.change);
    }

    await proofsStore.removeProofs(sendProofs);

    const amount_paid = amount - proofsStore.sumProofs(data.change ?? []);
    useUiStore().vibrate();
    if (!silent) {
      notifySuccess(
        this.t("wallet.notifications.paid_lightning", {
          amount: uIStore.formatCurrency(amount_paid, mintWallet.unit),
        })
      );
    }

    const finalMeltQuote: AppMeltQuote = {
      ...(paidMeltQuote || quote),
      amount: quote.amount,
      fee_reserve: quote.fee_reserve,
    };
    finalMeltQuote.fee_paid = Math.max(0, amount_paid - quote.amount);
    await this.updateOutgoingInvoiceInHistory(finalMeltQuote, {
      status: "paid",
      amount: -amount_paid,
    });
    await this.clearMeltChangeOutputData(quote.quote);
    useTransactionWorkerStore().removeOutgoingInvoiceFromChecker?.(quote.quote);

    if (!releaseMutex) {
      this.payInvoiceData.invoice = { sat: 0, memo: "", request: "" };
      this.payInvoiceData.show = false;
    }
    return data;
  } catch (error: any) {
    if (isUnloading) {
      throw error;
    }
    if (!meltAttemptStarted) {
      // No melt request was sent to the mint yet; roll back local proof
      // reservations and any pending outgoing row so funds are not stranded.
      if (sendProofs.length > 0) {
        try {
          await proofsStore.setReserved(sendProofs, false);
        } catch {}
      }
      if (historyRowAdded) {
        try {
          await this.removeOutgoingInvoiceFromHistory(quote.quote);
        } catch {}
      }
      throw error;
    }
    let meltQuote: AppMeltQuote | null = null;
    try {
      meltQuote = normalizeMeltQuote(await checkQuote(quote.quote));
      await this.updateOutgoingInvoiceInHistory(meltQuote);
    } catch {
      // Quote status could not be confirmed: keep proofs reserved and preserve
      // meltChangeOutputData so background recovery can settle safely.
      useTransactionWorkerStore().addOutgoingInvoiceToChecker?.(quote.quote);
      throw error;
    }

    if (meltQuote.state === MeltQuoteState.UNPAID) {
      await proofsStore.setReserved(sendProofs, false);
      await this.removeOutgoingInvoiceFromHistory(quote.quote);
      console.error(error);
      if (!silent) notifyApiError(error, "Payment failed");
      throw error;
    }

    // PAID, PENDING, or any unknown/unrecognized state: fail closed by keeping
    // proofs reserved and recovery data intact, and enroll in outgoing checker.
    useTransactionWorkerStore().addOutgoingInvoiceToChecker?.(quote.quote);
    if (!releaseMutex) {
      this.payInvoiceData.show = false;
    }
    throw error;
  } finally {
    workerStore.releaseOutgoingMeltQuote?.(quote.quote);
    endCriticalWalletWrite();
    if (!releaseMutex) {
      this.payInvoiceData.paying = false;
    }
    if (holdsMutex) {
      uIStore.unlockMutex();
      holdsMutex = false;
    }
  }
}

export async function checkOutgoingInvoiceGeneric(
  this: any,
  quote: string,
  verbose = true,
  checkQuote: CheckOutgoingMeltQuoteFn
) {
  const uIStore = useUiStore();
  const mintStore = useMintsStore();
  const proofsStore = useProofsStore();
  const workerStore = useTransactionWorkerStore();
  if (workerStore.isOutgoingMeltQuoteClaimed?.(quote)) {
    throw new Error("Payment in progress");
  }
  const invoice = this.invoiceHistory.find((i: any) => i.quote === quote);
  if (!invoice) {
    throw new Error("invoice not found");
  }
  const mintWallet = await this.mintWallet(invoice.mint, invoice.unit);
  const mint = mintStore.mints.find((m: any) => m.url === invoice.mint);
  if (!mint) {
    throw new Error("mint not found");
  }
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
    const meltQuote = normalizeMeltQuote(await checkQuote(mintWallet, quote));
    if (meltQuote.state == MeltQuoteState.PENDING) {
      await this.updateOutgoingInvoiceInHistory(meltQuote);
      console.log("### mintQuote not paid yet");
      if (verbose) {
        notify(this.t("wallet.notifications.invoice_still_pending"));
      }
      throw new Error("invoice not paid yet.");
    } else if (meltQuote.state == MeltQuoteState.UNPAID) {
      await useProofsStore().setReserved(proofs, false);
      await this.removeOutgoingInvoiceFromHistory(quote);
      workerStore.removeOutgoingInvoiceFromChecker?.(quote);
      notifyWarning(this.t("wallet.notifications.lightning_payment_failed"));
    } else if (meltQuote.state == MeltQuoteState.PAID) {
      const finalizeData = await this.finalizePaidMeltInvoice(
        quote,
        mintWallet,
        meltQuote,
        proofs,
        true
      );
      if (finalizeData.spentProofs?.length == proofs.length) {
        useUiStore().vibrate();
        notifySuccess(
          this.t("wallet.notifications.sent", {
            amount: uIStore.formatCurrency(
              finalizeData.amountPaid,
              invoice.unit
            ),
          })
        );
      }
      workerStore.removeOutgoingInvoiceFromChecker?.(quote);
    } else {
      throw new Error(
        `Unexpected melt quote state: ${String(meltQuote.state)}`
      );
    }
  } catch (error: any) {
    if (verbose) {
      notifyApiError(error);
    }
    console.log("Could not check quote", invoice.quote, error);
    throw error;
  } finally {
    if (criticalWriteStarted) {
      endCriticalWalletWrite();
    }
    uIStore.unlockMutex();
  }
}

export async function finalizePaidMeltInvoice(
  this: any,
  quote: string,
  mintWallet: Wallet,
  meltQuote: AppMeltQuote,
  proofs: WalletProof[],
  checkSpentProofs = true
) {
  const proofsStore = useProofsStore();
  const invoice = this.invoiceHistory.find((i: any) => i.quote === quote);
  if (!invoice) throw new Error("invoice not found");

  if (
    !meltQuote ||
    !Number.isFinite(meltQuote.amount) ||
    meltQuote.amount < 0 ||
    !Number.isFinite(meltQuote.fee_reserve) ||
    meltQuote.fee_reserve < 0
  ) {
    throw new Error("Mint returned an invalid finalized melt quote.");
  }

  // Anchor accounting against the originally approved quote (or spent inputs
  // for legacy records without a stored meltQuote) so a malicious mint cannot
  // forge inflated post-hoc amounts or fees in local history.
  const storedAmount = Number(invoice.meltQuote?.amount);
  const storedFeeReserve = Number(invoice.meltQuote?.fee_reserve);
  const inputsSum = proofsStore.sumProofs(proofs);
  let canonicalAmount = meltQuote.amount;
  let canonicalFeeReserve = meltQuote.fee_reserve;
  if (Number.isFinite(storedAmount) && storedAmount > 0) {
    canonicalAmount = storedAmount;
    canonicalFeeReserve =
      Number.isFinite(storedFeeReserve) && storedFeeReserve >= 0
        ? storedFeeReserve
        : 0;
  } else {
    const maxTotal =
      inputsSum > 0 ? inputsSum : Math.abs(Number(invoice.amount) || 0);
    if (maxTotal > 0 && canonicalAmount + canonicalFeeReserve > maxTotal) {
      canonicalAmount = Math.min(canonicalAmount, maxTotal);
      canonicalFeeReserve = Math.min(
        canonicalFeeReserve,
        Math.max(0, maxTotal - canonicalAmount)
      );
    }
  }
  const boundedMeltQuote: AppMeltQuote = {
    ...meltQuote,
    amount: canonicalAmount,
    fee_reserve: canonicalFeeReserve,
  };

  let returnedChange = 0;
  if (boundedMeltQuote.change?.length) {
    const outputDataRecords =
      invoice.meltChangeOutputData ?? invoice.meltOutputData;
    if (!outputDataRecords?.length) {
      throw new Error("missing melt change recovery data");
    }
    const outputData = outputDataRecords.map((output: any) =>
      OutputData.deserialize(output)
    );
    let changeWallet = mintWallet;
    try {
      const requiredIds = new Set(
        boundedMeltQuote.change
          .map((sig: any) => sig?.id)
          .filter((id: unknown): id is string => typeof id === "string")
      );
      const mintsStore = useMintsStore();
      const storedMint = mintsStore.mints.find((m) => m.url === invoice.mint);
      const cachedKeyIds = new Set(
        (storedMint?.keys ?? []).map((k: any) => k.id)
      );
      if (
        storedMint &&
        requiredIds.size > 0 &&
        Array.from(requiredIds).some((id) => !cachedKeyIds.has(id))
      ) {
        // Force-refresh keys past mintWallet's 1-hour cache throttle so newly
        // rotated change keysets can be verified and recovered immediately.
        await mintsStore.updateMintInfoAndKeys(storedMint);
        changeWallet = await this.mintWallet(invoice.mint, invoice.unit, false);
      }
    } catch {}
    const changeProofs = changeWallet.createMeltChangeProofs(
      outputData,
      boundedMeltQuote.change.map((signature) => ({
        ...signature,
        amount: Amount.from(signature.amount),
      }))
    );
    if (changeProofs.length) {
      await proofsStore.addMissingProofs(changeProofs);
      returnedChange = proofsStore.sumProofs(changeProofs);
    }
  }

  let spentProofs: WalletProof[];
  if (checkSpentProofs) {
    if (
      proofs.length > 0 &&
      typeof (mintWallet as any).groupProofsByState === "function"
    ) {
      const grouped = await (mintWallet as any).groupProofsByState(proofs);
      const spent = Array.isArray(grouped?.spent) ? grouped.spent : [];
      const unspent = Array.isArray(grouped?.unspent) ? grouped.unspent : [];
      const pending = Array.isArray(grouped?.pending) ? grouped.pending : [];
      if (spent.length > 0) {
        await proofsStore.removeProofs(spent);
      }
      if (unspent.length > 0) {
        await proofsStore.setReserved(unspent, false);
      }
      if (pending.length > 0) {
        throw new Error("Melt input proofs are still pending at the mint");
      }
      spentProofs = spent;
    } else {
      // The outgoing invoice below is the ledger entry for this melt. Recording
      // its spent inputs as an ecash send as well would double-count it.
      const checked = await this.checkProofsSpendable(
        proofs,
        mintWallet,
        false
      );
      spentProofs = Array.isArray(checked) ? checked : [];
      const spentSecrets = new Set(spentProofs.map((p: any) => p.secret));
      const remainingUnspent = proofs.filter(
        (p) => !spentSecrets.has(p.secret)
      );
      if (remainingUnspent.length > 0) {
        await proofsStore.setReserved(remainingUnspent, false);
      }
    }
  } else {
    await proofsStore.removeProofs(proofs);
    spentProofs = proofs;
  }

  const actualFee = Math.max(0, canonicalFeeReserve - returnedChange);
  boundedMeltQuote.fee_paid = actualFee;
  const amountPaid = canonicalAmount + actualFee;
  await this.updateOutgoingInvoiceInHistory(boundedMeltQuote, {
    status: "paid",
    amount: -amountPaid,
  });
  await this.clearMeltChangeOutputData(quote);
  return { amountPaid, returnedChange, spentProofs };
}

export async function setMeltChangeOutputData(
  this: any,
  quote: string,
  outputData: any[]
) {
  const serialized = outputData.map((output) => OutputData.serialize(output));
  this.invoiceHistory
    .filter((i: any) => i.quote === quote)
    .forEach((i: any) => {
      i.meltChangeOutputData = serialized;
      i.meltOutputData = [];
    });
  const updated = await usePaymentHistoryStore().updatePayment(
    quote,
    {
      meltChangeOutputData: serialized,
      meltOutputData: [],
    },
    { direction: "melt" }
  );
  if (updated) {
    this.syncPaymentHistoryCache?.();
  }
}

export async function clearMeltChangeOutputData(this: any, quote: string) {
  this.invoiceHistory
    .filter((i: any) => i.quote === quote)
    .forEach((i: any) => {
      i.meltChangeOutputData = [];
      i.meltOutputData = [];
    });
  const updated = await usePaymentHistoryStore().updatePayment(
    quote,
    {
      meltChangeOutputData: [],
      meltOutputData: [],
    },
    { direction: "melt" }
  );
  if (updated) {
    this.syncPaymentHistoryCache?.();
  }
}
