import { beforeEach, describe, expect, it, vi } from "vitest";
import { finalizeEvent, generateSecretKey } from "nostr-tools";
import {
  assertSafeHttpsUrl,
  assertSafeWssRelayUrl,
  filterSafeWssRelayUrls,
  isPrivateOrLocalHost,
  safeHttpsImageUrl,
} from "src/js/url-validation";
import {
  createVerifiedNdk,
  verifyNdkEventSignature,
} from "src/js/nostr-utils";
import {
  decryptBackupPayload,
  encryptBackupPayload,
  validateRestoredLocalStorageEntry,
} from "src/stores/storage";
import {
  fetchTxMetadata,
  isValidTxid,
  onchainAddressExplorerUrl,
} from "src/js/onchain";
import { useMintsStore } from "src/stores/mints";
import { useNWCStore } from "src/stores/nwc";
import { useNostrStore } from "src/stores/nostr";
import { useNpubCashStore } from "src/stores/npubcash";
import { useWalletStore } from "src/stores/wallet";
import {
  useVaultStore,
  VAULT_ENABLED_KEY,
  VAULT_ENVELOPE_KEY,
  VAULT_PROTECTED_KEYS,
} from "src/stores/vault";

vi.mock("src/js/notify", async (importOriginal) => {
  const actual = await importOriginal<typeof import("src/js/notify")>();
  return {
    ...actual,
    notifyError: vi.fn(),
    notifyWarning: vi.fn(),
    notifySuccess: vi.fn(),
    notify: vi.fn(),
    notifyApiError: vi.fn(),
  };
});

