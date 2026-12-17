import { defineStore } from "pinia";
import { JSONInt } from "@cashu/cashu-ts";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { useWalletStore, clearAllSentTokenSubscriptions } from "./wallet";
import { clearAllMintQuoteSubscriptions } from "./walletWebsocket";
import { useSendTokensStore } from "./sendTokensStore";
import { useReceiveTokensStore } from "./receiveTokensStore";
import { useP2PKStore } from "./p2pk";
import { useNWCStore } from "./nwc";
import { useNostrStore } from "./nostr";
import { useProofsStore } from "./proofs";
import { useMintsStore } from "./mints";
import { useTokensStore } from "./tokens";
import { usePaymentHistoryStore } from "./paymentHistory";
import { useNostrMintBackupStore } from "./nostrMintBackup";
import { useRestoreStore } from "./restore";
import { useNpubCashStore } from "./npubcash";
import { useTransactionWorkerStore } from "./transactionWorker";
import { useWorkersStore } from "./workers";
import { useUiStore } from "./ui";
import { createVerifiedNdk } from "src/js/nostr-utils";
import { finishSecretPrompt } from "src/js/secret-prompt";
import { cashuDb } from "./dexie";
import {
  getVaultMutationGeneration,
  hasActiveCriticalWalletWrites,
  markVaultEnvelopeDirty,
  registerVaultLockedChecker,
  waitForCriticalWalletWrites,
} from "./vaultState";

export const VAULT_ENABLED_KEY = "cashu.vault.enabled";
export const VAULT_ENVELOPE_KEY = "cashu.vault.envelope";
export const VAULT_STORAGE_KEY = "cashu.vault.storage";
export const VAULT_REVISION_KEY = "cashu.vault.revision";
export const VAULT_ENVELOPE_FRESH_KEY = "cashu.vault.envelopeFresh";
export const VAULT_DEXIE_SCRUBBED_KEY = "cashu.vault.dexieScrubbed";
export const VAULT_DEXIE_RESTORING_KEY = "cashu.vault.dexieRestoring";

const VAULT_FORMAT = "cashu-encrypted-vault";
const VAULT_VERSION = 3;
const VAULT_SESSION_LOCK_NAME = "cashu-vault-unlocked-session";
const MAX_LOCALSTORAGE_ENVELOPE_CHARS = 2_000_000;
const VAULT_PBKDF2_ITERATIONS = 600_000;
const MIN_VAULT_PBKDF2_ITERATIONS = 100_000;
const MAX_VAULT_PBKDF2_ITERATIONS = 5_000_000;
const VAULT_SALT_BYTES = 16;
const VAULT_IV_BYTES = 12;

export const VAULT_PROTECTED_KEYS = [
  "cashu.mnemonic",
  "cashu.P2PKKeys",
  "cashu.nwc.connections",
  "cashu.ndk.privateKeySignerPrivateKey",
  "cashu.ndk.nip46Token",
  "cashu.worker.outgoing.queue",
] as const;

const VAULT_PROTECTED_KEY_SET = new Set<string>(VAULT_PROTECTED_KEYS);

export type VaultEnvelope = {
  format: typeof VAULT_FORMAT;
  version: 1 | 2 | 3;
  kdf: "PBKDF2-SHA256";
  iterations: number;
  cipher: "AES-256-GCM";
  salt: string;
  iv: string;
  ciphertext: string;
};

type VaultDexieSecrets = {
  proofs: any[];
  pendingEcashTokens: Array<{ id: string; token: string }>;
  paymentSecrets: Array<{
    id: string;
    privKey?: string;
    meltChangeOutputData?: any[];
    meltOutputData?: any[];
  }>;
};

type VaultPayloadV2 = {
  localStorageSecrets: Record<string, string>;
  dexieSecrets?: VaultDexieSecrets;
};

// Module-local ephemeral non-extractable key; never exposed in Pinia state or storage.
let cachedVaultKey: CryptoKey | null = null;
let cachedVaultSalt: string | null = null;
let cachedVaultIterations: number = VAULT_PBKDF2_ITERATIONS;
let lifecycleListenersRegistered = false;
let subscribedStores = new WeakSet<object>();
let activeVaultStoreInstance: object | null = null;
let reactiveSyncUnsubscribers: Array<() => void> = [];
let suppressReactiveSync = false;

function bindActiveVaultStore(owner: object): void {
  if (activeVaultStoreInstance && activeVaultStoreInstance !== owner) {
    for (const unsub of reactiveSyncUnsubscribers) {
      try {
        unsub();
      } catch {}
    }
    reactiveSyncUnsubscribers = [];
    subscribedStores = new WeakSet<object>();
  }
  activeVaultStoreInstance = owner;
}
let syncChain: Promise<void> = Promise.resolve();
let scrubChain: Promise<void> = Promise.resolve();
let lifecycleChain: Promise<void> = Promise.resolve();
let vaultLifecycleEpoch = 0;
let pagehideEpoch = 0;
let activeScrubPromise: Promise<void> | null = null;
const activeScrubProbes = new Set<Promise<void>>();
let sessionLockGeneration = 0;
let releaseSessionLock: (() => void) | null = null;
let sessionLockSettlement: Promise<void> | null = null;
let lockProtectedScrubInFlight = false;
let disableCommitInFlight = false;
let lastObservedProtectedSecretsFingerprint = "";
let lastKnownVaultRevision = 0;

function fingerprintProtectedSecrets(secrets: Record<string, string>): string {
  const encoded = new TextEncoder().encode(JSON.stringify(secrets));
  return bytesToHex(sha256(encoded));
}

function acquireExclusiveUnlockedSessionLock(): Promise<boolean> {
  if (releaseSessionLock) return Promise.resolve(true);
  if (
    typeof navigator === "undefined" ||
    typeof navigator.locks?.request !== "function"
  ) {
    return Promise.resolve(true);
  }
  const gen = ++sessionLockGeneration;
  return new Promise<boolean>((resolveAcquire) => {
    let settled = false;
    const done = navigator.locks
      .request(
        VAULT_SESSION_LOCK_NAME,
        { mode: "exclusive", ifAvailable: true },
        (lock) => {
          if (!lock || gen !== sessionLockGeneration) {
            if (!settled) {
              settled = true;
              resolveAcquire(false);
            }
            return;
          }
          return new Promise<void>((resolveHold) => {
            releaseSessionLock = () => {
              releaseSessionLock = null;
              resolveHold();
            };
            if (!settled) {
              settled = true;
              resolveAcquire(true);
            }
          });
        }
      )
      .catch(() => {
        if (!settled) {
          settled = true;
          resolveAcquire(true);
        }
      })
      .finally(() => {
        if (sessionLockSettlement === done) {
          sessionLockSettlement = null;
        }
      });
    sessionLockSettlement = done;
  });
}

async function releaseUnlockedSessionLock(): Promise<void> {
  if (lockProtectedScrubInFlight && activeScrubPromise) {
    await activeScrubPromise.catch(() => {});
  }
  sessionLockGeneration += 1;
  const settlement = sessionLockSettlement;
  if (releaseSessionLock) {
    const release = releaseSessionLock;
    releaseSessionLock = null;
    release();
  }
  if (settlement) {
    await settlement.catch(() => {});
  }
}

function scrubDexieSecretsIfExclusive(
  markScrubbedFlag = true,
  requireFreshFlag = true
): Promise<void> {
  if (
    typeof navigator === "undefined" ||
    typeof navigator.locks?.request !== "function"
  ) {
    return scrubDexieSecrets(markScrubbedFlag, requireFreshFlag);
  }
  const probe = (async () => {
    // Wait for our own tab's lock release to settle before probing exclusively
    if (sessionLockSettlement && !releaseSessionLock) {
      await sessionLockSettlement.catch(() => {});
    }
    await navigator.locks.request(
      VAULT_SESSION_LOCK_NAME,
      { mode: "exclusive", ifAvailable: true },
      async (lock) => {
        if (!lock) {
          // Another active tab currently holds the exclusive unlocked vault session lock;
          // do not scrub shared IndexedDB proofs out from under that tab.
          return;
        }
        if (
          !cachedVaultKey &&
          typeof localStorage !== "undefined" &&
          localStorage.getItem(VAULT_ENABLED_KEY) === "true" &&
          (!requireFreshFlag ||
            localStorage.getItem(VAULT_ENVELOPE_FRESH_KEY) === "true")
        ) {
          await scrubDexieSecrets(markScrubbedFlag, requireFreshFlag);
        }
      }
    );
  })()
    .catch(() => {})
    .finally(() => {
      activeScrubProbes.delete(probe);
    });
  activeScrubProbes.add(probe);
  return probe;
}

async function scrubDexieSafely(
  markScrubbedFlag = true,
  requireFreshFlag = true
): Promise<void> {
  if (releaseSessionLock) {
    lockProtectedScrubInFlight = true;
    try {
      await scrubDexieSecrets(markScrubbedFlag, requireFreshFlag);
    } finally {
      lockProtectedScrubInFlight = false;
    }
  } else {
    // Once this tab no longer continuously holds the exclusive lock, always
    // require VAULT_ENVELOPE_FRESH_KEY so another tab's unsynced proofs are
    // never wiped.
    await scrubDexieSecretsIfExclusive(markScrubbedFlag, true);
  }
}

function scheduleStartupDexieScrub(): void {
  void scrubDexieSecretsIfExclusive(true, true);
}

async function drainActiveScrubs(): Promise<void> {
  while (activeScrubProbes.size > 0 || activeScrubPromise) {
    if (activeScrubProbes.size > 0) {
      await Promise.all(
        Array.from(activeScrubProbes).map((p) => p.catch(() => {}))
      );
    }
    const current = activeScrubPromise;
    if (current) {
      await current.catch(() => {});
    }
    if (activeScrubProbes.size === 0 && activeScrubPromise === current) {
      break;
    }
  }
}

function runSerializedLifecycle<T>(op: () => Promise<T>): Promise<T> {
  const result = lifecycleChain.then(op, op);
  lifecycleChain = result.then(
    () => undefined,
    () => undefined
  );
  return result;
}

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

async function deriveVaultKey(
  passphrase: string,
  salt: Uint8Array,
  iterations: number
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
    false, // non-extractable
    ["encrypt", "decrypt"]
  );
}

