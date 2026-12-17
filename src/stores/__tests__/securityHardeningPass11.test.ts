import "fake-indexeddb/auto";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import { PaymentRequest, PaymentRequestTransportType } from "@cashu/cashu-ts";

vi.mock("vue-i18n", async (importOriginal) => ({
  ...(await importOriginal<typeof import("vue-i18n")>()),
  useI18n: () => ({ t: (key: string) => key }),
}));

vi.mock("src/js/notify", () => ({
  notifyApiError: vi.fn(),
  notifyError: vi.fn(),
  notifySuccess: vi.fn(),
  notifyWarning: vi.fn(),
  notify: vi.fn(),
}));

import { useWalletStore } from "src/stores/wallet";
import { isValidVerifiedMintKeys, useMintsStore } from "src/stores/mints";
import { useNWCStore } from "src/stores/nwc";
import { useVaultStore } from "src/stores/vault";
import { useTokensStore } from "src/stores/tokens";
import { useWorkersStore } from "src/stores/workers";
import { fetchAddressTxMetadata } from "src/js/onchain";
import { cashuDb } from "src/stores/dexie";

let MintAuditInfo: any;

beforeAll(async () => {
  (globalThis as any).windowMixin = {};
  MintAuditInfo = (await import("src/components/MintAuditInfo.vue")).default;
});

beforeEach(async () => {
  localStorage.clear();
  setActivePinia(createPinia());
  vi.clearAllMocks();
  await cashuDb.paymentHistory.clear();
  await cashuDb.ecashHistory.clear();
});

