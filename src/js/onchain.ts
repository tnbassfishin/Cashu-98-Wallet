import type { PaymentMethodLimits } from "src/js/mint-payment-methods";
import { formatBigIntCurrency } from "src/js/format-currency";

export function onchainDepositAmountInBaseUnits(
  amount: number,
  currencyMultiplier: number
): number {
  if (currencyMultiplier === 100) {
    // Input uses dollars/euros, while mint limits use integer cents. Reject
    // sub-cent input, then round away multiplication's floating-point error.
    if (!Number.isFinite(amount) || Number(amount.toFixed(2)) !== amount) {
      return NaN;
    }
    return Math.round(amount * currencyMultiplier);
  }
  return amount * currencyMultiplier;
}

export function onchainDepositAmountError(
  amount: number,
  unit: string,
  limits: PaymentMethodLimits | null,
  bitcoinSymbol = false
): string {
  if (!Number.isSafeInteger(amount) || amount <= 0) {
    return unit === "usd" || unit === "eur"
      ? `Enter a positive amount with at most two decimal places in ${unit.toUpperCase()}.`
      : `Enter a positive whole amount in ${unit}.`;
  }
  if (limits?.minAmount != null && amount < limits.minAmount) {
    return `Enter at least ${formatBigIntCurrency(
      limits.minAmount,
      unit,
      undefined,
      bitcoinSymbol
    )}.`;
  }
  if (limits?.maxAmount != null && amount > limits.maxAmount) {
    return `Enter no more than ${formatBigIntCurrency(
      limits.maxAmount,
      unit,
      undefined,
      bitcoinSymbol
    )}.`;
  }
  return "";
}

/** Format whole satoshis as a BIP321 decimal BTC amount. */
export function bitcoinUriAmount(sats: number): string {
  const value = BigInt(sats);
  const whole = value / 100_000_000n;
  const fraction = (value % 100_000_000n)
    .toString()
    .padStart(8, "0")
    .replace(/0+$/, "");
  return fraction ? `${whole}.${fraction}` : `${whole}`;
}

/**
 * QR payload for an on-chain deposit address. Adds a BIP321 amount when the
 * requested amount is known in satoshis; fiat-denominated quotes have no fixed
 * BTC amount, so they fall back to the bare address.
 */
export function onchainDepositQrValue(
  address: string,
  requestedAmount: number | undefined,
  unit: string
): string {
  if (!address || !requestedAmount || requestedAmount <= 0) return address;
  let sats: number;
  if (unit === "sat") sats = requestedAmount;
  else if (unit === "msat" && requestedAmount % 1000 === 0)
    sats = requestedAmount / 1000;
  else return address;
  if (!Number.isSafeInteger(sats)) return address;
  return `bitcoin:${address}?amount=${bitcoinUriAmount(sats)}`;
}

export type MempoolTxMetadata = {
  txid: string;
  amount?: number;
  confirmed: boolean;
  confirmations: number;
  confirmationThreshold: number;
  blockHeight?: number;
  blockTime?: number;
  url: string;
};

export type OnchainNetwork = "bitcoin" | "mutinynet";

export function normalizeBitcoinAddress(value: string): string {
  const trimmed = value.trim();
  if (!trimmed.toLowerCase().startsWith("bitcoin:")) return trimmed;
  const withoutScheme = trimmed.replace(/^bitcoin:/i, "");
  return withoutScheme.split("?")[0];
}

export function onchainNetwork(address: string): OnchainNetwork {
  return normalizeBitcoinAddress(address).toLowerCase().startsWith("tb1")
    ? "mutinynet"
    : "bitcoin";
}

export function onchainNetworkDisplay(network?: string): string {
  return network === "mutinynet" ? "Mutinynet" : "Bitcoin";
}

export function isValidTxid(txid: string): boolean {
  return typeof txid === "string" && /^[0-9a-f]{64}$/i.test(txid.trim());
}

export function isSafeBitcoinAddressChars(address: string): boolean {
  return typeof address === "string" && /^[a-zA-Z0-9]{8,100}$/.test(address);
}

function mempoolBaseForAddress(value: string): string | null {
  const address = normalizeBitcoinAddress(value);
  if (!isSafeBitcoinAddressChars(address)) {
    return null;
  }
  const lower = address.toLowerCase();
  if (lower.startsWith("bc1") || /^[13]/.test(address)) {
    return "https://mempool.space/api";
  }
  if (lower.startsWith("tb1")) {
    return "https://mutinynet.com/api";
  }
  if (/^[mn2]/.test(address)) {
    return "https://mempool.space/testnet/api";
  }
  return null;
}

function mempoolWebBase(apiBase: string): string {
  return apiBase.replace(/\/api$/, "");
}

export function onchainAddressExplorerUrl(address: string): string | null {
  const normalizedAddress = normalizeBitcoinAddress(address);
  const apiBase = mempoolBaseForAddress(normalizedAddress);
  if (!apiBase) return null;
  return `${mempoolWebBase(apiBase)}/address/${encodeURIComponent(
    normalizedAddress
  )}`;
}

async function fetchTipHeight(apiBase: string): Promise<number> {
  const response = await fetch(`${apiBase}/blocks/tip/height`, {
    cache: "no-store",
    redirect: "error",
  });
  if (!response.ok) throw new Error("could not fetch block height");
  const height = Number((await response.text()).trim());
  if (!Number.isSafeInteger(height) || height <= 0) {
    throw new Error("invalid block height response");
  }
  return height;
}

