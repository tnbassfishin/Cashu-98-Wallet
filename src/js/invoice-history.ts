export type InvoiceWithParentQuote = {
  quote?: string;
  parentQuote?: string;
};

function randomId(): string {
  const crypto = globalThis.crypto;
  if (crypto?.randomUUID) {
    return crypto.randomUUID();
  }

  if (crypto?.getRandomValues) {
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join(
      ""
    );
  }

  throw new Error("Cryptographically secure random generator unavailable");
}

export function createSubpaymentHistoryQuote(): string {
  return `subpayment:${randomId()}`;
}

export function mintQuoteForHistoryInvoice(
  invoice: InvoiceWithParentQuote
): string {
  return invoice.parentQuote || invoice.quote || "";
}
