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
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { generateMnemonic } from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english.js";
import { useWalletStore } from "../wallet";
import { useMintsStore, MAX_KEYSETS_PER_MINT } from "../mints";
import { useProofsStore } from "../proofs";
import { useVaultStore, VAULT_ENVELOPE_KEY, VAULT_ENABLED_KEY } from "../vault";
import { useUiStore } from "../ui";

describe("Security Hardening Pass 12", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    localStorage.clear();
    vi.restoreAllMocks();
    vi.spyOn(useUiStore(), "vibrate").mockResolvedValue(undefined as any);
  });

  it("refuses to generate a new plaintext mnemonic while the encrypted vault is locked", () => {
    const vaultStore = useVaultStore();
    const walletStore = useWalletStore();
    const mintsStore = useMintsStore();

    vaultStore.enabled = true;
    vaultStore.locked = true;
    walletStore.mnemonic = "";

    const result = walletStore.initializeMnemonic();
    expect(result).toBe("");
    expect(walletStore.mnemonic).toBe("");

    const mint = {
      url: "https://mint.example",
      keys: [],
      keysets: [],
      nickname: "",
      info: undefined,
    } as any;
    mintsStore.mints = [mint];

    expect(() =>
      walletStore.createWalletInstance(mint, mint.url, "sat")
    ).toThrow(/locked/i);
    expect(walletStore.mnemonic).toBe("");
  });

  it("validates BIP-39 mnemonics and resets keyset counters in setMnemonicFromUser", () => {
    const walletStore = useWalletStore();
    walletStore.mnemonic = generateMnemonic(wordlist);
    walletStore.keysetCounters = [{ id: "00ad268c4d1f5826", counter: 42 }];

    expect(() =>
      walletStore.setMnemonicFromUser("not a valid mnemonic phrase")
    ).toThrow(/Invalid BIP-39 mnemonic/i);
    expect(walletStore.keysetCounters).toHaveLength(1);

    const nextMnemonic = generateMnemonic(wordlist);
    walletStore.setMnemonicFromUser(`  ${nextMnemonic.toUpperCase()}  `);
    expect(walletStore.mnemonic).toBe(nextMnemonic);
    expect(walletStore.keysetCounters).toEqual([]);
  });

  it("enforces BIP-32 counter bounds in syncCounterToStorage, increaseKeysetCounter, and retry handler", async () => {
    const walletStore = useWalletStore();
    const id = "00ad268c4d1f5826";

    expect(() => walletStore.syncCounterToStorage(id, -1)).toThrow(RangeError);
    expect(() => walletStore.syncCounterToStorage(id, 0x80000000)).toThrow(
      RangeError
    );
    expect(() => walletStore.syncCounterToStorage(id, 1.5)).toThrow(RangeError);

    walletStore.syncCounterToStorage(id, 0x7ffffffa);
    await expect(walletStore.increaseKeysetCounter(id, 0)).rejects.toThrow(
      RangeError
    );
    await expect(walletStore.increaseKeysetCounter(id, 10)).rejects.toThrow(
      RangeError
    );

    const handled = await walletStore.handleOutputsHaveAlreadyBeenSignedError(
      id,
      new Error("outputs have already been signed"),
      false
    );
    expect(handled).toBe(false);
    expect(walletStore.keysetCounter(id)).toBe(0x7ffffffa);
  });

  it("rejects proofs with unknown keyset IDs in serializeProofs", () => {
    const mintsStore = useMintsStore();
    const proofsStore = useProofsStore();

    mintsStore.mints = [
      {
        url: "https://mint-a.example",
        keys: [],
        keysets: [{ id: "00knownkeyset0001", unit: "sat", active: true }],
        nickname: "",
      } as any,
    ];

    expect(() =>
      proofsStore.serializeProofs([
        {
          id: "00knownkeyset0001",
          amount: 10,
          secret: "s1",
          C: "02" + "11".repeat(32),
        },
        {
          id: "00unknownkeyset02",
          amount: 5,
          secret: "s2",
          C: "02" + "22".repeat(32),
        },
      ])
    ).toThrow(/unknown keyset/i);
  });

  it("guards lnurlPaySecond against re-entrancy, unsafe integer amounts, and non-object JSON", async () => {
    const walletStore = useWalletStore();
    const mintsStore = useMintsStore();
    mintsStore.activeUnit = "sat";

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue({
      ok: true,
      json: async () => null,
    } as any);

    walletStore.payInvoiceData.lnurlpay = {
      tag: "payRequest",
      callback: "https://lnurl.example/callback",
      minSendable: 1000,
      maxSendable: 10_000_000,
      metadata: '[["text/plain","test"]]',
    } as any;
    walletStore.payInvoiceData.input.amount = 10;

    // Re-entrancy blocked
    walletStore.payInvoiceData.blocking = true;
    await walletStore.lnurlPaySecond();
    expect(fetchSpy).not.toHaveBeenCalled();

    // Non-object JSON safely handled and blocking flag released
    walletStore.payInvoiceData.blocking = false;
    await walletStore.lnurlPaySecond();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(walletStore.payInvoiceData.blocking).toBe(false);

    // Unsafe integer amount rejected before fetch
    fetchSpy.mockClear();
    walletStore.payInvoiceData.input.amount = Number.MAX_SAFE_INTEGER;
    await walletStore.lnurlPaySecond();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(walletStore.payInvoiceData.blocking).toBe(false);
  });

  it("drains in-flight vault sync before clearing envelopes on resetVaultStateForRestore", async () => {
    const vaultStore = useVaultStore();
    localStorage.setItem(VAULT_ENABLED_KEY, "true");
    localStorage.setItem(
      VAULT_ENVELOPE_KEY,
      '{"format":"cashu-encrypted-vault"}'
    );
    vaultStore.enabled = true;
    vaultStore.locked = false;

    await vaultStore.resetVaultStateForRestore();
    expect(vaultStore.enabled).toBe(false);
    expect(vaultStore.locked).toBe(false);
    expect(localStorage.getItem(VAULT_ENVELOPE_KEY)).toBeNull();
    expect(localStorage.getItem(VAULT_ENABLED_KEY)).toBeNull();
  });

  it("removes external Google Fonts origins from index.html CSP and keeps MAX_KEYSETS_PER_MINT exported", () => {
    const html = readFileSync(
      resolve(__dirname, "../../../index.html"),
      "utf8"
    );
    expect(html).not.toContain("fonts.googleapis.com");
    expect(html).not.toContain("fonts.gstatic.com");
    expect(MAX_KEYSETS_PER_MINT).toBe(256);
  });
});
