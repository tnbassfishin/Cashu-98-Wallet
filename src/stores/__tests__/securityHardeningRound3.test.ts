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
import {
  beginCriticalWalletWrite,
  endCriticalWalletWrite,
} from "../vaultState";
import { useTokensStore } from "../tokens";
import { useP2PKStore } from "../p2pk";
import { usePaymentHistoryStore } from "../paymentHistory";
import { useWalletStore } from "../wallet";
import { useSwapStore } from "../swap";
import { useTransactionWorkerStore } from "../transactionWorker";
import { useMintsStore } from "../mints";
import { useProofsStore } from "../proofs";
import { useNWCStore } from "../nwc";
import { useUiStore } from "../ui";
import { cashuDb } from "../dexie";
import { MeltQuoteState } from "@cashu/cashu-ts";
import { bech32 } from "bech32";

describe("Multi-Model Security Hardening Round 3", () => {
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

  it("marks vault envelope dirty on splitHistoryToken and p2pk.generateKeypair", async () => {
    localStorage.setItem(
      "cashu.mnemonic",
      "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about"
    );
    const vault = useVaultStore();
    await vault.enableVault("round3-passphrase");
    vi.spyOn(vault, "syncVault").mockImplementation(async () => {});

    expect(localStorage.getItem(VAULT_ENVELOPE_FRESH_KEY)).toBe("true");
    useP2PKStore().generateKeypair();
    expect(localStorage.getItem(VAULT_ENVELOPE_FRESH_KEY)).toBeNull();

    localStorage.setItem(VAULT_ENVELOPE_FRESH_KEY, "true");
    const tokensStore = useTokensStore();
    await tokensStore.addHistoryToken({
      id: "tok-1",
      status: "pending",
      amount: -10,
      date: "2026-01-01 00:00:00",
      token: "cashuBorig",
      mint: "https://mint.example",
      unit: "sat",
    });
    localStorage.setItem(VAULT_ENVELOPE_FRESH_KEY, "true");

    await tokensStore.splitHistoryToken(
      "cashuBorig",
      { amount: 4, token: "cashuBspent" },
      { amount: 6, token: "cashuBrem" }
    );
    expect(localStorage.getItem(VAULT_ENVELOPE_FRESH_KEY)).toBeNull();
  });

  it("waits for active critical wallet writes before locking the vault and keeps locked=true until Dexie restores on unlock", async () => {
    localStorage.setItem(
      "cashu.mnemonic",
      "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about"
    );
    await cashuDb.proofs.put({
      id: "00aa",
      amount: 16,
      secret: "unlock-ordering-secret",
      C: "02" + "11".repeat(32),
      reserved: false,
    } as any);

    const vault = useVaultStore();
    await vault.enableVault("round3-lock-barrier");

    beginCriticalWalletWrite();
    let lockResolved = false;
    const lockPromise = vault.lockVault().then(() => {
      lockResolved = true;
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(lockResolved).toBe(false);
    expect(vault.locked).toBe(false);

    endCriticalWalletWrite();
    await lockPromise;
    expect(lockResolved).toBe(true);
    expect(vault.locked).toBe(true);
    expect(localStorage.getItem(VAULT_DEXIE_SCRUBBED_KEY)).toBe("true");

    await vault.unlockVault("round3-lock-barrier");
    expect(vault.locked).toBe(false);
    expect(localStorage.getItem(VAULT_DEXIE_SCRUBBED_KEY)).toBeNull();
    expect(await cashuDb.proofs.count()).toBe(1);
  });

  it("preserves destination mint quote recovery in meltProofsToMint when melt succeeds but immediate checkInvoiceBolt11 fails", async () => {
    const swapStore = useSwapStore();
    const walletStore = useWalletStore();
    const workerStore = useTransactionWorkerStore();
    const mintsStore = useMintsStore();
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

    const nowSec = Math.floor(Date.now() / 1000);
    const words: number[] = [];
    for (let i = 6; i >= 0; i--) {
      words.push(Math.floor(nowSec / 32 ** i) & 31);
    }
    words.push(1, 1, 20, ...bech32.toWords(new Uint8Array(32).fill(5)));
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
      quote: "dest-q-settled",
      request: invoice98Sats,
    } as any);
    vi.spyOn(walletStore, "meltQuote").mockResolvedValue({
      quote: "src-q-settled",
      amount: 98,
      fee_reserve: 2,
      state: MeltQuoteState.UNPAID,
    } as any);
    vi.spyOn(walletStore, "melt").mockImplementation(async (proofs) => {
      await useProofsStore().removeProofs(proofs);
      return { quote: { state: MeltQuoteState.PAID } } as any;
    });
    vi.spyOn(walletStore, "checkInvoiceBolt11").mockRejectedValue(
      new Error("destination still settling")
    );
    const removeSpy = vi.spyOn(workerStore, "removeInvoiceFromChecker");

    const ok = await swapStore.meltProofsToMint(
      {
        mint: "https://from.example",
        unit: "sat",
        proofs: [
          {
            id: "00aa",
            amount: 100,
            secret: "swap-settled-proof",
            C: "02" + "cc".repeat(32),
          },
        ],
      } as any,
      mintsStore.mints[1]
    );

    expect(ok).toBe(true);
    expect(removeSpy).not.toHaveBeenCalledWith("dest-q-settled");
  });

  it("rejects colliding quote IDs in addOutgoingPendingInvoiceToHistory and scopes outgoing removals to melt direction", async () => {
    const historyStore = usePaymentHistoryStore();
    const walletStore = useWalletStore();

    await historyStore.addPayment({
      quote: "shared-q",
      amount: 500,
      date: "2026-01-01 00:00:00",
      status: "pending",
      mint: "https://mint.example",
      unit: "sat",
      request: "lno1offer",
      privKey: "bb".repeat(32),
      mintQuote: { quote: "shared-q", request: "lno1offer", state: "UNPAID" },
    } as any);
    walletStore.syncPaymentHistoryCache();

    // Malicious mint returning a melt quote colliding with an existing mint quote must throw
    await expect(
      walletStore.addOutgoingPendingInvoiceToHistory(
        {
          quote: "shared-q",
          amount: 100,
          fee_reserve: 2,
          request: "lnbc1",
          state: MeltQuoteState.UNPAID,
        } as any,
        "https://mint.example",
        "sat"
      )
    ).rejects.toThrow(/colliding quote ID/i);

    // Calling removeOutgoingInvoiceFromHistory must NEVER delete the incoming mint quote or its privKey
    await walletStore.removeOutgoingInvoiceFromHistory("shared-q");
    const storedMint = await cashuDb.paymentHistory.get("mint:shared-q");
    expect(storedMint?.privKey).toBe("bb".repeat(32));
  });

  it("deducts burned swap fees from UNPAID NWC refund to block fee-griefing allowance drain", async () => {
    const nwcStore = useNWCStore();
    const walletStore = useWalletStore();
    const mintsStore = useMintsStore();
    const proofsStore = useProofsStore();

    mintsStore.activeUnit = "sat";
    mintsStore.activeMintUrl = "https://mint.example";
    mintsStore.mints = [
      {
        url: "https://mint.example",
        keys: [],
        keysets: [{ id: "00aa", unit: "sat", active: true }],
      } as any,
    ];
    await proofsStore.addProofs([
      {
        id: "00aa",
        amount: 1000,
        secret: "nwc-fee-grief-proof",
        C: "02" + "11".repeat(32),
      },
    ]);
    mintsStore.activeProofs = await proofsStore.getProofs();

    const conn = {
      walletPublicKey: "1".repeat(64),
      walletPrivateKey: "2".repeat(64),
      connectionSecret: "3".repeat(64),
      connectionPublicKey: "4".repeat(64),
      allowanceLeft: 600,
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
    vi.spyOn(walletStore, "mintWallet").mockResolvedValue(fakeMintWallet);
    vi.spyOn(walletStore, "meltQuoteBolt11").mockResolvedValue({
      quote: "q-unroutable",
      amount: 500,
      fee_reserve: 10,
      state: MeltQuoteState.UNPAID,
    } as any);
    vi.spyOn(walletStore, "meltBolt11").mockImplementation(async () => {
      // Simulate swap burning 5 sats of input fees before melt fails UNPAID
      await proofsStore.removeProofs([
        {
          id: "00aa",
          amount: 1000,
          secret: "nwc-fee-grief-proof",
          C: "02" + "11".repeat(32),
        },
      ]);
      await proofsStore.addProofs([
        {
          id: "00aa",
          amount: 995,
          secret: "nwc-post-swap-proof",
          C: "02" + "22".repeat(32),
        },
      ]);
      throw new Error("no route");
    });

    const nowSec = Math.floor(Date.now() / 1000);
    const words: number[] = [];
    for (let i = 6; i >= 0; i--) {
      words.push(Math.floor(nowSec / 32 ** i) & 31);
    }
    words.push(1, 1, 20, ...bech32.toWords(new Uint8Array(32).fill(6)));
    for (let i = 0; i < 104; i++) words.push(0);
    const validInvoice = bech32.encode("lnbc5u", words, 1023);

    const resp = await nwcStore.handlePayInvoice(
      { method: "pay_invoice", params: { invoice: validInvoice } },
      conn
    );
    expect("error" in resp).toBe(true);
    // 5 sats burned during swap must be deducted from allowance (600 - 5 = 595)
    expect(nwcStore.connections[0].allowanceLeft).toBe(595);
  });
});
