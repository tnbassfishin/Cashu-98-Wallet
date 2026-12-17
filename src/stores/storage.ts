import { defineStore } from "pinia";
import { useWalletStore } from "./wallet";
import {
  MAX_KEYSET_INPUT_FEE_PPK,
  MAX_KEYSETS_PER_MINT,
  keysetIdToDerivationInt,
  useMintsStore,
} from "./mints";
import { useLocalStorage } from "@vueuse/core";
import { notifyError, notifySuccess } from "../js/notify";
import { HistoryToken, useTokensStore } from "./tokens";
import { currentDateStr } from "src/js/utils";
import { useProofsStore } from "./proofs";
import {
  buildPaymentRowsFromLegacyInvoice,
  LegacyInvoiceHistory,
  usePaymentHistoryStore,
} from "./paymentHistory";
import { cashuDb } from "./dexie";
import { useTransactionWorkerStore } from "src/stores/transactionWorker";
import { deserializeProofs, JSONInt } from "@cashu/cashu-ts";
import {
  cashuAmountToNumber,
  normalizeCashuQuoteAmounts,
} from "src/js/cashu-amount";
import {
  assertSafeHttpsUrl,
  assertSafeWssRelayUrl,
  safeHttpsImageUrl,
} from "src/js/url-validation";
import { validateMnemonic } from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english.js";
import { hexToBytes } from "@noble/hashes/utils.js";
import { isValidSecp256k1PrivateKey } from "src/js/crypto-utils";
import { normalizeNpubCashBaseHost } from "./npubcash";
import { prepareForWalletWipe, useVaultStore } from "./vault";
import { promptSecret } from "src/js/secret-prompt";

const ENCRYPTED_BACKUP_FORMAT = "cashu-encrypted-backup";
const ENCRYPTED_BACKUP_VERSION = 1;
const BACKUP_PBKDF2_ITERATIONS = 600_000;
const MIN_BACKUP_PBKDF2_ITERATIONS = 100_000;
const MAX_BACKUP_PBKDF2_ITERATIONS = 5_000_000;
const BACKUP_SALT_BYTES = 16;
const BACKUP_IV_BYTES = 12;

type EncryptedBackupEnvelope = {
  format: typeof ENCRYPTED_BACKUP_FORMAT;
  version: typeof ENCRYPTED_BACKUP_VERSION;
  kdf: "PBKDF2-SHA256";
  iterations: number;
  cipher: "AES-256-GCM";
  salt: string;
  iv: string;
  ciphertext: string;
};

// Strict allowlist of localStorage keys accepted during backup restore.
// Intentionally excludes dangerous developer flags (e.g. cashu.ui.showDebugConsole).
const ALLOWED_RESTORE_LOCALSTORAGE_KEYS = new Set<string>([
  "cashu.mnemonic",
  "cashu.keysetCounters",
  "cashu.activeUnit",
  "cashu.activeMintUrl",
  "cashu.mints",
  "cashu.P2PKKeys",
  "cashu.p2pk.showP2PkButtonInDrawer",
  "cashu.nwc.enabled",
  "cashu.nwc.connections",
  "cashu.nwc.seenCommandsUntil",
  "cashu.ndk.pubkey",
  "cashu.nostr.relays",
  "cashu.ndk.signerType",
  "cashu.ndk.nip46Token",
  "cashu.ndk.privateKeySignerPrivateKey",
  "cashu.ndk.seedSignerPublicKey",
  "cashu.ndk.lastEventTimestamp",
  "cashu.ndk.nip17EventIdsWeHaveSeen",
  "cashu.nip60.enabled",
  "cashu.nip60.pubkey",
  "cashu.nostrMintBackup.lastBackupTimestamp",
  "cashu.pr.enable",
  "cashu.pr.receive",
  "cashu.pr.ours",
  "cashu.pr.selected_index",
  "cashu.npubcash.storageVersion",
  "cashu.npubcash.enabled",
  "cashu.npubcash.claimAutomatically",
  "cashu.npubcash.showAddressOnReceive",
  "cashu.npubcash.lastCheck",
  "cashu.npubcash.address",
  "cashu.npubcash.mintUrl",
  "cashu.npubcash.baseHost",
  "cashu.settings.getBitcoinPrice",
  "cashu.settings.bitcoinPriceCurrency",
  "cashu.settings.checkSentTokens",
  "cashu.settings.checkIncomingInvoices",
  "cashu.settings.periodicallyCheckIncomingInvoices",
  "cashu.settings.checkInvoicesOnStartup",
  "cashu.settings.useWebsockets",
  "cashu.settings.defaultNostrRelays",
  "cashu.settings.includeFeesInSendAmount",
  "cashu.settings.nfcEncoding",
  "cashu.settings.useNumericKeyboard",
  "cashu.settings.enableReceiveSwaps",
  "cashu.settings.autoPasteEcashReceive",
  "cashu.settings.auditorEnabled",
  "cashu.settings.auditorUrl",
  "cashu.settings.auditorApiUrl",
  "cashu.settings.bip177",
  "cashu.settings.multinutEnabled",
  "cashu.settings.nostrMintBackupEnabled",
  "cashu.settings.fetchOnchainMetadata",
  "cashu.ui.hideBalance",
  "cashu.ui.tab",
  "cashu.ui.expandHistory",
  "cashu.ui.showNfcButtonInDrawer",
  "cashu.theme",
  "cashu.darkMode",
  "cashu.dexie.migrated",
  "cashu.welcome.showWelcome",
  "cashu.welcome.termsAccepted",
]);

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