function buildEnvelopeAad(
  meta: Pick<
    VaultEnvelope,
    "format" | "version" | "kdf" | "iterations" | "cipher" | "salt"
  >
): Uint8Array {
  return new TextEncoder().encode(
    JSON.stringify([
      meta.format,
      meta.version,
      meta.kdf,
      meta.iterations,
      meta.cipher,
      meta.salt,
    ])
  );
}

function validateProtectedSecretsMap(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Malformed vault payload");
  }
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!VAULT_PROTECTED_KEY_SET.has(key) || typeof value !== "string") {
      throw new Error("Malformed vault payload");
    }
    result[key] = value;
  }
  return result;
}

async function encryptWithKey(
  key: CryptoKey,
  saltB64: string,
  iterations: number,
  payload: VaultPayloadV2
): Promise<VaultEnvelope> {
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(VAULT_IV_BYTES));
  const serialized = JSONInt.stringify(payload);
  if (serialized === undefined) {
    throw new Error("Could not serialize vault payload");
  }
  const plaintext = new TextEncoder().encode(serialized);
  const header = {
    format: VAULT_FORMAT,
    version: VAULT_VERSION as 3,
    kdf: "PBKDF2-SHA256" as const,
    iterations,
    cipher: "AES-256-GCM" as const,
    salt: saltB64,
  };
  const encrypted = await globalThis.crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: buildEnvelopeAad(header) },
    key,
    plaintext
  );
  return {
    ...header,
    iv: bytesToBase64(iv),
    ciphertext: bytesToBase64(new Uint8Array(encrypted)),
  };
}

function validateEnvelope(raw: unknown): VaultEnvelope {
  const env = raw as VaultEnvelope;
  if (
    !env ||
    typeof env !== "object" ||
    env.format !== VAULT_FORMAT ||
    (env.version !== 1 && env.version !== 2 && env.version !== 3) ||
    env.kdf !== "PBKDF2-SHA256" ||
    env.cipher !== "AES-256-GCM" ||
    !Number.isInteger(env.iterations) ||
    env.iterations < MIN_VAULT_PBKDF2_ITERATIONS ||
    env.iterations > MAX_VAULT_PBKDF2_ITERATIONS ||
    typeof env.salt !== "string" ||
    typeof env.iv !== "string" ||
    typeof env.ciphertext !== "string"
  ) {
    throw new Error("Unsupported encrypted vault format");
  }
  const salt = base64ToBytes(env.salt);
  const iv = base64ToBytes(env.iv);
  if (salt.length !== VAULT_SALT_BYTES || iv.length !== VAULT_IV_BYTES) {
    throw new Error("Invalid encrypted vault cryptographic parameters");
  }
  return env;
}

async function decryptEnvelopePayload(
  rawEnvelope: string,
  passphrase: string
): Promise<{
  key: CryptoKey;
  envelope: VaultEnvelope;
  payload: VaultPayloadV2;
}> {
  const envelope = validateEnvelope(JSON.parse(rawEnvelope));
  const salt = base64ToBytes(envelope.salt);
  const iv = base64ToBytes(envelope.iv);
  const ciphertext = base64ToBytes(envelope.ciphertext);

  const key = await deriveVaultKey(passphrase, salt, envelope.iterations);
  const decryptParams: AesGcmParams =
    envelope.version >= 3
      ? { name: "AES-GCM", iv, additionalData: buildEnvelopeAad(envelope) }
      : { name: "AES-GCM", iv };
  const decrypted = await globalThis.crypto.subtle.decrypt(
    decryptParams,
    key,
    ciphertext
  );
  const parsed = JSONInt.parse(new TextDecoder().decode(decrypted));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Malformed vault payload");
  }
  if (envelope.version === 1) {
    return {
      key,
      envelope,
      payload: {
        localStorageSecrets: validateProtectedSecretsMap(parsed),
      },
    };
  }
  const v2 = parsed as VaultPayloadV2;
  const localStorageSecrets = validateProtectedSecretsMap(
    v2.localStorageSecrets
  );
  return {
    key,
    envelope,
    payload: {
      localStorageSecrets,
      dexieSecrets: v2.dexieSecrets,
    },
  };
}

function collectLiveLocalStorageSecrets(
  preferPinia = false
): Record<string, string> {
  const secrets: Record<string, string> = {};
  const ls = typeof localStorage !== "undefined" ? localStorage : undefined;

  const readKey = (
    key: (typeof VAULT_PROTECTED_KEYS)[number],
    fromPinia: () => string | null
  ) => {
    let piniaVal: string | null = null;
    try {
      piniaVal = fromPinia();
    } catch {
      piniaVal = null;
    }
    const lsVal = ls ? ls.getItem(key) : null;
    if (preferPinia) {
      if (piniaVal !== null) {
        secrets[key] = piniaVal;
      } else if (lsVal !== null) {
        secrets[key] = lsVal;
      }
      return;
    }
    // Before hydration (e.g. initial enableVault), prefer non-empty Pinia or localStorage
    if (piniaVal && piniaVal !== "[]") {
      secrets[key] = piniaVal;
    } else if (lsVal !== null) {
      secrets[key] = lsVal;
    } else if (piniaVal !== null) {
      secrets[key] = piniaVal;
    }
  };

  readKey("cashu.mnemonic", () => {
    const val = useWalletStore().mnemonic;
    return typeof val === "string" && val.length > 0 ? val : null;
  });
  readKey("cashu.P2PKKeys", () => {
    const keys = useP2PKStore().p2pkKeys;
    return Array.isArray(keys) ? JSON.stringify(keys) : null;
  });
  readKey("cashu.nwc.connections", () => {
    const conns = useNWCStore().connections;
    return Array.isArray(conns) ? JSON.stringify(conns) : null;
  });
  readKey("cashu.ndk.privateKeySignerPrivateKey", () => {
    const val = useNostrStore().privateKeySignerPrivateKey;
    return typeof val === "string" && val.length > 0 ? val : null;
  });
  readKey("cashu.ndk.nip46Token", () => {
    const val = useNostrStore().nip46Token;
    return typeof val === "string" && val.length > 0 ? val : null;
  });
  readKey("cashu.worker.outgoing.queue", () => {
    const queue = useTransactionWorkerStore().outgoingPayments;
    return Array.isArray(queue) ? JSON.stringify(queue) : null;
  });

  return secrets;
}

async function collectDexieSecrets(): Promise<VaultDexieSecrets> {
  const [proofs, ecashHistory, paymentHistory] = await Promise.all([
    cashuDb.proofs.toArray(),
    cashuDb.ecashHistory.toArray(),
    cashuDb.paymentHistory.toArray(),
  ]);
  const pendingEcashTokens = ecashHistory
    .filter(
      (row: any) =>
        row &&
        row.status === "pending" &&
        typeof row.id === "string" &&
        typeof row.token === "string" &&
        row.token.length > 0
    )
    .map((row: any) => ({
      id: row.id as string,
      token: row.token as string,
    }));
  const paymentSecrets = paymentHistory
    .filter(
      (row: any) =>
        row &&
        typeof row.id === "string" &&
        (Boolean(row.privKey) ||
          (Array.isArray(row.meltChangeOutputData) &&
            row.meltChangeOutputData.length > 0) ||
          (Array.isArray(row.meltOutputData) && row.meltOutputData.length > 0))
    )
    .map((row: any) => ({
      id: row.id as string,
      privKey: row.privKey,
      meltChangeOutputData: row.meltChangeOutputData,
      meltOutputData: row.meltOutputData,
    }));
  return { proofs, pendingEcashTokens, paymentSecrets };
}

async function refreshDexieBackedStores(): Promise<void> {
  try {
    const proofsStore = useProofsStore();
    proofsStore.proofs = await proofsStore.getProofs();
    proofsStore.updateActiveProofs();
  } catch {}
  try {
    await useTokensStore().refreshEcashHistory({ allowWhileLocked: true });
  } catch {}
  try {
    await usePaymentHistoryStore().refreshFromDexie({ allowWhileLocked: true });
    useWalletStore().syncPaymentHistoryCache?.({ allowWhileLocked: true });
  } catch {}
}

async function isDexieScrubbed(): Promise<boolean> {
  if (
    typeof localStorage !== "undefined" &&
    localStorage.getItem(VAULT_DEXIE_SCRUBBED_KEY) === "true"
  ) {
    return true;
  }
  try {
    const meta = await cashuDb.vault.get("meta");
    if (meta?.dexieScrubbed === true) {
      return true;
    }
  } catch {
    // IndexedDB unavailable in minimal test environments
  }
  return false;
}

async function scrubDexieSecrets(
  markScrubbedFlag = false,
  requireFreshFlag = true
): Promise<void> {
  const run = async () => {
    let txCommitted = false;
    let didScrub = false;
    try {
      await cashuDb.transaction(
        "rw",
        [
          cashuDb.proofs,
          cashuDb.ecashHistory,
          cashuDb.paymentHistory,
          cashuDb.vault,
        ],
        async () => {
          if (
            typeof localStorage !== "undefined" &&
            (localStorage.getItem(VAULT_ENABLED_KEY) !== "true" ||
              (requireFreshFlag &&
                localStorage.getItem(VAULT_ENVELOPE_FRESH_KEY) !== "true"))
          ) {
            return;
          }
          didScrub = true;
          await cashuDb.proofs.clear();
          const ecashRows = await cashuDb.ecashHistory.toArray();
          for (const row of ecashRows) {
            if (row.status === "pending" && row.token) {
              await cashuDb.ecashHistory.update(row.id, { token: undefined });
            }
          }
          const paymentRows = await cashuDb.paymentHistory.toArray();
          for (const row of paymentRows) {
            if (
              row.privKey ||
              row.meltChangeOutputData?.length ||
              row.meltOutputData?.length
            ) {
              await cashuDb.paymentHistory.update(row.id, {
                privKey: undefined,
                meltChangeOutputData: undefined,
                meltOutputData: undefined,
              });
            }
          }
          if (markScrubbedFlag) {
            await cashuDb.vault.put({ id: "meta", dexieScrubbed: true });
          }
        }
      );
      txCommitted = didScrub;
    } catch {
      // IndexedDB unavailable or interrupted during unload
    }
    if (!didScrub) {
      return;
    }
    if (
      markScrubbedFlag &&
      txCommitted &&
      typeof localStorage !== "undefined" &&
      localStorage.getItem(VAULT_ENABLED_KEY) === "true"
    ) {
      try {
        localStorage.setItem(VAULT_DEXIE_SCRUBBED_KEY, "true");
        localStorage.removeItem(VAULT_DEXIE_RESTORING_KEY);
      } catch {
        // Authoritative dexieScrubbed=true flag is already persisted atomically in cashuDb.vault
      }
    }
    try {
      useProofsStore().proofs = [];
      useMintsStore().activeProofs = [];
    } catch {}
    try {
      useTokensStore().historyTokens = [];
    } catch {}
    try {
      const paymentHistoryStore = usePaymentHistoryStore();
      paymentHistoryStore.paymentHistory = [];
      paymentHistoryStore.mintQuotes = [];
      paymentHistoryStore.meltQuotes = [];
      paymentHistoryStore.invoiceHistory = [];
      useWalletStore().invoiceHistory = [];
    } catch {}
  };
  const next = scrubChain.then(run, run);
  scrubChain = next;
  activeScrubPromise = next;
  try {
    await next;
  } finally {
    if (activeScrubPromise === next) {
      activeScrubPromise = null;
    }
  }
}