describe("Security hardening regressions", () => {
  beforeEach(() => {
    localStorage.clear();
    vi.restoreAllMocks();
  });

  describe("URL & relay validation", () => {
    it("blocks private/local hosts when disallowPrivateHosts is enabled", () => {
      expect(isPrivateOrLocalHost("127.0.0.1")).toBe(true);
      expect(isPrivateOrLocalHost("10.0.0.1")).toBe(true);
      expect(isPrivateOrLocalHost("192.168.1.5")).toBe(true);
      expect(isPrivateOrLocalHost("169.254.169.254")).toBe(true);
      expect(isPrivateOrLocalHost("localhost")).toBe(true);
      expect(isPrivateOrLocalHost("mint.example.com")).toBe(false);

      expect(() =>
        assertSafeHttpsUrl("https://127.0.0.1/mint", {
          disallowPrivateHosts: true,
        })
      ).toThrow();
      expect(() =>
        assertSafeHttpsUrl("https://192.168.1.1/mint", {
          disallowPrivateHosts: true,
        })
      ).toThrow();
      expect(
        assertSafeHttpsUrl("https://mint.example.com", {
          disallowPrivateHosts: true,
        }).hostname
      ).toBe("mint.example.com");
    });

    it("enforces wss:// and public hosts for Nostr relay URLs", () => {
      expect(assertSafeWssRelayUrl("wss://relay.damus.io/")).toBe(
        "wss://relay.damus.io"
      );
      expect(() => assertSafeWssRelayUrl("ws://relay.damus.io")).toThrow();
      expect(() => assertSafeWssRelayUrl("wss://127.0.0.1:7777")).toThrow();
      expect(() =>
        assertSafeWssRelayUrl("wss://user:pass@relay.damus.io")
      ).toThrow();

      expect(
        filterSafeWssRelayUrls([
          "wss://relay.damus.io",
          "ws://insecure.example",
          "wss://localhost:8080",
          "https://not-a-relay.example",
        ])
      ).toEqual(["wss://relay.damus.io"]);
    });
  });

  describe("Nostr signature verification", () => {
    it("configures NDK with 100% validation ratio", () => {
      const ndk = createVerifiedNdk();
      expect(ndk.initialValidationRatio).toBe(1);
      expect(ndk.lowestValidationRatio).toBe(1);
    });

    it("accepts validly signed events and rejects tampered/unsigned events", () => {
      const sk = generateSecretKey();
      const valid = finalizeEvent(
        {
          kind: 1,
          created_at: Math.floor(Date.now() / 1000),
          tags: [],
          content: "hello",
        },
        sk
      );
      expect(verifyNdkEventSignature(valid as any)).toBe(true);

      const tampered = { ...valid, content: "tampered" };
      expect(verifyNdkEventSignature(tampered as any)).toBe(false);

      const unsigned = { ...valid, sig: "" };
      expect(verifyNdkEventSignature(unsigned as any)).toBe(false);
    });

    it("keeps seedSignerPrivateKey ephemeral and out of localStorage", async () => {
      localStorage.setItem("cashu.ndk.seedSignerPrivateKey", "deadbeef");
      const nostrStore = useNostrStore();
      expect(localStorage.getItem("cashu.ndk.seedSignerPrivateKey")).toBeNull();
      const walletStore = useWalletStore();
      walletStore.initializeMnemonic();
      await nostrStore.walletSeedGenerateKeyPair();
      expect(nostrStore.seedSignerPrivateKey).toMatch(/^[0-9a-f]{64}$/);
      expect(localStorage.getItem("cashu.ndk.seedSignerPrivateKey")).toBeNull();
    });
  });

  describe("Encrypted backup & restore validation", () => {
    it("rejects excessive PBKDF2 iterations and invalid salt/IV lengths", async () => {
      const envelope = await encryptBackupPayload('{"ok":true}', "strongpass");
      await expect(
        decryptBackupPayload(
          { ...envelope, iterations: 10_000_000 },
          "strongpass"
        )
      ).rejects.toThrow("Unsupported encrypted backup format");

      await expect(
        decryptBackupPayload({ ...envelope, iv: btoa("short") }, "strongpass")
      ).rejects.toThrow("Invalid encrypted backup cryptographic parameters");

      await expect(
        decryptBackupPayload({ ...envelope, salt: btoa("short") }, "strongpass")
      ).rejects.toThrow("Invalid encrypted backup cryptographic parameters");
    });

    it("rejects unsafe activeMintUrl and removed secret keys on restore", () => {
      expect(
        validateRestoredLocalStorageEntry(
          "cashu.activeMintUrl",
          "javascript:alert(1)"
        )
      ).toBe(false);
      expect(
        validateRestoredLocalStorageEntry(
          "cashu.activeMintUrl",
          "https://mint.example"
        )
      ).toBe(true);
      expect(
        validateRestoredLocalStorageEntry(
          "cashu.npubcash.mintUrl",
          "http://evil.example"
        )
      ).toBe(false);
      expect(
        validateRestoredLocalStorageEntry("cashu.oldMnemonicCounters", "[]")
      ).toBe(false);
      expect(
        validateRestoredLocalStorageEntry(
          "cashu.ndk.seedSignerPrivateKey",
          "aa"
        )
      ).toBe(false);
    });
  });

  describe("On-chain URL & TXID validation", () => {
    it("validates 64-hex TXIDs and rejects path traversal in addresses", async () => {
      expect(isValidTxid("a".repeat(64))).toBe(true);
      expect(isValidTxid("../etc/passwd")).toBe(false);
      expect(isValidTxid("not-a-txid")).toBe(false);
      expect(onchainAddressExplorerUrl("bc1q../../evil?x=1")).toBeNull();
      await expect(fetchTxMetadata("../evil")).resolves.toBeNull();
    });
  });

  describe("Mint MOTD non-destructive update", () => {
    it("marks MOTD unread without triggering window.location navigation", () => {
      const mintsStore = useMintsStore();
      mintsStore.mints = [
        {
          url: "https://mint.example",
          keys: [],
          keysets: [],
          info: { motd: "old" } as any,
          motdDismissed: true,
        },
      ];
      const hrefBefore = window.location.href;
      mintsStore.triggerMintInfoMotdChanged(
        { motd: "new" } as any,
        mintsStore.mints[0],
        true
      );
      expect(mintsStore.mints[0].motdDismissed).toBe(false);
      expect(window.location.href).toBe(hrefBefore);
    });
  });

  describe("NWC hardening", () => {
    it("handles missing params safely in list_transactions and rotates connection secrets", async () => {
      const nwcStore = useNWCStore();
      const res = await nwcStore.handleListTransactions({
        method: "list_transactions",
        params: undefined,
      });
      expect(res.result_type).toBe("list_transactions");
      expect(Array.isArray(res.result.transactions)).toBe(true);

      nwcStore.connections = [
        {
          walletPublicKey: "old-pub",
          walletPrivateKey: "old-priv",
          connectionSecret: "old-sec",
          connectionPublicKey: "old-cpub",
          allowanceLeft: 500,
        },
      ];
      nwcStore.nwcEnabled = false;
      await nwcStore.resetNWCConnection();
      expect(nwcStore.connections).toEqual([]);
    });
  });

  describe("npub.cash quote & challenge validation", () => {
    it("ignores quotes for untrusted mints or invalid amounts", async () => {
      const store = useNpubCashStore();
      store.enabled = true;
      store.claimAutomatically = false;
      useMintsStore().mints = [
        { url: "https://trusted.example", keys: [], keysets: [] },
      ];
      const walletStore = useWalletStore();
      walletStore.invoiceHistory = [];
      const addHistory = vi
        .spyOn(walletStore, "addPaymentHistory")
        .mockResolvedValue();
      vi.spyOn(store, "sendAuthedRequest").mockResolvedValue(
        new Response(
          JSON.stringify({
            error: false,
            data: {
              quotes: [
                {
                  createdAt: 100,
                  paidAt: 101,
                  expiresAt: 200,
                  mintUrl: "https://untrusted.example",
                  quoteId: "bad-mint",
                  request: "lnbc1",
                  amount: 10,
                  state: "PAID",
                  locked: false,
                },
                {
                  createdAt: 100,
                  paidAt: 101,
                  expiresAt: 200,
                  mintUrl: "https://trusted.example",
                  quoteId: "bad-amt",
                  request: "lnbc2",
                  amount: -5,
                  state: "PAID",
                  locked: false,
                },
              ],
            },
            metadata: { limit: 50, total: 2 },
          })
        )
      );

      await store.synchronizeQuotes();
      expect(addHistory).not.toHaveBeenCalled();
    });

    it("refuses WebSocket challenge with non-GET method", async () => {
      const store = useNpubCashStore();
      const close = vi.fn();
      const send = vi.fn();
      const generateToken = vi.spyOn(store, "generateNip98Event");
      const mockSocket = {
        readyState: 1,
        send,
        close,
      } as unknown as WebSocket;
      store.quoteSocket = mockSocket;

      await store.handleQuoteSocketMessage(
        mockSocket,
        JSON.stringify({
          type: "challenge",
          payload: {
            url: "wss://npub.cash/api/v2/ws/quote",
            method: "POST",
          },
        })
      );

      expect(generateToken).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
      expect(close).toHaveBeenCalled();
    });
  });

  describe("External image URL sanitization & NIP-04 disablement", () => {
    it("allows only public HTTPS or raster base64 data URLs for images", () => {
      expect(safeHttpsImageUrl("https://cdn.example.com/icon.png")).toBe(
        "https://cdn.example.com/icon.png"
      );
      expect(
        safeHttpsImageUrl("data:image/png;base64,iVBORw0KGgo=")
      ).toBe("data:image/png;base64,iVBORw0KGgo=");
      expect(safeHttpsImageUrl("http://insecure.example/icon.png")).toBeUndefined();
      expect(safeHttpsImageUrl("https://127.0.0.1/icon.png")).toBeUndefined();
      expect(safeHttpsImageUrl("javascript:alert(1)")).toBeUndefined();
      expect(
        safeHttpsImageUrl("data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=")
      ).toBeUndefined();
    });

    it("refuses legacy unauthenticated NIP-04 direct message sending", async () => {
      const nostrStore = useNostrStore();
      await expect(
        nostrStore.sendNip04DirectMessage("recipient-pubkey", "secret")
      ).rejects.toThrow("NIP-04 direct messages are disabled");
    });
  });

  describe("Encrypted at-rest wallet vault", () => {
    it("encrypts, scrubs on lock, rejects wrong passphrases, and restores on unlock", async () => {
      localStorage.setItem(
        "cashu.mnemonic",
        "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about"
      );
      localStorage.setItem(
        "cashu.P2PKKeys",
        JSON.stringify([
          { publicKey: "02aa", privateKey: "bb".repeat(32), used: false, usedCount: 0 },
        ])
      );
      localStorage.setItem("cashu.ndk.nip46Token", "bunker://secret");

      const vault = useVaultStore();
      await vault.enableVault("correct-horse-battery");
      expect(vault.enabled).toBe(true);
      expect(vault.locked).toBe(false);
      expect(localStorage.getItem(VAULT_ENABLED_KEY)).toBe("true");
      expect(localStorage.getItem(VAULT_ENVELOPE_KEY)).toBeTruthy();

      await vault.lockVault();
      expect(vault.locked).toBe(true);
      for (const key of VAULT_PROTECTED_KEYS) {
        expect(localStorage.getItem(key)).toBeNull();
      }
      expect(useWalletStore().mnemonic).toBe("");

      await expect(vault.unlockVault("wrong-passphrase")).rejects.toThrow();
      expect(vault.locked).toBe(true);

      await vault.unlockVault("correct-horse-battery");
      expect(vault.locked).toBe(false);
      expect(useWalletStore().mnemonic).toContain("abandon");
      expect(localStorage.getItem("cashu.ndk.nip46Token")).toBe(
        "bunker://secret"
      );

      await vault.disableVault("correct-horse-battery");
      expect(vault.enabled).toBe(false);
      expect(localStorage.getItem(VAULT_ENVELOPE_KEY)).toBeNull();
    });
  });
});
