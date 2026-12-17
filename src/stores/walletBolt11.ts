import { currentDateStr } from "src/js/utils";
import { useMintsStore, WalletProof } from "./mints";
import { useProofsStore } from "./proofs";
import { type MutexPriority, useUiStore } from "src/stores/ui";
import {
  Wallet,
  MeltQuoteBolt11Request,
  MintQuoteBolt11Response,
  MintQuoteState,
  createRandomSecretKey,
  getPubKeyFromPrivKey,
} from "@cashu/cashu-ts";
import { cashuAmountToNumber } from "src/js/cashu-amount";
import { bytesToHex } from "@noble/hashes/utils.js";
import {
  notifyApiError,
  notify,
  notifySuccess,
  notifyError,
} from "src/js/notify";
import type { InvoiceHistory } from "./wallet";
import { useTransactionWorkerStore } from "./transactionWorker";
import * as bolt11Decoder from "light-bolt11-decoder";
import * as _ from "underscore";
import { date } from "quasar";
import { notifyWarning } from "src/js/notify";
import { PaymentMethod } from "src/stores/walletTypes";
import { ensurePaymentMethodMintActive } from "src/js/mint-payment-methods";
import { type AppMeltQuote, normalizeMeltQuote } from "./walletMelt";
import { usePaymentHistoryStore } from "./paymentHistory";
import { usePriceStore } from "./price";
import {
  beginCriticalWalletWrite,
  endCriticalWalletWrite,
  isVaultLockedState,
} from "./vaultState";

// These actions are implemented as regular functions that rely on dynamic `this`
// when attached to the Pinia store (wallet.ts assigns them to actions).
// Do not convert to arrow functions or `this` will be lost.

import { mintOnPaidGeneric } from "./walletWebsocket";

type AppMintQuote = Omit<MintQuoteBolt11Response, "amount"> & {
  amount: number;
};

function normalizeMintQuote(quote: MintQuoteBolt11Response): AppMintQuote {
  return { ...quote, amount: cashuAmountToNumber(quote.amount) };
}

function isLocalDevOrRegtestQuote(mintUrl?: string, _bolt11?: string): boolean {
  if (typeof mintUrl === "string" && mintUrl.trim()) {
    try {
      const parsed = new URL(mintUrl.trim());
      const host = parsed.hostname.toLowerCase();
      if (
        parsed.protocol === "http:" &&
        (host === "127.0.0.1" ||
          host === "localhost" ||
          host === "[::1]" ||
          host === "::1")
      ) {
        return true;
      }
    } catch {
      return false;
    }
  }
  return false;
}

export function verifyBolt11UnitAmountAgainstMsat(
  unit: string,
  unitAmount: number,
  invoiceMsat: number,
  options?: { mintUrl?: string; bolt11?: string }
): void {
  if (!Number.isSafeInteger(invoiceMsat) || invoiceMsat <= 0) {
    throw new Error("Invalid BOLT11 invoice amount.");
  }
  if (!Number.isFinite(unitAmount) || unitAmount <= 0) {
    throw new Error("Invalid quote amount.");
  }
  if (unit === "sat") {
    if (unitAmount !== Math.ceil(invoiceMsat / 1000)) {
      throw new Error("Mint quote amount does not match invoice amount");
    }
    return;
  }
  if (unit === "msat") {
    if (unitAmount !== invoiceMsat) {
      throw new Error("Mint quote amount does not match invoice amount");
    }
    return;
  }
  if (unit === "usd" || unit === "eur") {
    if (isLocalDevOrRegtestQuote(options?.mintUrl, options?.bolt11)) {
      return;
    }
    const prices = usePriceStore().bitcoinPrices;
    const rate = Number(
      prices[unit.toUpperCase()] ?? prices[unit.toLowerCase()]
    );
    if (!Number.isFinite(rate) || rate <= 0) {
      throw new Error(
        `No exchange rate available to verify ${unit.toUpperCase()} quote amount`
      );
    }
    // USD/EUR mint base unit is cents (100 per currency unit); 1 BTC = 1e11 msat
    const expectedFiatBase = Math.round((invoiceMsat / 1e11) * rate * 100);
    const maxAllowedDiff = Math.max(2, Math.ceil(expectedFiatBase * 0.05));
    if (Math.abs(unitAmount - expectedFiatBase) > maxAllowedDiff) {
      throw new Error("Mint quote amount does not match invoice amount");
    }
    return;
  }
  throw new Error(`Unsupported unit for BOLT11 quote verification: ${unit}`);
}