async function restoreDexieSecrets(
  dexieSecrets?: VaultDexieSecrets,
  requireCommit = false
): Promise<void> {
  if (!dexieSecrets) return;
  if (typeof localStorage !== "undefined") {
    try {
      localStorage.setItem(VAULT_DEXIE_RESTORING_KEY, "true");
    } catch {}
  }
  try {
    await cashuDb.transaction(
      "rw",
      [
        cashuDb.proofs,
        cashuDb.ecashHistory,
        cashuDb.paymentHistory,
        cashuDb.vault,
      ],
      async () => {
        if (Array.isArray(dexieSecrets.proofs) && dexieSecrets.proofs.length) {
          await cashuDb.proofs.bulkPut(dexieSecrets.proofs);
        }
        if (Array.isArray(dexieSecrets.pendingEcashTokens)) {
          for (const entry of dexieSecrets.pendingEcashTokens) {
            if (entry?.id && typeof entry.token === "string") {
              await cashuDb.ecashHistory.update(entry.id, {
                token: entry.token,
              });
            }
          }
        }
        if (Array.isArray(dexieSecrets.paymentSecrets)) {
          for (const entry of dexieSecrets.paymentSecrets) {
            if (entry?.id) {
              const updates: Record<string, any> = {};
              if (entry.privKey !== undefined) updates.privKey = entry.privKey;
              if (entry.meltChangeOutputData !== undefined) {
                updates.meltChangeOutputData = entry.meltChangeOutputData;
              }
              if (entry.meltOutputData !== undefined) {
                updates.meltOutputData = entry.meltOutputData;
              }
              await cashuDb.paymentHistory.update(entry.id, updates);
            }
          }
        }
        await cashuDb.vault.put({ id: "meta", dexieScrubbed: false });
      }
    );
    if (typeof localStorage !== "undefined") {
      try {
        localStorage.removeItem(VAULT_DEXIE_SCRUBBED_KEY);
        localStorage.removeItem(VAULT_DEXIE_RESTORING_KEY);
      } catch {}
    }
  } catch (error) {
    if (requireCommit) {
      throw error;
    }
    // IndexedDB unavailable in minimal test environments
  }
  await refreshDexieBackedStores();
}

function scrubPlaintextSecretsFromStorage(): void {
  if (typeof localStorage === "undefined") return;
  for (const key of VAULT_PROTECTED_KEYS) {
    localStorage.removeItem(key);
  }
}

async function persistVaultEnvelope(
  envelope: VaultEnvelope,
  expectedGeneration?: number,
  shouldAbort?: () => boolean,
  allowMirrorAfterLock = false
): Promise<void> {
  if (shouldAbort?.()) {
    return;
  }
  const serialized = JSON.stringify(envelope);
  const lsRev =
    typeof localStorage !== "undefined"
      ? Number(localStorage.getItem(VAULT_REVISION_KEY)) || 0
      : 0;
  let dexieRev = 0;
  try {
    dexieRev = Number((await cashuDb.vault.get("primary"))?.revision) || 0;
  } catch {
    // IndexedDB unavailable in minimal test environments
  }
  if (shouldAbort?.()) {
    return;
  }
  const nextRevision = Math.max(lastKnownVaultRevision, lsRev, dexieRev) + 1;
  lastKnownVaultRevision = nextRevision;

  let storedInDexie = false;
  try {
    await cashuDb.vault.put({
      id: "primary",
      envelope,
      revision: nextRevision,
    });
    storedInDexie = true;
  } catch {
    // IndexedDB unavailable in minimal test environments
  }

  const abortedNow = Boolean(shouldAbort?.());
  if (allowMirrorAfterLock) {
    if (
      typeof localStorage !== "undefined" &&
      localStorage.getItem(VAULT_ENABLED_KEY) !== "true"
    ) {
      return;
    }
    if (abortedNow) {
      if (!storedInDexie) {
        return;
      }
      // Verify Dexie still holds this exact committed record (not replaced by
      // another tab that re-enabled or updated the vault after lock release).
      try {
        const currentDexie = await cashuDb.vault.get("primary");
        if (
          !currentDexie ||
          currentDexie.revision !== nextRevision ||
          currentDexie.envelope?.iv !== envelope.iv ||
          currentDexie.envelope?.salt !== envelope.salt
        ) {
          return;
        }
      } catch {
        return;
      }
      if (
        typeof localStorage !== "undefined" &&
        localStorage.getItem(VAULT_ENABLED_KEY) !== "true"
      ) {
        return;
      }
    }
  } else if (abortedNow) {
    return;
  }

  if (typeof localStorage !== "undefined") {
    const currentLsRev = Number(localStorage.getItem(VAULT_REVISION_KEY)) || 0;
    if (currentLsRev >= nextRevision) {
      return;
    }
    let storedInLocalStorage = false;
    if (serialized.length <= MAX_LOCALSTORAGE_ENVELOPE_CHARS) {
      try {
        localStorage.setItem(VAULT_ENVELOPE_KEY, serialized);
        localStorage.removeItem(VAULT_STORAGE_KEY);
        storedInLocalStorage = true;
      } catch {
        // Do not delete an existing localStorage envelope unless Dexie
        // already durably persisted the new envelope.
      }
    }

    if (!storedInLocalStorage) {
      if (!storedInDexie) {
        throw new Error("Could not persist encrypted vault envelope");
      }
      try {
        localStorage.setItem(VAULT_STORAGE_KEY, "dexie");
      } catch {
        // Dexie already durably persisted the newer envelope; free quota held by
        // any older localStorage envelope and retry persisting the storage pointer.
        const previousLsEnvelope = localStorage.getItem(VAULT_ENVELOPE_KEY);
        localStorage.removeItem(VAULT_ENVELOPE_KEY);
        try {
          localStorage.setItem(VAULT_STORAGE_KEY, "dexie");
        } catch (retryError) {
          if (previousLsEnvelope !== null) {
            try {
              localStorage.setItem(VAULT_ENVELOPE_KEY, previousLsEnvelope);
            } catch {}
          }
          throw retryError;
        }
      }
      localStorage.removeItem(VAULT_ENVELOPE_KEY);
    }
    try {
      localStorage.setItem(VAULT_REVISION_KEY, String(nextRevision));
    } catch {
      // Non-fatal; Dexie carries the authoritative revision number
    }
    if (
      !abortedNow &&
      (expectedGeneration === undefined ||
        getVaultMutationGeneration() === expectedGeneration)
    ) {
      try {
        localStorage.setItem(VAULT_ENVELOPE_FRESH_KEY, "true");
      } catch {
        // Non-fatal if localStorage is completely full
      }
    }
  }
}

async function loadRawVaultEnvelope(): Promise<string | null> {
  const lsAvailable = typeof localStorage !== "undefined";
  const preferDexie =
    lsAvailable && localStorage.getItem(VAULT_STORAGE_KEY) === "dexie";
  const lsRaw = lsAvailable ? localStorage.getItem(VAULT_ENVELOPE_KEY) : null;
  const lsRev = lsAvailable
    ? Number(localStorage.getItem(VAULT_REVISION_KEY)) || 0
    : 0;

  let dexieRaw: string | null = null;
  let dexieRev = 0;
  try {
    const row = await cashuDb.vault.get("primary");
    if (row?.envelope) {
      dexieRaw = JSON.stringify(row.envelope);
      dexieRev = Number(row.revision) || 0;
    }
  } catch {
    // IndexedDB unavailable
  }

  if (lsRaw && dexieRaw) {
    if (dexieRev > lsRev) return dexieRaw;
    if (lsRev > dexieRev) return lsRaw;
    return preferDexie ? dexieRaw : lsRaw;
  }
  if (preferDexie && dexieRaw) return dexieRaw;
  return lsRaw || dexieRaw || null;
}

async function clearPersistedVaultEnvelopes(): Promise<void> {
  if (typeof localStorage !== "undefined") {
    localStorage.removeItem(VAULT_ENVELOPE_KEY);
    localStorage.removeItem(VAULT_STORAGE_KEY);
    localStorage.removeItem(VAULT_REVISION_KEY);
    localStorage.removeItem(VAULT_ENVELOPE_FRESH_KEY);
    localStorage.removeItem(VAULT_ENABLED_KEY);
    localStorage.removeItem(VAULT_DEXIE_SCRUBBED_KEY);
    localStorage.removeItem(VAULT_DEXIE_RESTORING_KEY);
  }
  try {
    await cashuDb.vault.delete("primary");
    await cashuDb.vault.delete("meta");
  } catch {}
}

function stopBackgroundSubscriptionsAndWorkers(): void {
  try {
    useNWCStore().unsubscribeNWC();
  } catch {}
  try {
    useNostrStore().stopNip17Subscription?.();
  } catch {}
  try {
    useNpubCashStore().stopQuoteUpdates();
  } catch {}
  try {
    useTransactionWorkerStore().stopTransactionWorker();
  } catch {}
  try {
    useWorkersStore().clearAllWorkers();
  } catch {}
  try {
    clearAllSentTokenSubscriptions();
    clearAllMintQuoteSubscriptions();
  } catch {}
}

