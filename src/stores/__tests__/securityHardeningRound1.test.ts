import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";

vi.mock("src/js/notify", () => ({
  notify: vi.fn(),
  notifyError: vi.fn(),
  notifyWarning: vi.fn(),
  notifySuccess: vi.fn(),
  notifyApiError: vi.fn(),
}));

import { useWalletStore } from "../wallet";
import { useVaultStore } from "../vault";
import { useNostrStore } from "../nostr";
import { useMintsStore } from "../mints";
import { useProofsStore } from "../proofs";
import { usePaymentHistoryStore } from "../paymentHistory";
import { useTransactionWorkerStore } from "../transactionWorker";
import { useNWCStore } from "../nwc";
import { usePriceStore } from "../price";
import { useUiStore } from "../ui";
import { validateRestoredLocalStorageEntry } from "../storage";
import { verifyBolt11UnitAmountAgainstMsat } from "../walletBolt11";
import { isValidBitcoinAddress, onchainNetwork } from "src/js/onchain";
import { cashuDb } from "../dexie";
import { PaymentMethod } from "../walletTypes";
import { MeltQuoteState } from "@cashu/cashu-ts";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { bech32 } from "bech32";

function buildBolt11WithDescHash(
  hrp: string,
  metadata: string,
  nowSec: number
): string {
  const hashBytes = sha256(new TextEncoder().encode(metadata));
  const to5 = (val: number, len: number) => {
    const out: number[] = [];
    for (let i = len - 1; i >= 0; i--) out.push((val >> (i * 5)) & 31);
    return out;
  };
  const tsWords = to5(nowSec, 7);
  const hashWords = bech32.toWords(hashBytes);
  const tagH = [23, ...to5(hashWords.length, 2), ...hashWords];
  const sigWords = new Array(104).fill(0);
  return bech32.encode(hrp, [...tsWords, ...tagH, ...sigWords], 1023);
}