async function deriveBackupAesKey(
  passphrase: string,
  salt: Uint8Array,
  iterations: number,
  usage: KeyUsage[]
): Promise<CryptoKey> {
  const baseKey = await globalThis.crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(passphrase),
    "PBKDF2",
    false,
    ["deriveKey"]
  );
  return globalThis.crypto.subtle.deriveKey(
    {
      name: "PBKDF2",
      salt,
      iterations,
      hash: "SHA-256",
    },
    baseKey,
    { name: "AES-GCM", length: 256 },
    false,
    usage
  );
}

export async function encryptBackupPayload(
  plaintext: string,
  passphrase: string
): Promise<EncryptedBackupEnvelope> {
  const salt = globalThis.crypto.getRandomValues(new Uint8Array(16));
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveBackupAesKey(
    passphrase,
    salt,
    BACKUP_PBKDF2_ITERATIONS,
    ["encrypt"]
  );
  const encrypted = await globalThis.crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    key,
    new TextEncoder().encode(plaintext)
  );
  return {
    format: ENCRYPTED_BACKUP_FORMAT,
    version: ENCRYPTED_BACKUP_VERSION,
    kdf: "PBKDF2-SHA256",
    iterations: BACKUP_PBKDF2_ITERATIONS,
    cipher: "AES-256-GCM",
    salt: bytesToBase64(salt),
    iv: bytesToBase64(iv),
    ciphertext: bytesToBase64(new Uint8Array(encrypted)),
  };
}

export async function decryptBackupPayload(
  envelope: EncryptedBackupEnvelope,
  passphrase: string
): Promise<string> {
  if (
    envelope.format !== ENCRYPTED_BACKUP_FORMAT ||
    envelope.version !== ENCRYPTED_BACKUP_VERSION ||
    envelope.kdf !== "PBKDF2-SHA256" ||
    envelope.cipher !== "AES-256-GCM" ||
    !Number.isInteger(envelope.iterations) ||
    envelope.iterations < MIN_BACKUP_PBKDF2_ITERATIONS ||
    envelope.iterations > MAX_BACKUP_PBKDF2_ITERATIONS ||
    typeof envelope.salt !== "string" ||
    typeof envelope.iv !== "string" ||
    typeof envelope.ciphertext !== "string"
  ) {
    throw new Error("Unsupported encrypted backup format");
  }
  const salt = base64ToBytes(envelope.salt);
  const iv = base64ToBytes(envelope.iv);
  const ciphertext = base64ToBytes(envelope.ciphertext);
  if (salt.length !== BACKUP_SALT_BYTES || iv.length !== BACKUP_IV_BYTES) {
    throw new Error("Invalid encrypted backup cryptographic parameters");
  }
  const key = await deriveBackupAesKey(passphrase, salt, envelope.iterations, [
    "decrypt",
  ]);
  const decrypted = await globalThis.crypto.subtle.decrypt(
    { name: "AES-GCM", iv },
    key,
    ciphertext
  );
  return new TextDecoder().decode(decrypted);
}

