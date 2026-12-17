import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import {
  MintQuoteState,
  PaymentRequest,
  PaymentRequestTransportType,
  getEncodedToken,
} from "@cashu/cashu-ts";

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

vi.mock("components/DisplayTokenComponent.vue", () => ({
  default: {},
}));

import { useReceiveTokensStore } from "src/stores/receiveTokensStore";
import { useMintsStore } from "src/stores/mints";
import { useWalletStore } from "src/stores/wallet";
import { usePRStore } from "src/stores/payment-request";
import {
  useNostrStore,
  isNip17WrapTimestampValid,
  NIP17_REPLAY_WINDOW_SECONDS,
  NIP17_MAX_FUTURE_SKEW_SECONDS,
} from "src/stores/nostr";
import { useTransactionWorkerStore } from "src/stores/transactionWorker";
import {
  sanitizeNpubCashUsername,
  validateXCashuPaymentHeader,
} from "src/stores/npubcash";
import { useMigrationsStore } from "src/stores/migrations";
import { usePaymentHistoryStore } from "src/stores/paymentHistory";
import { useUiStore } from "src/stores/ui";
import { useProofsStore } from "src/stores/proofs";
import { PaymentMethod } from "src/stores/walletTypes";

const SAMPLE_C =
  "02a9acc1e48c25eeeb9289b5031cc57da9fe72f3fe2861d264bdc074209b107ba2";

let SendTokenDialog: any;
let PayInvoiceDialog: any;
let ReceiveTokenDialog: any;
let AdvancedSettings: any;

beforeAll(async () => {
  (globalThis as any).windowMixin = {};
  SendTokenDialog = (await import("src/components/SendTokenDialog.vue"))
    .default;
  PayInvoiceDialog = (await import("src/components/PayInvoiceDialog.vue"))
    .default;
  ReceiveTokenDialog = (await import("src/components/ReceiveTokenDialog.vue"))
    .default;
  AdvancedSettings = (await import("src/pages/settings/AdvancedSettings.vue"))
    .default;
});

beforeEach(() => {
  localStorage.clear();
  setActivePinia(createPinia());
  vi.clearAllMocks();
});