describe("Pass 11 Security Hardening", () => {
  describe("Finding 1: addOutgoingPendingInvoiceToHistory records quote.request over stale UI request", () => {
    it("prefers quote.request over stale payInvoiceData.input.request for NWC/swap deduplication", async () => {
      const wallet = useWalletStore();
      wallet.payInvoiceData.input.request = "lnbc1staleuiinvoice";

      await wallet.addOutgoingPendingInvoiceToHistory(
        {
          quote: "q-nwc-1",
          amount: 50,
          fee_reserve: 2,
          request: "lnbc50n1realnwcinvoice",
        },
        "https://mint.example",
        "sat"
      );

      expect(wallet.invoiceHistory[0].request).toBe("lnbc50n1realnwcinvoice");
    });
  });

  describe("Finding 2: /v1/keys keyset unit consistency & omission bypass protection", () => {
    it("rejects mint keys whose unit or input_fee_ppk conflicts with validated /v1/keysets metadata", () => {
      expect(
        isValidVerifiedMintKeys(
          {
            id: "009a1f293253e41e",
            unit: "usd",
            keys: { 1: "02" + "a".repeat(64) },
          },
          { id: "009a1f293253e41e", unit: "sat" }
        )
      ).toBe(false);

      expect(
        isValidVerifiedMintKeys(
          {
            id: "009a1f293253e41e",
            unit: "sat",
            input_fee_ppk: 500,
            keys: { 1: "02" + "a".repeat(64) },
          },
          { id: "009a1f293253e41e", unit: "sat", input_fee_ppk: 100 }
        )
      ).toBe(false);
    });
  });

  describe("Finding 3: decodeRequest strict Lightning Address & safe URI decoding", () => {
    it("does not probe arbitrary text or URLs containing @ as LNURL addresses", async () => {
      const wallet = useWalletStore();
      const lnurlSpy = vi
        .spyOn(wallet, "lnurlPayFirst")
        .mockResolvedValue(undefined);

      await wallet.decodeRequest("Contact me at alice@tracker.example please");
      await wallet.decodeRequest("https://user@evil.example/path");
      expect(lnurlSpy).not.toHaveBeenCalled();

      await wallet.decodeRequest("alice@example.com");
      expect(lnurlSpy).toHaveBeenCalledWith("alice@example.com");
    });

    it("handles malformed percent-encoding in bitcoin: URI without throwing URIError", async () => {
      const wallet = useWalletStore();
      await expect(
        wallet.decodeRequest("bitcoin:%ZZinvalid[bad]")
      ).resolves.toBeUndefined();
    });
  });

  describe("Finding 4: updateMint duplicate URL rejection & addMint rollback safety", () => {
    it("rejects renaming a mint to a URL that already exists and clears stale keys when URL changes", () => {
      const mints = useMintsStore();
      mints.mints = [
        {
          url: "https://mint-a.example",
          keys: [{ id: "k1" }] as any,
          keysets: [{ id: "k1", unit: "sat", active: true }] as any,
        },
        {
          url: "https://mint-b.example",
          keys: [],
          keysets: [],
        },
      ];

      expect(() =>
        mints.updateMint(mints.mints[0], {
          ...mints.mints[0],
          url: "https://mint-b.example",
        })
      ).toThrow(/already exists/i);

      mints.updateMint(mints.mints[0], {
        ...mints.mints[0],
        url: "https://mint-c.example",
      });
      expect(mints.mints[0].url).toBe("https://mint-c.example");
      expect(mints.mints[0].keys).toEqual([]);
      expect(mints.mints[0].keysets).toEqual([]);
    });

    it("deduplicates concurrent addMint calls for the same URL and returns the activated mint", async () => {
      const mints = useMintsStore();
      let resolveActivate!: () => void;
      vi.spyOn(mints, "activateMint").mockImplementation(async (mint) => {
        await new Promise<void>((resolve) => {
          resolveActivate = resolve;
        });
        mint.keysets = [{ id: "k1", unit: "sat", active: true }] as any;
      });
      vi.spyOn(mints, "triggerNostrBackup").mockResolvedValue();

      const first = mints.addMint({ url: "https://concurrent.mint" });
      const second = mints.addMint({ url: "https://concurrent.mint/" });
      resolveActivate();

      const [res1, res2] = await Promise.all([first, second]);
      expect(res1.keysets).toHaveLength(1);
      expect(res2.keysets).toHaveLength(1);
      expect(mints.mints).toHaveLength(1);
    });
  });

  describe("Finding 5: NWC refuses to start or generate keys while encrypted vault is locked", () => {
    it("skips generateNWCConnection when vault is locked", async () => {
      const vault = useVaultStore();
      vault.enabled = true;
      vault.locked = true;
      const nwc = useNWCStore();
      nwc.connections = [];
      const genSpy = vi.spyOn(nwc, "generateNWCConnection");

      await nwc.listenToNWCCommands();

      expect(genSpy).not.toHaveBeenCalled();
      expect(nwc.connections).toHaveLength(0);
    });
  });

  describe("Finding 6: onTokenPaid WebSocket connection counter & frame validation", () => {
    it("keeps activeWebsocketConnections at 1 until cleanup runs and ignores malformed frames", async () => {
      const wallet = useWalletStore();
      const mints = useMintsStore();
      mints.mints = [
        {
          url: "https://mint.example",
          keysets: [{ id: "00aa", unit: "sat", active: true }],
          info: {
            nuts: {
              17: {
                supported: [
                  {
                    method: "bolt11",
                    unit: "sat",
                    commands: ["proof_state"],
                  },
                ],
              },
            },
          },
        } as any,
      ];
      let capturedCallback: any;
      const unsubSpy = vi.fn();
      vi.spyOn(wallet, "mintWallet").mockResolvedValue({
        on: {
          proofStateUpdates: vi.fn(async (_proofs, cb) => {
            capturedCallback = cb;
            return unsubSpy;
          }),
        },
      } as any);
      const tokenMod = (await import("src/js/token")).default;
      vi.spyOn(tokenMod, "decodeFull").mockResolvedValue({
        mint: "https://mint.example",
        unit: "sat",
        proofs: [{ id: "00aa", amount: 10, secret: "s1", C: "02aa" }],
      } as any);
      const checkSpy = vi
        .spyOn(wallet, "checkTokenSpendable")
        .mockResolvedValue(true);

      await wallet.onTokenPaid({
        id: "h1",
        token: "cashuB_ws_counter_test",
        amount: -10,
        mint: "https://mint.example",
        unit: "sat",
        status: "pending",
        date: "",
      });

      expect(wallet.activeWebsocketConnections).toBe(1);
      // Malformed null frame must be ignored safely
      await capturedCallback(null);
      expect(checkSpy).not.toHaveBeenCalled();
      expect(wallet.activeWebsocketConnections).toBe(1);

      await capturedCallback({ state: "SPENT" });
      expect(checkSpy).toHaveBeenCalledWith(expect.any(Object), false);
      expect(unsubSpy).toHaveBeenCalledOnce();
      expect(wallet.activeWebsocketConnections).toBe(0);
    });
  });

  describe("Finding 7: MintAuditInfo rejects non-sat auditor donation payment requests", () => {
    it("blocks auditor payment requests with unexpected currency units", async () => {
      const usdCreq = new PaymentRequest(
        [
          {
            type: PaymentRequestTransportType.POST,
            target: "https://audit.example/pay",
          },
        ],
        "aud-usd",
        500,
        "usd",
        ["https://mint.example"]
      ).toEncodedRequest();

      const originalFetch = globalThis.fetch;
      globalThis.fetch = vi.fn(
        async () =>
          ({
            ok: true,
            json: async () => ({ pr: usdCreq }),
          } as any)
      );
      const handlePrSpy = vi.spyOn(useWalletStore(), "handlePaymentRequest");
      try {
        const ctx = {
          mintUrl: "https://mint.example",
          safeAuditorApiUrl: "https://api.audit.8333.space",
          $emit: vi.fn(),
        };
        await MintAuditInfo.methods.getAuditorPaymentRequestsAndHandle.call(
          ctx
        );
        expect(handlePrSpy).not.toHaveBeenCalled();
      } finally {
        globalThis.fetch = originalFetch;
      }
    });
  });

  describe("Finding 8: tokens.ts resilient legacy migration & finite amount validation", () => {
    it("does not crash on malformed or non-array legacy cashu.historyTokens and rejects NaN/negative edit amounts", async () => {
      const tokensStore = useTokensStore();
      localStorage.setItem("cashu.historyTokens", "{bad-json");
      await expect(
        tokensStore.migrateHistoryTokensFromLocalStorage()
      ).resolves.toBeUndefined();
      expect(localStorage.getItem("cashu.historyTokens")).toBeNull();

      localStorage.setItem(
        "cashu.historyTokens",
        JSON.stringify({ not: "array" })
      );
      await expect(
        tokensStore.migrateHistoryTokensFromLocalStorage()
      ).resolves.toBeUndefined();

      tokensStore.historyTokens = [
        {
          id: "t1",
          status: "pending",
          amount: -10,
          date: "",
          token: "cashuBtest",
          mint: "https://mint.example",
          unit: "sat",
        },
      ];
      await expect(
        tokensStore.editHistoryToken("cashuBtest", { newAmount: Number.NaN })
      ).rejects.toThrow(/Invalid history token amount/i);
      await expect(
        tokensStore.editHistoryToken("cashuBtest", { addAmount: -5 })
      ).rejects.toThrow(/Invalid history token amount/i);
    });
  });

  describe("Finding 9: onchain.ts rejects negative/non-integer explorer output values", () => {
    it("rejects malicious negative output value from explorer API", async () => {
      const addr = "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4";
      const originalFetch = globalThis.fetch;
      globalThis.fetch = vi.fn(
        async () =>
          ({
            ok: true,
            json: async () => [
              {
                txid: "a".repeat(64),
                vout: [{ scriptpubkey_address: addr, value: -1000 }],
                status: { confirmed: true, block_height: 800000 },
              },
            ],
          } as any)
      );
      try {
        await expect(fetchAddressTxMetadata(addr, 1)).rejects.toThrow(
          /invalid transaction output value/i
        );
      } finally {
        globalThis.fetch = originalFetch;
      }
    });
  });

  describe("Finding 10: workers.ts generation guard prevents stale check from killing new worker", () => {
    it("ignores completion of an earlier quote check after a new worker starts", async () => {
      vi.useFakeTimers();
      try {
        const wallet = useWalletStore();
        const workers = useWorkersStore();
        workers.checkInterval = 100;
        let resolveFirst!: () => void;
        const checkSpy = vi
          .spyOn(wallet, "checkInvoiceBolt11")
          .mockImplementationOnce(
            () =>
              new Promise<any>((resolve) => {
                resolveFirst = () => resolve([]);
              })
          )
          .mockRejectedValue(new Error("still pending"));

        await workers.invoiceCheckWorker("quote-1");
        vi.advanceTimersByTime(100);
        await Promise.resolve();

        // Start a brand-new worker while quote-1 check is still in flight
        await workers.invoiceCheckWorker("quote-2");
        const activeTimer = workers.invoiceCheckListener;
        expect(activeTimer).not.toBeNull();

        // Resolve stale quote-1 check; it must NOT clear quote-2's interval
        resolveFirst();
        await Promise.resolve();
        await Promise.resolve();
        expect(workers.invoiceCheckListener).toBe(activeTimer);

        vi.advanceTimersByTime(100);
        await Promise.resolve();
        expect(checkSpy).toHaveBeenCalledWith("quote-2", false);
      } finally {
        useWorkersStore().clearAllWorkers();
        vi.useRealTimers();
      }
    });
  });
});