export function validateRestoredLocalStorageEntry(
  key: string,
  value: unknown
): boolean {
  if (
    !ALLOWED_RESTORE_LOCALSTORAGE_KEYS.has(key) ||
    typeof value !== "string"
  ) {
    return false;
  }
  if (key === "cashu.mnemonic") {
    const trimmed = value.trim();
    if (!trimmed || !validateMnemonic(trimmed, wordlist)) {
      return false;
    }
    return true;
  }
  if (key === "cashu.mints") {
    try {
      const parsed = JSON.parse(value);
      if (!Array.isArray(parsed) || parsed.length > 256) return false;
      const seenKeysetIds = new Set<string>();
      const seenDerivationInts = new Map<number, string>();
      for (const mint of parsed) {
        if (!mint || typeof mint !== "object" || typeof mint.url !== "string") {
          return false;
        }
        assertSafeHttpsUrl(mint.url, {
          allowLocalHttp: true,
          allowOnionHttp: true,
        });
        if (mint.keysets !== undefined) {
          if (
            !Array.isArray(mint.keysets) ||
            mint.keysets.length > MAX_KEYSETS_PER_MINT
          ) {
            return false;
          }
          for (const ks of mint.keysets) {
            if (
              !ks ||
              typeof ks !== "object" ||
              typeof ks.id !== "string" ||
              !ks.id.trim() ||
              ks.id.trim().length > 128 ||
              typeof ks.unit !== "string" ||
              !ks.unit.trim() ||
              ks.unit.trim().length > 32
            ) {
              return false;
            }
            if (ks.input_fee_ppk !== undefined && ks.input_fee_ppk !== null) {
              if (
                typeof ks.input_fee_ppk !== "number" ||
                !Number.isFinite(ks.input_fee_ppk) ||
                ks.input_fee_ppk < 0 ||
                ks.input_fee_ppk > MAX_KEYSET_INPUT_FEE_PPK
              ) {
                return false;
              }
            }
            if (seenKeysetIds.has(ks.id)) {
              return false;
            }
            const derivInt = keysetIdToDerivationInt(ks.id);
            const collidingId = seenDerivationInts.get(derivInt);
            if (collidingId && collidingId !== ks.id) {
              return false;
            }
            seenKeysetIds.add(ks.id);
            seenDerivationInts.set(derivInt, ks.id);
          }
        }
      }
    } catch {
      return false;
    }
  } else if (key === "cashu.activeMintUrl") {
    if (value.trim() !== "") {
      try {
        assertSafeHttpsUrl(value, {
          allowLocalHttp: true,
          allowOnionHttp: true,
        });
      } catch {
        return false;
      }
    }
  } else if (key === "cashu.npubcash.mintUrl") {
    if (value.trim() !== "" && value.trim() !== "null") {
      try {
        assertSafeHttpsUrl(value, {
          allowLocalHttp: true,
          allowOnionHttp: true,
        });
      } catch {
        return false;
      }
    }
  } else if (key === "cashu.npubcash.baseHost") {
    try {
      normalizeNpubCashBaseHost(value);
    } catch {
      return false;
    }
  } else if (
    key === "cashu.settings.auditorUrl" ||
    key === "cashu.settings.auditorApiUrl"
  ) {
    try {
      assertSafeHttpsUrl(value, { disallowPrivateHosts: true });
    } catch {
      return false;
    }
  } else if (
    key === "cashu.nostr.relays" ||
    key === "cashu.settings.defaultNostrRelays"
  ) {
    try {
      const parsed = JSON.parse(value);
      if (!Array.isArray(parsed)) return false;
      for (const r of parsed) {
        if (typeof r !== "string") return false;
        assertSafeWssRelayUrl(r);
      }
    } catch {
      return false;
    }
  } else if (key === "cashu.keysetCounters") {
    try {
      const parsed = JSON.parse(value);
      if (!Array.isArray(parsed) || parsed.length > 4096) return false;
      for (const entry of parsed) {
        if (
          !entry ||
          typeof entry !== "object" ||
          typeof entry.id !== "string" ||
          !entry.id.trim() ||
          entry.id.trim().length > 128 ||
          !Number.isSafeInteger(entry.counter) ||
          entry.counter < 0 ||
          entry.counter > 0x7fffffff
        ) {
          return false;
        }
      }
    } catch {
      return false;
    }
  } else if (key === "cashu.P2PKKeys") {
    try {
      const parsed = JSON.parse(value);
      if (!Array.isArray(parsed) || parsed.length > 1024) return false;
      for (const entry of parsed) {
        if (
          !entry ||
          typeof entry !== "object" ||
          typeof entry.publicKey !== "string" ||
          !/^(0[23])?[0-9a-f]{64}$/i.test(entry.publicKey) ||
          typeof entry.privateKey !== "string" ||
          !/^[0-9a-f]{64}$/i.test(entry.privateKey) ||
          !isValidSecp256k1PrivateKey(hexToBytes(entry.privateKey))
        ) {
          return false;
        }
      }
    } catch {
      return false;
    }
  } else if (key === "cashu.nwc.connections") {
    try {
      const parsed = JSON.parse(value);
      if (!Array.isArray(parsed) || parsed.length > 128) return false;
      for (const entry of parsed) {
        if (
          !entry ||
          typeof entry !== "object" ||
          typeof entry.walletPublicKey !== "string" ||
          !/^[0-9a-f]{64}$/i.test(entry.walletPublicKey) ||
          typeof entry.walletPrivateKey !== "string" ||
          !/^[0-9a-f]{64}$/i.test(entry.walletPrivateKey) ||
          !isValidSecp256k1PrivateKey(hexToBytes(entry.walletPrivateKey)) ||
          typeof entry.connectionSecret !== "string" ||
          !/^[0-9a-f]{64}$/i.test(entry.connectionSecret) ||
          !isValidSecp256k1PrivateKey(hexToBytes(entry.connectionSecret)) ||
          typeof entry.connectionPublicKey !== "string" ||
          !/^[0-9a-f]{64}$/i.test(entry.connectionPublicKey)
        ) {
          return false;
        }
        if (
          entry.allowanceLeft !== undefined &&
          (typeof entry.allowanceLeft !== "number" ||
            !Number.isSafeInteger(entry.allowanceLeft) ||
            entry.allowanceLeft < 0)
        ) {
          return false;
        }
        if (
          entry.processedRequests !== undefined &&
          (!Array.isArray(entry.processedRequests) ||
            entry.processedRequests.length > 1000)
        ) {
          return false;
        }
      }
    } catch {
      return false;
    }
  } else if (key === "cashu.pr.ours") {
    try {
      const parsed = JSON.parse(value);
      if (!Array.isArray(parsed) || parsed.length > 1024) return false;
      for (const entry of parsed) {
        if (
          !entry ||
          typeof entry !== "object" ||
          typeof entry.id !== "string" ||
          !entry.id.trim() ||
          typeof entry.encoded !== "string" ||
          !entry.encoded.trim()
        ) {
          return false;
        }
        if (entry.mints !== undefined) {
          if (!Array.isArray(entry.mints)) return false;
          for (const m of entry.mints) {
            if (typeof m !== "string") return false;
            assertSafeHttpsUrl(m, {
              allowLocalHttp: true,
              allowOnionHttp: true,
            });
          }
        }
      }
    } catch {
      return false;
    }
  }
  return true;
}