async function fetchTipHeightSafe(apiBase: string): Promise<number | null> {
  try {
    return await fetchTipHeight(apiBase);
  } catch (error) {
    console.warn("could not fetch block height", error);
    return null;
  }
}

const MAX_EXPLORER_TXS = 100;
const MAX_EXPLORER_VOUTS = 500;

function txConfirmations(tx: any, tipHeight: number | null): number {
  const blockHeight = Number(tx?.status?.block_height);
  if (
    !tx?.status?.confirmed ||
    !Number.isSafeInteger(blockHeight) ||
    blockHeight <= 0
  ) {
    return 0;
  }
  if (tipHeight === null) return 0;
  return Math.max(0, tipHeight - blockHeight + 1);
}

function txConfirmed(
  tx: any,
  confirmations: number,
  confirmationThreshold: number
): boolean {
  if (!tx?.status?.confirmed) return false;
  if (confirmations <= 0) {
    // When tip height cannot be verified, only treat as confirmed for 1-conf policies.
    return confirmationThreshold <= 1;
  }
  return confirmations >= confirmationThreshold;
}

export async function fetchAddressTxMetadata(
  address: string,
  confirmationThreshold = 1
): Promise<MempoolTxMetadata | null> {
  const normalizedAddress = normalizeBitcoinAddress(address);
  const apiBase = mempoolBaseForAddress(normalizedAddress);
  if (!apiBase) return null;
  const txResponse = await fetch(
    `${apiBase}/address/${encodeURIComponent(normalizedAddress)}/txs`,
    {
      cache: "no-store",
      redirect: "error",
    }
  );
  if (!txResponse.ok) throw new Error("could not fetch address transactions");
  const txs = await txResponse.json();
  if (!Array.isArray(txs)) {
    throw new Error("invalid address transactions response");
  }
  const boundedTxs = txs.slice(0, MAX_EXPLORER_TXS);
  const incoming = boundedTxs.find(
    (tx: any) =>
      tx &&
      typeof tx === "object" &&
      Array.isArray(tx.vout) &&
      tx.vout
        .slice(0, MAX_EXPLORER_VOUTS)
        .some(
          (output: any) => output?.scriptpubkey_address === normalizedAddress
        )
  );
  if (!incoming || !isValidTxid(incoming.txid)) return null;
  let amount = 0;
  for (const output of incoming.vout.slice(0, MAX_EXPLORER_VOUTS)) {
    if (output?.scriptpubkey_address !== normalizedAddress) continue;
    const val = Number(output.value);
    if (!Number.isSafeInteger(val) || val < 0) {
      throw new Error("invalid transaction output value");
    }
    amount += val;
    if (!Number.isSafeInteger(amount)) {
      throw new Error("transaction amount overflow");
    }
  }
  const tipHeight = await fetchTipHeightSafe(apiBase);
  const confirmations = txConfirmations(incoming, tipHeight);
  const rawBlockHeight = Number(incoming.status?.block_height);
  const rawBlockTime = Number(incoming.status?.block_time);
  return {
    txid: incoming.txid,
    amount,
    confirmed: txConfirmed(incoming, confirmations, confirmationThreshold),
    confirmations,
    confirmationThreshold,
    blockHeight:
      Number.isSafeInteger(rawBlockHeight) && rawBlockHeight > 0
        ? rawBlockHeight
        : undefined,
    blockTime:
      Number.isSafeInteger(rawBlockTime) && rawBlockTime > 0
        ? rawBlockTime
        : undefined,
    url: `${mempoolWebBase(apiBase)}/tx/${encodeURIComponent(incoming.txid)}`,
  };
}

export async function fetchTxMetadata(
  txid: string,
  confirmationThreshold = 1,
  addressHint?: string
): Promise<MempoolTxMetadata | null> {
  if (!isValidTxid(txid)) return null;
  const normalizedTxid = txid.trim();
  const normalizedHint = normalizeBitcoinAddress(addressHint || "bc1");
  const lowerHint = normalizedHint.toLowerCase();
  const apiBase = lowerHint.startsWith("tb1")
    ? "https://mutinynet.com/api"
    : /^[mn2]/.test(normalizedHint)
    ? "https://mempool.space/testnet/api"
    : "https://mempool.space/api";
  const txResponse = await fetch(
    `${apiBase}/tx/${encodeURIComponent(normalizedTxid)}`,
    {
      cache: "no-store",
      redirect: "error",
    }
  );
  if (!txResponse.ok) throw new Error("could not fetch transaction");
  const tx = await txResponse.json();
  if (!tx || typeof tx !== "object" || Array.isArray(tx)) {
    throw new Error("invalid transaction response");
  }
  const tipHeight = await fetchTipHeightSafe(apiBase);
  const confirmations = txConfirmations(tx, tipHeight);
  const rawBlockHeight = Number(tx.status?.block_height);
  const rawBlockTime = Number(tx.status?.block_time);
  return {
    txid: normalizedTxid,
    confirmed: txConfirmed(tx, confirmations, confirmationThreshold),
    confirmations,
    confirmationThreshold,
    blockHeight:
      Number.isSafeInteger(rawBlockHeight) && rawBlockHeight > 0
        ? rawBlockHeight
        : undefined,
    blockTime:
      Number.isSafeInteger(rawBlockTime) && rawBlockTime > 0
        ? rawBlockTime
        : undefined,
    url: `${mempoolWebBase(apiBase)}/tx/${encodeURIComponent(normalizedTxid)}`,
  };
}