describe("Multi-Model Security Hardening Round 1", () => {
  beforeEach(async () => {
    setActivePinia(createPinia());
    localStorage.clear();
    await cashuDb.proofs.clear();
    await cashuDb.paymentHistory.clear();
    await cashuDb.mintQuotes.clear();
    await cashuDb.meltQuotes.clear();
    await cashuDb.ecashHistory.clear();
    vi.restoreAllMocks();
    vi.spyOn(useUiStore(), "vibrate").mockResolvedValue(undefined as any);
  });

  it("refuses to derive a seed or Nostr keypair when mnemonic is empty or vault is locked", async () => {
    const walletStore = useWalletStore();
    const nostrStore = useNostrStore();
    const vaultStore = useVaultStore();

    walletStore.mnemonic = "";
    expect(() => walletStore.seed).toThrow(/not initialized/i);
    await expect(nostrStore.walletSeedGenerateKeyPair()).rejects.toThrow(
      /not initialized/i
    );

    walletStore.mnemonic =
      "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
    vaultStore.enabled = true;
    vaultStore.locked = true;
    expect(() => walletStore.seed).toThrow(/locked/i);
    await expect(nostrStore.walletSeedGenerateKeyPair()).rejects.toThrow(
      /locked/i
    );
  });

  it("rejects non-bunker NIP-05 strings and unsafe relays in initNip46Signer", async () => {
    const nostrStore = useNostrStore();
    await expect(
      nostrStore.initNip46Signer("signer@attacker.example")
    ).rejects.toThrow(/bunker:\/\//i);
    await expect(
      nostrStore.initNip46Signer(`bunker://${"a".repeat(64)}`)
    ).rejects.toThrow(/relay/i);
    await expect(
      nostrStore.initNip46Signer(
        `bunker://${"a".repeat(64)}?relay=ws://127.0.0.1:8080`
      )
    ).rejects.toThrow();
  });

  it("releases payInvoiceData.blocking before handleBolt11InvoiceBolt11 in lnurlPaySecond", async () => {
    const walletStore = useWalletStore();
    const mintsStore = useMintsStore();
    mintsStore.activeUnit = "sat";

    const metadata = '[["text/plain","pay test"]]';
    const nowSec = Math.floor(Date.now() / 1000);
    const pr = buildBolt11WithDescHash("lnbc100n", metadata, nowSec); // 10 sats = 10000 msat

    vi.spyOn(globalThis, "fetch").mockResolvedValue({
      ok: true,
      json: async () => ({ pr }),
    } as any);

    let blockingDuringHandler: boolean | null = null;
    vi.spyOn(walletStore, "handleBolt11InvoiceBolt11").mockImplementation(
      async () => {
        blockingDuringHandler = walletStore.payInvoiceData.blocking;
      }
    );

    walletStore.payInvoiceData.lnurlpay = {
      tag: "payRequest",
      callback: "https://lnurl.example/cb",
      minSendable: 1000,
      maxSendable: 100_000,
      metadata,
    } as any;
    walletStore.payInvoiceData.input.amount = 10;
    walletStore.payInvoiceData.blocking = false;

    await walletStore.lnurlPaySecond();
    expect(blockingDuringHandler).toBe(false);
    expect(walletStore.payInvoiceData.input.request).toBe(pr);
  });

  it("does not resurrect revoked NWC allowance on UNPAID in-flight hold invoice", async () => {
    const nwcStore = useNWCStore();
    const walletStore = useWalletStore();
    const mintsStore = useMintsStore();
    mintsStore.activeUnit = "sat";
    mintsStore.activeMintUrl = "https://mint.example";
    mintsStore.mints = [
      { url: "https://mint.example", keys: [], keysets: [] } as any,
    ];

    const conn = {
      walletPublicKey: "1".repeat(64),
      walletPrivateKey: "2".repeat(64),
      connectionSecret: "3".repeat(64),
      connectionPublicKey: "4".repeat(64),
      allowanceLeft: 1000,
      processedRequests: [],
    };
    nwcStore.connections = [conn];

    const fakeMintWallet = {
      mint: {
        mintUrl: "https://mint.example",
        checkMeltQuoteBolt11: vi
          .fn()
          .mockResolvedValue({ state: MeltQuoteState.UNPAID }),
      },
      unit: "sat",
    } as any;
    mintsStore.activeProofs = [
      {
        id: "00aa",
        amount: 1000,
        secret: "nwc-sec",
        C: "02" + "11".repeat(32),
        reserved: false,
      } as any,
    ];
    vi.spyOn(walletStore, "mintWallet").mockResolvedValue(fakeMintWallet);
    vi.spyOn(walletStore, "activeWallet").mockResolvedValue(fakeMintWallet);
    vi.spyOn(walletStore, "meltQuoteBolt11").mockResolvedValue({
      quote: "q-hold",
      amount: 500,
      fee_reserve: 10,
      state: MeltQuoteState.UNPAID,
    } as any);
    const meltSpy = vi
      .spyOn(walletStore, "meltBolt11")
      .mockImplementation(async () => {
        // User detects abuse mid-flight and revokes allowance to 0
        nwcStore.connections[0].allowanceLeft = 0;
        throw new Error("hold invoice cancelled");
      });

    // Build a valid BOLT11 invoice for 500 sats (5u = 500_000 msat) with payment_hash
    const nowSec = Math.floor(Date.now() / 1000);
    const words: number[] = [];
    for (let i = 6; i >= 0; i--) {
      words.push(Math.floor(nowSec / 32 ** i) & 31);
    }
    words.push(1, 1, 20, ...bech32.toWords(new Uint8Array(32).fill(7)));
    for (let i = 0; i < 104; i++) words.push(0);
    const validHoldInvoice = bech32.encode("lnbc5u", words, 1023);

    const resp = await nwcStore.handlePayInvoice(
      { method: "pay_invoice", params: { invoice: validHoldInvoice } },
      conn
    );
    expect(meltSpy).toHaveBeenCalledTimes(1);
    expect("error" in resp).toBe(true);
    // Allowance MUST stay 0, NOT jump back to 550 or 1000
    expect(nwcStore.connections[0].allowanceLeft).toBe(0);
  });

  it("scopes NWC list_transactions to active mint/BOLT11 and sorts descending before pagination", async () => {
    const nwcStore = useNWCStore();
    const walletStore = useWalletStore();
    const mintsStore = useMintsStore();
    mintsStore.activeMintUrl = "https://mint-a.example";

    walletStore.invoiceHistory = [
      {
        quote: "old",
        amount: 10,
        date: "2026-01-01T00:00:00Z",
        status: "paid",
        mint: "https://mint-a.example",
        unit: "sat",
        type: PaymentMethod.Bolt11,
        request: "lnbc1",
      },
      {
        quote: "other-mint",
        amount: 20,
        date: "2026-01-02T00:00:00Z",
        status: "paid",
        mint: "https://mint-b.example",
        unit: "sat",
        type: PaymentMethod.Bolt11,
        request: "lnbc2",
      },
      {
        quote: "onchain",
        amount: 30,
        date: "2026-01-03T00:00:00Z",
        status: "paid",
        mint: "https://mint-a.example",
        unit: "sat",
        type: PaymentMethod.Onchain,
        request: "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4",
      },
      {
        quote: "newest",
        amount: 40,
        date: "2026-01-04T00:00:00Z",
        status: "paid",
        mint: "https://mint-a.example",
        unit: "sat",
        type: PaymentMethod.Bolt11,
        request: "lnbc4",
      },
    ] as any;

    const res: any = await nwcStore.handleListTransactions({
      method: "list_transactions",
      params: { limit: 1, offset: 0 },
    });
    expect(res.result.transactions).toHaveLength(1);
    expect(res.result.transactions[0].invoice).toBe("lnbc4");
  });

  it("blocks cross-mint quote ID collision overwrites and preserves NUT-20 privKey", async () => {
    const historyStore = usePaymentHistoryStore();
    await historyStore.addPayment({
      quote: "q-shared",
      amount: 100,
      date: "2026-01-01 00:00:00",
      status: "pending",
      mint: "https://mint-a.example",
      unit: "sat",
      request: "lnbc1",
      privKey: "aa".repeat(32),
      mintQuote: { quote: "q-shared", request: "lnbc1", state: "UNPAID" },
    } as any);

    await expect(
      historyStore.addPayment({
        quote: "q-shared",
        amount: 100,
        date: "2026-01-01 00:01:00",
        status: "pending",
        mint: "https://mint-b.example",
        unit: "sat",
        request: "lnbc2",
        mintQuote: { quote: "q-shared", request: "lnbc2", state: "UNPAID" },
      } as any)
    ).rejects.toThrow(/colliding quote ID/i);

    // Same-mint update without privKey preserves existing privKey
    await historyStore.addPayment({
      quote: "q-shared",
      amount: 100,
      date: "2026-01-01 00:02:00",
      status: "paid",
      mint: "https://mint-a.example",
      unit: "sat",
      request: "lnbc1",
    } as any);
    const stored = await cashuDb.paymentHistory.get("mint:q-shared");
    expect(stored?.privKey).toBe("aa".repeat(32));
  });

  it("filters out proofs already marked reserved in Dexie and rejects proof writes while vault is locked", async () => {
    const proofsStore = useProofsStore();
    const vaultStore = useVaultStore();

    const p1 = {
      id: "00ad268c4d1f5826",
      amount: 16,
      secret: "sec-1",
      C: "02" + "11".repeat(32),
      reserved: false,
    };
    const p2 = {
      id: "00ad268c4d1f5826",
      amount: 32,
      secret: "sec-2",
      C: "02" + "22".repeat(32),
      reserved: false,
    };
    await proofsStore.addProofs([p1, p2]);
    await proofsStore.setReserved([p1], true, "melt-q1");

    // Stale caller snapshot still shows p1.reserved === false
    const fresh = await proofsStore.filterUnreservedInDb([p1, p2] as any);
    expect(fresh.map((p) => p.secret)).toEqual(["sec-2"]);

    vaultStore.enabled = true;
    vaultStore.locked = true;
    await expect(proofsStore.addProofs([p1])).rejects.toThrow(/locked/i);
  });

  it("does not prune persisted worker queues before Dexie history hydrates", () => {
    const worker = useTransactionWorkerStore();
    const walletStore = useWalletStore();
    const historyStore = usePaymentHistoryStore();

    expect(historyStore.hydrated).toBe(false);
    walletStore.invoiceHistory = [];
    const now = Date.now();
    worker.quotes = [
      {
        quote: "q-persisted",
        addedAt: now - 1000,
        lastChecked: 0,
        checkCount: 0,
      },
    ];
    worker.pruneQueues(now, walletStore);
    expect(worker.quotes).toHaveLength(1);
  });

  it("does not allow lnbcrt prefix alone to bypass USD FX verification on public HTTPS mints", () => {
    const priceStore = usePriceStore();
    priceStore.bitcoinPrices = { USD: 100_000, usd: 100_000 };

    expect(() =>
      verifyBolt11UnitAmountAgainstMsat("usd", 5000, 1_000_000, {
        mintUrl: "https://evil-mint.example",
        bolt11: "lnbcrt10u1fake",
      })
    ).toThrow(/does not match/i);
  });

  it("validates Bech32/Bech32m and Base58Check Bitcoin addresses and classifies testnet/regtest networks", () => {
    // Valid mainnet P2WPKH, P2TR, P2PKH
    expect(
      isValidBitcoinAddress("bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4")
    ).toBe(true);
    expect(
      isValidBitcoinAddress(
        "bc1p5cyxnuxmeuwuvkwfem96lqzszd02n6xdcjrs20cac6yqjjwudpxqkedrcr"
      )
    ).toBe(true);
    expect(isValidBitcoinAddress("1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa")).toBe(
      true
    );

    // Invalid checksum & mixed case rejected
    expect(
      isValidBitcoinAddress("bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t5")
    ).toBe(false);
    expect(
      isValidBitcoinAddress("Bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4")
    ).toBe(false);
    expect(isValidBitcoinAddress("1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNb")).toBe(
      false
    );

    // Network classification
    expect(onchainNetwork("bcrt1qexample")).toBe("mutinynet");
    expect(onchainNetwork("tb1qexample")).toBe("mutinynet");
    expect(onchainNetwork("mipcBbFg9gMiCh81Kj8tqqdgoZub1ZJRfn")).toBe(
      "mutinynet"
    );
    expect(onchainNetwork("2MzQwSSnBHWHqSAqtTVQ6v47XtaisrJa1Vc")).toBe(
      "mutinynet"
    );
    expect(onchainNetwork("1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa")).toBe(
      "bitcoin"
    );
  });

  it("rejects out-of-range BIP-32 keysetCounters in backup restore validation", () => {
    expect(
      validateRestoredLocalStorageEntry(
        "cashu.keysetCounters",
        JSON.stringify([{ id: "00ad268c4d1f5826", counter: 0x80000000 }])
      )
    ).toBe(false);
    expect(
      validateRestoredLocalStorageEntry(
        "cashu.keysetCounters",
        JSON.stringify([{ id: "00ad268c4d1f5826", counter: 0x7fffffff }])
      )
    ).toBe(true);
  });
});