export async function requestMintBolt11(
  this: any,
  amount: number,
  mintWallet: Wallet
): Promise<MintQuoteBolt11Response> {
  try {
    await mintWallet.loadMint();
    const { supported: nut20supported } = mintWallet
      .getMintInfo()
      .isSupported(20);
    const secretKey = nut20supported ? createRandomSecretKey() : undefined;
    const privkey = secretKey ? bytesToHex(secretKey) : undefined;
    const pubkey = secretKey
      ? bytesToHex(getPubKeyFromPrivKey(secretKey))
      : undefined;
    const data = pubkey
      ? await mintWallet.createLockedMintQuote(amount, pubkey)
      : await mintWallet.createMintQuoteBolt11(amount);
    if (
      !data ||
      typeof data.quote !== "string" ||
      !data.quote.trim() ||
      typeof data.request !== "string" ||
      !data.request.trim()
    ) {
      throw new Error("Mint returned an invalid BOLT11 mint quote.");
    }
    let decodedMintInvoice: any;
    try {
      decodedMintInvoice = bolt11Decoder.decode(data.request.trim());
    } catch {
      throw new Error("Mint returned an invalid BOLT11 invoice.");
    }
    const sections = Array.isArray(decodedMintInvoice?.sections)
      ? decodedMintInvoice.sections
      : [];
    const amountSection = sections.find((s: any) => s?.name === "amount");
    const timestampSection = sections.find((s: any) => s?.name === "timestamp");
    const expirySection = sections.find((s: any) => s?.name === "expiry");
    const parsedTimestamp = Number(timestampSection?.value);
    const parsedExpiry = Number(expirySection?.value);
    const expirySeconds =
      Number.isFinite(parsedExpiry) && parsedExpiry >= 0 ? parsedExpiry : 3600;
    if (
      Number.isFinite(parsedTimestamp) &&
      parsedTimestamp > 0 &&
      Date.now() > (parsedTimestamp + expirySeconds) * 1000
    ) {
      throw new Error("Mint returned an expired BOLT11 invoice.");
    }
    if (amount > 0) {
      if (!amountSection) {
        throw new Error(
          "Mint returned an amountless BOLT11 invoice for a fixed-amount mint quote."
        );
      }
      const decodedMsat = parseInt(String(amountSection.value), 10);
      if (!Number.isSafeInteger(decodedMsat) || decodedMsat <= 0) {
        throw new Error("Mint returned an invalid BOLT11 invoice amount.");
      }
      try {
        verifyBolt11UnitAmountAgainstMsat(
          mintWallet.unit,
          amount,
          decodedMsat,
          {
            mintUrl: mintWallet.mint?.mintUrl,
            bolt11: data.request,
          }
        );
      } catch (err: any) {
        if (err?.message?.includes("No exchange rate")) {
          throw err;
        }
        throw new Error(
          "Mint BOLT11 invoice amount does not match requested amount."
        );
      }
    }
    const invoice: InvoiceHistory = {
      amount,
      request: data.request,
      quote: data.quote,
      memo: "",
      date: currentDateStr(),
      status: "pending",
      mint: mintWallet.mint.mintUrl,
      unit: mintWallet.unit,
      type: PaymentMethod.Bolt11,
      method: PaymentMethod.Bolt11,
      direction: "mint",
      mintQuote: normalizeMintQuote(data),
      privKey: privkey,
    };
    if (isVaultLockedState()) {
      throw new Error("Wallet is locked; refusing to create mint quote");
    }
    await this.addPaymentHistory(invoice);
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
  } finally {
  }
}

