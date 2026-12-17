import { defineStore } from "pinia";
import Dexie, { Table } from "dexie";
import { useLocalStorage } from "@vueuse/core";
import type { WalletProof } from "./mints";
import {
  cashuAmountToNumber,
  normalizeCashuQuoteAmounts,
} from "src/js/cashu-amount";

// export interface Proof {
//   id: string
//   C: string
//   amount: number
//   reserved: boolean
//   secret: string
//   quote?: string
// }

export class CashuDexie extends Dexie {
  proofs!: Table<WalletProof>;
  paymentHistory!: Table<any>;
  mintQuotes!: Table<any>;
  meltQuotes!: Table<any>;
  ecashHistory!: Table<any>;
  vault!: Table<{
    id: string;
    envelope?: any;
    revision?: number;
    dexieScrubbed?: boolean;
  }>;

  constructor(databaseName = "db") {
    super(databaseName);
    this.version(1).stores({
      proofs: "secret, id, C, amount, reserved, quote",
    });
    this.version(2).stores({
      proofs: "secret, id, C, amount, reserved, quote",
      paymentHistory:
        "id, direction, quote, parentQuote, method, status, mint, unit, date, paidDate, [direction+quote], [direction+status], [method+status]",
      mintQuotes: "quote, method, request, unit, state, expiry, pubkey",
      meltQuotes: "quote, method, request, unit, state, expiry",
    });
    this.version(3).stores({
      proofs: "secret, id, C, amount, reserved, quote",
      paymentHistory:
        "id, direction, quote, parentQuote, method, status, mint, unit, date, paidDate, [direction+quote], [direction+status], [method+status]",
      mintQuotes: "quote, method, request, unit, state, expiry, pubkey",
      meltQuotes: "quote, method, request, unit, state, expiry",
      ecashHistory:
        "id, status, token, mint, unit, date, paidDate, paymentRequestId, [status+date], [mint+unit]",
    });
    this.version(4)
      .stores({
        proofs: "secret, id, C, amount, reserved, quote",
        paymentHistory:
          "id, direction, quote, parentQuote, method, status, mint, unit, date, paidDate, [direction+quote], [direction+status], [method+status]",
        mintQuotes: "quote, method, request, unit, state, expiry, pubkey",
        meltQuotes: "quote, method, request, unit, state, expiry",
        ecashHistory:
          "id, status, token, mint, unit, date, paidDate, paymentRequestId, [status+date], [mint+unit]",
      })
      .upgrade(async (transaction) => {
        await transaction
          .table("proofs")
          .toCollection()
          .modify((proof) => {
            proof.amount = cashuAmountToNumber(proof.amount);
          });
        await transaction
          .table("mintQuotes")
          .toCollection()
          .modify((quote) => {
            Object.assign(quote, normalizeCashuQuoteAmounts(quote));
          });
        await transaction
          .table("meltQuotes")
          .toCollection()
          .modify((quote) => {
            Object.assign(quote, normalizeCashuQuoteAmounts(quote));
          });
      });
    this.version(5).stores({
      proofs: "secret, id, C, amount, reserved, quote",
      paymentHistory:
        "id, direction, quote, parentQuote, method, status, mint, unit, date, paidDate, [direction+quote], [direction+status], [method+status]",
      mintQuotes: "quote, method, request, unit, state, expiry, pubkey",
      meltQuotes: "quote, method, request, unit, state, expiry",
      ecashHistory:
        "id, status, token, mint, unit, date, paidDate, paymentRequestId, [status+date], [mint+unit]",
      vault: "id",
    });
  }
}

export const cashuDb = new CashuDexie();

export const useDexieStore = defineStore("dexie", {
  state: () => ({
    migratedToDexie: useLocalStorage<boolean>("cashu.dexie.migrated", false),
  }),
  getters: {},
  actions: {
    migrateToDexie: async function () {
      const { useProofsStore } = await import("./proofs");
      const proofsStore = useProofsStore();
      if (this.migratedToDexie) {
        return;
      }
      console.log("Migrating to Dexie");
      const proofs = localStorage.getItem("cashu.proofs");
      let parsedProofs: WalletProof[] = [];
      if (!proofs) {
        console.log("No cashu.proofs in localStorage to migrate");
        this.migratedToDexie = true;
        return;
      }
      try {
        const parsed = JSON.parse(proofs);
        if (!Array.isArray(parsed)) {
          console.error(
            "Invalid cashu.proofs payload in localStorage; aborting Dexie migration without deleting source data"
          );
          return;
        }
        parsedProofs = parsed as WalletProof[];
      } catch (e) {
        console.error(
          "Failed to parse cashu.proofs from localStorage; aborting Dexie migration without deleting source data",
          e
        );
        return;
      }
      if (!parsedProofs.length) {
        console.log("No proofs to migrate");
        this.migratedToDexie = true;
        localStorage.removeItem("cashu.proofs");
        return;
      }
      // Atomically persist all proofs to IndexedDB before clearing localStorage
      // (do not silently dump unencrypted wallet secrets to Downloads)
      try {
        await cashuDb.transaction("rw", cashuDb.proofs, async () => {
          await cashuDb.proofs.bulkPut(parsedProofs);
        });
      } catch (e) {
        console.error(
          "Failed to commit proofs to Dexie; preserving localStorage backup",
          e
        );
        throw e;
      }
      const [countAfter, proofsAfter] = await Promise.all([
        cashuDb.proofs.count(),
        proofsStore.getProofs(),
      ]);
      console.log(
        `Migrated ${countAfter} proofs. Before: ${parsedProofs.length} proofs, After: ${proofsAfter.length} proofs`
      );
      console.log(
        `Proofs sum before: ${proofsStore.sumProofs(
          parsedProofs
        )}, after: ${proofsStore.sumProofs(proofsAfter)}`
      );
      this.migratedToDexie = true;
      // remove proofs from localstorage only after atomic IndexedDB commit
      localStorage.removeItem("cashu.proofs");
    },
    deleteAllTables: async function () {
      await Promise.all([
        cashuDb.proofs.clear(),
        cashuDb.paymentHistory.clear(),
        cashuDb.mintQuotes.clear(),
        cashuDb.meltQuotes.clear(),
        cashuDb.ecashHistory.clear(),
        cashuDb.vault.clear(),
      ]);
    },
  },
});
