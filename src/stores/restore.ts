import { defineStore } from "pinia";
import { useLocalStorage } from "@vueuse/core";
import { generateSecretKey, getPublicKey } from "nostr-tools";
import { bytesToHex } from "@noble/hashes/utils.js"; // already an installed dependency
import { useWalletStore } from "./wallet";
import { Mint, Wallet, CheckStateEnum, Proof } from "@cashu/cashu-ts";
import { useMintsStore } from "./mints";
import { cashuAmountToNumber } from "src/js/cashu-amount";
import { notify, notifyError, notifySuccess } from "src/js/notify";
import { useUiStore } from "./ui";
import { useProofsStore } from "./proofs";
import { assertSafeHttpsUrl } from "src/js/url-validation";
import { i18n } from "../boot/i18n";

const BATCH_SIZE = 200;
const MAX_GAP = 2;
const MAX_RESTORE_BATCHES_PER_KEYSET = 500;

export const useRestoreStore = defineStore("restore", {
  state: () => {
    // Purge any legacy persisted recovery mnemonic from localStorage
    if (typeof localStorage !== "undefined") {
      localStorage.removeItem("cashu.restore.mnemonicToRestore");
    }
    return {
      showRestoreDialog: useLocalStorage<boolean>(
        "cashu.restore.showRestoreDialog",
        false
      ),
      restoringState: false,
      restoringMint: "",
      // Keep recovery mnemonic ephemeral in RAM only, never persisted in localStorage
      mnemonicToRestore: "",
      restoreProgress: 0,
      restoreCounter: 0,
      restoreStatus: "",
    };
  },
  getters: {},
  actions: {
    restoreMint: async function (
      url: string,
      options: { keepMnemonic?: boolean } = {}
    ) {
      this.restoringState = true;
      this.restoringMint = url;
      this.restoreProgress = 0;
      this.restoreCounter = 0;
      this.restoreStatus = "";
      try {
        await this._restoreMint(url);
      } catch (error) {
        notifyError(
          i18n.global.t("restore.restore_mint_error_text", { error })
        );
      } finally {
        if (!options.keepMnemonic) {
          this.mnemonicToRestore = "";
        }
        this.restoringState = false;
        this.restoringMint = "";
        this.restoreProgress = 0;
      }
    },
    _restoreMint: async function (url: string) {
      if (this.mnemonicToRestore.length === 0) {
        notifyError(i18n.global.t("restore.mnemonic_error_text"));
        return;
      }
      this.restoreProgress = 0;
      const walletStore = useWalletStore();
      const proofsStore = useProofsStore();
      const mintStore = useMintsStore();
      const safeUrl = assertSafeHttpsUrl(url, {
        allowLocalHttp: true,
        allowOnionHttp: true,
      })
        .toString()
        .replace(/\/+$/, "");
      url = safeUrl;
      await mintStore.activateMintUrl(url);

      const mnemonic = this.mnemonicToRestore;
      this.restoreStatus = i18n.global.t("restore.prepare_info_text");
      const mint = new Mint(url);
      const rawKeysets = (await mint.getKeySets()).keysets;
      const storedMint =
        mintStore.mints.find((m) => m.url === url) ??
        ({ url, keys: [], keysets: [] } as any);
      mintStore.validateKeysetsForMint(storedMint, rawKeysets);
      const keysets = rawKeysets;
      const bip39Seed = walletStore.mnemonicToSeedSync(mnemonic);
      let restoredSomething = false;

      // Calculate total steps for progress calculation
      let totalSteps = keysets.length * MAX_GAP;
      let currentStep = 0;

      for (const keyset of keysets) {
        console.log(`Restoring keyset ${keyset.id} with unit ${keyset.unit}`);
        const wallet = new Wallet(mint, {
          bip39seed: bip39Seed,
          unit: keyset.unit,
        });
        await wallet.loadMint();
        let start = 0;
        let emptyBatchCount = 0;
        let maxLastCounterWithSignature = -1;
        let restoreProofs: Proof[] = [];

        let batchIterations = 0;
        while (
          emptyBatchCount < MAX_GAP &&
          batchIterations < MAX_RESTORE_BATCHES_PER_KEYSET
        ) {
          batchIterations += 1;
          console.log(`Restoring proofs ${start} to ${start + BATCH_SIZE}`);
          let proofs: Proof[] = [];
          let lastCounterWithSignature: number | undefined;
          const MAX_RESTORE_RETRIES = 3;
          let restoredBatch = false;
          let lastError: unknown;
          for (let attempt = 1; attempt <= MAX_RESTORE_RETRIES; attempt++) {
            try {
              ({ proofs, lastCounterWithSignature } = await wallet.restore(
                start,
                BATCH_SIZE,
                { keysetId: keyset.id }
              ));
              restoredBatch = true;
              break;
            } catch (error) {
              lastError = error;
              console.error(
                `Error restoring proofs (attempt ${attempt}/${MAX_RESTORE_RETRIES}): ${error}`
              );
              if (attempt < MAX_RESTORE_RETRIES) {
                await new Promise((resolve) =>
                  setTimeout(resolve, attempt * 300)
                );
              }
            }
          }
          if (!restoredBatch) {
            throw lastError instanceof Error
              ? lastError
              : new Error("Failed to restore proofs from mint");
          }
          if (proofs.length === 0) {
            console.log(`No proofs found for keyset ${keyset.id}`);
            emptyBatchCount++;
          } else {
            const restoredBatchAmount = proofsStore.sumProofs(proofs);
            console.log(
              `> Restored ${proofs.length} proofs with sum ${restoredBatchAmount}`
            );
            restoreProofs = restoreProofs.concat(proofs);
            emptyBatchCount = 0;
            if (
              lastCounterWithSignature !== undefined &&
              lastCounterWithSignature > maxLastCounterWithSignature
            ) {
              maxLastCounterWithSignature = lastCounterWithSignature;
            }
            this.restoreCounter += proofs.length;
            totalSteps += 1;
          }
          this.restoreStatus = i18n.global.t(
            "restore.restored_proofs_for_keyset_info_text",
            {
              restoreCounter: this.restoreCounter,
              keysetId: keyset.id,
            }
          );
          start += BATCH_SIZE;

          currentStep++;
          this.restoreProgress = currentStep / totalSteps;
        }

        // Advance the keyset counter past the highest index that returned a
        // signature so a subsequent deterministic op cannot collide with an
        // already-signed output, even when restored proofs are sparse.
        const uiStore = useUiStore();
        await uiStore.lockMutex();
        let restoredProofs: Proof[] = [];
        try {
          if (maxLastCounterWithSignature >= 0) {
            const nextCounter = maxLastCounterWithSignature + 1;
            if (nextCounter > walletStore.keysetCounter(keyset.id)) {
              await walletStore
                .getOrCreateCounterSource()
                .advanceToAtLeast(keyset.id, nextCounter);
              walletStore.syncCounterToStorage(keyset.id, nextCounter);
            }
          }

          for (let i = 0; i < restoreProofs.length; i += BATCH_SIZE) {
            this.restoreStatus = i18n.global.t(
              "restore.checking_proofs_for_keyset_info_text",
              {
                startIndex: i,
                endIndex: i + BATCH_SIZE,
                keysetId: keyset.id,
              }
            );
            const checkRestoreProofs = restoreProofs.slice(i, i + BATCH_SIZE);
            const proofStates = await wallet.checkProofsStates(
              checkRestoreProofs
            );
            if (
              !Array.isArray(proofStates) ||
              proofStates.length !== checkRestoreProofs.length
            ) {
              throw new Error(
                "Mint returned mismatched proof state count during restore"
              );
            }
            // Only restore strictly UNSPENT proofs that belong to this keyset
            // and carry valid positive amounts.
            const unspentProofs = checkRestoreProofs.filter((p, idx) => {
              if (proofStates[idx]?.state !== CheckStateEnum.UNSPENT) {
                return false;
              }
              if (
                !p ||
                p.id !== keyset.id ||
                typeof p.secret !== "string" ||
                !p.secret.length ||
                typeof p.C !== "string" ||
                !p.C.length
              ) {
                return false;
              }
              try {
                const amt = cashuAmountToNumber(p.amount);
                return Number.isSafeInteger(amt) && amt > 0;
              } catch {
                return false;
              }
            });
            if (unspentProofs.length > 0) {
              const unspentAmount = proofsStore.sumProofs(unspentProofs);
              console.log(
                `Found ${unspentProofs.length} unspent proofs with sum ${unspentAmount}`
              );
            }
            const seenBatchSecrets = new Set<string>();
            const existingSecrets = new Set(
              proofsStore.proofs.map((pr) => pr.secret)
            );
            const newProofs = unspentProofs.filter((p) => {
              if (
                existingSecrets.has(p.secret) ||
                seenBatchSecrets.has(p.secret)
              ) {
                return false;
              }
              seenBatchSecrets.add(p.secret);
              return true;
            });
            await proofsStore.addMissingProofs(newProofs);
            restoredProofs = restoredProofs.concat(newProofs);
            currentStep++;
            this.restoreProgress = currentStep / totalSteps;
          }
        } finally {
          uiStore.unlockMutex();
        }
        const restoredAmount = proofsStore.sumProofs(restoredProofs);
        const restoredAmountStr = useUiStore().formatCurrency(
          restoredAmount,
          keyset.unit
        );
        if (restoredAmount > 0) {
          notifySuccess(
            i18n.global.t("restore.restored_amount_success_text", {
              amount: restoredAmountStr,
            })
          );
          restoredSomething = true;
        }
      }
      if (!restoredSomething) {
        notify(i18n.global.t("restore.no_proofs_info_text"));
      }
    },
  },
});