export async function mintBolt11(
  this: any,
  invoice: InvoiceHistory,
  verbose: boolean = true
) {
  const proofsStore = useProofsStore();
  const mintStore = useMintsStore();
  const uIStore = useUiStore();
  const mintWallet = await this.mintWallet(invoice.mint, invoice.unit, true);
  const mint = mintStore.mints.find((m: any) => m.url === invoice.mint);
  if (!mint) {
    throw new Error("mint not found");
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
    // first we check if the mint quote is paid
    const mintQuote = await mintWallet.checkMintQuoteBolt11(invoice.quote);
    invoice.mintQuote = normalizeMintQuote(mintQuote);
    const paymentHistoryStore = usePaymentHistoryStore();
    await paymentHistoryStore.upsertMintQuote(
      invoice.mintQuote,
      PaymentMethod.Bolt11,
      invoice.quote
    );
    if (
      paymentHistoryStore.paymentHistory.some((p) => p.quote === invoice.quote)
    ) {
      this.syncPaymentHistoryCache?.();
    }
    console.log("### mintBolt11(): mintQuote state", mintQuote.state);
    switch (mintQuote.state) {
      case MintQuoteState.PAID:
        break;
      case MintQuoteState.UNPAID:
        if (verbose) {
          notify(this.t("wallet.notifications.invoice_still_pending"));
        }
        throw new Error("invoice pending.");
      case MintQuoteState.ISSUED:
        throw new Error("invoice already issued.");
      default:
        throw new Error("unknown state.");
    }
    // MintQuoteState must be PAID
    if (
      typeof invoice.mintQuote?.amount === "number" &&
      Number.isSafeInteger(invoice.mintQuote.amount) &&
      invoice.mintQuote.amount > 0 &&
      invoice.amount > 0 &&
      invoice.mintQuote.amount !== invoice.amount
    ) {
      throw new Error("Mint quote amount does not match invoice amount.");
    }
    const proofs = await this.retryOnceOnRecoverableError(
      mintWallet.keysetId,
      async () =>
        mintWallet.ops
          .mintBolt11(invoice.amount, invoice.quote)
          .keyset(mintWallet.keysetId)
          .asDeterministic()
          .proofsWeHave(mintStore.mintUnitProofs(mint, invoice.unit))
          .privkey(invoice.privKey as string)
          .run()
    );
    const mintedAmount = proofsStore.sumProofs(proofs);
    if (invoice.amount > 0 && mintedAmount !== invoice.amount) {
      throw new Error(
        `Mint returned proofs summing to ${mintedAmount}, expected ${invoice.amount}.`
      );
    }
    await proofsStore.addMissingProofs(proofs);

    // update UI
    await this.setInvoicePaid(invoice.quote);
    useTransactionWorkerStore().removeInvoiceFromChecker(invoice.quote);

    return proofs;
  } catch (error: any) {
    console.error(error);
    if (verbose) {
      notifyApiError(error);
    }
    throw error;
  } finally {
    if (criticalWriteStarted) {
      endCriticalWalletWrite();
    }
    uIStore.unlockMutex();
  }
}

