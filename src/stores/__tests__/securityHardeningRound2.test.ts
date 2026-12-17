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

import {
  useVaultStore,
  VAULT_ENVELOPE_FRESH_KEY,
  VAULT_DEXIE_SCRUBBED_KEY,
} from "../vault";
import { useProofsStore } from "../proofs";
import { useWalletStore } from "../wallet";
import { useTransactionWorkerStore } from "../transactionWorker";
import { useMintsStore } from "../mints";
import { useSwapStore } from "../swap";
import { useNWCStore } from "../nwc";
import { useUiStore } from "../ui";
import { cashuDb } from "../dexie";
import { MeltQuoteState } from "@cashu/cashu-ts";
import { bech32 } from "bech32";

describe("Multi-Model Security Hardening Round 2", () => {
  beforeEach(async () => {
    setActivePinia(createPinia());
    localStorage.clear();
    await cashuDb.proofs.clear();
    await cashuDb.paymentHistory.clear();
    await cashuDb.mintQuotes.clear();
    await cashuDb.meltQuotes.clear();
    await cashuDb.ecashHistory.clear();
    await cashuDb.vault.clear();
    vi.restoreAllMocks();
    vi.spyOn(useUiStore(), "vibrate").mockResolvedValue(undefined as any);
  });

  it("marks vault envelope dirty on Dexie proof writes so pagehide does not wipe unsynced funds", async () => {
    localStorage.setItem(
      "cashu.mnemonic",
      "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about"
    );
    const vault = useVaultStore();
    await vault.enableVault("round2-vault-passphrase");
    expect(localStorage.getItem(VAULT_ENVELOPE_FRESH_KEY)).toBe("true");

    // Mutate Dexie proofs directly via proofsStore while syncVault is mocked slow
    vi.spyOn(vault, "syncVault").mockImplementation(async () => {});
    const proofsStore = useProofsStore();
    await proofsStore.addProofs([
      {
        id: "00aa",
        amount: 64,
        secret: "unsynced-fresh-secret",
        C: "02" + "11".repeat(32),
      },
    ]);

    expect(localStorage.getItem(VAULT_ENVELOPE_FRESH_KEY)).toBeNull();

    // Unload before sync completes must NOT wipe the unsynced proof from IndexedDB
    window.dispatchEvent(new Event("pagehide"));
    await new Promise((r) => setTimeout(r, 25));

    expect(await cashuDb.proofs.count()).toBe(1);
    expect(localStorage.getItem(VAULT_DEXIE_SCRUBBED_KEY)).toBeNull();
  });

  it("fails closed in filterUnreservedInDb when cashuDb.proofs is empty (no spent-proof reuse)", async () => {
    const proofsStore = useProofsStore();
    const staleProof = {
      id: "00aa",
      amount: 100,
      secret: "already-spent-last-proof",
      C: "02" + "11".repeat(32),
      reserved: false,
    };

    expect(await cashuDb.proofs.count()).toBe(0);
    const result = await proofsStore.filterUnreservedInDb([staleProof as any]);
    expect(result).toEqual([]);
  });

  it("prevents outgoing melt checker from polling in-flight claimed melts and preserves approved melt quote amounts", async () => {
    const walletStore = useWalletStore();
    const worker = useTransactionWorkerStore();
    const mintsStore = useMintsStore();
    mintsStore.mints = [
      { url: "https://mint.example", keys: [], keysets: [] } as any,
    ];

    walletStore.invoiceHistory = [
      {
        quote: "melt-q1",
        amount: -100,
        request: "lnbc1",
        memo: "",
        date: "2026-01-01 00:00:00",
        status: "pending",
        mint: "https://mint.example",
        unit: "sat",
        meltQuote: {
          quote: "melt-q1",
          amount: 100,
          fee_reserve: 2,
          state: MeltQuoteState.UNPAID,
        },
      } as any,
    ];

    // Claimed melt quote must reject background check without touching reservations
    worker.claimOutgoingMeltQuote("melt-q1");
    await expect(
      walletStore.checkOutgoingInvoice("melt-q1", false)
    ).rejects.toThrow(/in progress/i);
    worker.releaseOutgoingMeltQuote("melt-q1");

    // Post-hoc inflated mint response must NOT overwrite approved amount/fee_reserve
    await walletStore.updateOutgoingInvoiceInHistory({
      quote: "melt-q1",
      amount: 5_000_000,
      fee_reserve: 1_000_000,
      state: MeltQuoteState.PAID,
    } as any);
    expect(walletStore.invoiceHistory[0].meltQuote?.amount).toBe(100);
    expect(walletStore.invoiceHistory[0].meltQuote?.fee_reserve).toBe(2);
  });

  it("rolls back newly inserted unreserved proofs when meltProofsToMint fails", async () => {
    const swapStore = useSwapStore();
    const walletStore = useWalletStore();
    const mintsStore = useMintsStore();
    const proofsStore = useProofsStore();

    mintsStore.mints = [
      {
        url: "https://from.example",
        keys: [],
        keysets: [{ id: "00aa", unit: "sat", active: true }],
      } as any,
      {
        url: "https://to.example",
        keys: [],
        keysets: [{ id: "00bb", unit: "sat", active: true }],
      } as any,
    ];

    // Pre-existing legitimate proof must remain untouched
    await proofsStore.addProofs([
      {
        id: "00aa",
        amount: 32,
        secret: "legit-existing-proof",
        C: "02" + "aa".repeat(32),
      },
    ]);

    const nowSec = Math.floor(Date.now() / 1000);
    const words: number[] = [];
    for (let i = 6; i >= 0; i--) {
      words.push(Math.floor(nowSec / 32 ** i) & 31);
    }
    words.push(1, 1, 20, ...bech32.toWords(new Uint8Array(32).fill(9)));
    for (let i = 0; i < 104; i++) words.push(0);
    const invoice98Sats = bech32.encode("lnbc980n", words, 1023);

    vi.spyOn(walletStore, "mintWallet").mockImplementation(
      async (url: string) =>
        ({
          mint: { mintUrl: url },
          unit: "sat",
          getFeesForProofs: () => ({ toNumber: () => 0 }),
        } as any)
    );
    vi.spyOn(walletStore, "requestMintBolt11").mockResolvedValue({
      quote: "dest-q1",
      request: invoice98Sats,
    } as any);
    vi.spyOn(walletStore, "meltQuote").mockResolvedValue({
      quote: "src-q1",
      amount: 98,
      fee_reserve: 2,
      state: MeltQuoteState.UNPAID,
    } as any);
    vi.spyOn(walletStore, "melt").mockRejectedValue(
      new Error("proofs already spent")
    );

    const ok = await swapStore.meltProofsToMint(
      {
        mint: "https://from.example",
        unit: "sat",
        proofs: [
          {
            id: "00aa",
            amount: 100,
            secret: "forged-external-proof",
            C: "02" + "bb".repeat(32),
          },
        ],
      } as any,
      mintsStore.mints[1]
    );

    expect(ok).toBe(false);
    const remaining = await cashuDb.proofs.toArray();
    expect(remaining.map((p) => p.secret)).toEqual(["legit-existing-proof"]);
  });

  it("accounts for both swap and post-swap melt input fees in NWC handlePayInvoice", async () => {
    const nwcStore = useNWCStore();
    const walletStore = useWalletStore();
    const mintsStore = useMintsStore();
    mintsStore.activeUnit = "sat";
    mintsStore.activeMintUrl = "https://mint.example";
    mintsStore.activeProofs = [
      {
        id: "00aa",
        amount: 128,
        secret: "single-128-proof",
        C: "02" + "11".repeat(32),
        reserved: false,
      } as any,
    ];

    const conn = {
      walletPublicKey: "1".repeat(64),
      walletPrivateKey: "2".repeat(64),
      connectionSecret: "3".repeat(64),
      connectionPublicKey: "4".repeat(64),
      allowanceLeft: 104, // Enough for 100+2+1 swap fee (103), NOT enough for +4 melt output fees (107)
      processedRequests: [],
    };
    nwcStore.connections = [conn];

    const fakeMintWallet = {
      mint: { mintUrl: "https://mint.example" },
      unit: "sat",
      // Exact match fails (empty), non-exact returns the single 128 proof
      selectProofsToSend: vi.fn((_proofs, _amt, _inc, exact) => ({
        send: exact ? [] : mintsStore.activeProofs,
      })),
      getFeesForProofs: vi.fn(() => 1),
      getFeesToInclude: vi.fn(() => ({ toNumber: () => 4 })),
    } as any;

    vi.spyOn(walletStore, "mintWallet").mockResolvedValue(fakeMintWallet);
    vi.spyOn(walletStore, "meltQuoteBolt11").mockResolvedValue({
      quote: "q-fee-test",
      amount: 100,
      fee_reserve: 2,
      state: MeltQuoteState.UNPAID,
    } as any);
    const meltSpy = vi.spyOn(walletStore, "meltBolt11");

    const nowSec = Math.floor(Date.now() / 1000);
    const words: number[] = [];
    for (let i = 6; i >= 0; i--) {
      words.push(Math.floor(nowSec / 32 ** i) & 31);
    }
    words.push(1, 1, 20, ...bech32.toWords(new Uint8Array(32).fill(8)));
    for (let i = 0; i < 104; i++) words.push(0);
    const invoice100Sats = bech32.encode("lnbc1u", words, 1023);

    const res: any = await nwcStore.handlePayInvoice(
      { method: "pay_invoice", params: { invoice: invoice100Sats } },
      conn
    );
    expect(res.error?.code).toBe("QUOTA_EXCEEDED");
    expect(meltSpy).not.toHaveBeenCalled();
  });
});
