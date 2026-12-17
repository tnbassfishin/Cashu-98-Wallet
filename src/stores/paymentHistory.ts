import { defineStore } from "pinia";
import { liveQuery } from "dexie";
import { MeltQuoteState, MintQuoteState } from "@cashu/cashu-ts";
import { cashuDb } from "./dexie";
import { isVaultLockedState, markVaultEnvelopeDirty } from "./vaultState";

function assertVaultUnlockedForHistoryWrite(): void {
  if (isVaultLockedState()) {
    throw new Error("Wallet is locked; refusing to write payment history");
  }
}
import { PaymentMethod } from "src/stores/walletTypes";
import { currentDateStr } from "src/js/utils";
import {
  cashuAmountOrZero,
  normalizeCashuQuoteAmounts,
} from "src/js/cashu-amount";

export type PaymentDirection = "mint" | "melt";
export type PaymentStatus = "pending" | "paid";
export type QuoteMethod =
  | PaymentMethod.Bolt11
  | PaymentMethod.Bolt12
  | PaymentMethod.Onchain;

export type MintQuoteRow = {
  quote: string;
  method: QuoteMethod;
  request: string;
  unit: string;
  pubkey?: string;
  amount?: number | null;
  state?: string;
  expiry?: number | null;
  amount_paid?: number;
  amount_issued?: number;
  [key: string]: any;
};

export type MeltQuoteRow = {
  quote: string;
  method: QuoteMethod;
  request?: string;
  unit?: string;
  amount?: number;
  state?: string;
  expiry?: number;
  change?: any[];
  fee_reserve?: number;
  payment_preimage?: string | null;
  fee_options?: Array<{
    fee_index: number;
    fee_reserve: number;
    estimated_blocks: number;
  }>;
  selected_fee_index?: number | null;
  outpoint?: string | null;
  fee_paid?: number;
  [key: string]: any;
};

export type PaymentHistoryRow = {
  id: string;
  direction: PaymentDirection;
  quote: string;
  parentQuote?: string;
  method: QuoteMethod;
  paymentType?: PaymentMethod;
  amount: number;
  request: string;
  memo: string;
  date: string;
  status: PaymentStatus;
  mint: string;
  unit: string;
  label?: string;
  privKey?: string;
  paidDate?: string;
  meltChangeOutputData?: any[];
  meltOutputData?: any[];
  network?: string;
  requestedAmount?: number;
  [key: string]: any;
};

export type LegacyInvoiceHistory = {
  amount: number;
  request: string;
  quote: string;
  memo: string;
  date: string;
  status: PaymentStatus;
  mint: string;
  unit: string;
  type?: PaymentMethod;
  method?: PaymentMethod;
  direction?: PaymentDirection;
  mintQuote?: any;
  meltQuote?: any;
  label?: string;
  privKey?: string;
  paidDate?: string;
  meltChangeOutputData?: any[];
  meltOutputData?: any[];
  network?: string;
  requestedAmount?: number;
  parentQuote?: string;
  id?: string;
  [key: string]: any;
};

type BuiltRows = {
  payment: PaymentHistoryRow;
  mintQuote?: MintQuoteRow;
  meltQuote?: MeltQuoteRow;
};

function normalizeMethod(method?: string | PaymentMethod): QuoteMethod {
  if (
    method === PaymentMethod.Onchain ||
    method === PaymentMethod.OnchainSubpayment
  ) {
    return PaymentMethod.Onchain;
  }
  if (
    method === PaymentMethod.Bolt12 ||
    method === PaymentMethod.Bolt12Subpayment
  ) {
    return PaymentMethod.Bolt12;
  }
  return PaymentMethod.Bolt11;
}