function isSafeRestoredMintUrl(url: unknown): boolean {
  if (typeof url !== "string" || !url.trim()) return false;
  try {
    assertSafeHttpsUrl(url, { allowLocalHttp: true, allowOnionHttp: true });
    return true;
  } catch {
    return false;
  }
}

export function filterValidRestoredPaymentRows(rows: any[]): any[] {
  return rows.filter(
    (row) =>
      row &&
      typeof row === "object" &&
      !Array.isArray(row) &&
      typeof row.id === "string" &&
      row.id.length > 0 &&
      typeof row.quote === "string" &&
      row.quote.length > 0 &&
      typeof row.amount === "number" &&
      Number.isFinite(row.amount) &&
      isSafeRestoredMintUrl(row.mint)
  );
}

export function filterValidRestoredQuoteRows(rows: any[]): any[] {
  return rows.filter(
    (row) =>
      row &&
      typeof row === "object" &&
      !Array.isArray(row) &&
      typeof row.quote === "string" &&
      row.quote.length > 0
  );
}

export function filterValidRestoredProofs(rows: unknown[]): any[] {
  if (!Array.isArray(rows)) return [];
  return rows.filter((row: any) => {
    if (!row || typeof row !== "object" || Array.isArray(row)) return false;
    if (
      typeof row.secret !== "string" ||
      !row.secret.length ||
      typeof row.id !== "string" ||
      !row.id.length ||
      typeof row.C !== "string" ||
      !row.C.length
    ) {
      return false;
    }
    try {
      const amount = cashuAmountToNumber(row.amount);
      return Number.isSafeInteger(amount) && amount > 0;
    } catch {
      return false;
    }
  });
}

