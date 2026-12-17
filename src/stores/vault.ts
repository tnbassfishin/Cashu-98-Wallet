import { defineStore } from "pinia";
import { useWalletStore } from "./wallet";
import { useP2PKStore } from "./p2pk";
import { useNWCStore } from "./nwc";
import { useNostrStore } from "./nostr";

export const VAULT_ENABLED_KEY = "cashu.vault.enabled";
export const VAULT_ENVELOPE_KEY = "cashu.vault.envelope";

const VAULT_FORMAT = "cashu-encrypted-vault";
const VAULT_VERSION = 1;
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
] as const;

export type VaultEnvelope = {
  format: typeof VAULT_FORMAT;
  version: typeof VAULT_VERSION;
  kdf: "PBKDF2-SHA256";
  iterations: number;
  cipher: "AES-256-GCM";
  salt: string;
  iv: string;
  ciphertext: string;
};

// Module-local ephemeral non-extractable key; never exposed in Pinia state or storage.
let cachedVaultKey: CryptoKey | null = null;
let cachedVaultSalt: string | null = null;
let cachedVaultIterations: number = VAULT_PBKDF2_ITERATIONS;
let lifecycleListenersRegistered = false;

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

async function encryptWithKey(
  key: CryptoKey,
  saltB64: string,
  iterations: number,
  secrets: Record<string, string>
): Promise<VaultEnvelope> {
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(VAULT_IV_BYTES));
  const plaintext = new TextEncoder().encode(JSON.stringify(secrets));
  const encrypted = await globalThis.crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    key,
    plaintext
  );
  return {
    format: VAULT_FORMAT,
    version: VAULT_VERSION,
    kdf: "PBKDF2-SHA256",
    iterations,
    cipher: "AES-256-GCM",
    salt: saltB64,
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
    env.version !== VAULT_VERSION ||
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

function collectPlaintextSecretsFromStorage(): Record<string, string> {
  const secrets: Record<string, string> = {};
  if (typeof localStorage === "undefined") return secrets;
  for (const key of VAULT_PROTECTED_KEYS) {
    const value = localStorage.getItem(key);
    if (value !== null) {
      secrets[key] = value;
    }
  }
  return secrets;
}

function scrubPlaintextSecretsFromStorage(): void {
  if (typeof localStorage === "undefined") return;
  for (const key of VAULT_PROTECTED_KEYS) {
    localStorage.removeItem(key);
  }
}

function clearInMemorySecrets(): void {
  try {
    useWalletStore().mnemonic = "";
  } catch {}
  try {
    useP2PKStore().p2pkKeys = [];
  } catch {}
  try {
    const nwc = useNWCStore();
    nwc.unsubscribeNWC();
    nwc.connections = [];
  } catch {}
  try {
    const nostr = useNostrStore();
    nostr.privateKeySignerPrivateKey = "";
    nostr.seedSignerPrivateKey = "";
    nostr.nip46Token = "";
    nostr.initialized = false;
  } catch {}
}

function hydrateStoresFromSecrets(secrets: Record<string, string>): void {
  if (typeof localStorage !== "undefined") {
    for (const key of VAULT_PROTECTED_KEYS) {
      if (typeof secrets[key] === "string") {
        localStorage.setItem(key, secrets[key]);
      } else {
        localStorage.removeItem(key);
      }
    }
  }

  try {
    if (typeof secrets["cashu.mnemonic"] === "string") {
      useWalletStore().mnemonic = secrets["cashu.mnemonic"];
    }
  } catch {}
  try {
    if (typeof secrets["cashu.P2PKKeys"] === "string") {
      useP2PKStore().p2pkKeys = JSON.parse(secrets["cashu.P2PKKeys"]);
    }
  } catch {}
  try {
    if (typeof secrets["cashu.nwc.connections"] === "string") {
      useNWCStore().connections = JSON.parse(secrets["cashu.nwc.connections"]);
    }
  } catch {}
  try {
    const nostr = useNostrStore();
    if (typeof secrets["cashu.ndk.privateKeySignerPrivateKey"] === "string") {
      nostr.privateKeySignerPrivateKey =
        secrets["cashu.ndk.privateKeySignerPrivateKey"];
    }
    if (typeof secrets["cashu.ndk.nip46Token"] === "string") {
      nostr.nip46Token = secrets["cashu.ndk.nip46Token"];
    }
    if (useWalletStore().mnemonic) {
      void nostr.initSigner();
    }
  } catch {}
}

export const useVaultStore = defineStore("vault", {
  state: () => {
    const hasVault =
      typeof localStorage !== "undefined" &&
      localStorage.getItem(VAULT_ENABLED_KEY) === "true" &&
      Boolean(localStorage.getItem(VAULT_ENVELOPE_KEY));
    if (hasVault && !cachedVaultKey) {
      scrubPlaintextSecretsFromStorage();
    }
    return {
      enabled: hasVault,
      locked: hasVault && !cachedVaultKey,
    };
  },
  actions: {
    registerLifecycleHooks() {
      if (lifecycleListenersRegistered || typeof window === "undefined") return;
      lifecycleListenersRegistered = true;
      // Keep the encrypted envelope fresh when backgrounded and scrub plaintext
      // secrets from localStorage before tab unload so nothing sensitive rests unencrypted.
      document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "hidden" && this.enabled && !this.locked) {
          void this.syncVault();
        }
      });
      window.addEventListener("pagehide", () => {
        if (this.enabled) {
          scrubPlaintextSecretsFromStorage();
        }
      });
    },

    async enableVault(passphrase: string): Promise<void> {
      if (typeof passphrase !== "string" || passphrase.length < 8) {
        throw new Error("Passphrase must be at least 8 characters long");
      }
      const salt = globalThis.crypto.getRandomValues(
        new Uint8Array(VAULT_SALT_BYTES)
      );
      const saltB64 = bytesToBase64(salt);
      const key = await deriveVaultKey(
        passphrase,
        salt,
        VAULT_PBKDF2_ITERATIONS
      );
      const secrets = collectPlaintextSecretsFromStorage();
      const envelope = await encryptWithKey(
        key,
        saltB64,
        VAULT_PBKDF2_ITERATIONS,
        secrets
      );

      localStorage.setItem(VAULT_ENVELOPE_KEY, JSON.stringify(envelope));
      localStorage.setItem(VAULT_ENABLED_KEY, "true");
      cachedVaultKey = key;
      cachedVaultSalt = saltB64;
      cachedVaultIterations = VAULT_PBKDF2_ITERATIONS;
      this.enabled = true;
      this.locked = false;
      this.registerLifecycleHooks();
    },

    async syncVault(): Promise<void> {
      if (!this.enabled || this.locked || !cachedVaultKey || !cachedVaultSalt) {
        return;
      }
      const secrets = collectPlaintextSecretsFromStorage();
      const envelope = await encryptWithKey(
        cachedVaultKey,
        cachedVaultSalt,
        cachedVaultIterations,
        secrets
      );
      localStorage.setItem(VAULT_ENVELOPE_KEY, JSON.stringify(envelope));
    },

    async lockVault(): Promise<void> {
      if (!this.enabled) return;
      if (!this.locked && cachedVaultKey && cachedVaultSalt) {
        await this.syncVault();
      }
      cachedVaultKey = null;
      cachedVaultSalt = null;
      clearInMemorySecrets();
      // Let VueUse useLocalStorage watchers flush cleared values before removing keys
      await Promise.resolve();
      scrubPlaintextSecretsFromStorage();
      this.locked = true;
    },

    async unlockVault(passphrase: string): Promise<void> {
      const rawEnvelope = localStorage.getItem(VAULT_ENVELOPE_KEY);
      if (!rawEnvelope) {
        throw new Error("Encrypted vault data not found");
      }
      const envelope = validateEnvelope(JSON.parse(rawEnvelope));
      const salt = base64ToBytes(envelope.salt);
      const iv = base64ToBytes(envelope.iv);
      const ciphertext = base64ToBytes(envelope.ciphertext);

      const key = await deriveVaultKey(passphrase, salt, envelope.iterations);
      const decrypted = await globalThis.crypto.subtle.decrypt(
        { name: "AES-GCM", iv },
        key,
        ciphertext
      );
      const secrets = JSON.parse(new TextDecoder().decode(decrypted));
      if (!secrets || typeof secrets !== "object" || Array.isArray(secrets)) {
        throw new Error("Malformed vault payload");
      }

      cachedVaultKey = key;
      cachedVaultSalt = envelope.salt;
      cachedVaultIterations = envelope.iterations;
      hydrateStoresFromSecrets(secrets as Record<string, string>);
      this.enabled = true;
      this.locked = false;
      this.registerLifecycleHooks();
    },

    async disableVault(passphrase: string): Promise<void> {
      if (!this.enabled) return;
      // Always verify passphrase before disabling at-rest encryption
      await this.unlockVault(passphrase);
      cachedVaultKey = null;
      cachedVaultSalt = null;
      localStorage.removeItem(VAULT_ENVELOPE_KEY);
      localStorage.removeItem(VAULT_ENABLED_KEY);
      this.enabled = false;
      this.locked = false;
    },
  },
});