function inferMethod(
  invoice: LegacyInvoiceHistory,
  direction: PaymentDirection
) {
  const existing = invoice.method || invoice.type || invoice.protocol;
  if (existing) return normalizeMethod(existing);
  const quote = direction === "mint" ? invoice.mintQuote : invoice.meltQuote;
  if (quote?.fee_options || invoice.network) return PaymentMethod.Onchain;
  if (
    quote &&
    ("amount_paid" in quote || "amount_issued" in quote) &&
    String(quote.request || invoice.request || "").startsWith("bc")
  ) {
    return PaymentMethod.Onchain;
  }
  if (
    quote &&
    ("amount_paid" in quote || "amount_issued" in quote) &&
    !("state" in quote)
  ) {
    return PaymentMethod.Bolt12;
  }
  if (String(invoice.request || quote?.request || "").startsWith("lno")) {
    return PaymentMethod.Bolt12;
  }
  return PaymentMethod.Bolt11;
}

function inferPaymentType(
  invoice: LegacyInvoiceHistory,
  method: QuoteMethod
): PaymentMethod {
  return (invoice.type || invoice.method || method) as PaymentMethod;
}

function inferDirection(invoice: LegacyInvoiceHistory): PaymentDirection {
  if (invoice.direction === "mint" || invoice.direction === "melt") {
    return invoice.direction;
  }
  return invoice.amount < 0 || Boolean(invoice.meltQuote) ? "melt" : "mint";
}

function quoteIdForInvoice(
  invoice: LegacyInvoiceHistory,
  direction: PaymentDirection
): string {
  if (
    (invoice.quote?.startsWith("subpayment:") ||
      invoice.type === PaymentMethod.Bolt12Subpayment ||
      invoice.type === PaymentMethod.OnchainSubpayment) &&
    invoice.parentQuote
  ) {
    return invoice.parentQuote;
  }
  const embeddedQuote =
    direction === "mint" ? invoice.mintQuote?.quote : invoice.meltQuote?.quote;
  if (embeddedQuote) return embeddedQuote;
  return invoice.parentQuote || invoice.quote;
}

function paymentIdForInvoice(
  invoice: LegacyInvoiceHistory,
  direction: PaymentDirection,
  quoteId: string
): string {
  if (invoice.id) return invoice.id;
  if (invoice.quote?.startsWith("subpayment:")) return invoice.quote;
  return `${direction}:${quoteId}`;
}

function compactRecord<T extends Record<string, any>>(record: T): T {
  const result: Record<string, any> = {};
  for (const [key, value] of Object.entries(record)) {
    if (value !== undefined) result[key] = value;
  }
  return result as T;
}

export function buildPaymentRowsFromLegacyInvoice(
  invoice: LegacyInvoiceHistory
): BuiltRows {
  const direction = inferDirection(invoice);
  const method = inferMethod(invoice, direction);
  const quoteId = quoteIdForInvoice(invoice, direction);
  const paymentType = inferPaymentType(invoice, method);
  const isSubpayment =
    invoice.quote?.startsWith("subpayment:") ||
    paymentType === PaymentMethod.Bolt12Subpayment ||
    paymentType === PaymentMethod.OnchainSubpayment;
  const payment: PaymentHistoryRow = compactRecord({
    id: paymentIdForInvoice(invoice, direction, quoteId),
    direction,
    quote: quoteId,
    parentQuote: isSubpayment ? invoice.parentQuote || quoteId : undefined,
    method,
    paymentType,
    amount: Number(invoice.amount || 0),
    request:
      invoice.request ||
      invoice.mintQuote?.request ||
      invoice.meltQuote?.request ||
      "",
    memo: invoice.memo || "",
    date: invoice.date,
    status: invoice.status || "pending",
    mint: invoice.mint,
    unit: invoice.unit,
    label: invoice.label,
    privKey: invoice.privKey,
    paidDate: invoice.paidDate,
    meltChangeOutputData: invoice.meltChangeOutputData,
    meltOutputData: invoice.meltOutputData,
    network: invoice.network,
    requestedAmount: invoice.requestedAmount,
  });

  if (direction === "mint" && invoice.mintQuote) {
    const mintQuote = normalizeMintQuote(invoice.mintQuote, method);
    return { payment, mintQuote };
  }
  if (direction === "melt" && invoice.meltQuote) {
    const meltQuote = normalizeMeltQuote(invoice.meltQuote, method);
    return { payment, meltQuote };
  }
  return { payment };
}

