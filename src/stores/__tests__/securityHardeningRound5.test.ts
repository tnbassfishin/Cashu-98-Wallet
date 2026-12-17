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

import { useVaultStore, VAULT_ENVELOPE_FRESH_KEY } from "../vault";
import {
  beginCriticalWalletWrite,
  endCriticalWalletWrite,
  waitForCriticalWalletWrites,
} from "../vaultState";
import { usePaymentHistoryStore } from "../paymentHistory";
import { useProofsStore } from "../proofs";
import { useTransactionWorkerStore } from "../transactionWorker";
import { useUiStore } from "../ui";
import { cashuDb } from "../dexie";
import { PaymentMethod } from "../walletTypes";

describe("Multi-Model Security Hardening Round 5", () => {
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

  it("refuses to lock and scrub the vault if a critical wallet write is still active after timeout", async () => {
    localStorage.setItem(
      "cashu.mnemonic",
      "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about"
    );
    await cashuDb.proofs.put({
      id: "00aa",
      amount: 32,
      secret: "in-flight-write-secret",
      C: "02" + "11".repeat(32),
      reserved: false,
    } as any);

    const vault = useVaultStore();
    await vault.enableVault("round5-critical-timeout");

    beginCriticalWalletWrite();
    try {
      expect(await waitForCriticalWalletWrites(15)).toBe(false);
      await expect(vault.lockVault(15)).rejects.toThrow(/still in progress/i);
      // Vault remains unlocked and proofs intact instead of scrubbing mid-write
      expect(vault.locked).toBe(false);
      expect(await cashuDb.proofs.count()).toBe(1);
    } finally {
      endCriticalWalletWrite();
    }

    // Once the critical write completes, lockVault succeeds cleanly
    await vault.lockVault(50);
    expect(vault.locked).toBe(true);
    expect(await cashuDb.proofs.count()).toBe(0);
  });

  it("blocks paymentHistory, proof reservation, and outgoing queue writes while vault is locked and dirties vault on quote upserts", async () => {
    localStorage.setItem(
      "cashu.mnemonic",
      "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about"
    );
    const vault = useVaultStore();
    await vault.enableVault("round5-history-lock");
    vi.spyOn(vault, "syncVault").mockImplementation(async () => {});

    const historyStore = usePaymentHistoryStore();
    const proofsStore = useProofsStore();
    const workerStore = useTransactionWorkerStore();

    // Unlocked quote upsert must mark vault envelope dirty
    expect(localStorage.getItem(VAULT_ENVELOPE_FRESH_KEY)).toBe("true");
    await historyStore.upsertMintQuote(
      { quote: "q-dirty-check", request: "lnbc1", state: "UNPAID" },
      PaymentMethod.Bolt11,
      "q-dirty-check"
    );
    expect(localStorage.getItem(VAULT_ENVELOPE_FRESH_KEY)).toBeNull();

    // Lock vault -> all secret/history/proof/queue writes fail closed
    await vault.lockVault();
    expect(vault.locked).toBe(true);

    await expect(
      historyStore.updatePayment("q-dirty-check", {
        meltChangeOutputData: [{ blindedMessage: { id: "00aa" } }],
      })
    ).rejects.toThrow(/locked/i);
    await expect(
      historyStore.upsertMeltQuote(
        { quote: "q-locked", state: "PAID" },
        PaymentMethod.Bolt11,
        "q-locked"
      )
    ).rejects.toThrow(/locked/i);
    await expect(
      proofsStore.setReserved([{ secret: "s1" }], false)
    ).rejects.toThrow(/locked/i);

    workerStore.addOutgoingInvoiceToChecker("q-locked-out", true);
    expect(workerStore.outgoingPayments).toEqual([]);
  });
});
