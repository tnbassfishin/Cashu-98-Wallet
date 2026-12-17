import { defineStore } from "pinia";
import { useLocalStorage } from "@vueuse/core";
import { useWorkersStore } from "./workers";
import { notifyError, notifySuccess } from "src/js/notify";
import {
  Keyset,
  Mint,
  MintKeys,
  Proof,
  SerializedBlindedSignature,
  MintKeyset,
  GetInfoResponse,
} from "@cashu/cashu-ts";
import { useUiStore } from "./ui";
import { ref, watch } from "vue";
import { useProofsStore } from "./proofs";
import { i18n } from "src/boot/i18n";
import { useSettingsStore } from "./settings";
import { useNostrMintBackupStore } from "./nostrMintBackup";
import { bytesToHex } from "@noble/hashes/utils.js"; // already an installed dependency
import { PaymentMethod } from "src/stores/walletTypes";
import { sumProofAmounts } from "src/js/proofs";
import { assertSafeHttpsUrl, safeHttpsImageUrl } from "src/js/url-validation";

export const MAX_KEYSETS_PER_MINT = 256;
export const MAX_KEYSET_INPUT_FEE_PPK = 100_000;

export function keysetIdToDerivationInt(id: string): bigint {
  if (typeof id !== "string" || !id.trim()) {
    throw new Error("Invalid empty keyset ID");
  }
  const trimmed = id.trim();
  if (/^[0-9a-fA-F]+$/.test(trimmed)) {
    return BigInt(`0x${trimmed}`) % BigInt(2 ** 31 - 1);
  }
  let bin: string;
  try {
    bin = atob(trimmed);
  } catch {
    throw new Error(`Invalid keyset ID encoding: ${trimmed}`);
  }
  if (!bin.length) {
    throw new Error("Invalid empty keyset ID");
  }
  const hex = bytesToHex(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
  return BigInt(`0x${hex}`) % BigInt(2 ** 31 - 1);
}

export function isValidVerifiedMintKeys(
  entry: any,
  meta?: Partial<MintKeyset>
): entry is MintKeys {
  if (
    !entry ||
    typeof entry !== "object" ||
    typeof entry.id !== "string" ||
    entry.id.length === 0 ||
    !entry.keys ||
    typeof entry.keys !== "object" ||
    Array.isArray(entry.keys)
  ) {
    return false;
  }
  if (meta?.unit && entry.unit !== undefined && entry.unit !== meta.unit) {
    return false;
  }
  if (
    meta?.input_fee_ppk !== undefined &&
    meta?.input_fee_ppk !== null &&
    entry.input_fee_ppk !== undefined &&
    entry.input_fee_ppk !== null &&
    entry.input_fee_ppk !== meta.input_fee_ppk
  ) {
    return false;
  }
  return Keyset.verifyKeysetId({
    ...entry,
    unit: entry.unit ?? meta?.unit,
    input_fee_ppk: entry.input_fee_ppk ?? meta?.input_fee_ppk,
    final_expiry: entry.final_expiry ?? meta?.final_expiry,
  } as any);
}

export type StoredMint = {
  url: string;
  keys: MintKeys[];
  keysets: MintKeyset[];
  nickname?: string;
  info?: GetInfoResponse;
  errored?: boolean;
  motdDismissed?: boolean;
  multinutSelected?: boolean;
  lastInfoUpdated?: string;
  lastKeysetsUpdated?: string;
  // initialize api: new Mint(url) on activation
};

export class MintClass {
  mint: StoredMint;
  constructor(mint: StoredMint) {
    this.mint = mint;
  }
  get api() {
    return new Mint(this.mint.url);
  }
  get proofs() {
    const proofsStore = useProofsStore();
    return proofsStore.proofs.filter((p) =>
      this.mint.keysets.map((k) => k.id).includes(p.id)
    );
  }
  get allBalances() {
    // return an object with all balances for each unit
    const balances: Record<string, number> = {};
    this.units.forEach((unit) => {
      balances[unit] = this.unitBalance(unit);
    });
    return balances;
  }

  get keysets() {
    return this.mint.keysets.filter((k) => k.active);
  }

  get units() {
    return this.mint.keysets
      .map((k) => k.unit)
      .filter((value, index, self) => self.indexOf(value) === index);
  }

  unitKeysets(unit: string): MintKeyset[] {
    return this.mint.keysets.filter((k) => k.unit === unit);
  }

  unitProofs(unit: string): WalletProof[] {
    const proofsStore = useProofsStore();
    const unitKeysets = this.unitKeysets(unit);
    return proofsStore.proofs.filter(
      (p) => unitKeysets.map((k) => k.id).includes(p.id) && !p.reserved
    );
  }

  unitBalance(unit: string) {
    const proofs = this.unitProofs(unit);
    return sumProofAmounts(proofs);
  }
}

// App-local proof type with number amount (strategy b) and wallet metadata.
// Uses Omit to override Proof.amount (Amount) with number.
export type WalletProof = Omit<Proof, "amount"> & {
  amount: number;
  reserved: boolean;
  quote?: string;
};

export type Balances = {
  [unit: string]: number;
};

type BlindSignatureAudit = {
  signature: SerializedBlindedSignature;
  amount: number;
  secret: Uint8Array;
  id: string;
  r: string;
};

// Number of activateMint() calls currently in flight. Kept outside the store
// state on purpose: activeMint() reads it during render, and changing it must
// not make components re-render.
let mintActivationsInFlight = 0;
const inFlightAddMintByUrl = new Map<string, Promise<StoredMint>>();

export const useMintsStore = defineStore("mints", {
  state: () => {
    const t = i18n.global.t;
    const activeProofs = ref<WalletProof[]>([]);
    const activeUnit = useLocalStorage<string>("cashu.activeUnit", "sat");
    const activeMintUrl = useLocalStorage<string>("cashu.activeMintUrl", "");
    const addMintData = ref({
      url: "",
      nickname: "",
    });
    const mints = useLocalStorage("cashu.mints", [] as StoredMint[]);
    const showAddMintDialog = ref(false);
    const addMintBlocking = ref(false);
    const showRemoveMintDialog = ref(false);
    const showMintInfoDialog = ref(false);
    const showEditMintDialog = ref(false);

    const uiStoreGlobal: any = useUiStore();
    const settingsStoreGlobal: any = useSettingsStore();

    // Watch for changes in activeMintUrl and activeUnit
    watch([activeMintUrl, activeUnit], async () => {
      const proofsStore = useProofsStore();
      console.log(
        `watcher: activeMintUrl: ${activeMintUrl.value}, activeUnit: ${activeUnit.value}`
      );
      await proofsStore.updateActiveProofs();
    });

    return {
      t,
      activeProofs,
      activeUnit,
      activeMintUrl,
      addMintData,
      mints,
      showAddMintDialog,
      addMintBlocking,
      showRemoveMintDialog,
      showMintInfoDialog,
      showEditMintDialog,
      uiStoreGlobal,
      settingsStoreGlobal,
    };
  },
  getters: {
    multiMints({ activeUnit }): StoredMint[] {
      return this.mints.filter((m) => {
        try {
          const version = m.info?.version;
          if (!version) return false;

          const regex = /^(Nutshell)\/(\d+)\.(\d+)\.(\d+)/; // Regex to match "Nutshell/version"
          const match = version.match(regex);
          if (!match || match[1] !== "Nutshell") return false;
          if (parseInt(match[2]) === 0 && parseInt(match[3]) < 17) return false; // If < 0.17.* then not viable

          const nut15 = m.info?.nuts[15];
          const viableMint = nut15?.methods.find(
            (m) => m.method === PaymentMethod.Bolt11 && m.unit === activeUnit
          );
          const balance = new MintClass(m).unitBalance(activeUnit);
          if (nut15 && viableMint && balance > 0) return true;
          else return false;
        } catch (e) {
          console.error(`${e}`);
          return false;
        }
      });
    },
    totalUnitBalance({ activeUnit }): number {
      const proofsStore = useProofsStore();
      const allUnitKeysets = this.mints
        .map((m) => m.keysets)
        .flat()
        .filter((k) => k.unit === activeUnit);
      const proofs = proofsStore.proofs
        .filter((p) => allUnitKeysets.map((k) => k.id).includes(p.id))
        .filter((p) => !p.reserved);
      const balance = sumProofAmounts(proofs);
      this.uiStoreGlobal.lastBalanceCached = balance;
      return balance;
    },
    activeBalance(): number {
      return sumProofAmounts(this.activeProofs.flat());
    },
    activeKeysets({ activeMintUrl, activeUnit }): MintKeyset[] {
      const unitKeysets = this.mints
        .find((m) => m.url === activeMintUrl)
        ?.keysets?.filter((k) => k.unit === activeUnit);
      if (!unitKeysets) {
        return [];
      }
      return unitKeysets;
    },
    activeKeys({ activeMintUrl, activeUnit }): MintKeys[] {
      const unitKeys = this.mints
        .find((m) => m.url === activeMintUrl)
        ?.keys?.filter((k) => k.unit === activeUnit);
      if (!unitKeys) {
        return [];
      }
      return unitKeys;
    },
    activeInfo({ activeMintUrl }): GetInfoResponse {
      return (
        this.mints.find((m) => m.url === activeMintUrl)?.info ||
        ({} as GetInfoResponse)
      );
    },
    activeUnitLabel({ activeUnit }): string {
      if (activeUnit == "sat") {
        if (this.settingsStoreGlobal.bip177BitcoinSymbol) {
          return "₿";
        } else {
          return "SAT";
        }
      } else if (activeUnit == "usd") {
        return "USD";
      } else if (activeUnit == "eur") {
        return "EUR";
      } else if (activeUnit == "msat") {
        return "mSAT";
      } else {
        return activeUnit;
      }
    },
    activeUnitCurrencyMultiplyer({ activeUnit }): number {
      if (activeUnit == "usd") {
        return 100;
      } else if (activeUnit == "eur") {
        return 100;
      } else {
        return 1;
      }
    },
    allMintKeysets(): MintKeyset[] {
      return this.mints.flatMap((m: StoredMint) => m.keysets ?? []);
    },
  },
  actions: {
    activeMint() {
      const mint = this.mints.find((m) => m.url === this.activeMintUrl);
      if (mint) {
        return new MintClass(mint);
      } else {
        if (this.mints.length) {
          // While a mint is being activated (by addMint(), removeMint() or an
          // earlier call of this fallback), it only becomes active once its
          // info and keys are fetched. Don't start another activation.
          if (mintActivationsInFlight === 0) {
            console.error(
              "No active mint. This should not happen. switching to first one."
            );
            this.activateMintUrl(this.mints[0].url, false, true);
          }
          return new MintClass(this.mints[0]);
        }
        throw new Error("No active mint");
      }
    },
    mintUnitProofs(mint: StoredMint, unit: string): WalletProof[] {
      const proofsStore = useProofsStore();
      const unitKeysets = mint.keysets.filter((k) => k.unit === unit);
      return proofsStore.proofs.filter(
        (p) => unitKeysets.map((k) => k.id).includes(p.id) && !p.reserved
      );
    },
    mintUnitKeysets(mint: StoredMint, unit: string): MintKeyset[] {
      return mint.keysets.filter((k) => k.unit === unit);
    },
    toggleUnit: function () {
      const units = this.activeMint().units;
      this.activeUnit =
        units[(units.indexOf(this.activeUnit) + 1) % units.length];
      return this.activeUnit;
    },
    toggleActiveUnitForMint(mint: StoredMint) {
      // method to set the active unit to one that is supported by `mint`
      const mintClass = new MintClass(mint);
      if (
        !this.activeUnit ||
        mintClass.allBalances[this.activeUnit] == undefined
      ) {
        this.activeUnit = mintClass.units[0];
      }
    },
    updateMint(oldMint: StoredMint, newMint: StoredMint) {
      const index = this.mints.findIndex((m) => m.url === oldMint.url);
      if (index === -1) {
        throw new Error("Mint not found");
      }
      let cleanedUrl = String(newMint?.url ?? "")
        .trim()
        .replace(/\/+$/, "");
      if (!/^[a-z][a-z\d+.-]*:\/\//i.test(cleanedUrl)) {
        cleanedUrl = "https://" + cleanedUrl;
      }
      const validatedUrl = assertSafeHttpsUrl(cleanedUrl, {
        allowLocalHttp: true,
        allowOnionHttp: true,
      })
        .toString()
        .replace(/\/+$/, "");
      if (
        validatedUrl !== oldMint.url &&
        this.mints.some((m, i) => i !== index && m.url === validatedUrl)
      ) {
        throw new Error("A mint with this URL already exists");
      }
      const urlChanged = validatedUrl !== oldMint.url;
      const updatedMint: StoredMint = {
        ...newMint,
        url: validatedUrl,
        ...(urlChanged ? { keys: [], keysets: [], info: undefined } : {}),
      };
      this.mints[index] = updatedMint;
      if (this.activeMintUrl === oldMint.url) {
        this.activeMintUrl = validatedUrl;
      }
    },
    updateMintMultinutSelection(mintUrl: string, selected: boolean) {
      const mint = this.mints.find((m) => m.url === mintUrl);
      if (mint) {
        mint.multinutSelected = selected;
      }
    },
    getKeysForKeyset: async function (keyset_id: string): Promise<MintKeys> {
      const mint = this.mints.find((m) => m.url === this.activeMintUrl);
      if (mint) {
        const keys = mint.keys?.find((k) => k.id === keyset_id);
        if (keys) {
          return keys;
        } else {
          throw new Error("Keys not found");
        }
      } else {
        throw new Error("Mint not found");
      }
    },
    addMint: async function (
      addMintData: { url: string; nickname?: string },
      verbose = false
    ): Promise<StoredMint> {
      // sanitize and validate url (HTTPS required except localhost / .onion)
      const sanitizeUrl = (rawUrl: string): string => {
        let cleanedUrl = rawUrl.trim().replace(/\/+$/, "");
        if (!/^[a-z][a-z\d+.-]*:\/\//i.test(cleanedUrl)) {
          cleanedUrl = "https://" + cleanedUrl;
        }
        const validated = assertSafeHttpsUrl(cleanedUrl, {
          allowLocalHttp: true,
          allowOnionHttp: true,
        });
        return validated.toString().replace(/\/+$/, "");
      };
      const url = sanitizeUrl(addMintData.url);

      const inFlight = inFlightAddMintByUrl.get(url);
      if (inFlight) {
        return await inFlight;
      }

      const task = (async (): Promise<StoredMint> => {
        let insertedNewMint = false;
        this.addMintBlocking = true;
        try {
          const existing = this.mints.find((m) => m.url === url);
          if (existing) {
            if (verbose) {
              notifySuccess(this.t("wallet.mint.notifications.already_added"));
            }
            return existing;
          }

          const mintToAdd: StoredMint = {
            url: url,
            keys: [],
            keysets: [],
            nickname: addMintData.nickname,
          };

          if (this.mints.length === 0) {
            this.mints = [mintToAdd];
          } else {
            this.mints.push(mintToAdd);
          }
          insertedNewMint = true;

          await this.activateMint(mintToAdd, false, true);
          if (verbose) {
            await notifySuccess(this.t("wallet.mint.notifications.added"));
          }

          // Trigger Nostr backup if enabled
          this.triggerNostrBackup();

          return this.mints.find((m) => m.url === url) ?? mintToAdd;
        } catch (error) {
          // Only roll back if this call inserted the mint
          if (insertedNewMint) {
            this.mints = this.mints.filter((m) => m.url !== url);
          }
          throw error;
        } finally {
          this.showAddMintDialog = false;
          this.addMintBlocking = false;
        }
      })();

      inFlightAddMintByUrl.set(url, task);
      try {
        return await task;
      } finally {
        if (inFlightAddMintByUrl.get(url) === task) {
          inFlightAddMintByUrl.delete(url);
        }
      }
    },
    activateMintUrl: async function (
      url: string,
      verbose = false,
      force = false,
      unit: string | undefined = undefined
    ) {
      const mint = this.mints.filter((m) => m.url === url)[0];
      if (mint) {
        await this.activateMint(mint, verbose, force);
        if (unit) {
          await this.activateUnit(unit, verbose);
        }
      } else {
        notifyError(
          this.t("wallet.mint.notifications.not_found"),
          this.t("wallet.mint.notifications.activation_failed")
        );
      }
    },
    selectMintUrl: function (
      url: string,
      unit: string | undefined = undefined
    ) {
      const mint = this.mints.find((m) => m.url === url);
      if (!mint) {
        return false;
      }
      this.activeMintUrl = mint.url;
      if (unit) {
        const mintClass = new MintClass(mint);
        if (mintClass.units.includes(unit)) {
          this.activeUnit = unit;
        }
      } else {
        this.toggleActiveUnitForMint(mint);
      }
      useWorkersStore().clearAllWorkers();
      return true;
    },
    activateUnit: async function (unit: string, verbose = false) {
      if (unit === this.activeUnit) {
        return;
      }
      const uIStore = useUiStore();
      await uIStore.lockMutex();
      let activated = false;
      try {
        const mint = this.mints.find((m) => m.url === this.activeMintUrl);
        if (!mint) {
          notifyError(
            this.t("wallet.mint.notifications.no_active_mint"),
            this.t("wallet.mint.notifications.unit_activation_failed")
          );
          return;
        }
        const mintClass = new MintClass(mint);
        if (mintClass.units.includes(unit)) {
          this.activeUnit = unit;
          activated = true;
        } else {
          notifyError(
            this.t("wallet.mint.notifications.unit_not_supported"),
            this.t("wallet.mint.notifications.unit_activation_failed")
          );
        }
      } finally {
        await uIStore.unlockMutex();
      }
      if (activated) {
        const worker = useWorkersStore();
        worker.clearAllWorkers();
      }
    },
    updateMintInfoAndKeys: async function (mint: StoredMint) {
      const newMintInfo = await this.fetchMintInfo(mint);
      this.triggerMintInfoMotdChanged(newMintInfo, mint);
      mint = await this.fetchMintKeys(mint);

      const mintToUpdate = this.mints.filter((m) => m.url === mint.url)[0];
      mintToUpdate.errored = false;
      return mint;
    },
    activateMint: async function (
      mint: StoredMint,
      verbose = false,
      force = false
    ) {
      if (mint.url === this.activeMintUrl && !force) {
        return;
      }
      const workers = useWorkersStore();
      const uIStore = useUiStore();
      // we need to stop workers because they will reset the activeMint again
      workers.clearAllWorkers();

      // create new mint.api instance because we can't store it in local storage
      const previousUrl = this.activeMintUrl;
      mintActivationsInFlight++;
      await uIStore.lockMutex();
      try {
        mint = await this.updateMintInfoAndKeys(mint);
        this.toggleActiveUnitForMint(mint);
        if (verbose) {
          await notifySuccess(this.t("wallet.mint.notifications.activated"));
        }
        this.activeMintUrl = mint.url;
        console.log("### activateMint: Mint activated: ", this.activeMintUrl);
      } catch (error: any) {
        // restore previous values because the activation errored
        // this.activeMintUrl = previousUrl;
        let err_msg = this.t("wallet.mint.notifications.could_not_connect");
        if (error.message.length) {
          err_msg = err_msg + ` ${error.message}.`;
        }
        await notifyError(
          err_msg,
          this.t("wallet.mint.notifications.activation_failed")
        );
        this.mints.filter((m) => m.url === mint.url)[0].errored = true;
        throw error;
      } finally {
        mintActivationsInFlight--;
        await uIStore.unlockMutex();
      }
    },
    checkMintInfoMotdChanged(newMintInfo: GetInfoResponse, mint: StoredMint) {
      // if mint doesn't have info yet, we don't need to trigger the motd change
      if (!this.mints.find((m) => m.url === mint.url)?.info) {
        return false;
      }
      const motd = newMintInfo.motd;
      if (motd !== this.mints.filter((m) => m.url === mint.url)[0].info?.motd) {
        return true;
      }
      return false;
    },
    triggerMintInfoMotdChanged(
      newMintInfo: GetInfoResponse,
      mint: StoredMint,
      _navigate = false
    ) {
      if (!this.checkMintInfoMotdChanged(newMintInfo, mint)) {
        return;
      }
      // Mark the new MOTD unread so the UI surfaces it non-destructively.
      // Never force a full-page reload via window.location.href during
      // background or pre-transaction mint refreshes.
      const stored = this.mints.find((m) => m.url === mint.url);
      if (stored) {
        stored.motdDismissed = false;
      }
    },
    fetchMintInfo: async function (mint: StoredMint) {
      try {
        const mintClass = new MintClass(mint);
        const rawData = await mintClass.api.getInfo();
        const data = rawData
          ? { ...rawData, icon_url: safeHttpsImageUrl(rawData.icon_url) }
          : rawData;

        // if we have this mint in localstorage, update it
        const storedMint = this.mints.find((m) => m.url === mint.url);
        if (storedMint) {
          storedMint.info = data;
          storedMint.lastInfoUpdated = new Date().toISOString();
        }
        return data;
      } catch (error: any) {
        console.error(error);
        try {
          // notifyApiError(error, this.t("wallet.mint.notifications.could_not_get_info"));
        } catch {}
        throw error;
      }
    },
    validateKeysetsForMint: function (
      mintToAdd: StoredMint,
      keysets: MintKeyset[]
    ): true {
      if (!Array.isArray(keysets)) {
        throw new Error("Mint returned malformed keysets response");
      }
      if (keysets.length > MAX_KEYSETS_PER_MINT) {
        throw new Error(
          `Mint returned too many keysets (${keysets.length} > ${MAX_KEYSETS_PER_MINT})`
        );
      }
      for (const k of keysets) {
        if (
          !k ||
          typeof k.id !== "string" ||
          !k.id.trim() ||
          typeof k.unit !== "string" ||
          !k.unit.trim() ||
          (k.input_fee_ppk !== undefined &&
            (!Number.isFinite(k.input_fee_ppk) ||
              k.input_fee_ppk < 0 ||
              k.input_fee_ppk > MAX_KEYSET_INPUT_FEE_PPK))
        ) {
          throw new Error("Mint returned an invalid keyset entry");
        }
      }

      // Check for duplicate or colliding keyset IDs within the incoming set itself
      const seenIncomingIds = new Set<string>();
      const seenIncomingBigInts = new Set<bigint>();
      for (const k of keysets) {
        const big = keysetIdToDerivationInt(k.id);
        if (seenIncomingIds.has(k.id) || seenIncomingBigInts.has(big)) {
          const errorMessage = this.t(
            "wallet.mint.notifications.mint_validation_error"
          );
          throw new Error(errorMessage);
        }
        seenIncomingIds.add(k.id);
        seenIncomingBigInts.add(big);
      }

      // Check against existing keysets on the SAME mint:
      // - disallow mutating an existing keyset's unit
      // - disallow a new keyset ID colliding mod (2^31 - 1) with an existing keyset ID
      // - enforce total merged keysets cap
      const storedSelf = this.mints.find((m) => m.url === mintToAdd.url);
      const existingSelfKeysets =
        storedSelf?.keysets ?? mintToAdd.keysets ?? [];
      const existingSelfById = new Map<string, MintKeyset>();
      const existingSelfBigInts = new Map<bigint, string>();
      for (const existing of existingSelfKeysets) {
        if (!existing?.id) continue;
        existingSelfById.set(existing.id, existing);
        try {
          existingSelfBigInts.set(
            keysetIdToDerivationInt(existing.id),
            existing.id
          );
        } catch {}
      }
      let newCount = 0;
      for (const k of keysets) {
        const prev = existingSelfById.get(k.id);
        if (prev) {
          if (prev.unit && prev.unit !== k.unit) {
            throw new Error(`Mint attempted to change unit for keyset ${k.id}`);
          }
        } else {
          newCount += 1;
          const big = keysetIdToDerivationInt(k.id);
          const collidingId = existingSelfBigInts.get(big);
          if (collidingId && collidingId !== k.id) {
            const errorMessage = this.t(
              "wallet.mint.notifications.mint_validation_error"
            );
            throw new Error(errorMessage);
          }
        }
      }
      if (existingSelfKeysets.length + newCount > MAX_KEYSETS_PER_MINT) {
        throw new Error(
          `Mint keyset count exceeds maximum allowed (${MAX_KEYSETS_PER_MINT})`
        );
      }

      // Check if there are any keysets with the same id or derivation int in another mint
      const allOtherKeysets = this.mints
        .filter((m) => m.url !== mintToAdd.url) // exclude the mint we are adding
        .map((m) => m.keysets)
        .flat();
      const otherIds = new Set(allOtherKeysets.map((other) => other.id));
      const otherBigInts = new Set(
        allOtherKeysets.map((k) => keysetIdToDerivationInt(k.id))
      );
      const hasCollisions = keysets.some(
        (k) =>
          otherIds.has(k.id) || otherBigInts.has(keysetIdToDerivationInt(k.id))
      );
      if (hasCollisions) {
        const errorMessage = this.t(
          "wallet.mint.notifications.mint_validation_error"
        );
        throw new Error(errorMessage);
      }
      return true;
    },
    checkForMintKeysetIdCollisions: async function (
      mintToAdd: StoredMint,
      keysets: MintKeyset[]
    ) {
      return this.validateKeysetsForMint(mintToAdd, keysets);
    },
    fetchMintKeys: async function (mint: StoredMint): Promise<StoredMint> {
      try {
        const mintClass = new MintClass(mint);
        const keysets = await this.fetchMintKeysets(mint);
        const keysetMetaById = new Map(keysets.map((k) => [k.id, k]));
        const getStoredMint = (): StoredMint => {
          const stored = this.mints.find((m) => m.url === mint.url);
          if (!stored) {
            throw new Error("Mint was removed while refreshing keys");
          }
          return stored;
        };
        // if we do not have any keys yet, fetch them
        if (mint.keys.length === 0 || mint.keys.length == undefined) {
          const keys = await mintClass.api.getKeys();
          // Require every /v1/keys entry to correspond to a keyset already validated
          // via /v1/keysets so rogue keysets cannot bypass validateKeysetsForMint.
          const validKeys = Array.isArray(keys?.keysets)
            ? keys.keysets.filter((entry) => {
                const meta = keysetMetaById.get(entry?.id);
                return Boolean(meta) && isValidVerifiedMintKeys(entry, meta);
              })
            : [];
          if (validKeys.length === 0) {
            throw new Error("Mint returned no valid keysets from /v1/keys");
          }
          getStoredMint().keys = validKeys;
        }
        // reload mint from local storage
        mint = getStoredMint();
        // defensively drop any corrupted or unverified entries before lookup
        mint.keys = (mint.keys || []).filter((entry) => {
          const meta =
            keysetMetaById.get(entry?.id) ??
            mint.keysets?.find((k) => k.id === entry?.id);
          return Boolean(meta) && isValidVerifiedMintKeys(entry, meta);
        });

        // for each keyset we do not have keys for, fetch keys
        for (const keyset of keysets) {
          if (!mint.keys.find((k) => k.id === keyset.id)) {
            const keys = await mintClass.api.getKeys(keyset.id);
            const matchedKey = Array.isArray(keys?.keysets)
              ? keys.keysets.find(
                  (entry) =>
                    entry?.id === keyset.id &&
                    isValidVerifiedMintKeys(entry, keyset)
                )
              : undefined;
            if (!matchedKey) {
              throw new Error(
                `Mint returned invalid or unverified keys for keyset ${keyset.id}`
              );
            }
            const stored = getStoredMint();
            stored.keys.push(matchedKey);
            mint = stored;
          }
        }

        const finalMint = getStoredMint();
        finalMint.lastKeysetsUpdated = new Date().toISOString();
        return finalMint;
      } catch (error: any) {
        console.error(error);
        try {
          // notifyApiError(error, this.t("wallet.mint.notifications.could_not_get_keys"));
        } catch {}
        throw error;
      }
    },
    fetchMintKeysets: async function (mint: StoredMint) {
      // fetches and stores keysets for a mint
      try {
        const mintClass = new MintClass(mint);
        const data = await mintClass.api.getKeySets();
        if (!Array.isArray(data?.keysets)) {
          throw new Error("Mint returned malformed keysets response");
        }
        const keysets = data.keysets;
        if (keysets.length > 0) {
          // check bounds, unit immutability, intra-mint, same-mint, and cross-mint collisions
          await this.checkForMintKeysetIdCollisions(mint, keysets);
          // store keysets in mint and update local storage
          // merge new keysets with existing ones instead of overwriting
          const storedMint = this.mints.find((m) => m.url === mint.url);
          if (storedMint) {
            const existingKeysets = storedMint.keysets || [];
            const mergedKeysets = [...existingKeysets];

            // Add or update keysets
            for (const newKeyset of keysets) {
              const existingIndex = mergedKeysets.findIndex(
                (k) => k.id === newKeyset.id
              );
              if (existingIndex !== -1) {
                // Update existing keyset
                mergedKeysets[existingIndex] = newKeyset;
              } else {
                // Add new keyset
                mergedKeysets.push(newKeyset);
              }
            }

            storedMint.keysets = mergedKeysets;
          }
        }
        return keysets;
      } catch (error: any) {
        console.error(error);
        throw error;
      }
    },
    removeMint: async function (url: string) {
      this.mints = this.mints.filter((m) => m.url !== url);
      if (url === this.activeMintUrl) {
        this.activeMintUrl = "";
        if (this.mints.length > 0) {
          await this.activateMint(this.mints[0], false);
        }
      }
      notifySuccess(this.t("wallet.mint.notifications.removed"));

      // Trigger Nostr backup if enabled
      this.triggerNostrBackup();
    },
    assertMintError: function (
      response: Record<string, unknown>,
      verbose = true
    ) {
      if (response.error != null) {
        if (verbose) {
          notifyError(
            String(response.error),
            this.t("wallet.mint.notifications.error")
          );
        }
        throw new Error(`Mint error: ${response.error}`);
      }
    },

    // Trigger Nostr backup when mints change
    triggerNostrBackup: async function () {
      try {
        const nostrMintBackupStore = useNostrMintBackupStore();

        if (nostrMintBackupStore.enabled && nostrMintBackupStore.needsBackup) {
          setTimeout(async () => {
            try {
              await nostrMintBackupStore.backupMintsToNostr();
            } catch (error) {
              console.error("Failed to backup mints to Nostr:", error);
            }
          }, 1000);
        }
      } catch (error) {
        console.error("Failed to trigger Nostr backup:", error);
      }
    },
  },
});