export function normalizeMintQuote(
  quote: Record<string, any>,
  method: QuoteMethod
): MintQuoteRow {
  return compactRecord({
    ...normalizeCashuQuoteAmounts(quote),
    quote: quote.quote,
    method,
  }) as MintQuoteRow;
}

export function normalizeMeltQuote(
  quote: Record<string, any>,
  method: QuoteMethod
): MeltQuoteRow {
  return compactRecord({
    ...normalizeCashuQuoteAmounts(quote),
    quote: quote.quote,
    method,
  }) as MeltQuoteRow;
}

// Bolt11 mint quotes are done once issued, or once the wallet marked their
// payment paid (it does not always persist the ISSUED state). Reusable
// bolt12/onchain quotes carry no state; they are done when nothing paid is
// left to claim. Anything else, or a malformed amount, is kept.
function isFinalMintQuote(quote: MintQuoteRow, settled: boolean): boolean {
  if (quote.method === PaymentMethod.Bolt11) {
    return settled || quote.state === MintQuoteState.ISSUED;
  }
  if (
    quote.method !== PaymentMethod.Bolt12 &&
    quote.method !== PaymentMethod.Onchain
  ) {
    return false;
  }
  try {
    return (
      cashuAmountOrZero(quote.amount_issued) >=
      cashuAmountOrZero(quote.amount_paid)
    );
  } catch {
    return false;
  }
}

function sortPayments(payments: PaymentHistoryRow[]) {
  return payments.slice().sort((a, b) => {
    const aTime = new Date(a.date).getTime();
    const bTime = new Date(b.date).getTime();
    if (aTime !== bTime) return aTime - bTime;
    return a.id.localeCompare(b.id);
  });
}

function buildLegacyInvoice(
  payment: PaymentHistoryRow,
  quote?: MintQuoteRow | MeltQuoteRow
): LegacyInvoiceHistory {
  const legacy: LegacyInvoiceHistory = compactRecord({
    ...payment,
    quote: payment.quote,
    request: payment.request || quote?.request || "",
    unit: payment.unit || quote?.unit || "",
    type: payment.paymentType || payment.method,
    parentQuote: payment.parentQuote,
  });
  delete (legacy as any).direction;
  delete (legacy as any).method;
  delete (legacy as any).paymentType;
  if (payment.direction === "mint" && quote) {
    legacy.mintQuote = quote;
  }
  if (payment.direction === "melt" && quote) {
    legacy.meltQuote = quote;
  }
  return legacy;
}