export async function meltQuoteInvoiceDataBolt11(this: any) {
  // choose active wallet with active mint and unit
  const mintWallet: Wallet = await this.activeWallet();
  // throw an error if this.payInvoiceData.blocking is true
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
    if (this.payInvoiceData.input.request == "") {
      throw new Error("no invoice provided.");
    }
    const payload: MeltQuoteBolt11Request = {
      unit: mintStore.activeUnit,
      request: this.payInvoiceData.input.request,
    };
    this.payInvoiceData.meltQuote.payload = payload;
    const data = await this.meltQuoteBolt11(mintWallet, payload.request);
    mintStore.assertMintError(data);
    if (
      !data ||
      typeof data.quote !== "string" ||
      !data.quote.trim() ||
      !Number.isFinite(data.amount) ||
      data.amount <= 0 ||
      !Number.isFinite(data.fee_reserve) ||
      data.fee_reserve < 0
    ) {
      throw new Error("Mint returned an invalid melt quote.");
    }
    // Verify mint quote amount against decoded BOLT11 invoice amount for sat/msat
    let decodedMsat = Number(this.payInvoiceData.invoice?.msat);
    if (!Number.isSafeInteger(decodedMsat) || decodedMsat <= 0) {
      try {
        const decoded: any = bolt11Decoder.decode(payload.request);
        const amountSection = decoded?.sections?.find(
          (s: any) => s.name === "amount"
        );
        if (amountSection) {
          decodedMsat = parseInt(amountSection.value, 10);
        }
      } catch {
        decodedMsat = 0;
      }
    }
    if (Number.isSafeInteger(decodedMsat) && decodedMsat > 0) {
      try {
        verifyBolt11UnitAmountAgainstMsat(
          mintStore.activeUnit,
          data.amount,
          decodedMsat,
          {
            mintUrl: mintStore.activeMintUrl,
            bolt11: payload.request,
          }
        );
      } catch (err: any) {
        if (err?.message?.includes("No exchange rate")) {
          throw err;
        }
        throw new Error("Mint melt quote amount does not match invoice amount");
      }
    }
    this.payInvoiceData.meltQuote.response = data;
    return data;
  } catch (error: any) {
    this.payInvoiceData.meltQuote.error = error;
    console.error(error);
    notifyApiError(error);
    throw error;
  } finally {
    this.payInvoiceData.blocking = false;
  }
}

export async function meltQuoteBolt11(
  this: any,
  wallet: Wallet,
  request: string,
  mpp_amount: number | undefined = undefined
): Promise<AppMeltQuote> {
  const mintStore = useMintsStore();
  let data;
  if (mpp_amount) {
    data = await wallet.createMultiPathMeltQuote(request, mpp_amount * 1000);
  } else {
    data = await wallet.createMeltQuoteBolt11(request);
  }

  mintStore.assertMintError(data);
  return normalizeMeltQuote(data);
}