function clearInMemorySecrets(): void {
  suppressReactiveSync = true;
  try {
    try {
      const wallet = useWalletStore();
      wallet.mnemonic = "";
      wallet.sharedCounterSource = null;
      wallet.invoiceData = {} as any;
      wallet.payInvoiceData.show = false;
      wallet.payInvoiceData.blocking = false;
      wallet.payInvoiceData.paying = false;
      wallet.payInvoiceData.request = "";
      wallet.payInvoiceData.fee_paid = 0;
      wallet.payInvoiceData.invoice = { sat: 0, memo: "", request: "" };
      wallet.payInvoiceData.meltQuote = {
        payload: { unit: "", request: "" } as any,
        response: { quote: "", amount: 0, fee_reserve: 0 } as any,
        error: "",
      };
      wallet.payInvoiceData.lnurlpay = {
        domain: "",
        callback: "",
        minSendable: 0,
        maxSendable: 0,
        metadata: {},
        successAction: {},
        routes: [],
        tag: "",
        lightningAddress: "",
      };
      wallet.payInvoiceData.lnurlauth = {};
      wallet.payInvoiceData.input = {
        request: "",
        amount: undefined,
        comment: "",
        quote: "",
      };
      wallet.payInvoiceData.paymentMethod = null;
    } catch {}
    try {
      const p2pk = useP2PKStore();
      p2pk.p2pkKeys = [];
      p2pk.showP2PKDialog = false;
      p2pk.showP2PKData = {} as any;
    } catch {}
    try {
      const nwc = useNWCStore();
      nwc.unsubscribeNWC();
      nwc.connections = [];
      nwc.showNWCDialog = false;
      nwc.showNWCData = { connection: {} as any, connectionString: "" };
    } catch {}
    try {
      const sendStore = useSendTokensStore();
      sendStore.showSendTokens = false;
      sendStore.clearSendData();
    } catch {}
    try {
      const receiveStore = useReceiveTokensStore();
      receiveStore.showReceiveTokens = false;
      receiveStore.receiveData = { tokensBase64: "", p2pkPrivateKey: "" };
    } catch {}
    try {
      useRestoreStore().mnemonicToRestore = "";
    } catch {}
    try {
      useNpubCashStore().stopQuoteUpdates();
    } catch {}
    try {
      const worker = useTransactionWorkerStore();
      worker.stopTransactionWorker();
      worker.outgoingPayments = [];
    } catch {}
    try {
      useWorkersStore().clearAllWorkers();
    } catch {}
    try {
      clearAllSentTokenSubscriptions();
      clearAllMintQuoteSubscriptions();
    } catch {}
    try {
      const nostr = useNostrStore();
      nostr.stopNip17Subscription?.();
      nostr.privateKeySignerPrivateKey = "";
      nostr.seedSignerPrivateKey = "";
      nostr.nip46Token = "";
      nostr.seedSigner = {} as any;
      nostr.privateKeySigner = {} as any;
      nostr.signer = {} as any;
      nostr.nip46signer = {} as any;
      try {
        for (const relay of (nostr.ndk as any)?.pool?.relays?.values?.() ??
          []) {
          relay.disconnect?.();
        }
      } catch {}
      nostr.ndk = createVerifiedNdk();
      nostr.connected = false;
      nostr.initialized = false;
    } catch {}
    try {
      useNostrMintBackupStore().clearBackupKeys();
    } catch {}
    try {
      useProofsStore().proofs = [];
      useMintsStore().activeProofs = [];
    } catch {}
    try {
      useTokensStore().historyTokens = [];
    } catch {}
    try {
      const paymentHistory = usePaymentHistoryStore();
      paymentHistory.paymentHistory = [];
      paymentHistory.mintQuotes = [];
      paymentHistory.meltQuotes = [];
      paymentHistory.invoiceHistory = [];
      useWalletStore().invoiceHistory = [];
    } catch {}
    try {
      finishSecretPrompt(null);
    } catch {}
    lastObservedProtectedSecretsFingerprint = "";
  } finally {
    suppressReactiveSync = false;
  }
}

/**
 * Halts background workers, network subscriptions, and vault sync writers
 * before wiping IndexedDB and browser storage so in-flight async tasks cannot
 * resurrect secrets during a wallet reset.
 */
export async function prepareForWalletWipe(): Promise<void> {
  vaultLifecycleEpoch += 1;
  pagehideEpoch += 1;
  suppressReactiveSync = true;
  lastObservedProtectedSecretsFingerprint = "";
  void releaseUnlockedSessionLock();
  cachedVaultKey = null;
  cachedVaultSalt = null;
  try {
    await lifecycleChain.catch(() => {});
  } catch {}
  try {
    await syncChain.catch(() => {});
  } catch {}
  try {
    await drainActiveScrubs();
  } catch {}
  await releaseUnlockedSessionLock();
  lastObservedProtectedSecretsFingerprint = "";
  cachedVaultKey = null;
  cachedVaultSalt = null;
  try {
    const vaultStore = useVaultStore();
    vaultStore.enabled = false;
    vaultStore.locked = false;
  } catch {}
  try {
    clearInMemorySecrets();
  } catch {}
}

async function hydrateStoresFromSecrets(
  secrets: Record<string, string>,
  keepPlaintextOutOfStorage: boolean
): Promise<void> {
  suppressReactiveSync = true;
  try {
    const wallet = useWalletStore();
    const p2pk = useP2PKStore();
    const nwc = useNWCStore();
    const nostr = useNostrStore();
    const worker = useTransactionWorkerStore();

    try {
      wallet.mnemonic =
        typeof secrets["cashu.mnemonic"] === "string"
          ? secrets["cashu.mnemonic"]
          : "";
    } catch {}
    try {
      p2pk.p2pkKeys =
        typeof secrets["cashu.P2PKKeys"] === "string"
          ? JSON.parse(secrets["cashu.P2PKKeys"])
          : [];
    } catch {}
    try {
      nwc.connections =
        typeof secrets["cashu.nwc.connections"] === "string"
          ? JSON.parse(secrets["cashu.nwc.connections"])
          : [];
    } catch {}
    try {
      nostr.privateKeySignerPrivateKey =
        typeof secrets["cashu.ndk.privateKeySignerPrivateKey"] === "string"
          ? secrets["cashu.ndk.privateKeySignerPrivateKey"]
          : "";
      nostr.nip46Token =
        typeof secrets["cashu.ndk.nip46Token"] === "string"
          ? secrets["cashu.ndk.nip46Token"]
          : "";
    } catch {}
    try {
      worker.outgoingPayments =
        typeof secrets["cashu.worker.outgoing.queue"] === "string"
          ? JSON.parse(secrets["cashu.worker.outgoing.queue"])
          : [];
    } catch {}
    // Let VueUse useLocalStorage watchers flush while reactive sync is still suppressed
    await Promise.resolve();
    if (keepPlaintextOutOfStorage) {
      scrubPlaintextSecretsFromStorage();
    }
  } finally {
    suppressReactiveSync = false;
  }
}

async function hydratePlaintextStoresFromLocalStorage(): Promise<void> {
  if (typeof localStorage === "undefined") return;
  suppressReactiveSync = true;
  try {
    const lsMnemonic = localStorage.getItem("cashu.mnemonic");
    if (typeof lsMnemonic === "string" && lsMnemonic.length > 0) {
      try {
        useWalletStore().mnemonic = lsMnemonic;
      } catch {}
    }
    const lsP2pk = localStorage.getItem("cashu.P2PKKeys");
    if (typeof lsP2pk === "string" && lsP2pk.length > 0) {
      try {
        useP2PKStore().p2pkKeys = JSON.parse(lsP2pk);
      } catch {}
    }
    const lsNwc = localStorage.getItem("cashu.nwc.connections");
    if (typeof lsNwc === "string" && lsNwc.length > 0) {
      try {
        useNWCStore().connections = JSON.parse(lsNwc);
      } catch {}
    }
    const lsNostrPriv = localStorage.getItem(
      "cashu.ndk.privateKeySignerPrivateKey"
    );
    if (typeof lsNostrPriv === "string" && lsNostrPriv.length > 0) {
      try {
        useNostrStore().privateKeySignerPrivateKey = lsNostrPriv;
      } catch {}
    }
    const lsNip46 = localStorage.getItem("cashu.ndk.nip46Token");
    if (typeof lsNip46 === "string" && lsNip46.length > 0) {
      try {
        useNostrStore().nip46Token = lsNip46;
      } catch {}
    }
    const lsOutgoing = localStorage.getItem("cashu.worker.outgoing.queue");
    if (typeof lsOutgoing === "string" && lsOutgoing.length > 0) {
      try {
        useTransactionWorkerStore().outgoingPayments = JSON.parse(lsOutgoing);
      } catch {}
    }
    await Promise.resolve();
  } finally {
    suppressReactiveSync = false;
  }
  await refreshDexieBackedStores();
}

async function cleanupAbortedVaultSecrets(): Promise<void> {
  if (
    typeof localStorage !== "undefined" &&
    localStorage.getItem(VAULT_ENABLED_KEY) !== "true"
  ) {
    return;
  }
  clearInMemorySecrets();
  await Promise.resolve();
  if (
    typeof localStorage === "undefined" ||
    localStorage.getItem(VAULT_ENABLED_KEY) === "true"
  ) {
    scrubPlaintextSecretsFromStorage();
  }
}