export const usePaymentHistoryStore = defineStore("paymentHistory", {
  state: () => ({
    paymentHistory: [] as PaymentHistoryRow[],
    mintQuotes: [] as MintQuoteRow[],
    meltQuotes: [] as MeltQuoteRow[],
    invoiceHistory: [] as LegacyInvoiceHistory[],
    subscription: null as any,
    hydrated: false,
  }),
  actions: {
    async init() {
      if (!this.subscription) {
        this.subscription = liveQuery(async () => {
          const [payments, mintQuotes, meltQuotes] = await Promise.all([
            cashuDb.paymentHistory.toArray(),
            cashuDb.mintQuotes.toArray(),
            cashuDb.meltQuotes.toArray(),
          ]);
          return { payments, mintQuotes, meltQuotes };
        }).subscribe({
          next: ({ payments, mintQuotes, meltQuotes }) => {
            if (isVaultLockedState()) {
              return;
            }
            this.setCache(payments, mintQuotes, meltQuotes);
          },
          error: (error) => console.error(error),
        });
      }
      await this.refreshFromDexie();
    },
    setCache(
      payments: PaymentHistoryRow[],
      mintQuotes: MintQuoteRow[],
      meltQuotes: MeltQuoteRow[]
    ) {
      this.paymentHistory = sortPayments(payments);
      this.mintQuotes = mintQuotes;
      this.meltQuotes = meltQuotes;
      this.hydrated = true;
      this.rebuildInvoiceHistory();
    },
    rebuildInvoiceHistory() {
      const mintQuotesById = new Map(this.mintQuotes.map((q) => [q.quote, q]));
      const meltQuotesById = new Map(this.meltQuotes.map((q) => [q.quote, q]));
      this.invoiceHistory = this.paymentHistory.map((payment) =>
        buildLegacyInvoice(
          payment,
          payment.direction === "mint"
            ? mintQuotesById.get(payment.quote)
            : meltQuotesById.get(payment.quote)
        )
      );
    },
    async refreshFromDexie(options?: { allowWhileLocked?: boolean }) {
      if (!options?.allowWhileLocked && isVaultLockedState()) {
        return;
      }
      const [payments, mintQuotes, meltQuotes] = await Promise.all([
        cashuDb.paymentHistory.toArray(),
        cashuDb.mintQuotes.toArray(),
        cashuDb.meltQuotes.toArray(),
      ]);
      if (!options?.allowWhileLocked && isVaultLockedState()) {
        return;
      }
      this.setCache(payments, mintQuotes, meltQuotes);
    },
    setInvoiceHistoryForTests(invoices: LegacyInvoiceHistory[]) {
      const rows = invoices.map((invoice) =>
        buildPaymentRowsFromLegacyInvoice(invoice)
      );
      this.setCache(
        rows.map((row) => row.payment),
        rows.flatMap((row) => (row.mintQuote ? [row.mintQuote] : [])),
        rows.flatMap((row) => (row.meltQuote ? [row.meltQuote] : []))
      );
    },
    async addPayment(invoice: LegacyInvoiceHistory) {
      assertVaultUnlockedForHistoryWrite();
      markVaultEnvelopeDirty();
      const { payment, mintQuote, meltQuote } =
        buildPaymentRowsFromLegacyInvoice(invoice);
      await cashuDb.transaction(
        "rw",
        cashuDb.paymentHistory,
        cashuDb.mintQuotes,
        cashuDb.meltQuotes,
        async () => {
          const existingByQuote = await cashuDb.paymentHistory
            .where("quote")
            .equals(payment.quote)
            .toArray();
          for (const row of existingByQuote) {
            if (row.id === payment.id) continue;
            if (
              (row.mint && payment.mint && row.mint !== payment.mint) ||
              row.direction !== payment.direction
            ) {
              throw new Error(
                `Refused to overwrite payment history for colliding quote ID`
              );
            }
          }
          const existing = await cashuDb.paymentHistory.get(payment.id);
          if (existing) {
            if (
              existing.mint &&
              payment.mint &&
              existing.mint !== payment.mint
            ) {
              throw new Error(
                `Refused to overwrite payment history for colliding quote ID on different mint`
              );
            }
            // Preserve NUT-20 / melt recovery secrets if already recorded
            if (existing.privKey && !payment.privKey) {
              payment.privKey = existing.privKey;
            }
            if (
              existing.meltChangeOutputData?.length &&
              !payment.meltChangeOutputData?.length
            ) {
              payment.meltChangeOutputData = existing.meltChangeOutputData;
            }
            if (
              existing.meltOutputData?.length &&
              !payment.meltOutputData?.length
            ) {
              payment.meltOutputData = existing.meltOutputData;
            }
          }
          if (mintQuote) await cashuDb.mintQuotes.put(mintQuote);
          if (meltQuote) await cashuDb.meltQuotes.put(meltQuote);
          await cashuDb.paymentHistory.put(payment);
        }
      );
      await this.refreshFromDexie();
      return payment;
    },
    async updatePayment(
      quote: string,
      updates: Partial<PaymentHistoryRow> & {
        mintQuote?: Record<string, any>;
        meltQuote?: Record<string, any>;
      },
      options?: { direction?: PaymentDirection }
    ) {
      assertVaultUnlockedForHistoryWrite();
      // Read inside the transaction so an update that overlaps
      // removePaymentByQuote cannot write back a quote row it just deleted.
      const updated = await cashuDb.transaction(
        "rw",
        cashuDb.paymentHistory,
        cashuDb.mintQuotes,
        cashuDb.meltQuotes,
        async () => {
          assertVaultUnlockedForHistoryWrite();
          const allPayments = await cashuDb.paymentHistory
            .where("quote")
            .equals(quote)
            .toArray();
          const payments = options?.direction
            ? allPayments.filter((p) => p.direction === options.direction)
            : allPayments;
          if (payments.length === 0) return false;
          assertVaultUnlockedForHistoryWrite();
          markVaultEnvelopeDirty();
          for (const payment of payments) {
            const { mintQuote, meltQuote, ...paymentUpdates } = updates;
            await cashuDb.paymentHistory.update(payment.id, paymentUpdates);
            if (mintQuote) {
              if (mintQuote.quote && mintQuote.quote !== quote) {
                throw new Error("Mismatched mint quote ID in updatePayment");
              }
              await cashuDb.mintQuotes.put(
                normalizeMintQuote({ ...mintQuote, quote }, payment.method)
              );
            }
            if (meltQuote) {
              if (meltQuote.quote && meltQuote.quote !== quote) {
                throw new Error("Mismatched melt quote ID in updatePayment");
              }
              await cashuDb.meltQuotes.put(
                normalizeMeltQuote({ ...meltQuote, quote }, payment.method)
              );
            }
          }
          return true;
        }
      );
      if (updated) await this.refreshFromDexie();
      return updated;
    },
    /**
     * Delete the payment rows of `quote` and the quote row they referenced,
     * unless another payment or a stored proof still references that quote.
     */
    async removePaymentByQuote(
      quote: string,
      options?: { direction?: PaymentDirection }
    ) {
      assertVaultUnlockedForHistoryWrite();
      const removed = await cashuDb.transaction(
        "rw",
        [
          cashuDb.paymentHistory,
          cashuDb.mintQuotes,
          cashuDb.meltQuotes,
          cashuDb.proofs,
        ],
        async () => {
          assertVaultUnlockedForHistoryWrite();
          const allRows = await cashuDb.paymentHistory
            .where("quote")
            .equals(quote)
            .toArray();
          const rows = options?.direction
            ? allRows.filter((r) => r.direction === options.direction)
            : allRows;
          if (rows.length === 0) return false;
          assertVaultUnlockedForHistoryWrite();
          markVaultEnvelopeDirty();
          await cashuDb.paymentHistory.bulkDelete(rows.map((row) => row.id));
          // Every row with this `quote` is gone, so only a `parentQuote`
          // reference can remain.
          const stillReferenced =
            (await cashuDb.paymentHistory
              .where("parentQuote")
              .equals(quote)
              .count()) > 0 ||
            (await cashuDb.proofs.where("quote").equals(quote).count()) > 0;
          if (stillReferenced) return true;
          for (const direction of new Set(rows.map((row) => row.direction))) {
            const table =
              direction === "mint" ? cashuDb.mintQuotes : cashuDb.meltQuotes;
            await table.delete(quote);
          }
          return true;
        }
      );
      if (removed) await this.refreshFromDexie();
      return removed;
    },
    async setPaymentPaid(
      quote: string,
      updates?: { amount?: number; mintQuote?: any; meltQuote?: any }
    ) {
      assertVaultUnlockedForHistoryWrite();
      const paidDate = await cashuDb.transaction(
        "rw",
        cashuDb.paymentHistory,
        cashuDb.mintQuotes,
        cashuDb.meltQuotes,
        async () => {
          assertVaultUnlockedForHistoryWrite();
          const rows = await cashuDb.paymentHistory
            .where("quote")
            .equals(quote)
            .toArray();
          const row = rows.find((payment) => !payment.parentQuote) || rows[0];
          if (!row) return undefined;
          assertVaultUnlockedForHistoryWrite();
          markVaultEnvelopeDirty();
          const paidAt = currentDateStr();
          await cashuDb.paymentHistory.update(
            row.id,
            compactRecord({
              status: "paid",
              paidDate: paidAt,
              amount: updates?.amount,
            })
          );
          if (updates?.mintQuote) {
            if (updates.mintQuote.quote && updates.mintQuote.quote !== quote) {
              throw new Error("Mismatched mint quote ID in setPaymentPaid");
            }
            await cashuDb.mintQuotes.put(
              normalizeMintQuote({ ...updates.mintQuote, quote }, row.method)
            );
          }
          if (updates?.meltQuote) {
            if (updates.meltQuote.quote && updates.meltQuote.quote !== quote) {
              throw new Error("Mismatched melt quote ID in setPaymentPaid");
            }
            await cashuDb.meltQuotes.put(
              normalizeMeltQuote({ ...updates.meltQuote, quote }, row.method)
            );
          }
          return paidAt;
        }
      );
      if (!paidDate) return;
      await this.refreshFromDexie();
      return paidDate;
    },
    async upsertMintQuote(
      quote: Record<string, any>,
      method: QuoteMethod,
      expectedQuoteId?: string
    ) {
      assertVaultUnlockedForHistoryWrite();
      markVaultEnvelopeDirty();
      if (expectedQuoteId && quote?.quote && quote.quote !== expectedQuoteId) {
        throw new Error("Mismatched mint quote ID in upsertMintQuote");
      }
      const normalized = normalizeMintQuote(
        expectedQuoteId ? { ...quote, quote: expectedQuoteId } : quote,
        method
      );
      await cashuDb.mintQuotes.put(normalized);
      await this.refreshFromDexie();
    },
    async upsertMeltQuote(
      quote: Record<string, any>,
      method: QuoteMethod,
      expectedQuoteId?: string
    ) {
      assertVaultUnlockedForHistoryWrite();
      markVaultEnvelopeDirty();
      if (expectedQuoteId && quote?.quote && quote.quote !== expectedQuoteId) {
        throw new Error("Mismatched melt quote ID in upsertMeltQuote");
      }
      const normalized = normalizeMeltQuote(
        expectedQuoteId ? { ...quote, quote: expectedQuoteId } : quote,
        method
      );
      await cashuDb.meltQuotes.put(normalized);
      await this.refreshFromDexie();
    },
    findPaymentByQuote(quote: string) {
      return this.invoiceHistory.find((payment) => payment.quote === quote);
    },
    /**
     * Delete the oldest paid payments beyond `maxHistory`, then delete quote
     * rows that no payment or proof references any more. A quote row is kept
     * while it is in `keepQuotes` (e.g. still queued in the transaction
     * worker) or not yet in a final state. A quote whose payments were all
     * pruned as paid counts as settled. An orphaned UNPAID melt quote is a
     * failed send: its payment row was removed and its proofs unreserved.
     */
    async deleteOldPaidPayments(
      maxHistory = 200,
      keepQuotes: Iterable<string> = []
    ) {
      assertVaultUnlockedForHistoryWrite();
      const keep = new Set(keepQuotes);
      let mutated = false;
      await cashuDb.transaction(
        "rw",
        [
          cashuDb.paymentHistory,
          cashuDb.mintQuotes,
          cashuDb.meltQuotes,
          cashuDb.proofs,
        ],
        async () => {
          assertVaultUnlockedForHistoryWrite();
          const payments = await cashuDb.paymentHistory.toArray();
          const allMintQuotes = await cashuDb.mintQuotes.toArray();
          const mintQuoteById = new Map(allMintQuotes.map((q) => [q.quote, q]));
          const isProtectedParent = (payment: PaymentHistoryRow) => {
            if (keep.has(payment.quote)) return true;
            if (payment.parentQuote && keep.has(payment.parentQuote)) {
              return true;
            }
            // Never automatically prune reusable Bolt12/Onchain parent rows
            // carrying a non-seed NUT-20 privKey or non-final mint quotes.
            if (payment.direction === "mint" && !payment.parentQuote) {
              if (
                payment.privKey &&
                (payment.method === PaymentMethod.Bolt12 ||
                  payment.method === PaymentMethod.Onchain)
              ) {
                return true;
              }
              const mq = mintQuoteById.get(payment.quote);
              if (mq && !isFinalMintQuote(mq, true)) {
                return true;
              }
            }
            return false;
          };
          const paid = sortPayments(
            payments.filter(
              (payment) =>
                payment.status === "paid" && !isProtectedParent(payment)
            )
          );
          const deleteRows = paid.slice(
            0,
            Math.max(0, paid.length - maxHistory)
          );
          const deleteIds = new Set(deleteRows.map((row) => row.id));
          if (deleteIds.size > 0) {
            markVaultEnvelopeDirty();
            mutated = true;
            await cashuDb.paymentHistory.bulkDelete([...deleteIds]);
          }
          const settled = new Set<string>();
          for (const payment of payments) {
            const target = deleteIds.has(payment.id) ? settled : keep;
            target.add(payment.quote);
            if (payment.parentQuote) target.add(payment.parentQuote);
          }
          const isOrphan = (quote: MintQuoteRow | MeltQuoteRow) =>
            !keep.has(quote.quote);
          const mintQuotes = allMintQuotes.filter(
            (quote) =>
              isOrphan(quote) &&
              isFinalMintQuote(quote, settled.has(quote.quote))
          );
          const meltQuotes = (await cashuDb.meltQuotes.toArray()).filter(
            (quote) =>
              isOrphan(quote) &&
              (settled.has(quote.quote) ||
                quote.state === MeltQuoteState.PAID ||
                quote.state === MeltQuoteState.UNPAID)
          );
          const candidates = [...mintQuotes, ...meltQuotes].map(
            (quote) => quote.quote
          );
          if (candidates.length === 0) return;
          const reservedFor = new Set(
            (
              await cashuDb.proofs.where("quote").anyOf(candidates).toArray()
            ).map((proof) => proof.quote)
          );
          const mintQuoteIdsToDelete = mintQuotes
            .map((quote) => quote.quote)
            .filter((id) => !reservedFor.has(id));
          const meltQuoteIdsToDelete = meltQuotes
            .map((quote) => quote.quote)
            .filter((id) => !reservedFor.has(id));
          if (
            mintQuoteIdsToDelete.length > 0 ||
            meltQuoteIdsToDelete.length > 0
          ) {
            if (!mutated) {
              markVaultEnvelopeDirty();
              mutated = true;
            }
            if (mintQuoteIdsToDelete.length > 0) {
              await cashuDb.mintQuotes.bulkDelete(mintQuoteIdsToDelete);
            }
            if (meltQuoteIdsToDelete.length > 0) {
              await cashuDb.meltQuotes.bulkDelete(meltQuoteIdsToDelete);
            }
          }
        }
      );
      if (mutated) {
        await this.refreshFromDexie();
      }
    },
    async migrateLegacyInvoiceHistoryFromLocalStorage() {
      assertVaultUnlockedForHistoryWrite();
      const raw = localStorage.getItem("cashu.invoiceHistory");
      if (!raw) {
        await this.refreshFromDexie();
        return;
      }
      markVaultEnvelopeDirty();
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch (error) {
        console.warn(
          "Skipping malformed legacy cashu.invoiceHistory JSON during migration:",
          error
        );
        localStorage.removeItem("cashu.invoiceHistory");
        await this.refreshFromDexie();
        return;
      }
      if (!Array.isArray(parsed)) {
        console.warn(
          "Skipping non-array legacy cashu.invoiceHistory during migration"
        );
        localStorage.removeItem("cashu.invoiceHistory");
        await this.refreshFromDexie();
        return;
      }
      const invoices = parsed.filter(
        (invoice): invoice is LegacyInvoiceHistory =>
          Boolean(invoice) && typeof invoice === "object"
      );
      const builtRows = invoices.map((invoice) =>
        buildPaymentRowsFromLegacyInvoice(invoice)
      );

      await cashuDb.transaction(
        "rw",
        cashuDb.paymentHistory,
        cashuDb.mintQuotes,
        cashuDb.meltQuotes,
        async () => {
          assertVaultUnlockedForHistoryWrite();
          for (const row of builtRows) {
            if (row.mintQuote) await cashuDb.mintQuotes.put(row.mintQuote);
            if (row.meltQuote) await cashuDb.meltQuotes.put(row.meltQuote);
            await cashuDb.paymentHistory.put(row.payment);
          }
        }
      );
      localStorage.removeItem("cashu.invoiceHistory");
      await this.refreshFromDexie();
    },
  },
});