describe("Pass 9 Security Hardening", () => {
  describe("Finding 1: NIP-17 auto-receive TOCTOU & untrusted mint isolation", () => {
    it("receiveIfDecodes refuses unknown mint when requireKnownMint is true and ignores mutated shared state", async () => {
      const mintsStore = useMintsStore();
      mintsStore.mints = [
        {
          url: "https://trusted.mint",
          keysets: [{ id: "009a1f293253e41e", unit: "sat", active: true }],
        } as any,
      ];
      const addMintSpy = vi.spyOn(mintsStore, "addMint");
      const receiveStore = useReceiveTokensStore();
      const redeemSpy = vi
        .spyOn(useWalletStore(), "redeem")
        .mockResolvedValue(undefined as any);

      const attackerToken = getEncodedToken({
        mint: "https://attacker.mint",
        unit: "sat",
        proofs: [
          { id: "009a1f293253e41e", amount: 10, secret: "atk", C: SAMPLE_C },
        ],
      });
      // Attacker overwrites shared mutable dialog field
      receiveStore.receiveData.tokensBase64 = attackerToken;

      // Attempting auto-receive of an unknown mint fails closed without addMint or redeem
      const ok = await receiveStore.receiveIfDecodes(attackerToken, {
        requireKnownMint: true,
      });
      expect(ok).toBe(false);
      expect(addMintSpy).not.toHaveBeenCalled();
      expect(redeemSpy).not.toHaveBeenCalled();
    });

    it("parseMessageForEcash passes exact tokenStr and requireKnownMint to receiveIfDecodes", async () => {
      const prStore = usePRStore();
      prStore.receivePaymentRequestsAutomatically = true;
      prStore.ourPaymentRequests = [
        { id: "pr-1", encoded: "", createdAt: "", receivedPaymentIds: [] },
      ];
      vi.spyOn(prStore, "paymentSatisfiesRequest").mockResolvedValue(true);

      const receiveStore = useReceiveTokensStore();
      vi.spyOn(receiveStore, "knowThisMintOfTokenJson").mockReturnValue(true);
      const receiveSpy = vi
        .spyOn(receiveStore, "receiveIfDecodes")
        .mockResolvedValue(true);

      const nostr = useNostrStore();
      vi.spyOn(nostr, "addPendingTokenToHistory").mockResolvedValue("hist-1");

      const payload = new PaymentRequest(
        undefined,
        "pr-1",
        21,
        "sat"
      ).encodePayload("https://trusted.mint", [
        {
          id: "009a1f293253e41e",
          amount: 21 as any,
          secret: "s1",
          C: SAMPLE_C,
        },
      ]);

      await nostr.parseMessageForEcash(payload);

      expect(receiveSpy).toHaveBeenCalledWith(expect.stringMatching(/^cashu/), {
        requireKnownMint: true,
      });
    });
  });

  describe("Finding 2 & 9: SendTokenDialog fail-closed P2PK & re-entrancy guards", () => {
    it("refuses to downgrade invalid P2PK pubkey to a bearer send when triggered directly (e.g. Enter key)", async () => {
      const sendSpy = vi.fn();
      const lockSpy = vi.fn();
      const context = {
        sendingEcash: false,
        insufficientFunds: false,
        activeUnitCurrencyMultiplyer: 1,
        activeMintUrl: "https://mint.example",
        activeUnit: "sat",
        activeProofs: [],
        includeFeesInSendAmount: false,
        sendData: {
          amount: 100,
          p2pkPubkey: "not-a-valid-pubkey",
          paymentRequest: undefined,
          tokensBase64: "",
        },
        maybeConvertNpub: (v: string) => v,
        isValidPubkey: () => false,
        lockTokens: lockSpy,
        mintWallet: vi.fn(),
        send: sendSpy,
      };

      await SendTokenDialog.methods.sendTokens.call(context);

      expect(lockSpy).not.toHaveBeenCalled();
      expect(sendSpy).not.toHaveBeenCalled();
    });

    it("blocks direct sendTokens execution when a paymentRequest is active", async () => {
      const sendSpy = vi.fn();
      const context = {
        sendingEcash: false,
        insufficientFunds: false,
        activeUnitCurrencyMultiplyer: 1,
        sendData: {
          amount: 100,
          p2pkPubkey: "",
          paymentRequest: { id: "pr-1", transport: [] },
        },
        send: sendSpy,
      };

      await SendTokenDialog.methods.sendTokens.call(context);
      expect(sendSpy).not.toHaveBeenCalled();
    });

    it("prevents concurrent execution of preparePaymentRequestTokens", async () => {
      const sendToRequest = vi.fn();
      const context = {
        sendingEcash: true,
        insufficientFunds: false,
        sendData: {
          amount: 21,
          paymentRequest: { id: "pr-1", transport: [] },
          tokensBase64: "",
        },
        sendToRequest,
      };

      const res =
        await SendTokenDialog.methods.preparePaymentRequestTokens.call(context);
      expect(res).toBeUndefined();
      expect(sendToRequest).not.toHaveBeenCalled();
    });

    it("surfaces errors in lockTokens instead of swallowing them", async () => {
      const context = {
        sendData: { amount: 21, p2pkPubkey: "02" + "a".repeat(64) },
        insufficientFunds: false,
        activeUnitCurrencyMultiplyer: 1,
        activeMintUrl: "https://mint.example",
        activeUnit: "sat",
        activeProofs: [],
        maybeConvertNpub: (v: string) => v,
        isValidPubkey: () => true,
        mintWallet: vi.fn().mockRejectedValue(new Error("mint offline")),
      };

      await expect(
        SendTokenDialog.methods.lockTokens.call(context)
      ).rejects.toThrow("mint offline");
    });
  });

  describe("Finding 3: NIP-17 wrap replay window validation", () => {
    it("accepts timestamps within replay window and rejects expired or far-future wraps", () => {
      const now = 1_700_000_000;
      expect(isNip17WrapTimestampValid(now, now)).toBe(true);
      expect(isNip17WrapTimestampValid(now - 3600, now)).toBe(true);
      expect(
        isNip17WrapTimestampValid(now + NIP17_MAX_FUTURE_SKEW_SECONDS, now)
      ).toBe(true);
      // Expired past 10-day pruning horizon
      expect(
        isNip17WrapTimestampValid(now - NIP17_REPLAY_WINDOW_SECONDS, now)
      ).toBe(false);
      expect(
        isNip17WrapTimestampValid(now - NIP17_REPLAY_WINDOW_SECONDS - 1, now)
      ).toBe(false);
      // Far future (eviction attack vector)
      expect(
        isNip17WrapTimestampValid(now + NIP17_MAX_FUTURE_SKEW_SECONDS + 1, now)
      ).toBe(false);
      expect(isNip17WrapTimestampValid(Number.NaN, now)).toBe(false);
      expect(isNip17WrapTimestampValid(undefined, now)).toBe(false);
    });
  });

  describe("Finding 4: NUT-18 strict unit validation, single-use replay, and pre-check mint filtering", () => {
    it("fails closed in decodePaymentRequest when no mint supports the requested unit", async () => {
      const mintsStore = useMintsStore();
      mintsStore.mints = [
        {
          url: "https://sat.mint",
          keysets: [{ id: "k1", unit: "sat", active: true }],
        } as any,
      ];
      mintsStore.activeMintUrl = "https://sat.mint";
      mintsStore.activeUnit = "sat";

      const prStore = usePRStore();
      const usdRequest = new PaymentRequest(
        [
          {
            type: PaymentRequestTransportType.POST,
            target: "https://merchant.example/pay",
          },
        ],
        "req-usd",
        1000,
        "usd"
      ).toEncodedRequest();

      await expect(prStore.decodePaymentRequest(usdRequest)).rejects.toThrow(
        /does not support the unit/i
      );
    });

    it("rejects single-use replay and untrusted/mismatched mints before calling mintWallet", async () => {
      const mintsStore = useMintsStore();
      mintsStore.mints = [
        {
          url: "https://trusted.mint",
          keysets: [{ id: "k1", unit: "sat", active: true }],
        } as any,
      ];
      const prStore = usePRStore();
      const singleUseReq = new PaymentRequest(
        undefined,
        "su-1",
        21,
        "sat",
        ["https://trusted.mint"],
        undefined,
        true
      );
      prStore.ourPaymentRequests = [
        {
          id: "su-1",
          encoded: singleUseReq.toEncodedRequest(),
          createdAt: "",
          receivedPaymentIds: ["already-paid"],
        },
      ];
      const mintWalletSpy = vi.spyOn(useWalletStore(), "mintWallet");

      // Single-use already paid -> must reject without contacting mintWallet
      await expect(
        prStore.paymentSatisfiesRequest({
          id: "su-1",
          mint: "https://trusted.mint",
          unit: "sat",
          proofs: [],
        })
      ).resolves.toBe(false);
      expect(mintWalletSpy).not.toHaveBeenCalled();

      // Clear receivedPaymentIds, then send untrusted mint -> must reject without contacting mintWallet
      prStore.ourPaymentRequests[0].receivedPaymentIds = [];
      await expect(
        prStore.paymentSatisfiesRequest({
          id: "su-1",
          mint: "https://evil.mint",
          unit: "sat",
          proofs: [],
        })
      ).resolves.toBe(false);
      expect(mintWalletSpy).not.toHaveBeenCalled();

      // Wrong unit -> must reject without contacting mintWallet
      await expect(
        prStore.paymentSatisfiesRequest({
          id: "su-1",
          mint: "https://trusted.mint",
          unit: "usd",
          proofs: [],
        })
      ).resolves.toBe(false);
      expect(mintWalletSpy).not.toHaveBeenCalled();
    });
  });

  describe("Finding 5: Batch mint quote amount cross-check", () => {
    it("rejects Bolt11 batch quotes whose reported amount mismatches local expected amount", () => {
      const worker = useTransactionWorkerStore();
      expect(
        worker.mintableAmount(
          PaymentMethod.Bolt11,
          { state: MintQuoteState.PAID, amount: 100 },
          100
        )
      ).toBe(100);
      expect(
        worker.mintableAmount(
          PaymentMethod.Bolt11,
          { state: MintQuoteState.PAID, amount: 9999999 },
          100
        )
      ).toBe(0);
      expect(
        worker.mintableAmount(
          PaymentMethod.Bolt11,
          { state: MintQuoteState.PAID, amount: -5 },
          100
        )
      ).toBe(0);
    });
  });

  describe("Finding 6: PayInvoiceDialog unit-aware LNURL-pay fixed amount & bounds", () => {
    it("preserves FX-converted USD fixed amount instead of overwriting with raw sats", () => {
      const context = {
        activeUnit: "usd",
        bitcoinPrices: { USD: 100000 },
        showNumericKeyboard: true,
        payInvoiceData: {
          input: { amount: 1.0 }, // $1.00 pre-computed by walletStore
          lnurlpay: { minSendable: 1_000_000, maxSendable: 1_000_000 },
        },
        msatToDisplayUnit: PayInvoiceDialog.methods.msatToDisplayUnit,
      };
      PayInvoiceDialog.watch["payInvoiceData.lnurlpay"].handler.call(
        context,
        context.payInvoiceData.lnurlpay
      );
      expect(context.payInvoiceData.input.amount).toBe(1.0);
      expect(context.showNumericKeyboard).toBe(false);
    });

    it("evaluates variable LNURL-pay bounds accurately in USD and msat", () => {
      const usdContext = {
        activeUnit: "usd",
        bitcoinPrices: { USD: 100000 }, // 1 sat = $0.001 => $1.00 = 1000 sat = 1_000_000 msat
        payInvoiceData: {
          input: { amount: 1.0 },
          lnurlpay: { minSendable: 500_000, maxSendable: 2_000_000 },
        },
        displayUnitToMsat: PayInvoiceDialog.methods.displayUnitToMsat,
      };
      expect(
        PayInvoiceDialog.computed.lnurlAmountOutOfBounds.call(usdContext)
      ).toBe(false);

      usdContext.payInvoiceData.input.amount = 0.1; // 100 sat < 500 sat min
      expect(
        PayInvoiceDialog.computed.lnurlAmountOutOfBounds.call(usdContext)
      ).toBe(true);
    });
  });

  describe("Finding 7: npub.cash username sanitization & X-Cashu header validation", () => {
    it("rejects malicious remote usernames and accepts valid Lightning Address local-parts", () => {
      expect(sanitizeNpubCashUsername("alice_98")).toBe("alice_98");
      expect(sanitizeNpubCashUsername("alice.bob+1")).toBe("alice.bob+1");
      expect(sanitizeNpubCashUsername("attacker@evil.example ")).toBeNull();
      expect(sanitizeNpubCashUsername("user\nname")).toBeNull();
      expect(sanitizeNpubCashUsername("a".repeat(65))).toBeNull();
      expect(sanitizeNpubCashUsername("")).toBeNull();
    });

    it("validates X-Cashu 402 header format and length", () => {
      const validCreq = new PaymentRequest(
        undefined,
        "id1",
        10,
        "sat"
      ).toEncodedRequest();
      expect(validateXCashuPaymentHeader(validCreq)).toBe(validCreq);
      expect(() => validateXCashuPaymentHeader("not-a-creq")).toThrow();
      expect(() =>
        validateXCashuPaymentHeader("creqA" + "x".repeat(20_000))
      ).toThrow();
    });
  });

  describe("Finding 8: AdvancedSettings mutex on unsetAllReservedProofs", () => {
    it("acquires and releases global mutex around un-reserving proofs", async () => {
      const uiStore = useUiStore();
      const lockSpy = vi
        .spyOn(uiStore, "lockMutex")
        .mockResolvedValue(undefined);
      const unlockSpy = vi
        .spyOn(uiStore, "unlockMutex")
        .mockImplementation(() => {});
      const proofsStore = useProofsStore();
      vi.spyOn(proofsStore, "getProofs").mockResolvedValue([]);
      vi.spyOn(proofsStore, "setReserved").mockResolvedValue(undefined);

      await AdvancedSettings.methods.unsetAllReservedProofs.call({
        notifySuccess: vi.fn(),
      });

      expect(lockSpy).toHaveBeenCalledWith("foreground");
      expect(unlockSpy).toHaveBeenCalledOnce();
    });
  });

  describe("Finding 10: Legacy migrations handle corrupt JSON/non-arrays cleanly", () => {
    it("does not throw on malformed or non-array cashu.invoiceHistory", async () => {
      localStorage.setItem("cashu.invoiceHistory", "{not-json");
      const migrations = useMigrationsStore();
      await expect(
        migrations.migrateInvoiceHistoryRequestField()
      ).resolves.toBeUndefined();

      localStorage.setItem("cashu.invoiceHistory", JSON.stringify({ bad: 1 }));
      await expect(
        migrations.migrateInvoiceHistoryRequestField()
      ).resolves.toBeUndefined();

      const historyStore = usePaymentHistoryStore();
      vi.spyOn(historyStore, "refreshFromDexie").mockResolvedValue(undefined);
      await expect(
        historyStore.migrateLegacyInvoiceHistoryFromLocalStorage()
      ).resolves.toBeUndefined();
      expect(localStorage.getItem("cashu.invoiceHistory")).toBeNull();
    });
  });

  describe("Finding 11: ReceiveTokenDialog decodePeanut bounds/purity & fetchUntrustedMintInfo URL validation", () => {
    it("rejects oversized peanut inputs and does not mutate receiveData.tokensBase64 during decodePeanut", () => {
      const oversized = "🥜" + "\uFE00".repeat(300_000);
      expect(
        ReceiveTokenDialog.methods.extractPeanutToken(oversized)
      ).toBeUndefined();

      const context = {
        receiveData: { tokensBase64: "original" },
        extractPeanutToken: () => "cashuBfake",
        decodeToken: () => ({ mint: "https://mint.example", proofs: [] }),
      };
      ReceiveTokenDialog.methods.decodePeanut.call(context, "peanut");
      expect(context.receiveData.tokensBase64).toBe("original");
    });

    it("rejects unsafe javascript:/http: URLs in fetchUntrustedMintInfo", async () => {
      const context = { untrustedMintInfo: { name: "old" } as any };
      await ReceiveTokenDialog.methods.fetchUntrustedMintInfo.call(
        context,
        "javascript:alert(1)"
      );
      expect(context.untrustedMintInfo).toBeNull();
    });
  });
});