export const useVaultStore = defineStore("vault", {
  state: () => {
    const hasVault =
      typeof localStorage !== "undefined" &&
      localStorage.getItem(VAULT_ENABLED_KEY) === "true" &&
      (Boolean(localStorage.getItem(VAULT_ENVELOPE_KEY)) ||
        localStorage.getItem(VAULT_STORAGE_KEY) === "dexie" ||
        Boolean(localStorage.getItem(VAULT_REVISION_KEY)) ||
        localStorage.getItem(VAULT_DEXIE_SCRUBBED_KEY) === "true");
    if (hasVault && !cachedVaultKey) {
      scrubPlaintextSecretsFromStorage();
      if (
        localStorage.getItem(VAULT_ENVELOPE_FRESH_KEY) === "true" &&
        (localStorage.getItem(VAULT_DEXIE_SCRUBBED_KEY) !== "true" ||
          localStorage.getItem(VAULT_DEXIE_RESTORING_KEY) === "true")
      ) {
        scheduleStartupDexieScrub();
      }
    }
    return {
      enabled: hasVault,
      locked: hasVault && !cachedVaultKey,
    };
  },
  actions: {
    getLiveProtectedSecrets(): Record<string, string> {
      return collectLiveLocalStorageSecrets(this.enabled && !this.locked);
    },

    registerReactiveSync() {
      bindActiveVaultStore(this);

      const isVaultActiveInStorage = () =>
        this === activeVaultStoreInstance &&
        (typeof localStorage === "undefined" ||
          localStorage.getItem(VAULT_ENABLED_KEY) === "true");

      const scheduleSecretSync = () => {
        if (
          suppressReactiveSync ||
          !this.enabled ||
          !isVaultActiveInStorage()
        ) {
          return;
        }
        if (this.locked) {
          // Defense-in-depth: always scrub any VueUse-flushed plaintext whenever
          // locked, and re-clear RAM if the vault key has already been cleared.
          void Promise.resolve().then(() => {
            if (
              typeof localStorage !== "undefined" &&
              localStorage.getItem(VAULT_ENABLED_KEY) === "true"
            ) {
              scrubPlaintextSecretsFromStorage();
            }
          });
          if (cachedVaultKey === null) {
            const leaked = collectLiveLocalStorageSecrets(true);
            let hasNonEmptySecret = Object.values(leaked).some(
              (v) => v !== "" && v !== "[]"
            );
            if (!hasNonEmptySecret) {
              try {
                const walletStore = useWalletStore();
                if (
                  Boolean(walletStore.invoiceData?.privKey) ||
                  walletStore.invoiceHistory.length > 0 ||
                  useProofsStore().proofs.length > 0 ||
                  useTokensStore().historyTokens.length > 0
                ) {
                  hasNonEmptySecret = true;
                }
              } catch {}
            }
            if (hasNonEmptySecret) {
              clearInMemorySecrets();
            }
          }
          return;
        }
        // Always scrub VueUse-flushed plaintext on the immediate next microtask
        // even when a reference-only mutation leaves the secret fingerprint
        // unchanged (otherwise VueUse writes plaintext into an already-scrubbed
        // localStorage key without triggering syncVault).
        void Promise.resolve().then(() => {
          if (
            typeof localStorage !== "undefined" &&
            localStorage.getItem(VAULT_ENABLED_KEY) === "true"
          ) {
            scrubPlaintextSecretsFromStorage();
          }
        });
        const currentFingerprint = fingerprintProtectedSecrets(
          collectLiveLocalStorageSecrets(true)
        );
        if (currentFingerprint === lastObservedProtectedSecretsFingerprint) {
          return;
        }
        lastObservedProtectedSecretsFingerprint = currentFingerprint;
        markVaultEnvelopeDirty();
        // Re-encrypt immediately and scrub any plaintext flushed by VueUse watchers
        void this.syncVault().catch(() => {});
      };

      const scheduleDexieSync = () => {
        if (
          suppressReactiveSync ||
          !this.enabled ||
          this.locked ||
          !isVaultActiveInStorage()
        ) {
          return;
        }
        // Dexie stores call markVaultEnvelopeDirty() on every write; re-encrypt here
        void this.syncVault().catch(() => {});
      };

      const watchStore = (
        getStore: () => any,
        handler: () => void,
        syncFlush = false
      ) => {
        try {
          const store = getStore();
          if (store && !subscribedStores.has(store)) {
            subscribedStores.add(store);
            const unsub = store.$subscribe(() => handler(), {
              detached: true,
              ...(syncFlush ? { flush: "sync" as const } : {}),
            });
            if (typeof unsub === "function") {
              reactiveSyncUnsubscribers.push(unsub);
            }
          }
        } catch {}
      };

      watchStore(() => useWalletStore(), scheduleSecretSync, true);
      watchStore(() => useP2PKStore(), scheduleSecretSync, true);
      watchStore(() => useNWCStore(), scheduleSecretSync, true);
      watchStore(() => useNostrStore(), scheduleSecretSync, true);
      watchStore(() => useTransactionWorkerStore(), scheduleSecretSync, true);
      watchStore(() => useProofsStore(), scheduleDexieSync);
      watchStore(() => useTokensStore(), scheduleDexieSync);
      watchStore(() => usePaymentHistoryStore(), scheduleDexieSync);
    },

    registerLifecycleHooks() {
      this.registerReactiveSync();
      if (lifecycleListenersRegistered || typeof window === "undefined") return;
      lifecycleListenersRegistered = true;
      // Keep the encrypted envelope fresh when backgrounded and scrub plaintext
      // secrets from localStorage before tab unload so nothing sensitive rests unencrypted.
      document.addEventListener("visibilitychange", () => {
        try {
          const store = useVaultStore();
          if (
            document.visibilityState === "hidden" &&
            store.enabled &&
            !store.locked
          ) {
            void store.syncVault().catch(() => {});
          }
        } catch {}
      });
      window.addEventListener("pagehide", () => {
        pagehideEpoch += 1;
        const isVaultEnabled =
          typeof localStorage !== "undefined"
            ? localStorage.getItem(VAULT_ENABLED_KEY) === "true"
            : (() => {
                try {
                  return useVaultStore().enabled;
                } catch {
                  return false;
                }
              })();
        if (!isVaultEnabled) {
          // If another tab already disabled or reset the vault in storage,
          // sync unlocked stale tab flags without wiping restored plaintext localStorage.
          // Never flip a locked tab to locked=false during pagehide (which would mount
          // WalletPage with unhydrated Pinia refs and risk regenerating the mnemonic).
          try {
            const store = useVaultStore();
            if (store.enabled || store.locked) {
              cachedVaultKey = null;
              cachedVaultSalt = null;
              lastObservedProtectedSecretsFingerprint = "";
              if (!store.locked && !disableCommitInFlight) {
                store.enabled = false;
                store.locked = false;
              }
              if (!disableCommitInFlight) {
                void releaseUnlockedSessionLock();
              }
            }
          } catch {}
          return;
        }
        vaultLifecycleEpoch += 1;
        void releaseUnlockedSessionLock();
        lastObservedProtectedSecretsFingerprint = "";
        cachedVaultKey = null;
        cachedVaultSalt = null;
        try {
          useVaultStore().locked = true;
        } catch {}
        clearInMemorySecrets();
        scrubPlaintextSecretsFromStorage();
        void Promise.resolve().then(() => {
          if (
            typeof localStorage !== "undefined" &&
            localStorage.getItem(VAULT_ENABLED_KEY) === "true"
          ) {
            scrubPlaintextSecretsFromStorage();
          }
        });
        if (
          typeof localStorage !== "undefined" &&
          localStorage.getItem(VAULT_ENVELOPE_FRESH_KEY) === "true" &&
          (localStorage.getItem(VAULT_DEXIE_SCRUBBED_KEY) !== "true" ||
            localStorage.getItem(VAULT_DEXIE_RESTORING_KEY) === "true")
        ) {
          void scrubDexieSecretsIfExclusive(true, true);
        }
      });
    },

    async enableVault(passphrase: string): Promise<void> {
      const startPagehideEpoch = pagehideEpoch;
      return runSerializedLifecycle(async () => {
        if (typeof passphrase !== "string" || passphrase.length < 8) {
          throw new Error("Passphrase must be at least 8 characters long");
        }
        await drainActiveScrubs();
        if (
          this.enabled ||
          this.locked ||
          (typeof localStorage !== "undefined" &&
            (localStorage.getItem(VAULT_ENABLED_KEY) === "true" ||
              localStorage.getItem(VAULT_DEXIE_SCRUBBED_KEY) === "true"))
        ) {
          throw new Error("Vault is already enabled");
        }
        if (pagehideEpoch !== startPagehideEpoch) {
          return;
        }
        const startLifecycleEpoch = vaultLifecycleEpoch;
        const salt = globalThis.crypto.getRandomValues(
          new Uint8Array(VAULT_SALT_BYTES)
        );
        const saltB64 = bytesToBase64(salt);
        const key = await deriveVaultKey(
          passphrase,
          salt,
          VAULT_PBKDF2_ITERATIONS
        );
        if (
          pagehideEpoch !== startPagehideEpoch ||
          vaultLifecycleEpoch !== startLifecycleEpoch
        ) {
          return;
        }

        const drained = await waitForCriticalWalletWrites(5000);
        if (!drained || hasActiveCriticalWalletWrites()) {
          throw new Error(
            "Cannot enable vault while a mint or payment operation is still in progress"
          );
        }
        const uiStore = useUiStore();
        await uiStore.lockMutex("foreground");
        let needsFollowUpSync = false;
        let acquiredEnableLock = false;
        let committedEnable = false;
        let persistedNewEnvelope = false;
        try {
          // Acquire the exclusive cross-tab session lock BEFORE re-checking
          // storage state or persisting any envelope so two tabs cannot race
          // enableVault() and overwrite each other's envelopes.
          const gotLock = await acquireExclusiveUnlockedSessionLock();
          if (!gotLock) {
            throw new Error(
              "Vault is already unlocked in another tab. Close or lock the other tab first."
            );
          }
          acquiredEnableLock = true;
          let hasActiveDexieVault = false;
          try {
            const existingRow = await cashuDb.vault.get("primary");
            if (existingRow?.envelope) {
              const hasActiveStorageMarkers =
                typeof localStorage === "undefined" ||
                localStorage.getItem(VAULT_ENABLED_KEY) === "true" ||
                localStorage.getItem(VAULT_STORAGE_KEY) === "dexie" ||
                Boolean(localStorage.getItem(VAULT_ENVELOPE_KEY)) ||
                (await isDexieScrubbed());
              hasActiveDexieVault = hasActiveStorageMarkers;
            }
          } catch {}
          if (
            this.enabled ||
            this.locked ||
            hasActiveDexieVault ||
            (typeof localStorage !== "undefined" &&
              (localStorage.getItem(VAULT_ENABLED_KEY) === "true" ||
                localStorage.getItem(VAULT_DEXIE_SCRUBBED_KEY) === "true"))
          ) {
            throw new Error("Vault is already enabled");
          }
          if (
            pagehideEpoch !== startPagehideEpoch ||
            vaultLifecycleEpoch !== startLifecycleEpoch
          ) {
            return;
          }
          const snapshotGeneration = getVaultMutationGeneration();
          const localStorageSecrets = collectLiveLocalStorageSecrets(false);
          const prePiniaSecrets = collectLiveLocalStorageSecrets(true);
          const dexieSecrets = await collectDexieSecrets();
          if (
            pagehideEpoch !== startPagehideEpoch ||
            vaultLifecycleEpoch !== startLifecycleEpoch
          ) {
            return;
          }
          const envelope = await encryptWithKey(
            key,
            saltB64,
            VAULT_PBKDF2_ITERATIONS,
            { localStorageSecrets, dexieSecrets }
          );
          if (
            pagehideEpoch !== startPagehideEpoch ||
            vaultLifecycleEpoch !== startLifecycleEpoch
          ) {
            return;
          }

          persistedNewEnvelope = true;
          await persistVaultEnvelope(
            envelope,
            snapshotGeneration,
            () =>
              pagehideEpoch !== startPagehideEpoch ||
              vaultLifecycleEpoch !== startLifecycleEpoch
          );
          if (
            pagehideEpoch !== startPagehideEpoch ||
            vaultLifecycleEpoch !== startLifecycleEpoch
          ) {
            await clearPersistedVaultEnvelopes();
            persistedNewEnvelope = false;
            return;
          }
          bindActiveVaultStore(this);
          try {
            localStorage.setItem(VAULT_ENABLED_KEY, "true");
          } catch (quotaError) {
            // Free localStorage quota held by VAULT_ENVELOPE_KEY if Dexie already
            // holds the envelope, then retry; otherwise roll back cleanly.
            let dexieBackedUp = false;
            try {
              dexieBackedUp = Boolean(
                (await cashuDb.vault.get("primary"))?.envelope
              );
            } catch {}
            if (
              pagehideEpoch !== startPagehideEpoch ||
              vaultLifecycleEpoch !== startLifecycleEpoch
            ) {
              await clearPersistedVaultEnvelopes();
              persistedNewEnvelope = false;
              return;
            }
            if (dexieBackedUp) {
              try {
                localStorage.removeItem(VAULT_ENVELOPE_KEY);
                localStorage.setItem(VAULT_STORAGE_KEY, "dexie");
                localStorage.setItem(VAULT_ENABLED_KEY, "true");
              } catch {
                await clearPersistedVaultEnvelopes();
                persistedNewEnvelope = false;
                throw quotaError;
              }
            } else {
              await clearPersistedVaultEnvelopes();
              persistedNewEnvelope = false;
              throw quotaError;
            }
          }
          vaultLifecycleEpoch += 1;
          const enableEpoch = vaultLifecycleEpoch;
          cachedVaultKey = key;
          cachedVaultSalt = saltB64;
          cachedVaultIterations = VAULT_PBKDF2_ITERATIONS;
          this.enabled = true;
          this.locked = false;
          // Merge ONLY live Pinia keys that actually mutated during async crypto/IDB,
          // never letting unhydrated empty Pinia defaults ("[]") overwrite real
          // pre-existing localStorage secrets.
          const postPiniaSecrets = collectLiveLocalStorageSecrets(true);
          const mergedSecrets: Record<string, string> = {
            ...localStorageSecrets,
          };
          for (const protectedKey of VAULT_PROTECTED_KEYS) {
            if (
              postPiniaSecrets[protectedKey] !== prePiniaSecrets[protectedKey]
            ) {
              if (postPiniaSecrets[protectedKey] !== undefined) {
                mergedSecrets[protectedKey] = postPiniaSecrets[protectedKey];
              } else {
                delete mergedSecrets[protectedKey];
              }
            }
          }
          lastObservedProtectedSecretsFingerprint =
            fingerprintProtectedSecrets(mergedSecrets);
          needsFollowUpSync =
            getVaultMutationGeneration() !== snapshotGeneration ||
            VAULT_PROTECTED_KEYS.some(
              (k) => mergedSecrets[k] !== localStorageSecrets[k]
            );
          if (needsFollowUpSync) {
            markVaultEnvelopeDirty();
          }
          await hydrateStoresFromSecrets(mergedSecrets, true);
          if (
            cachedVaultKey !== key ||
            pagehideEpoch !== startPagehideEpoch ||
            vaultLifecycleEpoch !== enableEpoch
          ) {
            if (cachedVaultKey === key) {
              cachedVaultKey = null;
              cachedVaultSalt = null;
            }
            await cleanupAbortedVaultSecrets();
            this.locked = true;
            return;
          }
          committedEnable = true;
          try {
            if (useWalletStore().mnemonic) {
              void useNostrStore().initSigner();
            }
          } catch {}
          this.registerLifecycleHooks();
        } finally {
          if (persistedNewEnvelope && !committedEnable && !this.enabled) {
            await clearPersistedVaultEnvelopes();
          }
          if (acquiredEnableLock && !committedEnable) {
            await releaseUnlockedSessionLock();
          }
          uiStore.unlockMutex();
        }
        if (needsFollowUpSync && this.enabled && !this.locked) {
          await this.syncVault();
        }
      });
    },

    async syncVault(): Promise<void> {
      // Scrub VueUse-flushed plaintext immediately on the next microtask even if
      // this sync queues behind an in-flight syncChain operation.
      void Promise.resolve().then(() => {
        if (
          typeof localStorage !== "undefined" &&
          localStorage.getItem(VAULT_ENABLED_KEY) === "true"
        ) {
          scrubPlaintextSecretsFromStorage();
        }
      });
      const run = async () => {
        const key = cachedVaultKey;
        const salt = cachedVaultSalt;
        const iterations = cachedVaultIterations;
        const isSyncValid = () =>
          this.enabled &&
          !this.locked &&
          cachedVaultKey === key &&
          typeof localStorage !== "undefined" &&
          localStorage.getItem(VAULT_ENABLED_KEY) === "true" &&
          localStorage.getItem(VAULT_DEXIE_SCRUBBED_KEY) !== "true";
        if (!key || !salt || !isSyncValid()) {
          return;
        }
        try {
          const snapshotGeneration = getVaultMutationGeneration();
          const localStorageSecrets = collectLiveLocalStorageSecrets(true);
          // Let VueUse useLocalStorage watchers flush and immediately scrub plaintext
          // before awaiting Dexie / WebCrypto so secrets do not rest in localStorage.
          await Promise.resolve();
          if (isSyncValid()) {
            scrubPlaintextSecretsFromStorage();
          } else {
            return;
          }
          const dexieSecrets = await collectDexieSecrets();
          // Bail if vault was locked or disabled while reading IndexedDB
          if (!isSyncValid()) {
            return;
          }
          const envelope = await encryptWithKey(key, salt, iterations, {
            localStorageSecrets,
            dexieSecrets,
          });
          if (!isSyncValid()) {
            return;
          }
          await persistVaultEnvelope(
            envelope,
            snapshotGeneration,
            () => !isSyncValid(),
            true
          );
          await Promise.resolve();
        } finally {
          if (
            typeof localStorage !== "undefined" &&
            localStorage.getItem(VAULT_ENABLED_KEY) === "true"
          ) {
            scrubPlaintextSecretsFromStorage();
          }
        }
      };
      syncChain = syncChain.then(run, run);
      return syncChain;
    },

    async lockVault(waitTimeoutMs = 5000): Promise<void> {
      return runSerializedLifecycle(async () => {
        if (!this.enabled || this.locked) return;
        const drained = await waitForCriticalWalletWrites(waitTimeoutMs);
        if (!drained || hasActiveCriticalWalletWrites()) {
          throw new Error(
            "Cannot lock vault while a mint or payment operation is still in progress"
          );
        }
        const uiStore = useUiStore();
        await uiStore.lockMutex("foreground");
        try {
          if (!this.enabled || this.locked) return;
          if (hasActiveCriticalWalletWrites()) {
            throw new Error(
              "Cannot lock vault while a mint or payment operation is still in progress"
            );
          }
          vaultLifecycleEpoch += 1;
          const lockEpoch = vaultLifecycleEpoch;
          const key = cachedVaultKey;
          const salt = cachedVaultSalt;
          const iterations = cachedVaultIterations;
          const isSnapshotStillValid = () =>
            this.enabled &&
            this.locked &&
            vaultLifecycleEpoch === lockEpoch &&
            cachedVaultKey === key &&
            activeScrubPromise === null &&
            typeof localStorage !== "undefined" &&
            localStorage.getItem(VAULT_ENABLED_KEY) === "true" &&
            localStorage.getItem(VAULT_DEXIE_SCRUBBED_KEY) !== "true";
          // Mark locked and halt background network listeners/workers BEFORE
          // taking the final snapshot so concurrent NWC/Nostr/worker callbacks
          // cannot dirty the envelope or slip mutations past the final sync.
          this.locked = true;
          stopBackgroundSubscriptionsAndWorkers();
          await syncChain.catch(() => {});
          if (key && salt && isSnapshotStillValid()) {
            try {
              for (let attempt = 0; attempt < 2; attempt++) {
                if (!isSnapshotStillValid()) {
                  break;
                }
                const snapshotGeneration = getVaultMutationGeneration();
                const localStorageSecrets =
                  collectLiveLocalStorageSecrets(true);
                const dexieSecrets = await collectDexieSecrets();
                if (!isSnapshotStillValid()) {
                  break;
                }
                const envelope = await encryptWithKey(key, salt, iterations, {
                  localStorageSecrets,
                  dexieSecrets,
                });
                if (!isSnapshotStillValid()) {
                  break;
                }
                await persistVaultEnvelope(
                  envelope,
                  snapshotGeneration,
                  () => !isSnapshotStillValid(),
                  true
                );
                if (getVaultMutationGeneration() === snapshotGeneration) {
                  break;
                }
              }
            } catch (error) {
              if (
                this.enabled &&
                vaultLifecycleEpoch === lockEpoch &&
                cachedVaultKey === key
              ) {
                this.locked = false;
              }
              throw error;
            }
          }
          // If pagehide or prepareForWalletWipe invalidated this lock epoch or key
          // while awaiting snapshot crypto/IDB, abort cleanly without clobbering
          // storage or flipping locked=false on unhydrated Pinia refs.
          if (vaultLifecycleEpoch !== lockEpoch || cachedVaultKey !== key) {
            await releaseUnlockedSessionLock();
            return;
          }
          // If another tab disabled the vault in storage while we were locking,
          // do NOT scrub restored plaintext secrets from localStorage or Dexie.
          if (
            typeof localStorage !== "undefined" &&
            localStorage.getItem(VAULT_ENABLED_KEY) !== "true"
          ) {
            cachedVaultKey = null;
            cachedVaultSalt = null;
            lastObservedProtectedSecretsFingerprint = "";
            this.enabled = false;
            this.locked = false;
            await releaseUnlockedSessionLock();
            return;
          }
          if (!this.enabled || !this.locked) {
            await releaseUnlockedSessionLock();
            return;
          }
          cachedVaultKey = null;
          cachedVaultSalt = null;
          lastObservedProtectedSecretsFingerprint = "";
          clearInMemorySecrets();
          // Let VueUse useLocalStorage watchers flush cleared values before removing keys
          await Promise.resolve();
          if (
            !this.enabled ||
            !this.locked ||
            (typeof localStorage !== "undefined" &&
              localStorage.getItem(VAULT_ENABLED_KEY) !== "true")
          ) {
            await releaseUnlockedSessionLock();
            return;
          }
          scrubPlaintextSecretsFromStorage();
          try {
            if (
              typeof localStorage === "undefined" ||
              localStorage.getItem(VAULT_ENVELOPE_FRESH_KEY) === "true"
            ) {
              await scrubDexieSafely(true, true);
            }
          } finally {
            await releaseUnlockedSessionLock();
          }
        } finally {
          uiStore.unlockMutex();
        }
      });
    },

    async unlockVault(passphrase: string): Promise<void> {
      const startPagehideEpoch = pagehideEpoch;
      return runSerializedLifecycle(async () => {
        await drainActiveScrubs();
        if (pagehideEpoch !== startPagehideEpoch) {
          this.locked = true;
          return;
        }
        if (this.enabled && !this.locked) {
          return;
        }
        const unlockEpoch = vaultLifecycleEpoch;
        await syncChain.catch(() => {});
        await drainActiveScrubs();
        if (
          pagehideEpoch !== startPagehideEpoch ||
          vaultLifecycleEpoch !== unlockEpoch
        ) {
          this.locked = true;
          return;
        }
        let currentRawEnvelope = await loadRawVaultEnvelope();
        if (!currentRawEnvelope) {
          throw new Error("Encrypted vault data not found");
        }
        let { key, envelope, payload } = await decryptEnvelopePayload(
          currentRawEnvelope,
          passphrase
        );

        // Re-drain any pagehide scrub or late envelope write that occurred during PBKDF2
        await drainActiveScrubs();
        if (
          pagehideEpoch !== startPagehideEpoch ||
          vaultLifecycleEpoch !== unlockEpoch
        ) {
          this.locked = true;
          return;
        }

        // Acquire the exclusive cross-tab session lock BEFORE validating final
        // envelope state, hydrating Pinia, or restoring Dexie so no other tab can
        // concurrently lock, disable, or run a startup scrub.
        const gotSessionLock = await acquireExclusiveUnlockedSessionLock();
        if (!gotSessionLock) {
          this.locked = true;
          throw new Error(
            "Vault is already unlocked in another tab. Close or lock the other tab first."
          );
        }
        let unlockedSuccessfully = false;
        try {
          if (
            pagehideEpoch !== startPagehideEpoch ||
            vaultLifecycleEpoch !== unlockEpoch
          ) {
            this.locked = true;
            return;
          }
          const syncToDisabledVault = async (): Promise<void> => {
            await hydratePlaintextStoresFromLocalStorage();
            if (
              pagehideEpoch !== startPagehideEpoch ||
              vaultLifecycleEpoch !== unlockEpoch ||
              (typeof localStorage !== "undefined" &&
                localStorage.getItem(VAULT_ENABLED_KEY) === "true")
            ) {
              if (
                typeof localStorage !== "undefined" &&
                localStorage.getItem(VAULT_ENABLED_KEY) === "true"
              ) {
                this.enabled = true;
                await cleanupAbortedVaultSecrets();
              } else {
                clearInMemorySecrets();
              }
              this.locked = true;
              return;
            }
            this.enabled = false;
            this.locked = false;
          };
          if (
            typeof localStorage !== "undefined" &&
            localStorage.getItem(VAULT_ENABLED_KEY) !== "true"
          ) {
            await syncToDisabledVault();
            throw new Error("Encrypted vault is no longer enabled");
          }
          const postLockRawEnvelope = await loadRawVaultEnvelope();
          if (
            pagehideEpoch !== startPagehideEpoch ||
            vaultLifecycleEpoch !== unlockEpoch
          ) {
            this.locked = true;
            return;
          }
          if (!postLockRawEnvelope) {
            await syncToDisabledVault();
            throw new Error("Encrypted vault data not found");
          }
          if (postLockRawEnvelope !== currentRawEnvelope) {
            currentRawEnvelope = postLockRawEnvelope;
            ({ key, envelope, payload } = await decryptEnvelopePayload(
              currentRawEnvelope,
              passphrase
            ));
            await drainActiveScrubs();
            if (
              pagehideEpoch !== startPagehideEpoch ||
              vaultLifecycleEpoch !== unlockEpoch
            ) {
              this.locked = true;
              return;
            }
            if (
              typeof localStorage !== "undefined" &&
              localStorage.getItem(VAULT_ENABLED_KEY) !== "true"
            ) {
              await syncToDisabledVault();
              throw new Error("Encrypted vault is no longer enabled");
            }
          }

          const clearKeyIfOwned = () => {
            if (cachedVaultKey === key) {
              cachedVaultKey = null;
              cachedVaultSalt = null;
            }
          };

          cachedVaultKey = key;
          cachedVaultSalt = envelope.salt;
          cachedVaultIterations = envelope.iterations;
          // Keep this.locked = true until BOTH Pinia stores and scrubbed Dexie tables
          // are fully restored so App.vue does not mount WalletPage against empty Dexie.
          await hydrateStoresFromSecrets(payload.localStorageSecrets, true);
          if (
            cachedVaultKey !== key ||
            pagehideEpoch !== startPagehideEpoch ||
            vaultLifecycleEpoch !== unlockEpoch
          ) {
            clearKeyIfOwned();
            await cleanupAbortedVaultSecrets();
            this.locked = true;
            return;
          }
          // Only restore IndexedDB rows from the vault envelope if lockVault()
          // actually scrubbed IndexedDB; otherwise IndexedDB already holds the
          // latest live proofs/history and restoring an older snapshot would
          // resurrect already-spent proofs.
          const dexieWasScrubbed = await isDexieScrubbed();
          if (
            cachedVaultKey !== key ||
            pagehideEpoch !== startPagehideEpoch ||
            vaultLifecycleEpoch !== unlockEpoch
          ) {
            clearKeyIfOwned();
            await cleanupAbortedVaultSecrets();
            this.locked = true;
            return;
          }
          if (dexieWasScrubbed) {
            try {
              await restoreDexieSecrets(payload.dexieSecrets, true);
            } catch (error) {
              clearKeyIfOwned();
              await cleanupAbortedVaultSecrets();
              this.locked = true;
              throw error;
            }
            if (
              cachedVaultKey !== key ||
              pagehideEpoch !== startPagehideEpoch ||
              vaultLifecycleEpoch !== unlockEpoch
            ) {
              // pagehide fired mid-restore: immediately re-scrub restored plaintext
              clearKeyIfOwned();
              await cleanupAbortedVaultSecrets();
              await scrubDexieSafely(true, false);
              this.locked = true;
              return;
            }
            if (typeof localStorage !== "undefined") {
              localStorage.removeItem(VAULT_DEXIE_SCRUBBED_KEY);
              localStorage.removeItem(VAULT_DEXIE_RESTORING_KEY);
            }
          } else {
            // Dexie still holds live rows, but clearInMemorySecrets() cleared Pinia caches.
            // Reload in-memory Dexie-backed stores before unlocking so balances are not empty.
            await refreshDexieBackedStores();
          }
          if (
            cachedVaultKey !== key ||
            pagehideEpoch !== startPagehideEpoch ||
            vaultLifecycleEpoch !== unlockEpoch
          ) {
            clearKeyIfOwned();
            await cleanupAbortedVaultSecrets();
            this.locked = true;
            return;
          }
          this.enabled = true;
          this.locked = false;
          unlockedSuccessfully = true;
          lastObservedProtectedSecretsFingerprint = fingerprintProtectedSecrets(
            collectLiveLocalStorageSecrets(true)
          );
          try {
            if (useWalletStore().mnemonic) {
              void useNostrStore().initSigner();
            }
          } catch {}
          this.registerLifecycleHooks();
        } finally {
          if (!unlockedSuccessfully) {
            await releaseUnlockedSessionLock();
          }
        }
      });
    },

    async disableVault(passphrase: string): Promise<void> {
      const startPagehideEpoch = pagehideEpoch;
      return runSerializedLifecycle(async () => {
        if (!this.enabled) return;
        await drainActiveScrubs();
        if (pagehideEpoch !== startPagehideEpoch) {
          this.locked = true;
          return;
        }
        const disableEpoch = vaultLifecycleEpoch;
        const rawEnvelope = await loadRawVaultEnvelope();
        if (!rawEnvelope) {
          throw new Error("Encrypted vault data not found");
        }
        // Verify passphrase by decrypting the envelope WITHOUT rolling back live unlocked secrets
        let { envelope, payload } = await decryptEnvelopePayload(
          rawEnvelope,
          passphrase
        );

        // Re-drain any pagehide scrub that started during PBKDF2
        await drainActiveScrubs();
        if (
          !this.enabled ||
          pagehideEpoch !== startPagehideEpoch ||
          vaultLifecycleEpoch !== disableEpoch
        ) {
          this.locked = true;
          return;
        }

        const uiStore = useUiStore();
        let holdsMutex = false;
        if (!this.locked) {
          const drained = await waitForCriticalWalletWrites(5000);
          if (!drained || hasActiveCriticalWalletWrites()) {
            throw new Error(
              "Cannot disable vault while a mint or payment operation is still in progress"
            );
          }
          await uiStore.lockMutex("foreground");
          holdsMutex = true;
        }

        try {
          if (
            !this.enabled ||
            pagehideEpoch !== startPagehideEpoch ||
            vaultLifecycleEpoch !== disableEpoch
          ) {
            this.locked = true;
            return;
          }
          if (!this.locked && hasActiveCriticalWalletWrites()) {
            throw new Error(
              "Cannot disable vault while a mint or payment operation is still in progress"
            );
          }

          // Wait for any in-flight syncVault() while cachedVaultKey is still intact
          await syncChain.catch(() => {});
          await drainActiveScrubs();
          if (
            !this.enabled ||
            pagehideEpoch !== startPagehideEpoch ||
            vaultLifecycleEpoch !== disableEpoch
          ) {
            this.locked = true;
            return;
          }

          const wasLocked = this.locked;

          // Hold the exclusive cross-tab session lock BEFORE validating final
          // envelope state, restoring Dexie, backing up, persisting plaintext,
          // and removing envelopes so no other tab can race disable/lock/scrub.
          const alreadyHeldLock = Boolean(releaseSessionLock);
          const gotDisableLock = await acquireExclusiveUnlockedSessionLock();
          if (!gotDisableLock) {
            throw new Error(
              "Vault is currently unlocked in another tab. Close or lock the other tab before disabling."
            );
          }
          const releaseLockIfAcquiredHere = async () => {
            if (!alreadyHeldLock || !this.enabled || this.locked) {
              await releaseUnlockedSessionLock();
            }
          };

          try {
            if (
              !this.enabled ||
              pagehideEpoch !== startPagehideEpoch ||
              vaultLifecycleEpoch !== disableEpoch
            ) {
              this.locked = true;
              return;
            }
            const syncToDisabledVault = async (): Promise<void> => {
              if (wasLocked) {
                await hydratePlaintextStoresFromLocalStorage();
              }
              if (
                pagehideEpoch !== startPagehideEpoch ||
                vaultLifecycleEpoch !== disableEpoch ||
                (typeof localStorage !== "undefined" &&
                  localStorage.getItem(VAULT_ENABLED_KEY) === "true")
              ) {
                if (
                  typeof localStorage !== "undefined" &&
                  localStorage.getItem(VAULT_ENABLED_KEY) === "true"
                ) {
                  this.enabled = true;
                  await cleanupAbortedVaultSecrets();
                } else {
                  clearInMemorySecrets();
                }
                this.locked = true;
                return;
              }
              this.enabled = false;
              this.locked = false;
            };
            if (
              typeof localStorage !== "undefined" &&
              localStorage.getItem(VAULT_ENABLED_KEY) !== "true"
            ) {
              await syncToDisabledVault();
              return;
            }
            if (wasLocked) {
              // Under the exclusive lock, re-read the latest envelope so we never
              // restore stale pre-PBKDF2 proofs or overwrite a cross-tab disable.
              const postLockRawEnvelope = await loadRawVaultEnvelope();
              await drainActiveScrubs();
              if (
                !this.enabled ||
                pagehideEpoch !== startPagehideEpoch ||
                vaultLifecycleEpoch !== disableEpoch
              ) {
                this.locked = true;
                return;
              }
              if (!postLockRawEnvelope) {
                await syncToDisabledVault();
                return;
              }
              if (postLockRawEnvelope !== rawEnvelope) {
                ({ envelope, payload } = await decryptEnvelopePayload(
                  postLockRawEnvelope,
                  passphrase
                ));
                await drainActiveScrubs();
                if (
                  !this.enabled ||
                  pagehideEpoch !== startPagehideEpoch ||
                  vaultLifecycleEpoch !== disableEpoch
                ) {
                  this.locked = true;
                  return;
                }
                if (
                  typeof localStorage !== "undefined" &&
                  localStorage.getItem(VAULT_ENABLED_KEY) !== "true"
                ) {
                  await syncToDisabledVault();
                  return;
                }
              }
            }

            const dexieWasScrubbed = await isDexieScrubbed();
            if (
              !this.enabled ||
              pagehideEpoch !== startPagehideEpoch ||
              vaultLifecycleEpoch !== disableEpoch
            ) {
              this.locked = true;
              return;
            }

            let didRestoreDexie = false;
            if (wasLocked && dexieWasScrubbed && payload.dexieSecrets) {
              await restoreDexieSecrets(payload.dexieSecrets, true);
              didRestoreDexie = true;
              if (
                pagehideEpoch !== startPagehideEpoch ||
                vaultLifecycleEpoch !== disableEpoch
              ) {
                // pagehide fired mid-restore: re-scrub restored plaintext and keep vault enabled/locked
                await cleanupAbortedVaultSecrets();
                await scrubDexieSafely(true, false);
                this.locked = true;
                return;
              }
            }

            // Ensure Dexie holds the newest envelope revision BEFORE freeing
            // VAULT_ENVELOPE_KEY quota, never overwriting a newer Dexie record
            // with an older localStorage copy.
            let dexieHasLatestBackup = false;
            let currentLsEnvelopeRaw: string | null = null;
            if (typeof localStorage !== "undefined") {
              currentLsEnvelopeRaw = localStorage.getItem(VAULT_ENVELOPE_KEY);
              const lsRev =
                Number(localStorage.getItem(VAULT_REVISION_KEY)) || 0;
              try {
                const existing = await cashuDb.vault.get("primary");
                const dexieRev = Number(existing?.revision) || 0;
                if (
                  currentLsEnvelopeRaw &&
                  (!existing?.envelope || lsRev >= dexieRev)
                ) {
                  const parsedLsEnvelope = validateEnvelope(
                    JSON.parse(currentLsEnvelopeRaw)
                  );
                  await cashuDb.vault.put({
                    id: "primary",
                    envelope: parsedLsEnvelope,
                    revision: Math.max(lsRev, dexieRev),
                  });
                  dexieHasLatestBackup = true;
                } else if (existing?.envelope) {
                  dexieHasLatestBackup = true;
                } else {
                  await cashuDb.vault.put({
                    id: "primary",
                    envelope,
                    revision: lsRev,
                  });
                  dexieHasLatestBackup = true;
                }
              } catch {}
              if (
                pagehideEpoch !== startPagehideEpoch ||
                vaultLifecycleEpoch !== disableEpoch
              ) {
                if (didRestoreDexie) {
                  await cleanupAbortedVaultSecrets();
                  await scrubDexieSafely(true, false);
                }
                this.locked = true;
                return;
              }
            }

            // Capture live unlocked secrets SYNCHRONOUSLY after all IndexedDB awaits
            // so no concurrent secret mutation can be rolled back.
            const secretsToPersist = wasLocked
              ? payload.localStorageSecrets
              : collectLiveLocalStorageSecrets(true);

            if (typeof localStorage !== "undefined") {
              let removedLsEnvelope = false;
              if (dexieHasLatestBackup && currentLsEnvelopeRaw) {
                localStorage.removeItem(VAULT_ENVELOPE_KEY);
                try {
                  localStorage.setItem(VAULT_STORAGE_KEY, "dexie");
                  removedLsEnvelope = true;
                } catch (pointerError) {
                  try {
                    localStorage.setItem(
                      VAULT_ENVELOPE_KEY,
                      currentLsEnvelopeRaw
                    );
                  } catch {}
                  if (didRestoreDexie) {
                    await scrubDexieSafely(true, false);
                  }
                  throw pointerError;
                }
              }
              try {
                for (const [key, value] of Object.entries(secretsToPersist)) {
                  if (
                    VAULT_PROTECTED_KEY_SET.has(key) &&
                    typeof value === "string"
                  ) {
                    localStorage.setItem(key, value);
                  }
                }
              } catch (error) {
                scrubPlaintextSecretsFromStorage();
                if (!removedLsEnvelope && currentLsEnvelopeRaw) {
                  try {
                    localStorage.setItem(
                      VAULT_ENVELOPE_KEY,
                      currentLsEnvelopeRaw
                    );
                  } catch {}
                }
                if (didRestoreDexie) {
                  await scrubDexieSafely(true, false);
                }
                throw error;
              }
            }

            // Synchronously remove all localStorage vault markers first while
            // holding the exclusive session lock across Dexie envelope deletion
            // (guarded by disableCommitInFlight so pagehide cannot release the
            // lock mid-commit and let another tab race enableVault).
            vaultLifecycleEpoch += 1;
            cachedVaultKey = null;
            cachedVaultSalt = null;
            lastObservedProtectedSecretsFingerprint = "";
            disableCommitInFlight = true;
            try {
              if (typeof localStorage !== "undefined") {
                localStorage.removeItem(VAULT_ENABLED_KEY);
                localStorage.removeItem(VAULT_ENVELOPE_KEY);
                localStorage.removeItem(VAULT_STORAGE_KEY);
                localStorage.removeItem(VAULT_REVISION_KEY);
                localStorage.removeItem(VAULT_ENVELOPE_FRESH_KEY);
                localStorage.removeItem(VAULT_DEXIE_SCRUBBED_KEY);
                localStorage.removeItem(VAULT_DEXIE_RESTORING_KEY);
              }
              await syncChain.catch(() => {});
              await drainActiveScrubs();
              if (
                (typeof localStorage === "undefined" ||
                  localStorage.getItem(VAULT_ENABLED_KEY) !== "true") &&
                (typeof navigator === "undefined" ||
                  typeof navigator.locks?.request !== "function" ||
                  Boolean(releaseSessionLock))
              ) {
                try {
                  await cashuDb.vault.delete("primary");
                  await cashuDb.vault.delete("meta");
                } catch {}
              }
              if (wasLocked) {
                await hydrateStoresFromSecrets(secretsToPersist, false);
                if (!dexieWasScrubbed) {
                  await refreshDexieBackedStores();
                }
              }
            } finally {
              disableCommitInFlight = false;
            }
            if (
              typeof localStorage !== "undefined" &&
              localStorage.getItem(VAULT_ENABLED_KEY) === "true"
            ) {
              clearInMemorySecrets();
              this.enabled = true;
              this.locked = true;
              return;
            }
            this.enabled = false;
            this.locked = false;
            try {
              if (useWalletStore().mnemonic) {
                void useNostrStore().initSigner();
              }
            } catch {}
          } finally {
            await releaseLockIfAcquiredHere();
          }
        } finally {
          if (holdsMutex) {
            uiStore.unlockMutex();
          }
        }
      });
    },

    async resetVaultStateForRestore(): Promise<void> {
      return runSerializedLifecycle(async () => {
        vaultLifecycleEpoch += 1;
        cachedVaultKey = null;
        cachedVaultSalt = null;
        lastObservedProtectedSecretsFingerprint = "";
        this.enabled = false;
        this.locked = false;
        if (typeof localStorage !== "undefined") {
          localStorage.removeItem(VAULT_ENABLED_KEY);
          localStorage.removeItem(VAULT_ENVELOPE_KEY);
          localStorage.removeItem(VAULT_STORAGE_KEY);
          localStorage.removeItem(VAULT_REVISION_KEY);
          localStorage.removeItem(VAULT_ENVELOPE_FRESH_KEY);
          localStorage.removeItem(VAULT_DEXIE_SCRUBBED_KEY);
          localStorage.removeItem(VAULT_DEXIE_RESTORING_KEY);
        }
        await syncChain.catch(() => {});
        await drainActiveScrubs();
        await clearPersistedVaultEnvelopes();
        await releaseUnlockedSessionLock();
        this.enabled = false;
        this.locked = false;
      });
    },
  },
});

registerVaultLockedChecker(() => useVaultStore().locked);
