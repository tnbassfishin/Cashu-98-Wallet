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
  VAULT_DEXIE_SCRUBBED_KEY,
  VAULT_ENABLED_KEY,
  VAULT_ENVELOPE_KEY,
  VAULT_STORAGE_KEY,
} from "../vault";
import { usePaymentHistoryStore } from "../paymentHistory";
import { useTokensStore } from "../tokens";
import { useTransactionWorkerStore } from "../transactionWorker";
import { useWalletStore } from "../wallet";
import { useUiStore } from "../ui";
import { cashuDb } from "../dexie";
import { PaymentMethod } from "../walletTypes";

describe("Multi-Model Security Hardening Round 6", () => {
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

  it("blocks deleteOldPaidPayments, migrateLegacyInvoiceHistoryFromLocalStorage, tokens writes, and worker dispatch while locked", async () => {
    localStorage.setItem(
      "cashu.mnemonic",
      "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about"
    );
    const vault = useVaultStore();
    await vault.enableVault("round6-lock-guards");
    await vault.lockVault();
    expect(vault.locked).toBe(true);

    const historyStore = usePaymentHistoryStore();
    const tokensStore = useTokensStore();
    const workerStore = useTransactionWorkerStore();

    await expect(historyStore.deleteOldPaidPayments(10)).rejects.toThrow(
      /locked/i
    );
    await expect(
      historyStore.migrateLegacyInvoiceHistoryFromLocalStorage()
    ).rejects.toThrow(/locked/i);
    await expect(
      tokensStore.splitHistoryToken(
        "tok",
        { amount: 1, token: "s" },
        { amount: 1, token: "u" }
      )
    ).rejects.toThrow(/locked/i);
    await expect(
      tokensStore.migrateHistoryTokensFromLocalStorage()
    ).rejects.toThrow(/locked/i);

    workerStore.startTransactionWorker(true);
    expect(workerStore.transactionWorkerRunning).toBe(false);
  });

  it("clears in-memory secrets and stops background workers on pagehide", async () => {
    localStorage.setItem(
      "cashu.mnemonic",
      "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about"
    );
    const vault = useVaultStore();
    await vault.enableVault("round6-pagehide-ram");

    const walletStore = useWalletStore();
    const workerStore = useTransactionWorkerStore();
    workerStore.startTransactionWorker(true);
    expect(walletStore.mnemonic).toContain("abandon");
    expect(workerStore.transactionWorkerRunning).toBe(true);

    window.dispatchEvent(new Event("pagehide"));
    await new Promise((r) => setTimeout(r, 25));

    expect(vault.locked).toBe(true);
    expect(walletStore.mnemonic).toBe("");
    expect(workerStore.transactionWorkerRunning).toBe(false);
  });

  it("rejects mismatched quote IDs in transactionWorker.persistCheckedMintQuote", async () => {
    const workerStore = useTransactionWorkerStore();
    await expect(
      workerStore.persistCheckedMintQuote(
        {
          queueEntry: {
            quote: "q-expected",
            addedAt: Date.now(),
            lastChecked: 0,
            checkCount: 0,
          },
          invoice: { quote: "q-expected", mint: "https://evil.example" },
        } as any,
        { quote: "q-victim", state: "ISSUED" },
        PaymentMethod.Bolt12,
        { invoiceData: {} }
      )
    ).rejects.toThrow(/mismatched quote ID/i);
  });

  it("preserves vault envelope if Dexie restore fails during unlockVault or disableVault", async () => {
    localStorage.setItem(
      "cashu.mnemonic",
      "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about"
    );
    await cashuDb.proofs.put({
      id: "00aa",
      amount: 16,
      secret: "restore-fail-secret",
      C: "02" + "11".repeat(32),
      reserved: false,
    } as any);

    const vault = useVaultStore();
    await vault.enableVault("round6-restore-fail");
    await vault.lockVault();
    expect(localStorage.getItem(VAULT_DEXIE_SCRUBBED_KEY)).toBe("true");
    const envelopeBefore = localStorage.getItem(VAULT_ENVELOPE_KEY);
    expect(envelopeBefore).toBeTruthy();

    // Simulate transient IndexedDB failure on restore
    const txSpy = vi
      .spyOn(cashuDb, "transaction")
      .mockRejectedValueOnce(new Error("QuotaExceededError"));

    await expect(vault.unlockVault("round6-restore-fail")).rejects.toThrow(
      /QuotaExceededError/i
    );
    expect(vault.locked).toBe(true);
    expect(useWalletStore().mnemonic).toBe("");
    expect(localStorage.getItem(VAULT_DEXIE_SCRUBBED_KEY)).toBe("true");
    expect(localStorage.getItem(VAULT_ENVELOPE_KEY)).toBe(envelopeBefore);

    // Same fail-closed preservation on disableVault
    txSpy.mockRejectedValueOnce(new Error("AbortError"));
    await expect(vault.disableVault("round6-restore-fail")).rejects.toThrow(
      /AbortError/i
    );
    expect(vault.enabled).toBe(true);
    expect(vault.locked).toBe(true);
    expect(localStorage.getItem(VAULT_ENVELOPE_KEY)).toBe(envelopeBefore);

    // Retry once IndexedDB recovers -> unlocks and restores proof cleanly
    txSpy.mockRestore();
    await vault.unlockVault("round6-restore-fail");
    expect(vault.locked).toBe(false);
    expect(await cashuDb.proofs.count()).toBe(1);
  });

  it("preserves existing localStorage vault envelope when both Dexie and localStorage writes fail", async () => {
    localStorage.setItem(
      "cashu.mnemonic",
      "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about"
    );
    const vault = useVaultStore();
    await vault.enableVault("round8-quota-preserve");
    await vault.syncVault();
    const envelopeBefore = localStorage.getItem(VAULT_ENVELOPE_KEY);
    expect(envelopeBefore).toBeTruthy();

    const dexiePutSpy = vi
      .spyOn(cashuDb.vault, "put")
      .mockRejectedValue(new Error("QuotaExceededError"));
    const origSetItem = localStorage.setItem.bind(localStorage);
    const setItemSpy = vi
      .spyOn(localStorage, "setItem")
      .mockImplementation((k: string, v: string) => {
        if (k === VAULT_ENVELOPE_KEY) {
          throw new Error("QuotaExceededError");
        }
        return origSetItem(k, v);
      });

    try {
      await expect(vault.syncVault()).rejects.toThrow(/Could not persist/i);
      // Existing encrypted vault envelope must still be intact!
      expect(localStorage.getItem(VAULT_ENVELOPE_KEY)).toBe(envelopeBefore);
    } finally {
      dexiePutSpy.mockRestore();
      setItemSpy.mockRestore();
    }
  });

  it("frees old localStorage envelope quota when switching pointer to dexie", async () => {
    localStorage.setItem(
      "cashu.mnemonic",
      "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about"
    );
    const vault = useVaultStore();
    await vault.enableVault("round9-dexie-fallback");
    await vault.syncVault();
    expect(localStorage.getItem(VAULT_ENVELOPE_KEY)).toBeTruthy();

    const origSetItem = localStorage.setItem.bind(localStorage);
    const setItemSpy = vi
      .spyOn(localStorage, "setItem")
      .mockImplementation((k: string, v: string) => {
        if (k === VAULT_ENVELOPE_KEY) {
          throw new Error("QuotaExceededError");
        }
        // Fail VAULT_STORAGE_KEY while old VAULT_ENVELOPE_KEY still occupies quota
        if (
          k === VAULT_STORAGE_KEY &&
          localStorage.getItem(VAULT_ENVELOPE_KEY) !== null
        ) {
          throw new Error("QuotaExceededError");
        }
        return origSetItem(k, v);
      });

    try {
      await vault.syncVault();
      expect(localStorage.getItem(VAULT_STORAGE_KEY)).toBe("dexie");
      expect(localStorage.getItem(VAULT_ENVELOPE_KEY)).toBeNull();
    } finally {
      setItemSpy.mockRestore();
    }
  });

  it("aborts disableVault cleanly without deleting vault envelope if pagehide fires mid-PBKDF2", async () => {
    localStorage.setItem(
      "cashu.mnemonic",
      "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about"
    );
    await cashuDb.proofs.put({
      id: "00bb",
      amount: 32,
      secret: "disable-pagehide-secret",
      C: "02" + "22".repeat(32),
      reserved: false,
    } as any);

    const vault = useVaultStore();
    await vault.enableVault("round9-disable-pagehide");
    await vault.lockVault();
    const envelopeBefore = localStorage.getItem(VAULT_ENVELOPE_KEY);
    expect(envelopeBefore).toBeTruthy();

    const disablePromise = vault.disableVault("round9-disable-pagehide");
    window.dispatchEvent(new Event("pagehide"));
    await disablePromise;

    expect(vault.enabled).toBe(true);
    expect(vault.locked).toBe(true);
    expect(localStorage.getItem(VAULT_ENABLED_KEY)).toBe("true");
    expect(localStorage.getItem(VAULT_ENVELOPE_KEY)).toBe(envelopeBefore);
    expect(await cashuDb.proofs.count()).toBe(0);
  });
});