export async function meltInvoiceDataBolt11(
  this: any,
  silent?: boolean,
  mutexPriority: MutexPriority = "normal"
) {
  if (this.payInvoiceData.invoice == null) {
    throw new Error("no invoice provided.");
  }
  const quote: AppMeltQuote = this.payInvoiceData.meltQuote.response;
  if (
    quote == null ||
    typeof quote.quote !== "string" ||
    !quote.quote.trim() ||
    !Number.isFinite(quote.amount) ||
    quote.amount <= 0 ||
    !Number.isFinite(quote.fee_reserve) ||
    quote.fee_reserve < 0
  ) {
    throw new Error("no quote found.");
  }
  const request = String(this.payInvoiceData.invoice.request || "").trim();
  if (!request) {
    throw new Error("no invoice provided.");
  }
  if (this.payInvoiceData.invoice.expired) {
    notifyError("Invoice has expired.");
    throw new Error("invoice expired.");
  }
  if (this.payInvoiceData.invoice.expireDate) {
    const expireMs = Date.parse(this.payInvoiceData.invoice.expireDate);
    if (Number.isFinite(expireMs) && Date.now() > expireMs) {
      notifyError("Invoice has expired.");
      throw new Error("invoice expired.");
    }
  }
  let paymentHash =
    typeof this.payInvoiceData.invoice.hash === "string"
      ? this.payInvoiceData.invoice.hash.trim().toLowerCase()
      : "";
  try {
    const decoded: any = bolt11Decoder.decode(request);
    const sections = Array.isArray(decoded?.sections) ? decoded.sections : [];
    const tsSec = sections.find((s: any) => s?.name === "timestamp");
    const expSec = sections.find((s: any) => s?.name === "expiry");
    const hashSec = sections.find((s: any) => s?.name === "payment_hash");
    const ts = Number(tsSec?.value);
    const exp = Number(expSec?.value);
    const expSeconds = Number.isFinite(exp) && exp >= 0 ? exp : 3600;
    if (
      Number.isFinite(ts) &&
      ts > 0 &&
      Date.now() > (ts + expSeconds) * 1000
    ) {
      notifyError("Invoice has expired.");
      throw new Error("invoice expired.");
    }
    if (!paymentHash && typeof hashSec?.value === "string") {
      paymentHash = hashSec.value.trim().toLowerCase();
    }
  } catch (err: any) {
    if (err?.message === "invoice expired.") {
      throw err;
    }
    notifyError("Invalid BOLT11 invoice.");
    throw new Error("invalid invoice.");
  }
  const normalizedRequest = request.toLowerCase();
  const duplicate = this.invoiceHistory.find((i: InvoiceHistory) => {
    if (i.amount >= 0 || (i.status !== "paid" && i.status !== "pending")) {
      return false;
    }
    if (i.quote === quote.quote) {
      return true;
    }
    if (
      typeof i.request === "string" &&
      i.request.trim().toLowerCase() === normalizedRequest
    ) {
      return true;
    }
    if (paymentHash && typeof i.request === "string" && i.request.trim()) {
      try {
        const histDecoded: any = bolt11Decoder.decode(i.request.trim());
        const histHash = histDecoded?.sections?.find(
          (s: any) => s?.name === "payment_hash"
        )?.value;
        if (
          typeof histHash === "string" &&
          histHash.trim().toLowerCase() === paymentHash
        ) {
          return true;
        }
      } catch {
        // Ignore unparseable historical request strings
      }
    }
    return false;
  });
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
  return await this.meltBolt11(
    mintStore.activeProofs,
    quote,
    mintWallet,
    silent,
    false,
    mutexPriority
  );
}

export async function meltBolt11(
  this: any,
  proofs: WalletProof[],
  quote: AppMeltQuote,
  mintWallet: Wallet,
  silent?: boolean,
  releaseMutex = false,
  mutexPriority: MutexPriority = "normal"
) {
  return this.meltGeneric(
    proofs,
    quote,
    mintWallet,
    silent,
    (id: string) => mintWallet.mint.checkMeltQuoteBolt11(id),
    PaymentMethod.Bolt11,
    undefined,
    releaseMutex,
    mutexPriority
  );
}

export async function checkInvoiceBolt11(
  this: any,
  quote: string,
  verbose = true,
  hideInvoiceDetailsOnMint = true
) {
  const uIStore = useUiStore();
  const mintStore = useMintsStore();
  const invoice = this.invoiceHistory.find(
    (i: InvoiceHistory) => i.quote === quote
  );
  if (!invoice) {
    throw new Error("invoice not found");
  }
  const mintWallet = await this.mintWallet(invoice.mint, invoice.unit);
  const mint = mintStore.mints.find((m: any) => m.url === invoice.mint);
  if (!mint) {
    throw new Error("mint not found");
  }
  try {
    // check the state first
    const state = (await mintWallet.checkMintQuoteBolt11(quote)).state;
    if (state == MintQuoteState.ISSUED) {
      await this.setInvoicePaid(quote);
      return;
    }
    if (state != MintQuoteState.PAID) {
      console.log("### mintQuote not paid yet");
      if (verbose) {
        notify(this.t("wallet.notifications.invoice_still_pending"));
      }
      throw new Error(`invoice state not paid: ${state}`);
    }
    const proofs = await this.mintBolt11(invoice, verbose);
    if (verbose) {
      if (hideInvoiceDetailsOnMint) {
        this.hideInvoiceDetailsAfterReceiveSuccess(invoice.quote);
      }
      useUiStore().vibrate();
      notifySuccess(
        this.t("wallet.notifications.received_lightning", {
          amount: uIStore.formatCurrency(invoice.amount, invoice.unit),
        })
      );
    }
    return proofs;
  } catch (error) {
    console.log("Invoice still pending", invoice.quote);
    throw error;
  }
}

