import "fake-indexeddb/auto";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import { MeltQuoteState, MintQuoteState } from "@cashu/cashu-ts";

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

import { meltGeneric } from "src/stores/walletMelt";
import { meltInvoiceDataBolt11 } from "src/stores/walletBolt11";
import { meltOnchain } from "src/stores/walletOnchain";
import { useSwapStore } from "src/stores/swap";
import { useNWCStore } from "src/stores/nwc";
import { useMintsStore } from "src/stores/mints";
import { useProofsStore } from "src/stores/proofs";
import { useWalletStore } from "src/stores/wallet";
import { useUiStore } from "src/stores/ui";
import { useTransactionWorkerStore } from "src/stores/transactionWorker";
import {
  useStorageStore,
  validateRestoredLocalStorageEntry,
} from "src/stores/storage";
import { useMintRecommendationsStore } from "src/stores/mintRecommendations";
import { mintOnPaidGeneric } from "src/stores/walletWebsocket";
import { PaymentMethod } from "src/stores/walletTypes";
import { isPrivateOrLocalHost } from "src/js/url-validation";
import { cashuDb } from "src/stores/dexie";

let MultinutPaymentDialog: any;

beforeAll(async () => {
  (globalThis as any).windowMixin = {};
  MultinutPaymentDialog = (
    await import("src/components/MultinutPaymentDialog.vue")
  ).default;
});

beforeEach(async () => {
  localStorage.clear();
  setActivePinia(createPinia());
  vi.clearAllMocks();
  await cashuDb.proofs.clear();
  await cashuDb.paymentHistory.clear();
});