export function filterValidRestoredEcashRows(rows: any[]): any[] {
  return rows.filter(
    (row) =>
      row &&
      typeof row === "object" &&
      !Array.isArray(row) &&
      typeof row.id === "string" &&
      row.id.length > 0 &&
      typeof row.amount === "number" &&
      Number.isFinite(row.amount) &&
      isSafeRestoredMintUrl(row.mint)
  );
}

export function stringifyBackupTable(rows: unknown[]): string {
  const serialized = JSONInt.stringify(rows);
  if (serialized === undefined) {
    throw new Error("Could not serialize wallet backup table");
  }
  return serialized;
}

export function parseBackupTable(value: string): any[] {
  const parsed = JSONInt.parse(value);
  if (!Array.isArray(parsed)) {
    throw new Error("Invalid wallet backup table");
  }
  return parsed;
}

export const useStorageStore = defineStore("storage", {
  state: () => ({
    lastLocalStorageCleanUp: useLocalStorage(
      "cashu.lastLocalStorageCleanUp",
      new Date()
    ),
  }),
  actions: {
    restoreFromBackup: async function (backup: any, passphrase?: string) {
      const proofsStore = useProofsStore();
      if (!backup || typeof backup !== "object" || Array.isArray(backup)) {
        notifyError("Unrecognized Backup Format!");
        return;
      }

      let resolvedBackup = backup;
      if (backup.format === ENCRYPTED_BACKUP_FORMAT) {
        const secret =
          passphrase ??
          (await promptSecret({
            title: "Decrypt Wallet Backup",
            message: "Enter the passphrase to decrypt this wallet backup.",
            label: "Backup Passphrase",
            minLength: 1,
          }));
        if (!secret) {
          notifyError("Backup decryption cancelled");
          return;
        }
        try {
          const decryptedText = await decryptBackupPayload(backup, secret);
          resolvedBackup = JSON.parse(decryptedText);
        } catch {
          notifyError("Failed to decrypt backup. Check your passphrase.");
          return;
        }
      } else if (
        typeof window !== "undefined" &&
        typeof window.confirm === "function" &&
        !window.confirm(
          "This backup file is NOT encrypted. Only restore unencrypted backups you trust. Continue?"
        )
      ) {
        notifyError("Backup restore cancelled");
        return;
      }

      if (
        !resolvedBackup ||
        typeof resolvedBackup !== "object" ||
        Array.isArray(resolvedBackup)
      ) {
        notifyError("Unrecognized Backup Format!");
        return;
      }

      // Phase 1: Parse and validate all backup tables and localStorage entries
      // BEFORE resetting the active vault envelope or mutating any storage.
      const keys = Object.keys(resolvedBackup);
      let validatedProofs: any[] | null = null;
      let validatedPaymentHistory: any[] | null = null;
      let validatedMintQuotes: any[] | null = null;
      let validatedMeltQuotes: any[] | null = null;
      let validatedEcashHistory: any[] | null = null;
      let validatedLegacyInvoices:
        | ReturnType<typeof buildPaymentRowsFromLegacyInvoice>[]
        | null = null;
      let validatedLegacyHistoryTokens: any[] | null = null;
      const validatedLocalStorageEntries: Array<[string, string]> = [];

      try {
        for (const key of keys) {
          if (
            key === "__proto__" ||
            key === "constructor" ||
            key === "prototype"
          ) {
            continue;
          }
          if (key === "cashu.dexie.db.proofs") {
            const deserialized = deserializeProofs(resolvedBackup[key]);
            validatedProofs = filterValidRestoredProofs(deserialized);
          } else if (key === "cashu.dexie.db.paymentHistory") {
            validatedPaymentHistory = filterValidRestoredPaymentRows(
              parseBackupTable(resolvedBackup[key])
            );
          } else if (key === "cashu.dexie.db.mintQuotes") {
            validatedMintQuotes = filterValidRestoredQuoteRows(
              parseBackupTable(resolvedBackup[key])
            ).map(normalizeCashuQuoteAmounts);
          } else if (key === "cashu.dexie.db.meltQuotes") {
            validatedMeltQuotes = filterValidRestoredQuoteRows(
              parseBackupTable(resolvedBackup[key])
            ).map(normalizeCashuQuoteAmounts);
          } else if (key === "cashu.dexie.db.ecashHistory") {
            validatedEcashHistory = filterValidRestoredEcashRows(
              parseBackupTable(resolvedBackup[key])
            );
          } else if (key === "cashu.invoiceHistory") {
            const parsedLegacy = JSON.parse(resolvedBackup[key]);
            const validLegacy = (
              Array.isArray(parsedLegacy) ? parsedLegacy : []
            ).filter(
              (invoice: any) =>
                invoice &&
                typeof invoice === "object" &&
                isSafeRestoredMintUrl(invoice.mint) &&
                typeof invoice.quote === "string" &&
                invoice.quote.length > 0
            ) as LegacyInvoiceHistory[];
            validatedLegacyInvoices = validLegacy.map((invoice) =>
              buildPaymentRowsFromLegacyInvoice(invoice)
            );
          } else if (key === "cashu.historyTokens") {
            const parsedTokens = JSON.parse(resolvedBackup[key]);
            validatedLegacyHistoryTokens = (
              Array.isArray(parsedTokens) ? parsedTokens : []
            )
              .filter(
                (historyToken: any) =>
                  historyToken &&
                  typeof historyToken === "object" &&
                  isSafeRestoredMintUrl(historyToken.mint) &&
                  typeof historyToken.amount === "number" &&
                  Number.isFinite(historyToken.amount)
              )
              .map((historyToken: HistoryToken) => ({
                ...historyToken,
                id:
                  historyToken.id ||
                  (globalThis.crypto?.randomUUID
                    ? globalThis.crypto.randomUUID()
                    : bytesToBase64(
                        globalThis.crypto.getRandomValues(new Uint8Array(16))
                      )),
              }));
          } else if (
            validateRestoredLocalStorageEntry(key, resolvedBackup[key])
          ) {
            let valueToStore = resolvedBackup[key];
            if (key === "cashu.mints") {
              const parsedMints = JSON.parse(valueToStore);
              const sanitizedMints = parsedMints.map((mint: any) => {
                if (mint?.info && typeof mint.info === "object") {
                  return {
                    ...mint,
                    info: {
                      ...mint.info,
                      icon_url: safeHttpsImageUrl(mint.info.icon_url),
                    },
                  };
                }
                return mint;
              });
              valueToStore = JSON.stringify(sanitizedMints);
            }
            validatedLocalStorageEntries.push([key, valueToStore]);
          }
        }
      } catch (error) {
        console.error(
          "Backup validation failed; preserving existing wallet state:",
          error
        );
        notifyError("Invalid or corrupted backup file. Restore aborted.");
        return;
      }

      const hasValidatedData =
        validatedProofs !== null ||
        validatedPaymentHistory !== null ||
        validatedMintQuotes !== null ||
        validatedMeltQuotes !== null ||
        validatedEcashHistory !== null ||
        validatedLegacyInvoices !== null ||
        validatedLegacyHistoryTokens !== null ||
        validatedLocalStorageEntries.length > 0;
      if (!hasValidatedData) {
        notifyError("Invalid or unrecognized backup file. Restore aborted.");
        return;
      }

      // Phase 2: All backup tables validated — halt background writers, clear stale
      // wallet state, reset vault state, and apply the validated backup cleanly.
      try {
        await prepareForWalletWipe();
      } catch {}
      try {
        await useVaultStore().resetVaultStateForRestore();
      } catch {}
      await cashuDb.transaction(
        "rw",
        cashuDb.proofs,
        cashuDb.paymentHistory,
        cashuDb.mintQuotes,
        cashuDb.meltQuotes,
        cashuDb.ecashHistory,
        async () => {
          await cashuDb.proofs.clear();
          await cashuDb.paymentHistory.clear();
          await cashuDb.mintQuotes.clear();
          await cashuDb.meltQuotes.clear();
          await cashuDb.ecashHistory.clear();
        }
      );
      for (const allowedKey of ALLOWED_RESTORE_LOCALSTORAGE_KEYS) {
        localStorage.removeItem(allowedKey);
      }

      if (validatedProofs && validatedProofs.length > 0) {
        const sanitizedProofs = validatedProofs.map((row: any) => ({
          ...row,
          amount: cashuAmountToNumber(row.amount),
          reserved: Boolean(row.reserved),
          quote:
            row.reserved && typeof row.quote === "string" && row.quote.trim()
              ? row.quote.trim()
              : undefined,
        }));
        await cashuDb.proofs.bulkPut(sanitizedProofs);
      }
      if (validatedPaymentHistory) {
        await cashuDb.paymentHistory.bulkPut(validatedPaymentHistory);
      }
      if (validatedMintQuotes) {
        await cashuDb.mintQuotes.bulkPut(validatedMintQuotes);
      }
      if (validatedMeltQuotes) {
        await cashuDb.meltQuotes.bulkPut(validatedMeltQuotes);
      }
      if (validatedEcashHistory) {
        await cashuDb.ecashHistory.bulkPut(validatedEcashHistory);
      }
      if (validatedLegacyInvoices) {
        await cashuDb.transaction(
          "rw",
          cashuDb.paymentHistory,
          cashuDb.mintQuotes,
          cashuDb.meltQuotes,
          async () => {
            for (const row of validatedLegacyInvoices!) {
              if (row.mintQuote) await cashuDb.mintQuotes.put(row.mintQuote);
              if (row.meltQuote) await cashuDb.meltQuotes.put(row.meltQuote);
              await cashuDb.paymentHistory.put(row.payment);
            }
          }
        );
      }
      if (validatedLegacyHistoryTokens) {
        await cashuDb.ecashHistory.bulkPut(validatedLegacyHistoryTokens);
      }
      for (const [key, value] of validatedLocalStorageEntries) {
        localStorage.setItem(key, value);
      }
      notifySuccess("Backup restored");
      window.location.reload();
    },
    exportWalletState: async function (passphrase?: string) {
      const secret =
        typeof passphrase === "string"
          ? passphrase
          : await promptSecret({
              title: "Encrypt Wallet Backup",
              message:
                "Enter a strong passphrase (at least 8 characters) to encrypt your wallet backup.",
              label: "Backup Passphrase",
              confirm: true,
              confirmLabel: "Confirm Passphrase",
              minLength: 8,
            });
      if (!secret || secret.length < 8) {
        notifyError(
          "Export cancelled: a passphrase of at least 8 characters is required to encrypt wallet backups."
        );
        return;
      }

      const jsonToSave: any = {};
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (!k || !ALLOWED_RESTORE_LOCALSTORAGE_KEYS.has(k)) {
          continue;
        }
        const v = localStorage.getItem(k);
        jsonToSave[k] = v;
      }
      // Include live vault-protected secrets from RAM when the encrypted vault
      // has scrubbed plaintext keys from localStorage.
      try {
        const vaultSecrets = useVaultStore().getLiveProtectedSecrets();
        for (const [k, v] of Object.entries(vaultSecrets)) {
          if (
            ALLOWED_RESTORE_LOCALSTORAGE_KEYS.has(k) &&
            typeof v === "string"
          ) {
            jsonToSave[k] = v;
          }
        }
      } catch {}
      // proofs table *magic*
      const proofs = await useProofsStore().getProofs();
      jsonToSave["cashu.dexie.db.proofs"] = JSONInt.stringify(proofs);
      jsonToSave["cashu.dexie.db.paymentHistory"] = stringifyBackupTable(
        await cashuDb.paymentHistory.toArray()
      );
      jsonToSave["cashu.dexie.db.mintQuotes"] = stringifyBackupTable(
        await cashuDb.mintQuotes.toArray()
      );
      jsonToSave["cashu.dexie.db.meltQuotes"] = stringifyBackupTable(
        await cashuDb.meltQuotes.toArray()
      );
      jsonToSave["cashu.dexie.db.ecashHistory"] = stringifyBackupTable(
        await cashuDb.ecashHistory.toArray()
      );

      const plaintext = JSON.stringify(jsonToSave);
      const encryptedEnvelope = await encryptBackupPayload(plaintext, secret);
      const textToSave = JSON.stringify(encryptedEnvelope);
      const textToSaveAsBlob = new Blob([textToSave], {
        type: "application/json",
      });
      const textToSaveAsURL = window.URL.createObjectURL(textToSaveAsBlob);

      const fileName = `cashu_me_backup_${currentDateStr()}.enc.json`;
      const downloadLink = document.createElement("a");
      downloadLink.download = fileName;
      downloadLink.textContent = "Download File";
      downloadLink.href = textToSaveAsURL;
      downloadLink.style.display = "none";
      document.body.appendChild(downloadLink);
      downloadLink.click();
      downloadLink.remove();
      setTimeout(() => {
        window.URL.revokeObjectURL(textToSaveAsURL);
      }, 1000);
      notifySuccess("Encrypted wallet backup exported");
    },
    checkLocalStorage: async function () {
      const needsCleanup = this.checkLocalStorageQuota();
      if (needsCleanup) {
        await this.cleanUpLocalStorage(true);
      } else {
        await this.cleanUpLocalStorageScheduler();
      }
    },
    checkLocalStorageQuota: function (): boolean {
      // determine if the user might have exceeded the local storage quota
      // store 10kb of data in local storage to check if it fails
      const localStorageSize = JSON.stringify(localStorage).length;
      console.log(`Local storage size: ${localStorageSize} bytes`);
      const data = new Array(10240).join("x");
      try {
        localStorage.setItem("cashu.test", data);
        localStorage.removeItem("cashu.test");
        return false;
      } catch (e) {
        console.log("Local storage quota exceeded");
        notifyError(
          "Local storage quota exceeded. Clean up your local storage."
        );
        return true;
      }
    },
    cleanUpLocalStorageScheduler: async function () {
      const cleanUpInterval = 1000 * 60 * 60 * 24 * 7; // 7 day
      const lastCleanUp = this.lastLocalStorageCleanUp;
      if (
        !lastCleanUp ||
        isNaN(new Date(lastCleanUp).getTime()) ||
        new Date().getTime() - new Date(lastCleanUp).getTime() > cleanUpInterval
      ) {
        console.log(`Last clean up: ${lastCleanUp}, cleaning up local storage`);
        await this.cleanUpLocalStorage();
      }
    },
    cleanUpLocalStorage: async function (verbose = false) {
      const walletStore = useWalletStore();
      const tokenStore = useTokensStore();
      const localStorageSizeBefore = JSON.stringify(localStorage).length;

      // delete cashu.spentProofs from local storage
      localStorage.removeItem("cashu.spentProofs");

      // from all paid invoices in this.invoiceHistory, delete the oldest so that only max 100 remain
      const max_history = 200;
      await usePaymentHistoryStore().deleteOldPaidPayments(
        max_history,
        useTransactionWorkerStore().queuedQuoteIds()
      );
      walletStore.syncPaymentHistoryCache?.();

      // walk through the oldest paid tokenStore.historyTokens and delete the token
      await tokenStore.redactOldPaidTokens(max_history);

      const localStorageSizeAfter = JSON.stringify(localStorage).length;
      const localStorageSizeDiff =
        localStorageSizeBefore - localStorageSizeAfter;
      console.log(`Cleaned up ${localStorageSizeDiff} bytes of local storage`);
      if (localStorageSizeDiff > 0 && verbose) {
        notifySuccess(`Cleaned up ${localStorageSizeDiff} bytes`);
      }
      this.lastLocalStorageCleanUp = new Date();
    },
  },
  getters: {
    canPasteFromClipboard() {
      return (
        window.isSecureContext &&
        navigator.clipboard &&
        navigator.clipboard.readText
      );
    },
  },
});
