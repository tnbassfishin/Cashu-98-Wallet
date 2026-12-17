import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bech32 } from "bech32";
import {
  finalizeEvent,
  generateSecretKey,
  getPublicKey,
  nip19,
} from "nostr-tools";
import { useSendTokensStore } from "src/stores/sendTokensStore";
import {
  assertSafeHttpsUrl,
  assertSafeWssRelayUrl,
  assertValidHttpsOriginHost,
  filterSafeWssRelayUrls,
  isPrivateOrLocalHost,
  safeHttpsImageUrl,
} from "src/js/url-validation";
import { lightningAddressToLnurl } from "src/js/lnurl";
import { translateLegacyQRToLightningAddress } from "src/js/legacy-qr";
import { createVerifiedNdk, verifyNdkEventSignature } from "src/js/nostr-utils";
import {
  decryptBackupPayload,
  encryptBackupPayload,
  filterValidRestoredEcashRows,
  filterValidRestoredPaymentRows,
  filterValidRestoredProofs,
  useStorageStore,
  validateRestoredLocalStorageEntry,
} from "src/stores/storage";
import { useSwapStore } from "src/stores/swap";
import { useRestoreStore } from "src/stores/restore";
import { useTransactionWorkerStore } from "src/stores/transactionWorker";
import { useReceiveTokensStore } from "src/stores/receiveTokensStore";
import {
  deriveKeysetId,
  getEncodedToken,
  KeyChain,
  MeltQuoteState,
} from "@cashu/cashu-ts";
import { cashuDb, useDexieStore } from "src/stores/dexie";
import { useMigrationsStore } from "src/stores/migrations";
import { useNostrMintBackupStore } from "src/stores/nostrMintBackup";
import {
  MAX_FOLLOWS_PER_AUTHOR,
  useNostrUserStore,
} from "src/stores/nostrUser";
import {
  extractCashuTokenFromNdefMessage,
  MAX_NFC_TOKEN_BYTES,
} from "src/stores/receiveTokensStore";
import { useSettingsStore } from "src/stores/settings";
import { useProofsStore } from "src/stores/proofs";
import { useWorkersStore } from "src/stores/workers";
import {
  isValidVerifiedMintKeys,
  MAX_KEYSET_INPUT_FEE_PPK,
  MAX_KEYSETS_PER_MINT,
} from "src/stores/mints";
import { useP2PKStore } from "src/stores/p2pk";
import { sanitizeExchangeRates, usePriceStore } from "src/stores/price";
import { normalizeNpubCashBaseHost } from "src/stores/npubcash";
import { usePRStore } from "src/stores/payment-request";
import { splitAmount as utilSplitAmount } from "src/js/utils";
import {
  fetchAddressTxMetadata,
  fetchTxMetadata,
  isValidTxid,
  onchainAddressExplorerUrl,
} from "src/js/onchain";
import { useMintsStore } from "src/stores/mints";
import { useNWCStore } from "src/stores/nwc";
import { useNostrStore } from "src/stores/nostr";
import { useNpubCashStore } from "src/stores/npubcash";
import { useWalletStore } from "src/stores/wallet";
import { verifyBolt11UnitAmountAgainstMsat } from "src/stores/walletBolt11";
import {
  MAX_REVIEW_COMMENT_CHARS,
  MAX_REVIEW_URLS_PER_EVENT,
  useMintRecommendationsStore,
} from "src/stores/mintRecommendations";
import tokenUtil from "src/js/token";
import EssentialLink from "src/components/EssentialLink.vue";
import {
  useVaultStore,
  VAULT_DEXIE_SCRUBBED_KEY,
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

  afterEach(async () => {
    try {
      useTransactionWorkerStore().stopTransactionWorker();
    } catch {}
    try {
      const vault = useVaultStore();
      await vault.syncVault();
      await vault.resetVaultStateForRestore();
    } catch {}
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
      expect(safeHttpsImageUrl("data:image/png;base64,iVBORw0KGgo=")).toBe(
        "data:image/png;base64,iVBORw0KGgo="
      );
      expect(
        safeHttpsImageUrl("http://insecure.example/icon.png")
      ).toBeUndefined();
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
    it("encrypts localStorage and IndexedDB secrets, keeps localStorage scrubbed while unlocked, and preserves live changes on disable", async () => {
      localStorage.setItem(
        "cashu.mnemonic",
        "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about"
      );
      localStorage.setItem(
        "cashu.P2PKKeys",
        JSON.stringify([
          {
            publicKey: "02" + "aa".repeat(32),
            privateKey: "bb".repeat(32),
            used: false,
            usedCount: 0,
          },
        ])
      );
      localStorage.setItem("cashu.ndk.nip46Token", "bunker://secret");

      // Seed IndexedDB proofs + pending ecash token + payment privKey
      await cashuDb.proofs.clear();
      await cashuDb.ecashHistory.clear();
      await cashuDb.paymentHistory.clear();
      await cashuDb.proofs.put({
        id: "00ad268c4d1f5826",
        amount: 64,
        secret: "bearer-secret-1",
        C: "02" + "11".repeat(32),
        reserved: false,
      } as any);
      await cashuDb.ecashHistory.put({
        id: "ecash-1",
        status: "pending",
        amount: -64,
        date: "2026-01-01 00:00:00",
        token: "cashuBpendingbearer",
        mint: "https://mint.example",
        unit: "sat",
      });
      await cashuDb.paymentHistory.put({
        id: "mint:q1",
        direction: "mint",
        quote: "q1",
        method: "bolt11" as any,
        amount: 100,
        request: "lnbc1",
        memo: "",
        date: "2026-01-01 00:00:00",
        status: "pending",
        mint: "https://mint.example",
        unit: "sat",
        privKey: "cc".repeat(32),
      });

      const vault = useVaultStore();
      await vault.enableVault("correct-horse-battery");
      expect(vault.enabled).toBe(true);
      expect(vault.locked).toBe(false);
      expect(localStorage.getItem(VAULT_ENABLED_KEY)).toBe("true");
      expect(localStorage.getItem(VAULT_ENVELOPE_KEY)).toBeTruthy();
      // Even while unlocked, plaintext protected keys stay scrubbed from localStorage
      for (const key of VAULT_PROTECTED_KEYS) {
        expect(localStorage.getItem(key)).toBeNull();
      }

      // Mutate a key while unlocked: reactive sync must preserve it across lock/unlock & disable
      const p2pk = useP2PKStore();
      p2pk.generateKeypair();
      expect(p2pk.p2pkKeys.length).toBe(2);

      await vault.lockVault();
      expect(vault.locked).toBe(true);
      for (const key of VAULT_PROTECTED_KEYS) {
        expect(localStorage.getItem(key)).toBeNull();
      }
      expect(useWalletStore().mnemonic).toBe("");
      // IndexedDB bearer proofs, pending token, and NUT-20 privKey must be scrubbed while locked
      expect(await cashuDb.proofs.count()).toBe(0);
      expect(
        (await cashuDb.ecashHistory.get("ecash-1"))?.token
      ).toBeUndefined();
      expect(
        (await cashuDb.paymentHistory.get("mint:q1"))?.privKey
      ).toBeUndefined();

      await expect(vault.unlockVault("wrong-passphrase")).rejects.toThrow();
      expect(vault.locked).toBe(true);

      await vault.unlockVault("correct-horse-battery");
      expect(vault.locked).toBe(false);
      expect(useWalletStore().mnemonic).toContain("abandon");
      expect(useNostrStore().nip46Token).toBe("bunker://secret");
      expect(useP2PKStore().p2pkKeys.length).toBe(2);
      expect(localStorage.getItem("cashu.ndk.nip46Token")).toBeNull();
      // IndexedDB bearer proofs, pending token, and NUT-20 privKey restored on unlock
      expect(await cashuDb.proofs.count()).toBe(1);
      expect((await cashuDb.ecashHistory.get("ecash-1"))?.token).toBe(
        "cashuBpendingbearer"
      );
      expect((await cashuDb.paymentHistory.get("mint:q1"))?.privKey).toBe(
        "cc".repeat(32)
      );

      // Generate a 3rd key while unlocked and disable vault -> must NOT roll back!
      useP2PKStore().generateKeypair();
      expect(useP2PKStore().p2pkKeys.length).toBe(3);
      await vault.disableVault("correct-horse-battery");
      expect(vault.enabled).toBe(false);
      expect(localStorage.getItem(VAULT_ENVELOPE_KEY)).toBeNull();
      expect(useP2PKStore().p2pkKeys.length).toBe(3);
      expect(localStorage.getItem("cashu.ndk.nip46Token")).toBe(
        "bunker://secret"
      );
    });
  });

  describe("Second-pass hardening regressions", () => {
    it("prevents cross-currency fallback in BOLT12 amount conversion", async () => {
      const wallet = useWalletStore();
      const mints = useMintsStore();
      const priceStore = usePriceStore();
      mints.activeUnit = "usd";
      // Only JPY rate exists; bitcoinPrice is JPY (15_000_000) — must NOT be used for USD
      priceStore.bitcoinPrice = 15_000_000;
      priceStore.bitcoinPrices = { JPY: 15_000_000 };
      const createMeltQuoteBolt12 = vi.fn();
      vi.spyOn(wallet, "activeWallet").mockResolvedValue({
        createMeltQuoteBolt12,
      } as any);
      wallet.payInvoiceData.invoice = {
        bolt12: "lno1test",
        msat: 0,
        sat: 0,
      } as any;
      wallet.payInvoiceData.input.amount = 10;

      await expect(wallet.meltQuoteInvoiceDataBolt12()).rejects.toThrow(
        "no price data for USD"
      );
      expect(createMeltQuoteBolt12).not.toHaveBeenCalled();

      // With uppercase USD rate (real Coinbase format), conversion succeeds accurately
      priceStore.bitcoinPrices = { USD: 100_000, JPY: 15_000_000 };
      createMeltQuoteBolt12.mockResolvedValue({
        quote: "q1",
        amount: 1000,
        fee_reserve: 0,
      });
      await wallet.meltQuoteInvoiceDataBolt12();
      expect(createMeltQuoteBolt12).toHaveBeenCalledWith(
        "lno1test",
        10_000_000
      );
    });

    it("enforces sat unit in NWC make_invoice and get_balance, and encodes relays in connection URI", async () => {
      const nwc = useNWCStore();
      const mints = useMintsStore();
      mints.activeUnit = "usd";

      const balRes: any = await nwc.handleGetBalance({
        method: "get_balance",
        params: {},
      });
      expect(balRes.error?.message).toContain("active unit must be sats");

      const invRes: any = await nwc.handleMakeInvoice({
        method: "make_invoice",
        params: { amount: 5000 },
      });
      expect(invRes.error?.message).toContain("active unit must be sats");

      useNostrStore().relays = ["wss://relay.example/?a=1&secret=evil"];
      const uri = nwc.getConnectionString({
        walletPublicKey: "pub",
        walletPrivateKey: "priv",
        connectionSecret: "real-secret",
        connectionPublicKey: "cpub",
        allowanceLeft: 1000,
      });
      expect(uri).not.toContain("&secret=evil&");
      expect(uri).toContain(
        encodeURIComponent("wss://relay.example/?a=1&secret=evil")
      );
    });

    it("validates mint URL on updateMint and blocks private hosts on npub.cash, backup restore, and POST payment requests", async () => {
      const mints = useMintsStore();
      mints.mints = [{ url: "https://mint.example", keys: [], keysets: [] }];
      mints.activeMintUrl = "https://mint.example";
      expect(() =>
        mints.updateMint(mints.mints[0], {
          ...mints.mints[0],
          url: "http://evil.example",
        })
      ).toThrow();
      expect(() => normalizeNpubCashBaseHost("https://127.0.0.1")).toThrow();
      expect(
        validateRestoredLocalStorageEntry(
          "cashu.npubcash.baseHost",
          "127.0.0.1"
        )
      ).toBe(false);
      expect(
        validateRestoredLocalStorageEntry(
          "cashu.nostr.relays",
          JSON.stringify(["wss://127.0.0.1:7777"])
        )
      ).toBe(false);
      expect(
        filterValidRestoredPaymentRows([
          { id: "ok", quote: "q1", amount: 10, mint: "https://mint.example" },
          { id: "bad", quote: "q2", amount: 10, mint: "javascript:alert(1)" },
          {
            id: "nan",
            quote: "q3",
            amount: Number.NaN,
            mint: "https://mint.example",
          },
        ]).map((r) => r.id)
      ).toEqual(["ok"]);
      expect(
        filterValidRestoredEcashRows([
          { id: "ok", amount: 5, mint: "https://mint.example" },
          { id: "bad", amount: 5, mint: "http://evil.example" },
        ]).map((r) => r.id)
      ).toEqual(["ok"]);

      const prStore = usePRStore();
      await expect(
        prStore.payPostPaymentRequest(
          { transport: [] } as any,
          { type: "post" as any, target: "https://127.0.0.1/steal" },
          "cashuAtest"
        )
      ).rejects.toThrow("private or local host");
    });

    it("rejects active 2-of-2 P2PK proofs when only 1 key is held and handles large BigInt splitAmount", () => {
      const p2pk = useP2PKStore();
      p2pk.p2pkKeys = [];
      p2pk.generateKeypair();
      const ourKey = p2pk.p2pkKeys[0].publicKey;
      const otherKey =
        "02" +
        "79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798";
      const secret = JSON.stringify([
        "P2PK",
        {
          nonce: "abcd",
          data: ourKey,
          tags: [
            ["pubkeys", otherKey],
            ["n_sigs", "2"],
          ],
        },
      ]);
      expect(
        p2pk.isLockedToUs([
          { secret, id: "00", amount: 1, C: "02", reserved: false },
        ])
      ).toBe(false);

      expect(utilSplitAmount(2 ** 33)).toEqual([2 ** 33]);
    });
  });

  describe("Third-pass hardening regressions", () => {
    it("does not resurrect spent IndexedDB proofs after an unclean tab close and clears backup keys on lock/rotation", async () => {
      localStorage.setItem(
        "cashu.mnemonic",
        "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about"
      );
      await cashuDb.proofs.clear();
      await cashuDb.proofs.put({
        id: "00ad268c4d1f5826",
        amount: 32,
        secret: "spent-before-crash",
        C: "02" + "22".repeat(32),
        reserved: false,
      } as any);

      const vault = useVaultStore();
      await vault.enableVault("strong-passphrase-123");

      // Derive Nostr mint backup key while unlocked
      const backupStore = useNostrMintBackupStore();
      await backupStore.initializeBackupKeys();
      expect(backupStore.mintBackupPrivateKey).toBeTruthy();

      // Simulate spending the proof in IndexedDB followed by an unclean tab close
      // (VAULT_DEXIE_SCRUBBED_KEY is NOT set because lockVault() did not run).
      await cashuDb.proofs.delete("spent-before-crash");
      expect(await cashuDb.proofs.count()).toBe(0);
      expect(localStorage.getItem(VAULT_DEXIE_SCRUBBED_KEY)).toBeNull();

      // Simulate fresh boot: vault is locked in memory, then user unlocks
      vault.locked = true;
      await vault.unlockVault("strong-passphrase-123");
      // Spent proof must NOT be resurrected from stale snapshot
      expect(await cashuDb.proofs.count()).toBe(0);

      // Lock cleanly -> clears backup key and sets VAULT_DEXIE_SCRUBBED_KEY
      await backupStore.initializeBackupKeys();
      expect(backupStore.mintBackupPrivateKey).toBeTruthy();
      await vault.lockVault();
      expect(backupStore.mintBackupPrivateKey).toBe("");
      expect(localStorage.getItem(VAULT_DEXIE_SCRUBBED_KEY)).toBe("true");

      // Unlock & disable cleanly, then rotate mnemonic -> clears cached backup key
      await vault.disableVault("strong-passphrase-123");
      await backupStore.initializeBackupKeys();
      expect(backupStore.mintBackupPrivateKey).toBeTruthy();
      useWalletStore().newMnemonic();
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(backupStore.mintBackupPrivateKey).toBe("");
    });

    it("migrates legacy localStorage proofs to Dexie atomically and preserves corrupt source data", async () => {
      const dexieStore = useDexieStore();
      await cashuDb.proofs.clear();

      // Corrupt JSON must NOT delete cashu.proofs or mark migrated
      dexieStore.migratedToDexie = false;
      localStorage.setItem("cashu.proofs", "{corrupt");
      await dexieStore.migrateToDexie();
      expect(dexieStore.migratedToDexie).toBe(false);
      expect(localStorage.getItem("cashu.proofs")).toBe("{corrupt");

      // Valid array commits atomically via transaction before removing localStorage
      const legacyProofs = [
        {
          id: "00ad268c4d1f5826",
          amount: 8,
          secret: "legacy-s1",
          C: "02" + "33".repeat(32),
          reserved: false,
        },
        {
          id: "00ad268c4d1f5826",
          amount: 16,
          secret: "legacy-s2",
          C: "02" + "44".repeat(32),
          reserved: false,
        },
      ];
      localStorage.setItem("cashu.proofs", JSON.stringify(legacyProofs));
      await dexieStore.migrateToDexie();
      expect(dexieStore.migratedToDexie).toBe(true);
      expect(localStorage.getItem("cashu.proofs")).toBeNull();
      expect(await cashuDb.proofs.count()).toBe(2);
    });

    it("does not silently enable Nostr mint backup during migration v2", async () => {
      const settings = useSettingsStore();
      const migrations = useMigrationsStore();
      settings.nostrMintBackupEnabled = false;
      settings.defaultNostrRelays = ["wss://relay.damus.io "];
      localStorage.setItem("cashu.ndk.mintRecommendations", "stale");

      await migrations.migrateAddPrimalRelayAndEnableBackupAndClearMintRecs();

      expect(settings.nostrMintBackupEnabled).toBe(false);
      expect(settings.defaultNostrRelays).toContain("wss://relay.damus.io");
      expect(settings.defaultNostrRelays).toContain("wss://relay.primal.net");
      expect(localStorage.getItem("cashu.ndk.mintRecommendations")).toBeNull();
    });

    it("rejects prototype keys and non-hex pubkeys in WoT lookups and bounds follows per author", async () => {
      const nostrUser = useNostrUserStore();
      nostrUser.wotHopsByPubkey = {};

      expect(nostrUser.isInWebOfTrust("constructor")).toBe(false);
      expect(nostrUser.isInWebOfTrust("toString")).toBe(false);
      expect(nostrUser.isInWebOfTrust("__proto__")).toBe(false);
      expect(nostrUser.getHop("constructor")).toBeNull();
      expect(nostrUser.getHop("toString")).toBeNull();

      const validPk = "a".repeat(64);
      nostrUser.wotHopsByPubkey = { [validPk]: 1 };
      expect(nostrUser.isInWebOfTrust(validPk)).toBe(true);
      expect(nostrUser.isInWebOfTrust(validPk.toUpperCase())).toBe(true);
      expect(nostrUser.getHop(validPk)).toBe(1);

      // Signed kind:3 contact list with invalid tags and > MAX_FOLLOWS_PER_AUTHOR entries
      const sk = generateSecretKey();
      const tags: string[][] = [
        ["p", "constructor"],
        ["p", "not-hex"],
        ["p", "AA".repeat(32)],
      ];
      for (let i = 0; i < MAX_FOLLOWS_PER_AUTHOR + 25; i++) {
        tags.push(["p", i.toString(16).padStart(64, "0")]);
      }
      const signed = finalizeEvent(
        {
          kind: 3,
          created_at: Math.floor(Date.now() / 1000),
          tags,
          content: "",
        },
        sk
      );
      vi.spyOn(nostrUser, "ensureNdk").mockReturnValue({
        fetchEvents: vi.fn().mockResolvedValue(new Set([signed])),
      } as any);

      const follows = await nostrUser.fetchFollowsOf(signed.pubkey);
      expect(follows.length).toBe(MAX_FOLLOWS_PER_AUTHOR);
      expect(follows).toContain("aa".repeat(32));
      expect(follows).not.toContain("constructor");
      expect(follows).not.toContain("not-hex");
    });

    it("validates NFC NDEF records, enforces byte caps, and strips trailing URL parameters", () => {
      expect(() => extractCashuTokenFromNdefMessage({ records: [] })).toThrow(
        "Empty NFC message"
      );

      const oversized = new Uint8Array(MAX_NFC_TOKEN_BYTES + 1);
      expect(() =>
        extractCashuTokenFromNdefMessage({
          records: [{ recordType: "text", data: oversized }],
        })
      ).toThrow("exceeds limit");

      const validToken = getEncodedToken({
        mint: "https://mint.example",
        proofs: [
          {
            id: "00ad268c4d1f5826",
            amount: 1,
            secret: "nfc-secret-1",
            C: "02" + "55".repeat(32),
          },
        ],
        unit: "sat",
      });
      const urlBytes = new TextEncoder().encode(
        `https://wallet.example/#token=${validToken}&utm_source=nfc#frag`
      );
      expect(
        extractCashuTokenFromNdefMessage({
          records: [{ recordType: "url", data: urlBytes }],
        })
      ).toBe(validToken);

      const badTokenBytes = new TextEncoder().encode("cashuNotARealToken!!!");
      expect(() =>
        extractCashuTokenFromNdefMessage({
          records: [{ recordType: "text", data: badTokenBytes }],
        })
      ).toThrow();
    });
  });

  describe("Fourth-pass hardening regressions", () => {
    const makeTestBolt11Invoice = (
      timestampSec = Math.floor(Date.now() / 1000),
      paymentHashHex = "11".repeat(32)
    ) => {
      const words: number[] = [];
      for (let i = 6; i >= 0; i--) {
        words.push(Math.floor(timestampSec / 32 ** i) & 31);
      }
      // tag 'p' (1), data_length = 52 (1*32 + 20)
      words.push(1, 1, 20);
      const hashBytes: number[] = [];
      for (let i = 0; i < paymentHashHex.length; i += 2) {
        hashBytes.push(parseInt(paymentHashHex.slice(i, i + 2), 16));
      }
      words.push(...bech32.toWords(hashBytes));
      for (let i = 0; i < 104; i++) words.push(0);
      return bech32.encode("lnbc10u", words, 1023);
    };
    // Valid mainnet BOLT11 invoice for 1000 sats (10u = 1000 sats = 1_000_000 msat), expired (1971)
    const SAMPLE_EXPIRED_1000_SAT_INVOICE =
      "lnbc10u1qp529zppp5qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqnjxr43";
    const SAMPLE_1000_SAT_INVOICE = makeTestBolt11Invoice();

    it("blocks cross-mint swaps with mismatched destination invoice amount or excessive fee reserve", async () => {
      const swapStore = useSwapStore();
      const walletStore = useWalletStore();
      const mintsStore = useMintsStore();
      mintsStore.activeUnit = "sat";
      mintsStore.mints = [
        {
          url: "https://from.example",
          keys: [],
          keysets: [{ id: "00aa", unit: "sat", active: true }] as any,
        },
        {
          url: "https://to.example",
          keys: [],
          keysets: [{ id: "00bb", unit: "sat", active: true }] as any,
        },
      ];
      const meltSpy = vi
        .spyOn(walletStore, "melt")
        .mockResolvedValue({} as any);

      // 1) Self-swap rejected
      await swapStore.mintAmountSwap({
        fromUrl: "https://from.example",
        toUrl: "https://from.example",
        amount: 100,
      });
      expect(meltSpy).not.toHaveBeenCalled();

      // 2) Malicious destination mint returns a 1000-sat invoice when user requested 100 sats
      vi.spyOn(walletStore, "mintWallet").mockImplementation(
        async (url: string) => ({ mint: { mintUrl: url }, unit: "sat" } as any)
      );
      vi.spyOn(walletStore, "requestMintBolt11").mockResolvedValue({
        quote: "q-dest",
        request: SAMPLE_1000_SAT_INVOICE,
      } as any);
      const meltQuoteSpy = vi.spyOn(walletStore, "meltQuote");

      await swapStore.mintAmountSwap({
        fromUrl: "https://from.example",
        toUrl: "https://to.example",
        amount: 100,
      });
      expect(meltQuoteSpy).not.toHaveBeenCalled();
      expect(meltSpy).not.toHaveBeenCalled();

      // 3) Malicious source mint quotes an excessive fee_reserve for a 1000-sat swap
      meltQuoteSpy.mockResolvedValue({
        quote: "q-melt",
        amount: 1000,
        fee_reserve: 50000,
      } as any);
      await swapStore.mintAmountSwap({
        fromUrl: "https://from.example",
        toUrl: "https://to.example",
        amount: 1000,
      });
      expect(meltSpy).not.toHaveBeenCalled();
    });

    it("reserves NWC allowance upfront so PENDING melts cannot bypass quota, and filters unsafe NWC relays", async () => {
      const nwc = useNWCStore();
      const walletStore = useWalletStore();
      const mintsStore = useMintsStore();
      mintsStore.activeUnit = "sat";
      mintsStore.activeMintUrl = "https://mint.example";

      const checkMeltQuoteBolt11 = vi
        .fn()
        .mockResolvedValueOnce({ state: MeltQuoteState.PENDING })
        .mockResolvedValueOnce({ state: MeltQuoteState.UNPAID });
      vi.spyOn(walletStore, "mintWallet").mockResolvedValue({
        mint: { mintUrl: "https://mint.example", checkMeltQuoteBolt11 },
        unit: "sat",
      } as any);
      vi.spyOn(walletStore, "meltQuoteBolt11").mockResolvedValue({
        quote: "q-nwc-1",
        amount: 1000,
        fee_reserve: 10,
      } as any);
      vi.spyOn(walletStore, "meltBolt11").mockRejectedValue(
        new Error("timeout pending")
      );

      const conn = {
        walletPublicKey: "pub",
        walletPrivateKey: "priv",
        connectionSecret: "sec",
        connectionPublicKey: "cpub",
        allowanceLeft: 1200,
      };
      nwc.connections = [conn];

      // PENDING failure must keep 1010 sats reserved (allowanceLeft === 190)
      const pendingRes: any = await nwc.handlePayInvoice(
        { method: "pay_invoice", params: { invoice: SAMPLE_1000_SAT_INVOICE } },
        conn
      );
      expect(pendingRes.error?.code).toBe("INTERNAL");
      expect(conn.allowanceLeft).toBe(190);

      // Strictly UNPAID failure cleanly refunds the reserved allowance
      conn.allowanceLeft = 1200;
      const unpaidRes: any = await nwc.handlePayInvoice(
        { method: "pay_invoice", params: { invoice: SAMPLE_1000_SAT_INVOICE } },
        conn
      );
      expect(unpaidRes.error?.code).toBe("INTERNAL");
      expect(conn.allowanceLeft).toBe(1200);

      // Unsafe relays are stripped from NWC connection URI
      useNostrStore().relays = [
        "ws://insecure.example",
        "wss://127.0.0.1:7777",
        "wss://safe.relay.example",
      ];
      const uri = nwc.getConnectionString(conn);
      expect(uri).not.toContain("insecure.example");
      expect(uri).not.toContain("127.0.0.1");
      expect(uri).toContain(encodeURIComponent("wss://safe.relay.example"));
    });

    it("clears recovery mnemonic, Nostr signers, and background workers on vault lock", async () => {
      localStorage.setItem(
        "cashu.mnemonic",
        "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about"
      );
      const vault = useVaultStore();
      await vault.enableVault("passphrase-vault-lock");

      const restoreStore = useRestoreStore();
      restoreStore.mnemonicToRestore = "secret recovery seed words";
      const nostrStore = useNostrStore();
      await nostrStore.initWalletSeedPrivateKeySigner();
      expect((nostrStore.signer as any)?._privateKey).toBeTruthy();

      const workerStore = useTransactionWorkerStore();
      workerStore.startTransactionWorker(true);
      expect(workerStore.transactionWorkerRunning).toBe(true);

      await vault.lockVault();
      expect(restoreStore.mnemonicToRestore).toBe("");
      expect((nostrStore.signer as any)?._privateKey).toBeUndefined();
      expect((nostrStore.seedSigner as any)?._privateKey).toBeUndefined();
      expect(workerStore.transactionWorkerRunning).toBe(false);
    });

    it("rejects inflated BOLT11 melt quote amounts, invalid meltGeneric bounds, and intra-mint keyset collisions", async () => {
      const walletStore = useWalletStore();
      const mintsStore = useMintsStore();
      mintsStore.activeUnit = "sat";
      mintsStore.activeMintUrl = "https://mint.example";
      mintsStore.mints = [
        { url: "https://mint.example", keys: [], keysets: [] },
      ];

      vi.spyOn(walletStore, "activeWallet").mockResolvedValue({
        mint: { mintUrl: "https://mint.example" },
        unit: "sat",
      } as any);
      vi.spyOn(walletStore, "meltQuoteBolt11").mockResolvedValue({
        quote: "q-inflated",
        amount: 99999,
        fee_reserve: 10,
      } as any);
      walletStore.payInvoiceData.input.request = SAMPLE_1000_SAT_INVOICE;
      walletStore.payInvoiceData.invoice = {
        sat: 1000,
        msat: 1_000_000,
        memo: "",
        request: SAMPLE_1000_SAT_INVOICE,
      } as any;

      await expect(walletStore.meltQuoteInvoiceDataBolt11()).rejects.toThrow(
        "does not match invoice amount"
      );

      await expect(
        walletStore.meltGeneric(
          [],
          { quote: "q-bad", amount: 100, fee_reserve: -5 },
          {} as any,
          true,
          vi.fn()
        )
      ).rejects.toThrow("Invalid melt quote");

      await expect(
        mintsStore.checkForMintKeysetIdCollisions(mintsStore.mints[0], [
          { id: "00ad268c4d1f5826", unit: "sat", active: true },
          { id: "00ad268c4d1f5826", unit: "sat", active: true },
        ])
      ).rejects.toThrow();

      await expect(
        mintsStore.checkForMintKeysetIdCollisions(mintsStore.mints[0], [
          { id: "!!!not-base64!!!", unit: "sat", active: true },
        ])
      ).rejects.toThrow();
    });

    it("enforces redirect:error on POST payment requests, strips URL token params, and preserves vault on corrupt backup restore", async () => {
      const prStore = usePRStore();
      const validToken = getEncodedToken({
        mint: "https://mint.example",
        proofs: [
          {
            id: "00ad268c4d1f5826",
            amount: 4,
            secret: "pr-redirect-test",
            C: "02" + "66".repeat(32),
          },
        ],
        unit: "sat",
      });
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValue({ ok: true, statusText: "OK" } as any);
      const mintsStore = useMintsStore();
      mintsStore.mints = [
        {
          url: "https://mint.example",
          keys: [],
          keysets: [{ id: "00ad268c4d1f5826", unit: "sat", active: true }],
        } as any,
      ];

      await prStore.payPostPaymentRequest(
        { transport: [] } as any,
        { type: "post" as any, target: "https://receiver.example/pay" },
        validToken
      );
      expect(fetchSpy).toHaveBeenCalledWith(
        "https://receiver.example/pay",
        expect.objectContaining({ redirect: "error", method: "POST" })
      );
      fetchSpy.mockRestore();

      // URL token extraction strips trailing query/fragment parameters
      const walletStore = useWalletStore();
      const receiveStore = useReceiveTokensStore();
      await walletStore.decodeRequest(
        "https://wallet.example/#token=cashuBstripped123&extra=1#frag"
      );
      expect(receiveStore.receiveData.tokensBase64).toBe("cashuBstripped123");

      // Corrupt backup restore must NOT delete an active encrypted vault
      localStorage.setItem(
        "cashu.mnemonic",
        "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about"
      );
      const vault = useVaultStore();
      await vault.enableVault("keep-my-vault-safe");
      const envelopeBefore = localStorage.getItem(VAULT_ENVELOPE_KEY);
      expect(envelopeBefore).toBeTruthy();

      const storageStore = useStorageStore();
      await storageStore.restoreFromBackup({
        "cashu.dexie.db.paymentHistory": "not-valid-json{{{",
      });

      expect(vault.enabled).toBe(true);
      expect(localStorage.getItem(VAULT_ENVELOPE_KEY)).toBe(envelopeBefore);

      // filterValidRestoredProofs drops malformed or non-positive proofs
      expect(
        filterValidRestoredProofs([
          { id: "00aa", secret: "s1", C: "02aa", amount: 8 },
          { id: "00aa", secret: "", C: "02aa", amount: 8 },
          { id: "00aa", secret: "s2", C: "02aa", amount: -1 },
          { id: "00aa", secret: "s3", C: "02aa", amount: 0 },
        ]).map((p) => p.secret)
      ).toEqual(["s1"]);
    });

    it("blocks trailing-dot localhost, unspecified/IPv4-compat IPv6, NAT64, and reserved IPv4 in isPrivateOrLocalHost", () => {
      expect(isPrivateOrLocalHost("localhost.")).toBe(true);
      expect(isPrivateOrLocalHost("sub.localhost.")).toBe(true);
      expect(isPrivateOrLocalHost("router.local.")).toBe(true);
      expect(isPrivateOrLocalHost("admin.internal.")).toBe(true);
      expect(isPrivateOrLocalHost("[::]")).toBe(true);
      expect(isPrivateOrLocalHost("::")).toBe(true);
      expect(isPrivateOrLocalHost("[::7f00:1]")).toBe(true);
      expect(isPrivateOrLocalHost("[64:ff9b::1]")).toBe(true);
      expect(isPrivateOrLocalHost("198.18.0.1")).toBe(true);
      expect(isPrivateOrLocalHost("224.0.0.1")).toBe(true);
      expect(isPrivateOrLocalHost("255.255.255.255")).toBe(true);
      expect(isPrivateOrLocalHost("mint.example.com")).toBe(false);

      expect(() =>
        assertSafeHttpsUrl("https://localhost./api", {
          disallowPrivateHosts: true,
        })
      ).toThrow();
      expect(() =>
        assertSafeHttpsUrl("https://[::]:8443/api", {
          disallowPrivateHosts: true,
        })
      ).toThrow();
      expect(() => assertValidHttpsOriginHost("localhost.")).toThrow();
      expect(() => assertValidHttpsOriginHost("127.0.0.1")).toThrow();
    });

    it("validates Lightning Address hostnames in lightningAddressToLnurl and caps legacy QR size", () => {
      expect(lightningAddressToLnurl("alice@npub.cash")).toMatch(/^LNURL1/);
      expect(lightningAddressToLnurl("alice@localhost")).toBe("");
      expect(lightningAddressToLnurl("alice@localhost.")).toBe("");
      expect(lightningAddressToLnurl("alice@127.0.0.1:8080")).toBe("");
      expect(lightningAddressToLnurl("alice@evil.com/path?x=1")).toBe("");
      expect(lightningAddressToLnurl("bad/user@npub.cash")).toBe("");

      const hugeQr = "000201" + "a".repeat(5000) + "za.co.ecentric";
      expect(translateLegacyQRToLightningAddress(hugeQr)).toBeNull();
    });

    it("rejects unsafe NUT-18 POST targets inside getPaymentRequestTransport before swapping proofs", () => {
      const prStore = usePRStore();
      expect(() =>
        prStore.getPaymentRequestTransport({
          transport: [
            { type: "post" as any, target: "http://evil.example/pay" },
          ],
        } as any)
      ).toThrow(/Unsafe or invalid/i);
      expect(() =>
        prStore.getPaymentRequestTransport({
          transport: [
            { type: "post" as any, target: "https://localhost./pay" },
          ],
        } as any)
      ).toThrow(/Unsafe or invalid/i);
      expect(
        prStore.getPaymentRequestTransport({
          transport: [
            { type: "post" as any, target: "https://merchant.example/pay" },
          ],
        } as any).target
      ).toBe("https://merchant.example/pay");
    });

    it("sanitizes exchange rates and does not silently fall back to USD for missing currencies", () => {
      const clean = sanitizeExchangeRates({
        USD: "100000.5",
        EUR: "92000",
        BAD: "-5",
        ZERO: "0",
        NAN: "abc",
        __proto__: "99999",
        "invalid key": "100",
      });
      expect(clean).toEqual({ USD: 100000.5, EUR: 92000 });

      const settingsStore = useSettingsStore();
      const priceStore = usePriceStore();
      settingsStore.bitcoinPriceCurrency = "JPY";
      priceStore.bitcoinPrices = { USD: 100000 };
      priceStore.updateBitcoinPriceForCurrentCurrency();
      expect(priceStore.bitcoinPrice).toBe(0);
      expect(priceStore.currentCurrencyPrice).toBe(0);
    });

    it("fails closed for multi-confirmation on-chain deposits when block tip height lookup fails", async () => {
      const address = "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4";
      const txid = "a".repeat(64);
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockImplementation(async (input) => {
          const url = String(input);
          if (url.endsWith("/txs")) {
            return new Response(
              JSON.stringify([
                {
                  txid,
                  status: { confirmed: true, block_height: 850000 },
                  vout: [{ scriptpubkey_address: address, value: 50000 }],
                },
              ]),
              { status: 200 }
            );
          }
          return new Response("error", { status: 503 });
        });
      try {
        const meta = await fetchAddressTxMetadata(address, 3);
        expect(meta).not.toBeNull();
        expect(meta?.confirmations).toBe(0);
        expect(meta?.confirmed).toBe(false);
      } finally {
        fetchSpy.mockRestore();
      }
    });

    it("sets skipAutoPreview when decoding scanned mint URLs and sanitizes restored mint icon_url", async () => {
      const walletStore = useWalletStore();
      const mintsStore = useMintsStore();
      await walletStore.decodeRequest("https://mint.example/path/");
      expect(mintsStore.addMintData).toEqual({
        url: "https://mint.example/path",
        nickname: "",
        skipAutoPreview: true,
      });

      const storageStore = useStorageStore();
      const reloadSpy = vi.fn();
      const originalLocation = window.location;
      Object.defineProperty(window, "location", {
        configurable: true,
        value: { ...originalLocation, reload: reloadSpy },
      });
      try {
        await storageStore.restoreFromBackup({
          "cashu.mints": JSON.stringify([
            {
              url: "https://mint.example",
              keys: [],
              keysets: [],
              info: {
                name: "Test Mint",
                icon_url: "http://127.0.0.1/evil.svg",
              },
            },
          ]),
        });
        const restoredMints = JSON.parse(
          localStorage.getItem("cashu.mints") || "[]"
        );
        expect(restoredMints[0].info.icon_url).toBeUndefined();
      } finally {
        Object.defineProperty(window, "location", {
          configurable: true,
          value: originalLocation,
        });
      }
    });

    it("persists encrypted vault envelope to IndexedDB and scrubs IndexedDB on pagehide", async () => {
      localStorage.setItem(
        "cashu.mnemonic",
        "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about"
      );
      await cashuDb.proofs.put({
        id: "00aa",
        amount: 32,
        secret: "bearer-pagehide-secret",
        C: "02aa",
        reserved: false,
      } as any);

      const vault = useVaultStore();
      await vault.enableVault("strong-pagehide-passphrase");

      const dexieVaultRow = await cashuDb.vault.get("primary");
      expect(dexieVaultRow?.envelope?.format).toBe("cashu-encrypted-vault");

      window.dispatchEvent(new Event("pagehide"));
      await new Promise((r) => setTimeout(r, 25));

      expect(await cashuDb.proofs.count()).toBe(0);
      expect(localStorage.getItem(VAULT_DEXIE_SCRUBBED_KEY)).toBe("true");

      // Simulate unlocking from IndexedDB envelope even if localStorage envelope was removed
      localStorage.removeItem(VAULT_ENVELOPE_KEY);
      await vault.unlockVault("strong-pagehide-passphrase");
      const restored = await cashuDb.proofs.toArray();
      expect(restored.map((p) => p.secret)).toContain("bearer-pagehide-secret");

      await vault.disableVault("strong-pagehide-passphrase");
    });

    it("rejects mismatched BOLT12 and on-chain melt quote amounts", async () => {
      const walletStore = useWalletStore();
      const mintsStore = useMintsStore();
      mintsStore.activeUnit = "sat";

      // BOLT12 amount mismatch
      walletStore.payInvoiceData.invoice = {
        bolt12: "lno1test",
        msat: 0,
      } as any;
      walletStore.payInvoiceData.input.amount = 1000;
      vi.spyOn(walletStore, "activeWallet").mockResolvedValue({
        createMeltQuoteBolt12: vi.fn(async () => ({
          quote: "q-b12",
          amount: 5000,
          fee_reserve: 10,
        })),
      } as any);
      await expect(walletStore.meltQuoteInvoiceDataBolt12()).rejects.toThrow(
        /does not match/i
      );

      // On-chain amount mismatch
      walletStore.payInvoiceData.invoice = {
        onchain: "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4",
      } as any;
      walletStore.payInvoiceData.input.amount = 2000;
      vi.spyOn(walletStore, "activeWallet").mockResolvedValue({
        createMeltQuoteOnchain: vi.fn(async () => ({
          quote: "q-onchain",
          amount: 9999,
          fee_options: [
            { fee_index: 0, fee_reserve: 500, estimated_blocks: 3 },
          ],
        })),
      } as any);
      await expect(walletStore.meltQuoteInvoiceDataOnchain()).rejects.toThrow(
        /does not match/i
      );
    });
  });

  describe("Sixth-pass hardening regressions", () => {
    const makeTestBolt11Invoice = (
      timestampSec = Math.floor(Date.now() / 1000),
      paymentHashHex = "22".repeat(32)
    ) => {
      const words: number[] = [];
      for (let i = 6; i >= 0; i--) {
        words.push(Math.floor(timestampSec / 32 ** i) & 31);
      }
      words.push(1, 1, 20);
      const hashBytes: number[] = [];
      for (let i = 0; i < paymentHashHex.length; i += 2) {
        hashBytes.push(parseInt(paymentHashHex.slice(i, i + 2), 16));
      }
      words.push(...bech32.toWords(hashBytes));
      for (let i = 0; i < 104; i++) words.push(0);
      return bech32.encode("lnbc10u", words, 1023);
    };

    it("protects outgoing bearer token queue in encrypted vault and clears transient UI/RAM secrets on lock", async () => {
      expect(VAULT_PROTECTED_KEYS).toContain("cashu.worker.outgoing.queue");
      localStorage.setItem(
        "cashu.mnemonic",
        "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about"
      );
      localStorage.setItem(
        "cashu.worker.outgoing.queue",
        JSON.stringify([
          {
            id: "out-1",
            kind: "ecash",
            token: "cashuAsecretBearerToken",
            mint: "https://mint.example",
            addedAt: Date.now(),
            lastChecked: 0,
            checkCount: 0,
            nextCheckAt: 0,
          },
        ])
      );

      const vault = useVaultStore();
      await vault.enableVault("passphrase-sixth-pass");

      // Plaintext outgoing queue must be scrubbed from localStorage while unlocked
      expect(localStorage.getItem("cashu.worker.outgoing.queue")).toBeNull();
      const workerStore = useTransactionWorkerStore();
      expect(workerStore.outgoingPayments).toHaveLength(1);
      expect((workerStore.outgoingPayments[0] as any).token).toBe(
        "cashuAsecretBearerToken"
      );

      // Populate transient UI secrets in RAM
      const p2pkStore = useP2PKStore();
      const nwcStore = useNWCStore();
      const sendStore = useSendTokensStore();
      const receiveStore = useReceiveTokensStore();
      const walletStore = useWalletStore();
      p2pkStore.showP2PKData = {
        publicKey: "02" + "aa".repeat(32),
        privateKey: "should-clear",
        used: false,
      };
      p2pkStore.showP2PKDialog = true;
      nwcStore.showNWCData = {
        connection: { connectionSecret: "secret" } as any,
        connectionString: "nostr+walletconnect://secret",
      };
      nwcStore.showNWCDialog = true;
      sendStore.sendData.tokensBase64 = "cashuAsendBearer";
      sendStore.showSendTokens = true;
      receiveStore.receiveData.tokensBase64 = "cashuAreceiveBearer";
      receiveStore.receiveData.p2pkPrivateKey = "deadbeef";
      receiveStore.showReceiveTokens = true;
      walletStore.invoiceData = { bolt11: "lnbc1secret" } as any;

      await vault.lockVault();

      expect(workerStore.outgoingPayments).toEqual([]);
      expect(localStorage.getItem("cashu.worker.outgoing.queue")).toBeNull();
      expect(p2pkStore.showP2PKDialog).toBe(false);
      expect(p2pkStore.showP2PKData).toEqual({});
      expect(nwcStore.showNWCDialog).toBe(false);
      expect(nwcStore.showNWCData.connectionString).toBe("");
      expect(sendStore.showSendTokens).toBe(false);
      expect(sendStore.sendData.tokensBase64).toBe("");
      expect(receiveStore.showReceiveTokens).toBe(false);
      expect(receiveStore.receiveData.tokensBase64).toBe("");
      expect(receiveStore.receiveData.p2pkPrivateKey).toBe("");
      expect(walletStore.invoiceData).toEqual({});

      // Unlock restores outgoing bearer payment queue into RAM while keeping localStorage scrubbed
      await vault.unlockVault("passphrase-sixth-pass");
      expect(workerStore.outgoingPayments).toHaveLength(1);
      expect((workerStore.outgoingPayments[0] as any).token).toBe(
        "cashuAsecretBearerToken"
      );
      expect(localStorage.getItem("cashu.worker.outgoing.queue")).toBeNull();
      await vault.disableVault("passphrase-sixth-pass");
    });

    it("strips privateKey from P2PK dialog state, enforces n_sigs_refund threshold, and collects all multisig keys", async () => {
      const p2pkStore = useP2PKStore();
      const sk1 = generateSecretKey();
      const sk2 = generateSecretKey();
      const pk1 = "02" + getPublicKey(sk1);
      const pk2 = "02" + getPublicKey(sk2);
      const sk1Hex = Buffer.from(sk1).toString("hex");
      const sk2Hex = Buffer.from(sk2).toString("hex");
      const externalPk = "02" + "cc".repeat(32);

      p2pkStore.p2pkKeys = [
        { publicKey: pk1, privateKey: sk1Hex, used: false },
        { publicKey: pk2, privateKey: sk2Hex, used: false },
      ];

      // Dialog helpers must never expose privateKey in reactive showP2PKData
      p2pkStore.showKeyDetails(pk1);
      expect(p2pkStore.showP2PKData.publicKey).toBe(pk1);
      expect(p2pkStore.showP2PKData.privateKey).toBe("");
      p2pkStore.showLastKey();
      expect(p2pkStore.showP2PKData.publicKey).toBe(pk2);
      expect(p2pkStore.showP2PKData.privateKey).toBe("");

      // Expired P2PK token requiring 2-of-2 refund signatures must reject when only 1 refund key is owned
      const expiredRefund2of2Proof = {
        id: "00aa",
        amount: 16,
        secret: JSON.stringify([
          "P2PK",
          {
            nonce: "11223344",
            data: externalPk,
            tags: [
              ["locktime", String(Math.floor(Date.now() / 1000) - 3600)],
              ["refund", pk1, "02" + "dd".repeat(32)],
              ["n_sigs_refund", "2"],
            ],
          },
        ]),
        C: "02" + "11".repeat(32),
      } as any;
      expect(p2pkStore.isLockedToUs([expiredRefund2of2Proof])).toBe(false);

      // Expired P2PK token requiring 2-of-2 refund signatures succeeds when both refund keys are owned
      const expiredRefundOwnedProof = {
        id: "00aa",
        amount: 16,
        secret: JSON.stringify([
          "P2PK",
          {
            nonce: "55667788",
            data: externalPk,
            tags: [
              ["locktime", String(Math.floor(Date.now() / 1000) - 3600)],
              ["refund", pk1, pk2],
              ["n_sigs_refund", "2"],
            ],
          },
        ]),
        C: "02" + "11".repeat(32),
      } as any;
      const expiredRefundOwned = getEncodedToken({
        mint: "https://mint.example",
        proofs: [expiredRefundOwnedProof],
        unit: "sat",
      });
      expect(p2pkStore.isLockedToUs([expiredRefundOwnedProof])).toBe(true);
      expect(
        await p2pkStore.getPrivateKeysForP2PKEncodedToken(expiredRefundOwned)
      ).toEqual([sk1Hex, sk2Hex]);

      // setPrivateKeyUsed marks all signing keys used
      p2pkStore.setPrivateKeyUsed([sk1Hex, sk2Hex]);
      expect(p2pkStore.p2pkKeys.every((k) => k.used)).toBe(true);
    });

    it("rejects expired BOLT11 invoices, duplicate pending payment hashes, missing NWC connections, and includes NUT-02 input fees in NWC quota", async () => {
      const nwc = useNWCStore();
      const walletStore = useWalletStore();
      const mintsStore = useMintsStore();
      mintsStore.activeUnit = "sat";
      mintsStore.activeMintUrl = "https://mint.example";
      mintsStore.activeProofs = [
        { id: "00aa", amount: 1500, secret: "s1", C: "02" + "11".repeat(32) },
      ] as any;

      const conn = {
        walletPublicKey: "pub",
        walletPrivateKey: "priv",
        connectionSecret: "sec",
        connectionPublicKey: "cpub",
        allowanceLeft: 1020,
      };

      // 1) Missing connection returns UNAUTHORIZED without crashing
      nwc.connections = [];
      const noConnRes: any = await nwc.handlePayInvoice({
        method: "pay_invoice",
        params: { invoice: makeTestBolt11Invoice() },
      });
      expect(noConnRes.error?.code).toBe("UNAUTHORIZED");

      // 2) Expired BOLT11 invoice is rejected before requesting a melt quote
      nwc.connections = [conn];
      const meltQuoteSpy = vi.spyOn(walletStore, "meltQuoteBolt11");
      const expiredInvoice = makeTestBolt11Invoice(
        Math.floor(Date.now() / 1000) - 7200,
        "aa".repeat(32)
      );
      const expiredRes: any = await nwc.handlePayInvoice(
        { method: "pay_invoice", params: { invoice: expiredInvoice } },
        conn
      );
      expect(expiredRes.error?.code).toBe("INTERNAL");
      expect(expiredRes.error?.message).toMatch(/expired/i);
      expect(meltQuoteSpy).not.toHaveBeenCalled();

      // 3) Duplicate pending outgoing payment_hash is rejected
      const freshInvoice = makeTestBolt11Invoice(
        Math.floor(Date.now() / 1000),
        "bb".repeat(32)
      );
      walletStore.invoiceHistory = [
        {
          amount: -1000,
          status: "pending",
          request: freshInvoice,
          quote: "q-pending",
          mint: "https://mint.example",
          date: new Date().toISOString(),
          unit: "sat",
          memo: "",
        } as any,
      ];
      const dupPendingRes: any = await nwc.handlePayInvoice(
        { method: "pay_invoice", params: { invoice: freshInvoice } },
        conn
      );
      expect(dupPendingRes.error?.code).toBe("INTERNAL");
      expect(dupPendingRes.error?.message).toMatch(/pending/i);
      expect(meltQuoteSpy).not.toHaveBeenCalled();

      // 4) NUT-02 input fees are included in maximumAmount quota check
      walletStore.invoiceHistory = [];
      mintsStore.activeProofs = [
        { id: "00aa", amount: 1500, secret: "s1", C: "02" + "11".repeat(32) },
      ] as any;
      const feeInvoice = makeTestBolt11Invoice(
        Math.floor(Date.now() / 1000),
        "cc".repeat(32)
      );
      vi.spyOn(walletStore, "mintWallet").mockResolvedValue({
        mint: { mintUrl: "https://mint.example" },
        unit: "sat",
        getFeesForProofs: vi.fn(() => 25),
      } as any);
      meltQuoteSpy.mockResolvedValue({
        quote: "q-fee",
        amount: 1000,
        fee_reserve: 10,
      } as any);
      // 1000 + 10 + 25 = 1035 > 1020 allowanceLeft
      const quotaRes: any = await nwc.handlePayInvoice(
        { method: "pay_invoice", params: { invoice: feeInvoice } },
        conn
      );
      expect(quotaRes.error?.code).toBe("QUOTA_EXCEEDED");
    });

    it("bounds Nostr DM parsing, rejects unsafe mint URLs in DMs, and ignores malformed cashu words safely", async () => {
      const nostrStore = useNostrStore();
      const receiveStore = useReceiveTokensStore();
      const addHistorySpy = vi.spyOn(nostrStore, "addPendingTokenToHistory");

      // 1) Oversized message is ignored
      await nostrStore.parseMessageForEcash("a".repeat(600 * 1024));
      expect(receiveStore.showReceiveTokens).toBe(false);
      expect(addHistorySpy).not.toHaveBeenCalled();

      // 2) Plain text containing cashuA/cashuB words does not throw or open dialog
      await nostrStore.parseMessageForEcash(
        "I heard about cashuA and cashuBinvalidToken123 today"
      );
      expect(receiveStore.showReceiveTokens).toBe(false);
      expect(receiveStore.receiveData.tokensBase64).toBe("");
      expect(addHistorySpy).not.toHaveBeenCalled();

      // 3) Token with unsafe http:// non-local mint URL is rejected
      const unsafeToken = getEncodedToken({
        mint: "http://evil.example",
        proofs: [
          {
            id: "00aa",
            amount: 4,
            secret: "dm-unsafe-mint",
            C: "02" + "22".repeat(32),
          },
        ],
        unit: "sat",
      });
      await nostrStore.parseMessageForEcash(`here you go ${unsafeToken}`);
      expect(receiveStore.showReceiveTokens).toBe(false);
      expect(addHistorySpy).not.toHaveBeenCalled();

      // 4) Multiple tokens in a single DM are capped at 10
      const validTokens = Array.from({ length: 14 }, (_, idx) =>
        getEncodedToken({
          mint: "https://mint.example",
          proofs: [
            {
              id: "00aa",
              amount: 1,
              secret: `dm-cap-${idx}`,
              C: "02" + "33".repeat(32),
            },
          ],
          unit: "sat",
        })
      );
      addHistorySpy.mockResolvedValue("hist-id");
      await nostrStore.parseMessageForEcash(validTokens.join(" "));
      expect(addHistorySpy).toHaveBeenCalledTimes(10);
    });

    it("enforces redirect:error on npub.cash requests and clamps future paidAt timestamps", async () => {
      const npubCash = useNpubCashStore();
      const mintsStore = useMintsStore();
      const walletStore = useWalletStore();
      mintsStore.mints = [
        { url: "https://mint.example", keys: [], keysets: [] } as any,
      ];
      npubCash.enabled = true;
      npubCash.claimAutomatically = false;
      vi.spyOn(npubCash, "generateNip98Event").mockResolvedValue("nip98-token");
      vi.spyOn(walletStore, "addPaymentHistory").mockResolvedValue(undefined);

      const farFuture = Math.floor(Date.now() / 1000) + 10 * 365 * 24 * 3600;
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          error: false,
          metadata: { total: 1 },
          data: {
            quotes: [
              {
                quoteId: "q-future",
                mintUrl: "https://mint.example",
                request: "lnbc10u1test",
                amount: 100,
                state: "PAID",
                paidAt: farFuture,
                createdAt: farFuture,
                expiresAt: farFuture,
              },
            ],
          },
        }),
      } as any);

      try {
        await npubCash.fetchAndQueueQuotes();
        expect(fetchSpy).toHaveBeenCalledWith(
          expect.any(String),
          expect.objectContaining({ redirect: "error" })
        );
        const nowSec = Math.floor(Date.now() / 1000);
        expect(npubCash.lastCheck).not.toBeNull();
        expect(npubCash.lastCheck!).toBeLessThanOrEqual(nowSec + 65);
      } finally {
        fetchSpy.mockRestore();
      }
    });

    it("caps transaction worker batch queue length and preserves mnemonic during multi-mint restore", async () => {
      const workerStore = useTransactionWorkerStore();
      workerStore.quotes = [];
      workerStore.maxBatchQueueLength = 5;
      for (let i = 0; i < 8; i++) {
        workerStore.addBatchMintQuoteToChecker("bolt11" as any, `batch-q-${i}`);
      }
      expect(workerStore.quotes.length).toBeLessThanOrEqual(5);
      expect(workerStore.quotes.some((q) => q.quote === "batch-q-7")).toBe(
        true
      );
      expect(workerStore.quotes.some((q) => q.quote === "batch-q-0")).toBe(
        false
      );

      const restoreStore = useRestoreStore();
      vi.spyOn(restoreStore, "_restoreMint").mockResolvedValue(undefined);
      restoreStore.mnemonicToRestore = "keep me across mints";
      await restoreStore.restoreMint("https://mint1.example", {
        keepMnemonic: true,
      });
      expect(restoreStore.mnemonicToRestore).toBe("keep me across mints");

      await restoreStore.restoreMint("https://mint2.example");
      expect(restoreStore.mnemonicToRestore).toBe("");
    });
  });

  describe("Seventh-pass hardening regressions", () => {
    const buildBolt11 = (
      hrp: string,
      timestampSec: number,
      payHashByte = 1
    ) => {
      const words: number[] = [];
      for (let i = 6; i >= 0; i--) {
        words.push(Math.floor(timestampSec / 32 ** i) & 31);
      }
      words.push(1, 1, 20);
      const hashBytes = new Array(32).fill(payHashByte);
      words.push(...bech32.toWords(hashBytes));
      for (let i = 0; i < 104; i++) words.push(0);
      return bech32.encode(hrp, words, 1023);
    };

    it("enforces keyset count/fee caps, unit immutability, same-mint collision checks, and cryptographic keyset ID verification", () => {
      const mintsStore = useMintsStore();
      const mint: any = {
        url: "https://mint-v7.example",
        keysets: [{ id: "00ad268c4d1f5826", unit: "sat", active: true }],
        keys: [],
      };
      mintsStore.mints = [mint];

      // 1. Rejects excessive keyset count (> MAX_KEYSETS_PER_MINT)
      const tooMany = Array.from(
        { length: MAX_KEYSETS_PER_MINT + 1 },
        (_, i) => ({
          id: `00${i.toString(16).padStart(14, "0")}`,
          unit: "sat",
          active: true,
        })
      );
      expect(() =>
        mintsStore.validateKeysetsForMint(mint, tooMany as any)
      ).toThrow(/too many keysets/i);

      // 2. Rejects excessive input_fee_ppk
      expect(() =>
        mintsStore.validateKeysetsForMint(mint, [
          {
            id: "0011223344556677",
            unit: "sat",
            active: true,
            input_fee_ppk: MAX_KEYSET_INPUT_FEE_PPK + 1,
          },
        ] as any)
      ).toThrow(/invalid keyset entry/i);

      // 3. Rejects mutating unit of an existing keyset ID
      expect(() =>
        mintsStore.validateKeysetsForMint(mint, [
          { id: "00ad268c4d1f5826", unit: "usd", active: true },
        ] as any)
      ).toThrow(/change unit/i);

      // 4. Rejects same-mint derivation integer collision (mod 2^31 - 1)
      const baseInt = BigInt("0x00ad268c4d1f5826");
      const collidingHex = (baseInt + 2147483647n)
        .toString(16)
        .padStart(16, "0");
      expect(() =>
        mintsStore.validateKeysetsForMint(mint, [
          { id: collidingHex, unit: "sat", active: true },
        ] as any)
      ).toThrow(/validation error/i);

      // 5. Cryptographic keyset ID verification rejects forged keys and accepts real derived keyset IDs
      const validKeysMap = {
        "1": "02194603ffa36356f4a56b7df9371fc3192472351453ec7398b8da8117e7c3e104",
      };
      const realId = deriveKeysetId(validKeysMap);
      expect(
        isValidVerifiedMintKeys(
          { id: realId, unit: "sat", keys: validKeysMap },
          { id: realId, unit: "sat", active: true }
        )
      ).toBe(true);
      expect(
        isValidVerifiedMintKeys(
          { id: "00deadbeefcafeba", unit: "sat", keys: validKeysMap },
          { id: "00deadbeefcafeba", unit: "sat", active: true }
        )
      ).toBe(false);
    });

    it("gates wallet.on.keychainUpdated so malicious keysets or forged keys are not persisted", () => {
      const mintsStore = useMintsStore();
      const walletStore = useWalletStore();
      const validKeysMap = {
        "1": "02194603ffa36356f4a56b7df9371fc3192472351453ec7398b8da8117e7c3e104",
      };
      const realId = deriveKeysetId(validKeysMap);
      const mint: any = {
        url: "https://mint-kc.example",
        keysets: [{ id: realId, unit: "sat", active: true }],
        keys: [{ id: realId, unit: "sat", keys: validKeysMap }],
      };
      mintsStore.mints = [mint];

      const walletInstance = walletStore.createWalletInstance(
        mint,
        mint.url,
        "sat"
      );
      const dtoSpy = vi.spyOn(KeyChain, "cacheToMintDTO").mockReturnValue({
        keysets: [
          // Attempt to mutate unit on existing keyset ID
          { id: realId, unit: "usd", active: true },
        ],
        keys: [{ id: "00deadbeefcafeba", unit: "sat", keys: validKeysMap }],
      } as any);
      try {
        (walletInstance as any).emit?.("keychainUpdated", { cache: {} });
        // Unit mutation rejected; original keysets & keys remain intact
        expect(mint.keysets).toEqual([
          { id: realId, unit: "sat", active: true },
        ]);
        expect(mint.keys).toEqual([
          { id: realId, unit: "sat", keys: validKeysMap },
        ]);
      } finally {
        dtoSpy.mockRestore();
      }
    });

    it("validates BOLT11 and on-chain mint quote responses before storing", async () => {
      const walletStore = useWalletStore();
      const nowSec = Math.floor(Date.now() / 1000);
      const expiredBolt11 = buildBolt11("lnbc1000n", nowSec - 7200);
      const wrongAmountBolt11 = buildBolt11("lnbc5000n", nowSec);
      const valid100SatBolt11 = buildBolt11("lnbc1000n", nowSec);

      const makeMintWallet = (request: string) =>
        ({
          loadMint: vi.fn(),
          getMintInfo: () => ({ isSupported: () => ({ supported: false }) }),
          createMintQuoteBolt11: vi.fn(async () => ({
            quote: "q-b11",
            request,
            unit: "sat",
            amount: 100,
            state: "UNPAID",
          })),
          mint: { mintUrl: "https://mint.example" },
          unit: "sat",
        } as any);

      await expect(
        walletStore.requestMintBolt11(100, makeMintWallet("not-a-bolt11"))
      ).rejects.toThrow(/invalid BOLT11 invoice/i);

      await expect(
        walletStore.requestMintBolt11(100, makeMintWallet(expiredBolt11))
      ).rejects.toThrow(/expired BOLT11/i);

      await expect(
        walletStore.requestMintBolt11(100, makeMintWallet(wrongAmountBolt11))
      ).rejects.toThrow(/does not match requested amount/i);

      await expect(
        walletStore.requestMintBolt11(100, makeMintWallet(valid100SatBolt11))
      ).resolves.toEqual(expect.objectContaining({ quote: "q-b11" }));

      // On-chain deposit address validation
      const badOnchainWallet = {
        mint: { mintUrl: "https://mint.example" },
        unit: "sat",
        createMintQuoteOnchain: vi.fn(async () => ({
          quote: "q-onchain-bad",
          request: "javascript:alert(1)",
          unit: "sat",
          amount_paid: 0,
          amount_issued: 0,
        })),
      } as any;
      await expect(
        walletStore.requestMintOnchain(badOnchainWallet)
      ).rejects.toThrow(/invalid on-chain deposit address/i);
    });

    it("rejects inflated fiat BOLT12 melt quotes", async () => {
      const walletStore = useWalletStore();
      const mintsStore = useMintsStore();
      const priceStore = usePriceStore();

      mintsStore.activeUnit = "usd";
      priceStore.bitcoinPrices = { USD: 100_000, usd: 100_000 };

      walletStore.payInvoiceData.blocking = false;
      walletStore.payInvoiceData.invoice = {
        bolt12: "lno1testoffer",
        msat: 0,
        sat: 0,
        memo: "",
        request: "lno1testoffer",
      } as any;
      walletStore.payInvoiceData.input.amount = 10; // $10.00 => 1000 cents expected

      const fakeWallet = {
        createMeltQuoteBolt12: vi.fn(async () => ({
          quote: "b12-fiat-bad",
          amount: 99999, // $999.99 maliciously inflated
          fee_reserve: 5,
          state: "UNPAID",
        })),
      };
      vi.spyOn(walletStore, "activeWallet").mockResolvedValue(
        fakeWallet as any
      );

      await expect(walletStore.meltQuoteInvoiceDataBolt12()).rejects.toThrow(
        /does not match requested amount/i
      );

      // Quote within 5% FX tolerance succeeds
      fakeWallet.createMeltQuoteBolt12.mockResolvedValueOnce({
        quote: "b12-fiat-ok",
        amount: 1015,
        fee_reserve: 5,
        state: "UNPAID",
      });
      await expect(walletStore.meltQuoteInvoiceDataBolt12()).resolves.toEqual(
        expect.objectContaining({ quote: "b12-fiat-ok", amount: 1015 })
      );
    });

    it("blocks expired BOLT11 invoices and duplicate pending/paid outgoing invoices across payment hashes", async () => {
      const walletStore = useWalletStore();
      const nowSec = Math.floor(Date.now() / 1000);
      const expiredInvoice = buildBolt11("lnbc1000n", nowSec - 7200, 2);
      const freshInvoice = buildBolt11("lnbc1000n", nowSec, 3);

      // 1. Expired invoice blocked even if expired flag wasn't set yet
      walletStore.payInvoiceData.invoice = {
        request: expiredInvoice,
        sat: 100,
        memo: "",
        expired: false,
      } as any;
      walletStore.payInvoiceData.meltQuote.response = {
        quote: "q-exp",
        amount: 100,
        fee_reserve: 2,
      };
      await expect(walletStore.meltInvoiceDataBolt11()).rejects.toThrow(
        /invoice expired/i
      );

      // 2. Duplicate payment blocked for pending/paid case-variant and shared payment_hash
      walletStore.invoiceHistory = [
        {
          quote: "q-orig",
          amount: -100,
          request: freshInvoice.toUpperCase(),
          status: "pending",
          mint: "https://mint.example",
          unit: "sat",
          date: "now",
          memo: "",
        } as any,
      ];
      walletStore.payInvoiceData.invoice = {
        request: freshInvoice.toLowerCase(),
        sat: 100,
        memo: "",
        expired: false,
      } as any;
      walletStore.payInvoiceData.meltQuote.response = {
        quote: "q-retry",
        amount: 100,
        fee_reserve: 2,
      };
      await expect(walletStore.meltInvoiceDataBolt11()).rejects.toThrow(
        /already pending/i
      );

      // 3. BOLT12 & on-chain reject invalid/duplicate melt quotes
      walletStore.payInvoiceData.meltQuote.response = {
        quote: "q-orig",
        amount: 100,
        fee_reserve: 2,
      };
      await expect(walletStore.meltInvoiceDataBolt12()).rejects.toThrow(
        /already pending/i
      );
      await expect(walletStore.meltInvoiceDataOnchain()).rejects.toThrow(
        /already pending/i
      );
    });

    it("clears sharedCounterSource, payInvoiceData, and legacy invoiceCheckListener on vault lock", async () => {
      const vaultStore = useVaultStore();
      const walletStore = useWalletStore();
      const workersStore = useWorkersStore();

      localStorage.setItem(
        "cashu.mnemonic",
        "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about"
      );
      walletStore.mnemonic =
        "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
      walletStore.sharedCounterSource = { reserve: vi.fn() } as any;
      walletStore.payInvoiceData.show = true;
      walletStore.payInvoiceData.input.request = "lnbc1secret";
      walletStore.payInvoiceData.invoice = {
        sat: 50,
        memo: "secret",
        request: "lnbc1secret",
      } as any;
      workersStore.invoiceCheckListener = setInterval(() => {}, 60_000);
      workersStore.invoiceWorkerRunning = true;

      await vaultStore.enableVault("strong-passphrase-v7");
      await vaultStore.lockVault();

      expect(walletStore.sharedCounterSource).toBeNull();
      expect(walletStore.payInvoiceData.show).toBe(false);
      expect(walletStore.payInvoiceData.input.request).toBe("");
      expect(walletStore.payInvoiceData.invoice?.request).toBe("");
      expect(workersStore.invoiceCheckListener).toBeNull();
      expect(workersStore.invoiceWorkerRunning).toBe(false);
    });

    it("strictly validates structured schemas on backup restore", () => {
      const baseInt = BigInt("0x00ad268c4d1f5826");
      const collidingHex = (baseInt + 2147483647n)
        .toString(16)
        .padStart(16, "0");

      // Rejects colliding keysets across mints
      expect(
        validateRestoredLocalStorageEntry(
          "cashu.mints",
          JSON.stringify([
            {
              url: "https://mint-a.example",
              keysets: [{ id: "00ad268c4d1f5826", unit: "sat" }],
            },
            {
              url: "https://mint-b.example",
              keysets: [{ id: collidingHex, unit: "sat" }],
            },
          ])
        )
      ).toBe(false);

      // Rejects malformed keyset counters
      expect(
        validateRestoredLocalStorageEntry(
          "cashu.keysetCounters",
          JSON.stringify([{ id: "00aa", counter: -5 }])
        )
      ).toBe(false);
      expect(
        validateRestoredLocalStorageEntry(
          "cashu.keysetCounters",
          JSON.stringify([{ id: "00aa", counter: 5 }])
        )
      ).toBe(true);

      // Rejects non-hex P2PK keys
      expect(
        validateRestoredLocalStorageEntry(
          "cashu.P2PKKeys",
          JSON.stringify([{ publicKey: "not-hex", privateKey: "not-hex" }])
        )
      ).toBe(false);

      // Rejects NWC connections with negative allowance
      expect(
        validateRestoredLocalStorageEntry(
          "cashu.nwc.connections",
          JSON.stringify([
            {
              walletPublicKey: "a".repeat(64),
              walletPrivateKey: "b".repeat(64),
              connectionSecret: "c".repeat(64),
              connectionPublicKey: "d".repeat(64),
              allowanceLeft: -10,
            },
          ])
        )
      ).toBe(false);

      // Rejects payment requests with unsafe mint URLs
      expect(
        validateRestoredLocalStorageEntry(
          "cashu.pr.ours",
          JSON.stringify([
            {
              id: "pr-1",
              encoded: "creqA...",
              mints: ["javascript:alert(1)"],
            },
          ])
        )
      ).toBe(false);
    });

    it("caps nprofile relays, supports npub targets, and rejects unsafe NIP-46 bunker relays", async () => {
      const nostrStore = useNostrStore();
      const sendSpy = vi
        .spyOn(nostrStore, "sendNip17DirectMessage")
        .mockResolvedValue(undefined);
      const sk = generateSecretKey();
      const pk = getPublicKey(sk);

      const manyRelays = Array.from(
        { length: 12 },
        (_, i) => `wss://relay${i}.example.com`
      );
      const nprofile = nip19.nprofileEncode({
        pubkey: pk,
        relays: manyRelays,
      });
      await nostrStore.sendNip17DirectMessageToNprofile(nprofile, "hello");
      expect(sendSpy).toHaveBeenLastCalledWith(
        pk,
        "hello",
        manyRelays.slice(0, 5)
      );

      const npub = nip19.npubEncode(pk);
      await nostrStore.sendNip17DirectMessageToNprofile(npub, "hi-npub");
      expect(sendSpy).toHaveBeenLastCalledWith(pk, "hi-npub", undefined);

      // NIP-46 bunker with insecure ws:// or private relay is rejected
      await expect(
        nostrStore.initNip46Signer(`bunker://${pk}?relay=ws://evil.example.com`)
      ).rejects.toThrow(/relay protocol/i);

      await expect(
        nostrStore.initNip46Signer(`bunker://${pk}?relay=wss://127.0.0.1:8080`)
      ).rejects.toThrow(/private or local/i);
    });

    it("anchors finalizePaidMeltInvoice accounting against the originally stored meltQuote", async () => {
      const walletStore = useWalletStore();
      const proofsStore = useProofsStore();
      vi.spyOn(proofsStore, "removeProofs").mockResolvedValue(undefined as any);
      vi.spyOn(walletStore, "updateOutgoingInvoiceInHistory").mockResolvedValue(
        undefined as any
      );
      vi.spyOn(walletStore, "clearMeltChangeOutputData").mockResolvedValue(
        undefined as any
      );

      walletStore.invoiceHistory = [
        {
          quote: "q-anchor",
          amount: -105,
          request: "lnbc...",
          status: "pending",
          mint: "https://mint.example",
          unit: "sat",
          meltQuote: { quote: "q-anchor", amount: 100, fee_reserve: 5 },
        } as any,
      ];

      // Rejects NaN/negative quote fields
      await expect(
        walletStore.finalizePaidMeltInvoice(
          "q-anchor",
          {} as any,
          {
            quote: "q-anchor",
            amount: Number.NaN,
            fee_reserve: 5,
            state: MeltQuoteState.PAID,
          },
          [{ id: "00aa", amount: 105, secret: "s1", C: "c1" } as any],
          false
        )
      ).rejects.toThrow(/invalid finalized melt quote/i);

      // Anchors inflated post-hoc values to original 100 + 5 = 105
      const result = await walletStore.finalizePaidMeltInvoice(
        "q-anchor",
        {} as any,
        {
          quote: "q-anchor",
          amount: 999_999,
          fee_reserve: 50_000,
          state: MeltQuoteState.PAID,
        },
        [{ id: "00aa", amount: 105, secret: "s1", C: "c1" } as any],
        false
      );
      expect(result.amountPaid).toBe(105);
    });

    it("blocks IPv6 tunneling/special-use ranges and caps oversized decodeRequest inputs", async () => {
      expect(isPrivateOrLocalHost("2002:7f00:1::1")).toBe(true);
      expect(isPrivateOrLocalHost("2001:0:4136:e378::1")).toBe(true);
      expect(isPrivateOrLocalHost("2001::1")).toBe(true);
      expect(isPrivateOrLocalHost("2001:db8::1")).toBe(true);
      expect(isPrivateOrLocalHost("100::1")).toBe(true);
      expect(isPrivateOrLocalHost("fec0::1")).toBe(true);
      expect(isPrivateOrLocalHost("2606:4700:4700::1111")).toBe(false);

      const walletStore = useWalletStore();
      const bolt11Spy = vi
        .spyOn(walletStore, "handleBolt11InvoiceBolt11")
        .mockResolvedValue(undefined);
      walletStore.payInvoiceData.input.request = "";
      await walletStore.decodeRequest("lnbc" + "a".repeat(20_000));
      expect(bolt11Spy).not.toHaveBeenCalled();
      expect(walletStore.payInvoiceData.input.request).toBe("");
    });
  });

  describe("Eighth-pass hardening regressions", () => {
    const buildBolt11 = (
      hrp: string,
      timestampSec: number,
      payHashByte = 7
    ) => {
      const words: number[] = [];
      for (let i = 6; i >= 0; i--) {
        words.push(Math.floor(timestampSec / 32 ** i) & 31);
      }
      words.push(1, 1, 20);
      const hashBytes = new Array(32).fill(payHashByte);
      words.push(...bech32.toWords(hashBytes));
      for (let i = 0; i < 104; i++) words.push(0);
      return bech32.encode(hrp, words, 1023);
    };

    it("verifies fiat (USD/EUR) BOLT11 mint and melt quotes and rejects inflated quotes", async () => {
      const priceStore = usePriceStore();
      const mintsStore = useMintsStore();
      const walletStore = useWalletStore();
      const nowSec = Math.floor(Date.now() / 1000);

      // BTC = $100,000 => 1,000 sat (1,000,000 msat) = $1.00 (100 cents)
      priceStore.bitcoinPrices = { USD: 100_000, usd: 100_000 };
      expect(() =>
        verifyBolt11UnitAmountAgainstMsat("usd", 100, 1_000_000)
      ).not.toThrow();
      expect(() =>
        verifyBolt11UnitAmountAgainstMsat("usd", 5000, 1_000_000)
      ).toThrow(/does not match/i);

      // Fail closed when price data is missing on mainnet HTTPS mints
      priceStore.bitcoinPrices = {};
      expect(() =>
        verifyBolt11UnitAmountAgainstMsat("usd", 100, 1_000_000, {
          mintUrl: "https://mint.example",
          bolt11: "lnbc10u1...",
        })
      ).toThrow(/no exchange rate/i);

      // Local loopback / regtest fakewallet dev mints may omit live FX rates
      expect(() =>
        verifyBolt11UnitAmountAgainstMsat("usd", 123, 123_000, {
          mintUrl: "http://127.0.0.1:8087",
          bolt11: "lnbcrt1230n1...",
        })
      ).not.toThrow();

      // BOLT11 melt quote in USD rejects maliciously inflated mint quote
      priceStore.bitcoinPrices = { USD: 100_000, usd: 100_000 };
      mintsStore.activeUnit = "usd";
      const invoice1000Sat = buildBolt11("lnbc10u", nowSec, 9);
      walletStore.payInvoiceData.blocking = false;
      walletStore.payInvoiceData.input.request = invoice1000Sat;
      walletStore.payInvoiceData.invoice = {
        request: invoice1000Sat,
        msat: 1_000_000,
        sat: 1000,
        memo: "",
      } as any;
      vi.spyOn(walletStore, "activeWallet").mockResolvedValue({} as any);
      vi.spyOn(walletStore, "meltQuoteBolt11").mockResolvedValue({
        quote: "q-usd-bad",
        amount: 50_000, // $500 for a $1 invoice
        fee_reserve: 0,
      } as any);
      await expect(walletStore.meltQuoteInvoiceDataBolt11()).rejects.toThrow(
        /does not match/i
      );
    });

    it("rejects excessive NWC fee_reserve, filters fiat invoices in lookup_invoice, and bounds make_invoice", async () => {
      const nwcStore = useNWCStore();
      const mintsStore = useMintsStore();
      const walletStore = useWalletStore();
      const nowSec = Math.floor(Date.now() / 1000);

      mintsStore.activeMintUrl = "https://mint.example";
      mintsStore.activeUnit = "sat";
      mintsStore.activeProofs = [];
      const conn: any = {
        walletPublicKey: "a".repeat(64),
        walletPrivateKey: "b".repeat(64),
        connectionSecret: "c".repeat(64),
        connectionPublicKey: "d".repeat(64),
        allowanceLeft: 10_000,
      };
      nwcStore.connections = [conn];

      const invoice100Sat = buildBolt11("lnbc1000n", nowSec, 11);
      vi.spyOn(walletStore, "mintWallet").mockResolvedValue({} as any);
      vi.spyOn(walletStore, "meltQuoteBolt11").mockResolvedValue({
        quote: "q-nwc-fee",
        amount: 100,
        fee_reserve: 9_900, // 9900% fee attack
      } as any);

      const payRes: any = await nwcStore.handlePayInvoice(
        { method: "pay_invoice", params: { invoice: invoice100Sat } },
        conn
      );
      expect(payRes.error?.message).toMatch(/fee reserve exceeds/i);
      expect(conn.allowanceLeft).toBe(10_000);

      // lookup_invoice ignores non-sat/msat invoices
      const usdInvoice = buildBolt11("lnbc1000n", nowSec, 12);
      walletStore.invoiceHistory = [
        {
          quote: "q-usd-lookup",
          amount: 1000,
          request: usdInvoice,
          status: "paid",
          mint: "https://mint.example",
          unit: "usd",
          date: "2026-01-01 00:00:00",
          memo: "",
        } as any,
      ];
      const lookupRes: any = await nwcStore.handleLookupInvoice({
        method: "lookup_invoice",
        params: { invoice: usdInvoice },
      });
      expect(lookupRes.error?.code).toBe("NOT_FOUND");

      // make_invoice rejects oversized amounts and catches mint errors cleanly
      const bigRes: any = await nwcStore.handleMakeInvoice({
        method: "make_invoice",
        params: { amount: 2_000_000_000_000 },
      });
      expect(bigRes.error?.code).toBe("OTHER");

      vi.spyOn(walletStore, "activeWallet").mockRejectedValueOnce(
        new Error("no active mint")
      );
      const errRes: any = await nwcStore.handleMakeInvoice({
        method: "make_invoice",
        params: { amount: 1000 },
      });
      expect(errRes.error?.code).toBe("INTERNAL");
    });

    it("validates receiver pubkey and persists change before removing inputs in sendToLock", async () => {
      const walletStore = useWalletStore();
      const proofsStore = useProofsStore();
      const validPubkey =
        "02a9acc1e48c25eeeb9289b5031cc57da9fe72f3fe2861d264bdc074209b107ba2";

      await expect(
        walletStore.sendToLock([], {} as any, 10, "not-a-pubkey")
      ).rejects.toThrow(/invalid receiver p2pk public key/i);

      const callOrder: string[] = [];
      const walletProofs = [
        { id: "ks1", amount: 32, secret: "s1", C: "c1", reserved: false },
      ] as any[];
      const keepProofs = [{ id: "ks1", amount: 11, secret: "k1", C: "ck" }];
      const sendProofs = [{ id: "ks1", amount: 21, secret: "x1", C: "cx" }];
      const mockWallet = {
        keysetId: "ks1",
        ops: {
          send: vi.fn().mockReturnValue({
            keyset: vi.fn().mockReturnValue({
              asLocked: vi.fn().mockReturnValue({
                run: vi.fn().mockResolvedValue({
                  keep: keepProofs,
                  send: sendProofs,
                }),
              }),
            }),
          }),
        },
      } as any;
      vi.spyOn(walletStore, "spendableProofs").mockReturnValue(walletProofs);
      vi.spyOn(walletStore, "coinSelect").mockReturnValue(walletProofs);
      vi.spyOn(proofsStore, "addProofs").mockImplementation(async () => {
        callOrder.push("addProofs");
      });
      vi.spyOn(proofsStore, "removeProofs").mockImplementation(async () => {
        callOrder.push("removeProofs");
      });

      await walletStore.sendToLock(walletProofs, mockWallet, 21, validPubkey);
      expect(callOrder).toEqual(["addProofs", "removeProofs"]);
    });

    it("prevents cross-mint/cross-unit proof serialization and resolves legacy token unit by proof keyset ID", () => {
      const mintsStore = useMintsStore();
      const proofsStore = useProofsStore();
      mintsStore.mints = [
        {
          url: "https://mint-a.example",
          keysets: [
            { id: "00usd00000000001", unit: "usd", active: true },
            { id: "00sat00000000002", unit: "sat", active: true },
          ],
          keys: [],
        } as any,
        {
          url: "https://mint-b.example",
          keysets: [{ id: "00sat00000000003", unit: "sat", active: true }],
          keys: [],
        } as any,
      ];

      expect(() =>
        proofsStore.serializeProofs([
          { id: "00usd00000000001", amount: 10, secret: "s1", C: "c1" } as any,
          { id: "00sat00000000002", amount: 10, secret: "s2", C: "c2" } as any,
        ])
      ).toThrow(/multiple units/i);

      expect(() =>
        proofsStore.serializeProofs([
          { id: "00sat00000000002", amount: 10, secret: "s1", C: "c1" } as any,
          { id: "00sat00000000003", amount: 10, secret: "s2", C: "c2" } as any,
        ])
      ).toThrow(/multiple mints/i);

      // Legacy token omitting unit uses the actual proof's keyset ("sat"), not keysets[0] ("usd")
      expect(
        tokenUtil.getUnit({
          mint: "https://mint-a.example",
          proofs: [{ id: "00sat00000000002", amount: 100 }],
        })
      ).toBe("sat");
    });

    it("rejects malformed mint BOLT12 offers and caps Nostr review storage amplification", async () => {
      const walletStore = useWalletStore();
      const badBolt12Wallet = {
        mint: { mintUrl: "https://mint.example" },
        unit: "sat",
        createMintQuoteBolt12: vi.fn(async () => ({
          quote: "b12-bad",
          request: "javascript:alert(1)",
          amount_paid: 0,
          amount_issued: 0,
        })),
      } as any;
      await expect(
        walletStore.requestMintBolt12(100, badBolt12Wallet)
      ).rejects.toThrow(/invalid BOLT12 offer/i);

      // Review event with many "u" tags and oversized comment is bounded
      const recStore = useMintRecommendationsStore();
      const upsertSpy = vi
        .spyOn(recStore, "upsertReviewForUrl")
        .mockResolvedValue(undefined);
      const sk = generateSecretKey();
      const manyUTags = Array.from({ length: 20 }, (_, i) => [
        "u",
        `https://mint${i}.example.com`,
        "cashu",
      ]);
      const signed = finalizeEvent(
        {
          kind: 38000,
          created_at: Math.floor(Date.now() / 1000),
          tags: [["k", "38172"], ...manyUTags],
          content: "[5/5] " + "x".repeat(MAX_REVIEW_COMMENT_CHARS + 500),
        },
        sk
      );
      await recStore.handleReviewEvent({
        ...signed,
        rawEvent: () => signed,
      } as any);
      expect(upsertSpy).toHaveBeenCalledTimes(MAX_REVIEW_URLS_PER_EVENT);
      const savedReview = upsertSpy.mock.calls[0][1];
      expect(savedReview.comment.length).toBeLessThanOrEqual(
        MAX_REVIEW_COMMENT_CHARS
      );
    });

    it("fails closed on malformed/duplicate P2PK tags and recognizes HTLC secrets as locked", () => {
      const p2pkStore = useP2PKStore();
      const sk = generateSecretKey();
      const pk = "02" + getPublicKey(sk);
      p2pkStore.p2pkKeys = [
        {
          publicKey: pk,
          privateKey: "11".repeat(32),
          used: false,
          usedCount: 0,
        },
      ];

      // Duplicate locktime tags fail closed
      const dupLocktimeSecret = JSON.stringify([
        "P2PK",
        {
          nonce: "n1",
          data: pk,
          tags: [
            ["locktime", "1"],
            ["locktime", "4102444800"],
          ],
        },
      ]);
      expect(
        p2pkStore.isLockedToUs([
          { id: "00aa", amount: 10, secret: dupLocktimeSecret, C: "c1" } as any,
        ])
      ).toBe(false);

      // Malformed n_sigs fails closed instead of falling back to 1
      const badNSigsSecret = JSON.stringify([
        "P2PK",
        {
          nonce: "n2",
          data: pk,
          tags: [["n_sigs", "invalid"]],
        },
      ]);
      expect(
        p2pkStore.isLockedToUs([
          { id: "00aa", amount: 10, secret: badNSigsSecret, C: "c1" } as any,
        ])
      ).toBe(false);

      // HTLC secret is detected as locked and not P2PK-spendable
      const htlcSecret = JSON.stringify([
        "HTLC",
        { nonce: "n3", data: "aa".repeat(32), tags: [] },
      ]);
      const htlcProofs = [
        { id: "00aa", amount: 10, secret: htlcSecret, C: "c1" } as any,
      ];
      expect(p2pkStore.isLocked(htlcProofs)).toBe(true);
      expect(p2pkStore.isLockedToUs(htlcProofs)).toBe(false);
    });

    it("validates LNURL-pay bounds, sanitizes href bindings, and blocks expired/duplicate Multinut payments", async () => {
      const walletStore = useWalletStore();
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          tag: "payRequest",
          callback: "https://lnurl.example.com/cb",
          minSendable: 5000,
          maxSendable: 1000, // inverted!
          metadata: '[["text/plain","hi"]]',
          evilProp: "injected",
        }),
      } as any);
      try {
        walletStore.payInvoiceData.show = false;
        await walletStore.lnurlPayFirst("alice@lnurl.example.com");
        expect(walletStore.payInvoiceData.show).toBe(false);
        expect(
          (walletStore.payInvoiceData.lnurlpay as any).evilProp
        ).toBeUndefined();
      } finally {
        fetchSpy.mockRestore();
      }

      // Sanitized href computed properties
      (globalThis as any).windowMixin = (globalThis as any).windowMixin ?? {};
      const { default: InvoiceDetailDialog } = await import(
        "src/components/InvoiceDetailDialog.vue"
      );
      const { default: MultinutPaymentDialog } = await import(
        "src/components/MultinutPaymentDialog.vue"
      );
      expect(
        (EssentialLink as any).computed.safeLink.call({
          link: "javascript:alert(1)",
        })
      ).toBe("#");
      expect(
        (EssentialLink as any).computed.safeLink.call({
          link: "https://cashu.space",
        })
      ).toBe("https://cashu.space/");
      expect(
        (InvoiceDetailDialog as any).computed.qrLink.call({
          isOnchain: false,
          invoiceData: { request: "javascript:alert(1)" },
        })
      ).toBeUndefined();

      // MultinutPaymentDialog blocks expired BOLT11 invoice before requesting quotes
      const mintsStore = useMintsStore();
      mintsStore.activeUnit = "sat";
      const nowSec = Math.floor(Date.now() / 1000);
      const expiredInv = buildBolt11("lnbc1000n", nowSec - 7200, 15);
      const meltQuoteSpy = vi.fn();
      const ctx: any = {
        multiMeltButtonLoading: false,
        isPaymentInProgress: false,
        payInvoiceData: {
          input: { request: expiredInv },
          invoice: { request: expiredInv, expired: false },
          meltQuote: { response: { amount: 100, fee_reserve: 1, quote: "q" } },
        },
        selectedMints: [],
        meltQuote: meltQuoteSpy,
        melt: vi.fn(),
        updateMintMultinutSelection: vi.fn(),
        clearMintStates: vi.fn(),
        getPartialAmount: vi.fn(),
        setMintState: vi.fn(),
      };
      await (MultinutPaymentDialog as any).methods.executeMultinutPayment.call(
        ctx
      );
      expect(meltQuoteSpy).not.toHaveBeenCalled();
    });
  });
});