describe("Pass 10 Security Hardening", () => {
  describe("Finding 1: Fail-closed meltGeneric error recovery on unknown state", () => {
    it("keeps proofs reserved and preserves recovery data when checkQuote returns an unknown state", async () => {
      const proofsStore = useProofsStore();
      const setReservedSpy = vi
        .spyOn(proofsStore, "setReserved")
        .mockResolvedValue();
      const uiStore = useUiStore();
      vi.spyOn(uiStore, "lockMutex").mockResolvedValue();
      vi.spyOn(uiStore, "unlockMutex").mockImplementation(() => {});
      const worker = useTransactionWorkerStore();
      const addOutgoingSpy = vi
        .spyOn(worker, "addOutgoingInvoiceToChecker")
        .mockImplementation(() => {});

      const removeHistorySpy = vi.fn();
      const ctx = {
        t: (k: string) => k,
        payInvoiceData: { paying: false, show: true },
        send: vi.fn(async () => ({
          sendProofs: [{ id: "00aa", amount: 105, secret: "s1" }],
        })),
        addOutgoingPendingInvoiceToHistory: vi.fn(async () => {}),
        setMeltChangeOutputData: vi.fn(async () => {}),
        updateOutgoingInvoiceInHistory: vi.fn(async () => {}),
        removeOutgoingInvoiceFromHistory: removeHistorySpy,
        retryOnceOnRecoverableError: vi.fn(async (_ks, op) => await op()),
      };
      const mintWallet: any = {
        mint: { mintUrl: "https://mint.example" },
        unit: "sat",
        keysetId: "00aa",
        prepareMelt: vi.fn(async () => ({ outputData: [] })),
        completeMelt: vi.fn(async () => {
          throw new Error("network timeout");
        }),
      };

      await expect(
        meltGeneric.call(
          ctx,
          [{ id: "00aa", amount: 105, secret: "s1", reserved: false } as any],
          { quote: "q-unknown", amount: 100, fee_reserve: 5 },
          mintWallet,
          true,
          async () =>
            ({
              quote: "q-unknown",
              amount: 100,
              fee_reserve: 5,
              state: "BOGUS_STATE" as any,
            } as any),
          PaymentMethod.Bolt11
        )
      ).rejects.toThrow("network timeout");

      // Only the initial reservation happened; proofs were NOT un-reserved on unknown state
      expect(setReservedSpy).toHaveBeenCalledTimes(1);
      expect(setReservedSpy).toHaveBeenCalledWith(
        expect.any(Array),
        true,
        "q-unknown"
      );
      expect(removeHistorySpy).not.toHaveBeenCalled();
      expect(addOutgoingSpy).toHaveBeenCalledWith("q-unknown");
    });

    it("un-reserves proofs ONLY when checkQuote explicitly confirms UNPAID", async () => {
      const proofsStore = useProofsStore();
      const setReservedSpy = vi
        .spyOn(proofsStore, "setReserved")
        .mockResolvedValue();
      const uiStore = useUiStore();
      vi.spyOn(uiStore, "lockMutex").mockResolvedValue();
      vi.spyOn(uiStore, "unlockMutex").mockImplementation(() => {});

      const removeHistorySpy = vi.fn();
      const ctx = {
        t: (k: string) => k,
        payInvoiceData: { paying: false, show: true },
        send: vi.fn(async () => ({
          sendProofs: [{ id: "00aa", amount: 105, secret: "s2" }],
        })),
        addOutgoingPendingInvoiceToHistory: vi.fn(async () => {}),
        setMeltChangeOutputData: vi.fn(async () => {}),
        updateOutgoingInvoiceInHistory: vi.fn(async () => {}),
        removeOutgoingInvoiceFromHistory: removeHistorySpy,
        retryOnceOnRecoverableError: vi.fn(async (_ks, op) => await op()),
      };
      const mintWallet: any = {
        mint: { mintUrl: "https://mint.example" },
        unit: "sat",
        keysetId: "00aa",
        prepareMelt: vi.fn(async () => ({ outputData: [] })),
        completeMelt: vi.fn(async () => {
          throw new Error("routing failed");
        }),
      };

      await expect(
        meltGeneric.call(
          ctx,
          [{ id: "00aa", amount: 105, secret: "s2", reserved: false } as any],
          { quote: "q-unpaid", amount: 100, fee_reserve: 5 },
          mintWallet,
          true,
          async () =>
            ({
              quote: "q-unpaid",
              amount: 100,
              fee_reserve: 5,
              state: MeltQuoteState.UNPAID,
            } as any),
          PaymentMethod.Bolt11
        )
      ).rejects.toThrow("routing failed");

      expect(setReservedSpy).toHaveBeenLastCalledWith(expect.any(Array), false);
      expect(removeHistorySpy).toHaveBeenCalledWith("q-unpaid");
    });
  });

  describe("Finding 2: Mint output proof sum verification", () => {
    it("rejects mintBolt11 when mint returns short-changed proofs", async () => {
      const wallet = useWalletStore();
      const mints = useMintsStore();
      mints.mints = [
        {
          url: "https://mint.example",
          keysets: [{ id: "00aa", unit: "sat", active: true }],
        } as any,
      ];
      const uiStore = useUiStore();
      vi.spyOn(uiStore, "lockMutex").mockResolvedValue();
      vi.spyOn(uiStore, "unlockMutex").mockImplementation(() => {});
      const addMissingSpy = vi
        .spyOn(useProofsStore(), "addMissingProofs")
        .mockResolvedValue();

      vi.spyOn(wallet, "mintWallet").mockResolvedValue({
        keysetId: "00aa",
        checkMintQuoteBolt11: vi.fn(async () => ({
          quote: "q1",
          amount: 100,
          state: MintQuoteState.PAID,
          request: "lnbc1",
        })),
        ops: {
          mintBolt11: () => ({
            keyset: () => ({
              asDeterministic: () => ({
                proofsWeHave: () => ({
                  privkey: () => ({
                    run: async () => [
                      { id: "00aa", amount: 50, secret: "short", C: "02aa" },
                    ],
                  }),
                }),
              }),
            }),
          }),
        },
      } as any);

      await expect(
        wallet.mintBolt11(
          {
            quote: "q1",
            amount: 100,
            mint: "https://mint.example",
            unit: "sat",
          } as any,
          false
        )
      ).rejects.toThrow(/summing to 50, expected 100/i);
      expect(addMissingSpy).not.toHaveBeenCalled();
    });
  });

  describe("Finding 3: swap.ts integer check & meltProofsToMint safety guards", () => {
    it("rejects fractional amounts in mintAmountSwap", async () => {
      const swap = useSwapStore();
      const mintWalletSpy = vi.spyOn(useWalletStore(), "mintWallet");
      await swap.mintAmountSwap({
        fromUrl: "https://a.mint",
        toUrl: "https://b.mint",
        amount: 10.5,
      });
      expect(mintWalletSpy).not.toHaveBeenCalled();
    });

    it("rejects self-swap and unsupported unit in meltProofsToMint before requesting quotes", async () => {
      const swap = useSwapStore();
      const requestMintSpy = vi.spyOn(useWalletStore(), "requestMintBolt11");
      const tokenJson: any = {
        mint: "https://same.mint",
        unit: "sat",
        proofs: [{ id: "00aa", amount: 100, secret: "s1", C: "02aa" }],
      };

      await swap.meltProofsToMint(tokenJson, {
        url: "https://same.mint",
        keysets: [{ id: "00aa", unit: "sat", active: true }],
      } as any);
      expect(requestMintSpy).not.toHaveBeenCalled();

      // Unsupported unit on destination mint
      await swap.meltProofsToMint(tokenJson, {
        url: "https://other.mint",
        keysets: [{ id: "00bb", unit: "usd", active: true }],
      } as any);
      expect(requestMintSpy).not.toHaveBeenCalled();
    });
  });

  describe("Finding 4: NWC activeBalance scope & bounded change allowance deduction", () => {
    it("handleGetBalance reports only activeBalance rather than multi-mint totalUnitBalance", async () => {
      const mints = useMintsStore();
      mints.mints = [
        {
          url: "https://mint-a.example",
          keysets: [{ id: "kA", unit: "sat", active: true }],
        } as any,
        {
          url: "https://mint-b.example",
          keysets: [{ id: "kB", unit: "sat", active: true }],
        } as any,
      ];
      mints.activeMintUrl = "https://mint-a.example";
      mints.activeUnit = "sat";
      mints.activeProofs = [
        { id: "kA", amount: 42, secret: "sa", C: "02aa", reserved: false },
      ];
      useProofsStore().proofs = [
        { id: "kA", amount: 42, secret: "sa", C: "02aa", reserved: false },
        { id: "kB", amount: 900, secret: "sb", C: "02bb", reserved: false },
      ];

      const nwc = useNWCStore();
      const res: any = await nwc.handleGetBalance({
        method: "get_balance",
        params: {},
      });
      expect(res.result.balance).toBe(42_000);
    });
  });

  describe("Finding 5: Multinut getPartialAmounts non-negative & foreground guard", () => {
    it("never produces negative partial amounts when rounding difference is negative", () => {
      const ctx = {
        activeUnit: "sat",
        selectedMints: [
          { url: "https://m1.example" },
          { url: "https://m2.example" },
        ],
        payInvoiceData: { meltQuote: { response: { amount: 1 } } },
        mintProportions: { "https://m1.example": 90, "https://m2.example": 90 },
        mintClass: () => ({ unitBalance: () => 100 }),
      };
      const amounts = MultinutPaymentDialog.methods.getPartialAmounts.call(ctx);
      expect(amounts["https://m1.example"]).toBeGreaterThanOrEqual(0);
      expect(amounts["https://m2.example"]).toBeGreaterThanOrEqual(0);
    });
  });

  describe("Finding 6: Backup restore mnemonic & key scalar validation + clean wipe", () => {
    it("rejects invalid mnemonics and all-zero secp256k1 private keys in backup validation", () => {
      expect(
        validateRestoredLocalStorageEntry("cashu.mnemonic", "not a valid seed")
      ).toBe(false);
      expect(validateRestoredLocalStorageEntry("cashu.mnemonic", "")).toBe(
        false
      );
      expect(
        validateRestoredLocalStorageEntry(
          "cashu.mnemonic",
          "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about"
        )
      ).toBe(true);

      const zeroKey = "0".repeat(64);
      expect(
        validateRestoredLocalStorageEntry(
          "cashu.P2PKKeys",
          JSON.stringify([
            { publicKey: "02" + "a".repeat(64), privateKey: zeroKey },
          ])
        )
      ).toBe(false);
      expect(
        validateRestoredLocalStorageEntry(
          "cashu.nwc.connections",
          JSON.stringify([
            {
              walletPublicKey: "a".repeat(64),
              walletPrivateKey: zeroKey,
              connectionSecret: "1".repeat(64),
              connectionPublicKey: "b".repeat(64),
              allowanceLeft: 100,
            },
          ])
        )
      ).toBe(false);
    });

    it("clears stale proofs before applying restored backup", async () => {
      await cashuDb.proofs.put({
        id: "old-ks",
        amount: 50,
        secret: "stale-old-wallet-proof",
        C: "02aa",
        reserved: false,
      } as any);
      localStorage.setItem("cashu.activeMintUrl", "https://stale.mint");

      const storageStore = useStorageStore();
      const originalLocation = window.location;
      Object.defineProperty(window, "location", {
        configurable: true,
        value: { ...originalLocation, reload: vi.fn() },
      });
      try {
        await storageStore.restoreFromBackup({
          "cashu.mints": JSON.stringify([
            { url: "https://restored.mint", keys: [], keysets: [] },
          ]),
        });
        expect(await cashuDb.proofs.count()).toBe(0);
        expect(localStorage.getItem("cashu.activeMintUrl")).toBeNull();
      } finally {
        Object.defineProperty(window, "location", {
          configurable: true,
          value: originalLocation,
        });
      }
    });
  });

  describe("Finding 7: Mint recommendations rejects stale review replays", () => {
    it("does not overwrite a newer author review with an older replayed review", async () => {
      const store = useMintRecommendationsStore();
      vi.spyOn(store, "persistReviewRow").mockResolvedValue();

      await store.upsertReviewForUrl("https://mint.example", {
        eventId: "newer",
        pubkey: "author1",
        created_at: 2000,
        rating: 1,
        comment: "rug pull warning",
        raw: {},
      });
      await store.upsertReviewForUrl("https://mint.example", {
        eventId: "older",
        pubkey: "author1",
        created_at: 1000,
        rating: 5,
        comment: "old 5 star review",
        raw: {},
      });

      const stored = store.urlReviews.get("https://mint.example") || [];
      expect(stored).toHaveLength(1);
      expect(stored[0].eventId).toBe("newer");
      expect(stored[0].rating).toBe(1);
    });
  });

  describe("Finding 8: Fail-closed malformed BOLT11 melt & on-chain fee option mismatch", () => {
    it("rejects malformed unparseable BOLT11 invoice in meltInvoiceDataBolt11", async () => {
      const ctx = {
        invoiceHistory: [],
        payInvoiceData: {
          invoice: { request: "not-a-bolt11-invoice" },
          meltQuote: { response: { quote: "q1", amount: 10, fee_reserve: 1 } },
        },
        mintWallet: vi.fn(),
        meltBolt11: vi.fn(),
      };
      await expect(meltInvoiceDataBolt11.call(ctx)).rejects.toThrow(
        /invalid invoice/i
      );
      expect(ctx.meltBolt11).not.toHaveBeenCalled();
    });

    it("rejects on-chain melt when selected_fee_index does not match fee_reserve", async () => {
      const ctx = { meltGeneric: vi.fn() };
      await expect(
        meltOnchain.call(
          ctx,
          [],
          {
            quote: "q-onchain",
            amount: 1000,
            fee_reserve: 50,
            selected_fee_index: 1,
            fee_options: [
              { fee_index: 1, fee_reserve: 200, estimated_blocks: 2 },
            ],
          },
          {} as any
        )
      ).rejects.toThrow(/fee option does not match/i);
      expect(ctx.meltGeneric).not.toHaveBeenCalled();
    });
  });

  describe("Finding 9: WebSocket quote frame validation & connection counter lifecycle", () => {
    it("ignores WebSocket PAID frames with a mismatched quote ID and tracks activeWebsocketConnections accurately", async () => {
      vi.spyOn(useUiStore(), "vibrate").mockImplementation(() => {});
      const mints = useMintsStore();
      mints.mints = [
        {
          url: "https://mint.example",
          info: {
            nuts: {
              17: {
                supported: [
                  {
                    method: PaymentMethod.Bolt11,
                    unit: "sat",
                    commands: ["bolt11_mint_quote"],
                  },
                ],
              },
            },
          },
        } as any,
      ];
      let capturedOnUpdate: any;
      const cancelSpy = vi.fn();
      const mintBolt11Spy = vi.fn(async () => []);
      const ctx = {
        activeWebsocketConnections: 0,
        invoiceHistory: [
          {
            quote: "q-real",
            mint: "https://mint.example",
            unit: "sat",
            amount: 10,
          },
        ],
        mintWallet: vi.fn(async () => ({
          mint: {
            connectWebSocket: vi.fn(async () => {}),
            webSocketConnection: {
              createSubscription: vi.fn((_req, onUpdate) => {
                capturedOnUpdate = onUpdate;
                return "sub-1";
              }),
              cancelSubscription: cancelSpy,
            },
          },
        })),
        mintBolt11: mintBolt11Spy,
        hideInvoiceDetailsAfterReceiveSuccess: vi.fn(),
        t: (k: string) => k,
      };

      await mintOnPaidGeneric.call(ctx, "q-real", {
        type: PaymentMethod.Bolt11,
        verbose: false,
        kickOffInvoiceChecker: false,
      });

      // Connection stays active while subscribed
      expect(ctx.activeWebsocketConnections).toBe(1);

      // Mismatched quote ID must be ignored
      await capturedOnUpdate({ quote: "q-other", state: "PAID" });
      expect(mintBolt11Spy).not.toHaveBeenCalled();
      expect(ctx.activeWebsocketConnections).toBe(1);

      // Matching quote ID triggers mint and decrements connection count on cleanup
      await capturedOnUpdate({ quote: "q-real", state: "PAID" });
      expect(mintBolt11Spy).toHaveBeenCalledOnce();
      expect(cancelSpy).toHaveBeenCalledOnce();
      expect(ctx.activeWebsocketConnections).toBe(0);
    });
  });

  describe("Finding 10: Direct isPrivateOrLocalHost IPv6 uncompressed/zone-ID & integer IPv4 normalization", () => {
    it("blocks uncompressed IPv4-mapped IPv6, zone IDs, and hex/decimal loopback literals", () => {
      expect(isPrivateOrLocalHost("0:0:0:0:0:ffff:127.0.0.1")).toBe(true);
      expect(
        isPrivateOrLocalHost("0000:0000:0000:0000:0000:ffff:7f00:0001")
      ).toBe(true);
      expect(isPrivateOrLocalHost("fe80::1%eth0")).toBe(true);
      expect(isPrivateOrLocalHost("fe80::1%25en0")).toBe(true);
      expect(isPrivateOrLocalHost("0x7f000001")).toBe(true);
      expect(isPrivateOrLocalHost("2130706433")).toBe(true);
      expect(isPrivateOrLocalHost("mint.minibits.cash")).toBe(false);
    });
  });
});
