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
import { useProofsStore } from "../proofs";
import { usePaymentHistoryStore } from "../paymentHistory";
import { useMintsStore } from "../mints";
import { useUiStore } from "../ui";
import { meltGeneric } from "../walletMelt";
import { cashuDb } from "../dexie";
import { PaymentMethod } from "../walletTypes";
import { MeltQuoteState, OutputData } from "@cashu/cashu-ts";

describe("Multi-Model Security Hardening Round 4", () => {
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

  it("unreserves proofs when addOutgoingPendingInvoiceToHistory throws before melt starts", async () => {
    const proofsStore = useProofsStore();
    const proof = {
      id: "00aa",
      amount: 100,
      secret: "pre-melt-rollback-proof",
      C: "02" + "11".repeat(32),
    };
    await proofsStore.addProofs([proof]);

    const ctx = {
      t: (k: string) => k,
      payInvoiceData: { paying: false, show: true },
      send: vi.fn(async () => {
        await proofsStore.setReserved([proof], true, "colliding-q");
        return { sendProofs: [proof] };
      }),
      addOutgoingPendingInvoiceToHistory: vi.fn(async () => {
        throw new Error(
          "Refused to overwrite payment history for colliding quote ID"
        );
      }),
      removeOutgoingInvoiceFromHistory: vi.fn(async () => {}),
    };

    await expect(
      meltGeneric.call(
        ctx,
        [proof as any],
        {
          quote: "colliding-q",
          amount: 98,
          fee_reserve: 2,
          request: "lnbc1",
          state: MeltQuoteState.UNPAID,
        } as any,
        { mint: { mintUrl: "https://mint.example" }, unit: "sat" } as any,
        true,
        vi.fn()
      )
    ).rejects.toThrow(/colliding quote ID/i);

    const row = await cashuDb.proofs.get("pre-melt-rollback-proof");
    expect(row?.reserved).toBe(false);
    expect(row?.quote).toBeUndefined();
  });

  it("handles passthrough proofs in sendToLock without ConstraintError or discarding P2PK outputs", async () => {
    const walletStore = useWalletStore();
    const proofsStore = useProofsStore();
    const p1 = {
      id: "00aa",
      amount: 4,
      secret: "p2pk-passthrough-1",
      C: "02" + "11".repeat(32),
      reserved: false,
    };
    const p2 = {
      id: "00aa",
      amount: 8,
      secret: "p2pk-spent-2",
      C: "02" + "22".repeat(32),
      reserved: false,
    };
    await proofsStore.addProofs([p1, p2]);

    const freshChange = {
      id: "00aa",
      amount: 2,
      secret: "p2pk-fresh-change",
      C: "02" + "33".repeat(32),
    };
    const lockedSend = {
      id: "00aa",
      amount: 6,
      secret: '["P2PK",{"nonce":"abc","data":"02' + "11".repeat(32) + '"}]',
      C: "02" + "44".repeat(32),
    };

    const fakeWallet: any = {
      keysetId: "00aa",
      mint: { mintUrl: "https://mint.example" },
      unit: "sat",
      selectProofsToSend: () => ({ send: [p1, p2] }),
      ops: {
        send: () => ({
          keyset: () => ({
            asLocked: () => ({
              // p1 is returned as an unselected passthrough proof alongside freshChange
              run: async () => ({
                keep: [p1, freshChange],
                send: [lockedSend],
              }),
            }),
          }),
        }),
      },
    };

    // Valid compressed secp256k1 generator point G
    const validPubkey =
      "0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798";

    const result = await walletStore.sendToLock(
      [p1 as any, p2 as any],
      fakeWallet,
      6,
      validPubkey
    );
    expect(result.sendProofs).toEqual([lockedSend]);
    expect(result.keepProofs).toEqual([freshChange]);

    const storedSecrets = (await cashuDb.proofs.toArray())
      .map((p) => p.secret)
      .sort();
    expect(storedSecrets).toEqual(["p2pk-fresh-change", "p2pk-passthrough-1"]);
  });

  it("preserves reusable Bolt12/Onchain parent rows with NUT-20 privKey in deleteOldPaidPayments", async () => {
    const historyStore = usePaymentHistoryStore();
    await historyStore.addPayment({
      quote: "bolt12-reusable-parent",
      amount: 100,
      date: "2025-01-01 00:00:00",
      status: "paid",
      mint: "https://mint.example",
      unit: "sat",
      type: PaymentMethod.Bolt12,
      request: "lno1offer",
      privKey: "cc".repeat(32),
      mintQuote: {
        quote: "bolt12-reusable-parent",
        request: "lno1offer",
        amount_paid: 100,
        amount_issued: 100,
      },
    } as any);
    await historyStore.addPayment({
      quote: "regular-bolt11-1",
      amount: 10,
      date: "2025-01-02 00:00:00",
      status: "paid",
      mint: "https://mint.example",
      unit: "sat",
      type: PaymentMethod.Bolt11,
      request: "lnbc1",
      mintQuote: {
        quote: "regular-bolt11-1",
        request: "lnbc1",
        state: "ISSUED",
      },
    } as any);
    await historyStore.addPayment({
      quote: "regular-bolt11-2",
      amount: 10,
      date: "2025-01-03 00:00:00",
      status: "paid",
      mint: "https://mint.example",
      unit: "sat",
      type: PaymentMethod.Bolt11,
      request: "lnbc2",
      mintQuote: {
        quote: "regular-bolt11-2",
        request: "lnbc2",
        state: "ISSUED",
      },
    } as any);

    await historyStore.deleteOldPaidPayments(1, []);

    const parent = await cashuDb.paymentHistory.get(
      "mint:bolt12-reusable-parent"
    );
    expect(parent?.privKey).toBe("cc".repeat(32));
    expect(
      await cashuDb.paymentHistory.get("mint:regular-bolt11-1")
    ).toBeUndefined();
    expect(
      await cashuDb.paymentHistory.get("mint:regular-bolt11-2")
    ).toBeDefined();
  });

  it("rejects mismatched quote IDs in updatePayment, setPaymentPaid, upsertMintQuote, and upsertMeltQuote", async () => {
    const historyStore = usePaymentHistoryStore();
    await historyStore.addPayment({
      quote: "quote-a",
      amount: 50,
      date: "2026-01-01 00:00:00",
      status: "pending",
      mint: "https://mint-a.example",
      unit: "sat",
      request: "lnbc1",
      mintQuote: { quote: "quote-a", request: "lnbc1", state: "UNPAID" },
    } as any);

    await expect(
      historyStore.upsertMintQuote(
        { quote: "quote-a", request: "lnbc-evil", state: "ISSUED" },
        PaymentMethod.Bolt11,
        "quote-b"
      )
    ).rejects.toThrow(/mismatched/i);

    await expect(
      historyStore.upsertMeltQuote(
        { quote: "quote-a", state: "PAID" },
        PaymentMethod.Bolt11,
        "quote-b"
      )
    ).rejects.toThrow(/mismatched/i);

    await expect(
      historyStore.updatePayment("quote-a", {
        mintQuote: { quote: "quote-other", state: "ISSUED" },
      })
    ).rejects.toThrow(/mismatched/i);

    await expect(
      historyStore.setPaymentPaid("quote-a", {
        mintQuote: { quote: "quote-other", state: "ISSUED" },
      })
    ).rejects.toThrow(/mismatched/i);

    const mintQuoteA = await cashuDb.mintQuotes.get("quote-a");
    expect(mintQuoteA?.state).toBe("UNPAID");
  });

  it("forces keyset refresh past 1-hour cache throttle in finalizePaidMeltInvoice when change keyset is missing", async () => {
    const walletStore = useWalletStore();
    const mintsStore = useMintsStore();
    const storedMint: any = {
      url: "https://mint.example",
      keys: [{ id: "00oldkeyset" }],
      keysets: [{ id: "00oldkeyset", unit: "sat", active: true }],
      lastKeysetsUpdated: new Date().toISOString(),
    };
    mintsStore.mints = [storedMint];
    const refreshSpy = vi
      .spyOn(mintsStore, "updateMintInfoAndKeys")
      .mockResolvedValue(storedMint);

    walletStore.invoiceHistory = [
      {
        quote: "melt-rotate",
        amount: -100,
        request: "lnbc1",
        memo: "",
        date: "2026-01-01 00:00:00",
        status: "pending",
        mint: "https://mint.example",
        unit: "sat",
        meltQuote: { quote: "melt-rotate", amount: 100, fee_reserve: 5 },
        meltChangeOutputData: [{ blindedMessage: { id: "00newkeyset" } }],
      } as any,
    ];

    const fakeWallet: any = {
      mint: { mintUrl: "https://mint.example" },
      unit: "sat",
      createMeltChangeProofs: vi.fn(() => []),
      groupProofsByState: vi.fn(async () => ({
        spent: [],
        unspent: [],
        pending: [],
      })),
    };
    vi.spyOn(walletStore, "mintWallet").mockResolvedValue(fakeWallet);

    vi.spyOn(OutputData, "deserialize").mockReturnValue({} as any);
    await walletStore.finalizePaidMeltInvoice(
      "melt-rotate",
      fakeWallet,
      {
        quote: "melt-rotate",
        amount: 100,
        fee_reserve: 5,
        state: MeltQuoteState.PAID,
        change: [{ id: "00newkeyset", amount: 2, C_: "02" + "11".repeat(32) }],
      } as any,
      [],
      true
    );

    expect(refreshSpy).toHaveBeenCalledTimes(1);
  });
});