export async function checkOutgoingInvoiceBolt11(
  this: any,
  quote: string,
  verbose = true
) {
  return this.checkOutgoingInvoiceGeneric(
    quote,
    verbose,
    (wallet: Wallet, quoteId: string) =>
      wallet.mint.checkMeltQuoteBolt11(quoteId)
  );
}

export async function mintOnPaidBolt11(
  this: any,
  quote: string,
  verbose = true,
  kickOffInvoiceChecker = true,
  hideInvoiceDetailsOnMint = true
) {
  return await mintOnPaidGeneric.call(this, quote, {
    type: PaymentMethod.Bolt11,
    verbose,
    kickOffInvoiceChecker,
    hideInvoiceDetailsOnMint,
  });
}

export async function handleBolt11InvoiceBolt11(this: any) {
  const mintStore = useMintsStore();
  this.payInvoiceData.show = true;
  this.payInvoiceData.meltQuote.error = "";
  this.payInvoiceData.meltQuote.response = {
    quote: "",
    amount: 0,
    fee_reserve: 0,
  };
  let invoice;
  try {
    invoice = bolt11Decoder.decode(this.payInvoiceData.input.request);
  } catch (error) {
    notifyWarning(
      this.t("wallet.notifications.failed_to_decode_invoice"),
      undefined,
      3000
    );
    this.payInvoiceData.show = false;
    throw error;
  }
  const cleanInvoice = {
    request: invoice.paymentRequest,
    memo: "",
    msat: 0,
    sat: 0,
    fsat: 0,
    hash: "",
    description: "",
    timestamp: 0,
    expireDate: "",
    expired: false,
  };
  let expirySeconds = 3600; // BOLT11 default expiry is 3600s when omitted
  _.each(invoice.sections, (tag: any) => {
    if (_.isObject(tag) && _.has(tag, "name")) {
      if (tag.name === "amount") {
        cleanInvoice.msat = parseInt(tag.value, 10);
        cleanInvoice.sat = parseInt(tag.value, 10) / 1000;
        cleanInvoice.fsat = cleanInvoice.sat;
      } else if (tag.name === "payment_hash") {
        cleanInvoice.hash = tag.value;
      } else if (tag.name === "description") {
        cleanInvoice.description = tag.value;
      } else if (tag.name === "timestamp") {
        cleanInvoice.timestamp = tag.value;
      } else if (tag.name === "expiry") {
        const parsedExpiry = Number(tag.value);
        expirySeconds =
          Number.isFinite(parsedExpiry) && parsedExpiry >= 0
            ? parsedExpiry
            : 3600;
      }
    }
  });
  if (cleanInvoice.timestamp > 0) {
    const expireDate = new Date(
      (cleanInvoice.timestamp + expirySeconds) * 1000
    );
    cleanInvoice.expireDate = date.formatDate(
      expireDate,
      "YYYY-MM-DDTHH:mm:ss.SSSZ"
    );
    cleanInvoice.expired = Date.now() > expireDate.getTime();
  }

  const mintResult = await ensurePaymentMethodMintActive(
    mintStore.mints,
    mintStore.activeMintUrl,
    mintStore.selectMintUrl.bind(mintStore),
    PaymentMethod.Bolt11,
    "melt",
    mintStore.activeUnit
  );
  if (!mintResult.ok) {
    this.payInvoiceData.meltQuote.error = this.t(mintResult.errorKey);
    this.payInvoiceData.invoice = Object.freeze(cleanInvoice);
    return;
  }

  this.payInvoiceData.invoice = Object.freeze(cleanInvoice);
  // get quote for this request
  await this.meltQuoteInvoiceDataBolt11();
}
