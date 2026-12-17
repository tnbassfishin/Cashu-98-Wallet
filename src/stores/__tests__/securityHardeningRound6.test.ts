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
  VAULT_ENVELOPE_FRESH_KEY,
  VAULT_ENVELOPE_KEY,
  VAULT_REVISION_KEY,
  VAULT_STORAGE_KEY,
} from "../vault";
import {
  beginCriticalWalletWrite,
  endCriticalWalletWrite,
} from "../vaultState";
import { usePaymentHistoryStore } from "../paymentHistory";
import { useP2PKStore } from "../p2pk";
import { useProofsStore } from "../proofs";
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

  it("restores proofs on unlockVault via atomic Dexie meta flag even if localStorage quota fails on VAULT_DEXIE_SCRUBBED_KEY", async () => {
    localStorage.setItem(
      "cashu.mnemonic",
      "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about"
    );
    await cashuDb.proofs.put({
      id: "00cc",
      amount: 64,
      secret: "atomic-meta-secret",
      C: "02" + "33".repeat(32),
      reserved: false,
    } as any);

    const vault = useVaultStore();
    await vault.enableVault("round10-atomic-meta");
    await vault.syncVault();

    const origSetItem = localStorage.setItem.bind(localStorage);
    const setItemSpy = vi
      .spyOn(localStorage, "setItem")
      .mockImplementation((k: string, v: string) => {
        if (k === VAULT_DEXIE_SCRUBBED_KEY) {
          throw new Error("QuotaExceededError");
        }
        return origSetItem(k, v);
      });

    try {
      await vault.lockVault();
      expect(await cashuDb.proofs.count()).toBe(0);
      expect(localStorage.getItem(VAULT_DEXIE_SCRUBBED_KEY)).toBeNull();
      expect((await cashuDb.vault.get("meta"))?.dexieScrubbed).toBe(true);
    } finally {
      setItemSpy.mockRestore();
    }

    await vault.unlockVault("round10-atomic-meta");
    expect(vault.locked).toBe(false);
    expect(await cashuDb.proofs.count()).toBe(1);
    expect((await cashuDb.vault.get("meta"))?.dexieScrubbed).toBe(false);
  });

  it("rejects enableVault when already enabled/locked and makes duplicate unlockVault a no-op", async () => {
    localStorage.setItem(
      "cashu.mnemonic",
      "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about"
    );
    const vault = useVaultStore();
    await vault.enableVault("round10-guards");
    await expect(vault.enableVault("round10-other-pass")).rejects.toThrow(
      /already enabled/i
    );
    await vault.lockVault();
    await expect(vault.enableVault("round10-other-pass")).rejects.toThrow(
      /already enabled/i
    );

    await vault.unlockVault("round10-guards");
    const wallet = useWalletStore();
    wallet.mnemonic = "zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo wrong";
    // Second unlockVault while already unlocked must NOT overwrite live Pinia state
    await vault.unlockVault("round10-guards");
    expect(wallet.mnemonic).toBe(
      "zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo wrong"
    );
  });

  it("clears historyTokens/paymentHistory in RAM on lock and reloads proofsStore when Dexie was not scrubbed", async () => {
    localStorage.setItem(
      "cashu.mnemonic",
      "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about"
    );
    await cashuDb.proofs.put({
      id: "00dd",
      amount: 128,
      secret: "unscrubbed-reload-secret",
      C: "02" + "44".repeat(32),
      reserved: false,
    } as any);
    const proofsStore = useProofsStore();
    proofsStore.proofs = await proofsStore.getProofs();
    const tokensStore = useTokensStore();
    tokensStore.historyTokens = [
      {
        id: "t1",
        status: "pending",
        amount: -10,
        date: new Date().toISOString(),
        token: "cashuB_secret_bearer",
        mint: "https://mint.example",
        unit: "sat",
      },
    ];
    const paymentHistoryStore = usePaymentHistoryStore();
    paymentHistoryStore.paymentHistory = [
      {
        id: "p1",
        direction: "mint",
        quote: "q1",
        method: PaymentMethod.Bolt11,
        amount: 10,
        request: "lnbc1...",
        memo: "",
        date: new Date().toISOString(),
        status: "pending",
        mint: "https://mint.example",
        unit: "sat",
        privKey: "aa".repeat(32),
      },
    ];

    const vault = useVaultStore();
    await vault.enableVault("round10-ram-clear");
    // Simulate skipped Dexie scrub by clearing VAULT_ENVELOPE_FRESH_KEY after lock snapshot
    const origSetItem = localStorage.setItem.bind(localStorage);
    const setItemSpy = vi
      .spyOn(localStorage, "setItem")
      .mockImplementation((k: string, v: string) => {
        if (k === VAULT_ENVELOPE_FRESH_KEY) {
          throw new Error("QuotaExceededError");
        }
        return origSetItem(k, v);
      });
    localStorage.removeItem(VAULT_ENVELOPE_FRESH_KEY);
    try {
      await vault.lockVault();
    } finally {
      setItemSpy.mockRestore();
    }

    // Even when Dexie scrub is skipped, RAM secrets must be cleared
    expect(tokensStore.historyTokens).toEqual([]);
    expect(paymentHistoryStore.paymentHistory).toEqual([]);
    expect(proofsStore.proofs).toEqual([]);
    // Dexie still holds the proof
    expect(await cashuDb.proofs.count()).toBe(1);

    // Unlocking must reload proofsStore.proofs even though dexieWasScrubbed is false
    await vault.unlockVault("round10-ram-clear");
    expect(proofsStore.proofs).toHaveLength(1);
    expect(proofsStore.proofs[0].amount).toBe(128);
  });

  it("preserves encrypted vault envelope on disableVault if plaintext localStorage write fails quota", async () => {
    localStorage.setItem(
      "cashu.mnemonic",
      "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about"
    );
    const vault = useVaultStore();
    await vault.enableVault("round10-disable-quota");
    await vault.lockVault();

    const origSetItem = localStorage.setItem.bind(localStorage);
    const setItemSpy = vi
      .spyOn(localStorage, "setItem")
      .mockImplementation((k: string, v: string) => {
        if (k === "cashu.mnemonic") {
          throw new Error("QuotaExceededError");
        }
        return origSetItem(k, v);
      });

    try {
      await expect(vault.disableVault("round10-disable-quota")).rejects.toThrow(
        /QuotaExceededError/i
      );
      expect(vault.enabled).toBe(true);
      expect(localStorage.getItem(VAULT_ENABLED_KEY)).toBe("true");
      expect((await cashuDb.vault.get("primary"))?.envelope).toBeTruthy();
    } finally {
      setItemSpy.mockRestore();
    }
  });

  it("binds v3 vault envelope header via AES-GCM AAD and rejects version downgrade tampering", async () => {
    localStorage.setItem(
      "cashu.mnemonic",
      "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about"
    );
    const vault = useVaultStore();
    await vault.enableVault("round11-aad-check");
    await vault.lockVault();

    const raw = localStorage.getItem(VAULT_ENVELOPE_KEY);
    expect(raw).toBeTruthy();
    const parsed = JSON.parse(raw!);
    expect(parsed.version).toBe(3);

    // Tamper version 3 -> 1: AES-GCM AAD mismatch must reject decryption
    const tampered = JSON.stringify({ ...parsed, version: 1 });
    localStorage.setItem(VAULT_ENVELOPE_KEY, tampered);
    await expect(vault.unlockVault("round11-aad-check")).rejects.toThrow();

    // Restore original untampered v3 envelope -> unlocks cleanly
    localStorage.setItem(VAULT_ENVELOPE_KEY, raw!);
    await vault.unlockVault("round11-aad-check");
    expect(vault.locked).toBe(false);
  });

  it("scrubs VueUse-flushed plaintext localStorage even when syncVault fails", async () => {
    localStorage.setItem(
      "cashu.mnemonic",
      "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about"
    );
    const vault = useVaultStore();
    await vault.enableVault("round11-sync-scrub");
    await vault.syncVault();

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
      // Simulate plaintext written to localStorage before sync fails
      origSetItem(
        "cashu.mnemonic",
        "zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo wrong"
      );
      await expect(vault.syncVault()).rejects.toThrow(/Could not persist/i);
      expect(localStorage.getItem("cashu.mnemonic")).toBeNull();
    } finally {
      dexiePutSpy.mockRestore();
      setItemSpy.mockRestore();
    }
  });

  it("refuses unlocked disableVault while critical wallet write is active and persists live secrets cleanly once idle", async () => {
    localStorage.setItem(
      "cashu.mnemonic",
      "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about"
    );
    const vault = useVaultStore();
    await vault.enableVault("round11-disable-barrier");

    beginCriticalWalletWrite();
    let disableDone = false;
    const disablePromise = vault
      .disableVault("round11-disable-barrier")
      .then(() => {
        disableDone = true;
      });
    await new Promise((r) => setTimeout(r, 30));
    expect(disableDone).toBe(false);
    endCriticalWalletWrite();
    await disablePromise;

    expect(disableDone).toBe(true);
    expect(vault.enabled).toBe(false);
    expect(localStorage.getItem("cashu.mnemonic")).toContain("abandon");
  });

  it("prefers newer Dexie envelope revision over stale localStorage envelope on unlock", async () => {
    localStorage.setItem(
      "cashu.mnemonic",
      "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about"
    );
    const vault = useVaultStore();
    await vault.enableVault("round12-rev-test");
    await vault.syncVault();
    const staleLsEnvelope = localStorage.getItem(VAULT_ENVELOPE_KEY)!;
    const staleLsRev = localStorage.getItem(VAULT_REVISION_KEY)!;
    expect(staleLsEnvelope).toBeTruthy();

    // Update mnemonic and sync a newer revision to both Dexie and localStorage
    const wallet = useWalletStore();
    wallet.mnemonic = "zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo wrong";
    await vault.syncVault();
    await vault.lockVault();

    // Simulate split-brain crash where localStorage kept the older envelope/revision
    // while Dexie committed the newer revision
    localStorage.setItem(VAULT_ENVELOPE_KEY, staleLsEnvelope);
    localStorage.setItem(VAULT_REVISION_KEY, staleLsRev);

    await vault.unlockVault("round12-rev-test");
    expect(wallet.mnemonic).toBe(
      "zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo wrong"
    );
  });

  it("aborts enableVault cleanly when pagehide fires during PBKDF2", async () => {
    localStorage.setItem(
      "cashu.mnemonic",
      "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about"
    );
    const vault = useVaultStore();
    vault.registerLifecycleHooks();

    const enablePromise = vault.enableVault("round12-enable-pagehide");
    window.dispatchEvent(new Event("pagehide"));
    await enablePromise;

    expect(vault.enabled).toBe(false);
    expect(localStorage.getItem(VAULT_ENABLED_KEY)).toBeNull();
  });

  it("skips startup Dexie scrub in a locked tab when another unlocked tab holds the Web Lock", async () => {
    localStorage.setItem(
      "cashu.mnemonic",
      "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about"
    );
    await cashuDb.proofs.put({
      id: "00ee",
      amount: 42,
      secret: "cross-tab-proof",
      C: "02" + "55".repeat(32),
      reserved: false,
    } as any);

    const vault = useVaultStore();
    await vault.enableVault("round13-cross-tab");
    await vault.lockVault();
    // Simulate Tab 1 currently unlocked (Dexie populated, envelope fresh, not scrubbed)
    await vault.unlockVault("round13-cross-tab");
    expect(await cashuDb.proofs.count()).toBe(1);
    expect(localStorage.getItem(VAULT_ENVELOPE_FRESH_KEY)).toBe("true");
    expect(localStorage.getItem(VAULT_DEXIE_SCRUBBED_KEY)).toBeNull();

    // Simulate Tab 2 booting locked (no cachedVaultKey in its realm -> simulate by
    // mocking navigator.locks where another tab holds the shared lock, so exclusive
    // ifAvailable returns null).
    const origLocks = (navigator as any).locks;
    const mockRequest = vi.fn(
      async (_name: string, options: any, cb: (lock: any) => Promise<void>) => {
        if (options?.ifAvailable) {
          return cb(null);
        }
        return cb({ name: _name, mode: options?.mode });
      }
    );
    Object.defineProperty(navigator, "locks", {
      value: { request: mockRequest },
      configurable: true,
    });
    try {
      // Lock Tab 1's key locally without scrubbing to simulate Tab 2's fresh realm
      await vault.lockVault();
      // Re-populate proof and clear scrubbed flag as if Tab 1 is still unlocked
      await cashuDb.proofs.put({
        id: "00ee",
        amount: 42,
        secret: "cross-tab-proof",
        C: "02" + "55".repeat(32),
        reserved: false,
      } as any);
      localStorage.removeItem(VAULT_DEXIE_SCRUBBED_KEY);
      await cashuDb.vault.put({ id: "meta", dexieScrubbed: false });

      // Mount fresh Pinia store (simulating Tab 2 startup)
      setActivePinia(createPinia());
      const tab2Vault = useVaultStore();
      expect(tab2Vault.enabled).toBe(true);
      expect(tab2Vault.locked).toBe(true);
      await new Promise((r) => setTimeout(r, 25));

      expect(mockRequest).toHaveBeenCalled();
      expect(await cashuDb.proofs.count()).toBe(1);
      expect(localStorage.getItem(VAULT_DEXIE_SCRUBBED_KEY)).toBeNull();

      // pagehide in locked Tab 2 must ALSO not wipe Tab 1's shared Dexie proofs
      window.dispatchEvent(new Event("pagehide"));
      await new Promise((r) => setTimeout(r, 25));
      expect(await cashuDb.proofs.count()).toBe(1);
      expect(localStorage.getItem(VAULT_DEXIE_SCRUBBED_KEY)).toBeNull();

      // unlockVault in Tab 2 must refuse while Tab 1 holds the exclusive session lock
      await expect(tab2Vault.unlockVault("round13-cross-tab")).rejects.toThrow(
        /another tab/i
      );
      expect(tab2Vault.locked).toBe(true);
    } finally {
      Object.defineProperty(navigator, "locks", {
        value: origLocks,
        configurable: true,
      });
    }
  });

  it("does not wipe restored plaintext localStorage in lockVault when VAULT_ENABLED_KEY was already removed", async () => {
    localStorage.setItem(
      "cashu.mnemonic",
      "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about"
    );
    const vault = useVaultStore();
    await vault.enableVault("round14-cross-tab-disable");
    // Simulate another tab disabling the vault and restoring plaintext mnemonic
    localStorage.removeItem(VAULT_ENABLED_KEY);
    localStorage.setItem(
      "cashu.mnemonic",
      "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about"
    );

    await vault.lockVault();
    expect(vault.enabled).toBe(false);
    expect(vault.locked).toBe(false);
    expect(localStorage.getItem("cashu.mnemonic")).toContain("abandon");
  });

  it("does not scrub restored plaintext localStorage on pagehide after cross-tab disable", async () => {
    localStorage.setItem(
      "cashu.mnemonic",
      "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about"
    );
    const vault = useVaultStore();
    await vault.enableVault("round15-stale-pagehide");
    // Simulate another tab disabling the vault in storage while this tab still has vault.enabled=true
    localStorage.removeItem(VAULT_ENABLED_KEY);
    localStorage.setItem(
      "cashu.mnemonic",
      "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about"
    );

    window.dispatchEvent(new Event("pagehide"));
    await new Promise((r) => setTimeout(r, 25));

    expect(vault.enabled).toBe(false);
    expect(vault.locked).toBe(false);
    expect(localStorage.getItem("cashu.mnemonic")).toContain("abandon");
  });

  it("preserves pre-existing localStorage P2PKKeys during enableVault even when Pinia default is empty []", async () => {
    const p2pkStore = useP2PKStore();
    expect(p2pkStore.p2pkKeys).toEqual([]);
    // Simulate another tab having written a P2PK key into localStorage before enableVault
    const savedKeys = [
      {
        publicKey: "02" + "aa".repeat(32),
        privateKey: "bb".repeat(32),
        used: false,
        usedCount: 0,
      },
    ];
    localStorage.setItem("cashu.P2PKKeys", JSON.stringify(savedKeys));
    localStorage.setItem(
      "cashu.mnemonic",
      "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about"
    );

    const vault = useVaultStore();
    await vault.enableVault("round16-p2pk-preserve");
    expect(p2pkStore.p2pkKeys).toHaveLength(1);
    expect(p2pkStore.p2pkKeys[0].privateKey).toBe("bb".repeat(32));

    // Lock and unlock to prove the key survived inside the encrypted vault envelope
    await vault.lockVault();
    expect(p2pkStore.p2pkKeys).toEqual([]);
    await vault.unlockVault("round16-p2pk-preserve");
    expect(p2pkStore.p2pkKeys).toHaveLength(1);
    expect(p2pkStore.p2pkKeys[0].privateKey).toBe("bb".repeat(32));
  });

  it("hydrates existing localStorage mnemonic in initializeMnemonic instead of overwriting with a new seed", () => {
    const wallet = useWalletStore();
    expect(wallet.mnemonic).toBe("");
    const realSeed =
      "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
    localStorage.setItem("cashu.mnemonic", realSeed);

    const result = wallet.initializeMnemonic();
    expect(result).toBe(realSeed);
    expect(wallet.mnemonic).toBe(realSeed);
    expect(localStorage.getItem("cashu.mnemonic")).toBe(realSeed);
  });
});
