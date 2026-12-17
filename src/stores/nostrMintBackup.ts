import { defineStore } from "pinia";
import { useLocalStorage } from "@vueuse/core";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { getPublicKey } from "nostr-tools";
import { mnemonicToSeedSync } from "@scure/bip39";
import {
  deriveDomainSeparatedSecp256k1Key,
  isValidSecp256k1PrivateKey,
} from "src/js/crypto-utils";
import {
  assertSafeHttpsUrl,
  filterSafeWssRelayUrls,
} from "src/js/url-validation";
import { createVerifiedNdk, verifyNdkEventSignature } from "src/js/nostr-utils";
import NDK, {
  NDKEvent,
  NDKFilter,
  NDKPrivateKeySigner,
} from "@nostr-dev-kit/ndk";
import { nip44 } from "nostr-tools";
import { useWalletStore } from "./wallet";
import { useMintsStore } from "./mints";
import { useNostrStore } from "./nostr";
import { notify, notifyError, notifySuccess } from "../js/notify";
import { useSettingsStore } from "./settings";

// NIP kind for mint backup events
const MINT_BACKUP_KIND = 30078;

type MintBackupData = {
  mints: string[];
  timestamp: number;
};

type DiscoveredMint = {
  url: string;
  timestamp: number;
  selected: boolean;
};

export const useNostrMintBackupStore = defineStore("nostrMintBackup", {
  state: () => ({
    // Last backup timestamp
    lastBackupTimestamp: useLocalStorage<number>(
      "cashu.nostrMintBackup.lastBackupTimestamp",
      0
    ),

    // Discovered mints from nostr
    discoveredMints: [] as DiscoveredMint[],

    // Loading states
    backupInProgress: false,
    searchInProgress: false,

    // Derived private key for mint backups
    mintBackupPrivateKey: "",
    mintBackupPublicKey: "",
  }),

  getters: {
    // Get enabled state from settings store
    enabled: (): boolean => {
      const settingsStore = useSettingsStore();
      return settingsStore.nostrMintBackupEnabled;
    },

    // Get the current mint URLs
    currentMintUrls: (): string[] => {
      const mintsStore = useMintsStore();
      return mintsStore.mints.map((mint) => mint.url);
    },

    // Check if backup is needed (mints have changed since last backup)
    needsBackup: (state): boolean => {
      const settingsStore = useSettingsStore();
      if (!settingsStore.nostrMintBackupEnabled) return false;

      const mintsStore = useMintsStore();
      const currentMints = mintsStore.mints.map((mint) => mint.url).sort();

      // If no mints, no backup needed
      if (currentMints.length === 0) return false;

      // If never backed up, need backup
      if (state.lastBackupTimestamp === 0) return true;

      // Check if mints have changed (this is a simple check, you might want to store the last backed up mints)
      return true; // For now, always allow backup
    },

    // Get conversation key for encryption
    conversationKey: (state): Uint8Array | null => {
      if (!state.mintBackupPrivateKey || !state.mintBackupPublicKey)
        return null;
      return nip44.v2.utils.getConversationKey(
        hexToBytes(state.mintBackupPrivateKey),
        state.mintBackupPublicKey
      );
    },
  },

  actions: {
    clearBackupKeys(): void {
      this.mintBackupPrivateKey = "";
      this.mintBackupPublicKey = "";
    },

    // Initialize backup keys from wallet seed
    async initializeBackupKeys(): Promise<void> {
      const walletStore = useWalletStore();
      if (!walletStore.mnemonic) {
        this.clearBackupKeys();
        throw new Error("Wallet mnemonic not initialized");
      }
      // Derive a deterministic private key from wallet seed for mint backup
      const { privateKeyHex, publicKeyHex } =
        await this.initializeBackupKeysFromMnemonic(walletStore.mnemonic);
      this.mintBackupPrivateKey = privateKeyHex;
      this.mintBackupPublicKey = publicKeyHex;
    },

    // Initialize backup keys from custom mnemonic using HKDF-SHA256 (v2)
    async initializeBackupKeysFromMnemonic(
      mnemonic: string
    ): Promise<{ privateKeyHex: string; publicKeyHex: string }> {
      const seed: Uint8Array = mnemonicToSeedSync(mnemonic);
      const privateKeyBytes = deriveDomainSeparatedSecp256k1Key(
        seed,
        "cashu-mint-backup-v2"
      );
      const privateKeyHex = bytesToHex(privateKeyBytes);
      const publicKeyHex = getPublicKey(privateKeyBytes);

      return { privateKeyHex, publicKeyHex };
    },

    // Legacy v1 key derivation kept solely for recovering pre-v2 Nostr backups
    initializeLegacyBackupKeysFromMnemonic(mnemonic: string): {
      privateKeyHex: string;
      publicKeyHex: string;
    } {
      const seed: Uint8Array = mnemonicToSeedSync(mnemonic);
      const domainSeparator = new TextEncoder().encode("cashu-mint-backup");
      const combinedData = new Uint8Array(seed.length + domainSeparator.length);
      combinedData.set(seed);
      combinedData.set(domainSeparator, seed.length);

      let privateKeyBytes = sha256(combinedData);
      let attempt = 0;
      while (!isValidSecp256k1PrivateKey(privateKeyBytes)) {
        attempt += 1;
        if (attempt > 256) {
          throw new Error("Failed to derive a valid mint backup private key");
        }
        const retrySuffix = new TextEncoder().encode(`:${attempt}`);
        const retryData = new Uint8Array(
          combinedData.length + retrySuffix.length
        );
        retryData.set(combinedData);
        retryData.set(retrySuffix, combinedData.length);
        privateKeyBytes = sha256(retryData);
      }
      const privateKeyHex = bytesToHex(privateKeyBytes);
      const publicKeyHex = getPublicKey(privateKeyBytes);

      return { privateKeyHex, publicKeyHex };
    },

    // Create and publish mint backup event
    async backupMintsToNostr(verbose: boolean = false): Promise<void> {
      const settingsStore = useSettingsStore();
      if (!settingsStore.nostrMintBackupEnabled) {
        console.log("Nostr mint backup is disabled");
        return;
      }

      if (this.backupInProgress) {
        console.log("Backup already in progress");
        return;
      }

      this.backupInProgress = true;

      let ndk: NDK | null = null;
      try {
        // Always derive from the current wallet mnemonic so seed rotations never reuse a stale key
        await this.initializeBackupKeys();

        const settingsStore = useSettingsStore();
        const nostrStore = useNostrStore();
        const mintsStore = useMintsStore();

        const relayUrls = filterSafeWssRelayUrls(
          nostrStore.relays?.length
            ? nostrStore.relays
            : settingsStore.defaultNostrRelays
        );

        // Check if relays are configured
        if (relayUrls.length === 0) {
          const errorMsg = "No Nostr relays configured";
          console.error(errorMsg);
          if (verbose) {
            notifyError(`Failed to backup mint list to Nostr: ${errorMsg}`);
          }
          throw new Error(errorMsg);
        }

        const currentMints = mintsStore.mints.map((mint) => mint.url);

        if (currentMints.length === 0) {
          console.log("No mints to backup");
          return;
        }

        // Create backup data
        const backupData: MintBackupData = {
          mints: currentMints,
          timestamp: Math.floor(Date.now() / 1000),
        };

        // Encrypt the backup data
        const conversationKey = nip44.v2.utils.getConversationKey(
          hexToBytes(this.mintBackupPrivateKey),
          this.mintBackupPublicKey
        );
        const encryptedContent = nip44.v2.encrypt(
          JSON.stringify(backupData),
          conversationKey
        );

        // Create NDK instance with strict signature verification
        ndk = createVerifiedNdk({
          explicitRelayUrls: relayUrls,
          signer: new NDKPrivateKeySigner(this.mintBackupPrivateKey),
        });

        await ndk.connect();

        // Create the event
        const event = new NDKEvent(ndk);
        event.kind = MINT_BACKUP_KIND;
        event.content = encryptedContent;
        event.tags = [
          ["d", "mint-list"], // replaceable event identifier
          ["client", "cashu.me"],
        ];
        event.created_at = backupData.timestamp;
        event.pubkey = this.mintBackupPublicKey;

        // Sign and publish
        await event.sign();
        await event.publish();

        this.lastBackupTimestamp = backupData.timestamp;
        if (verbose) {
          notifySuccess("Mint list backed up to Nostr successfully");
        }

        console.log("Mint backup published to Nostr:", event.id);
      } catch (error) {
        console.error("Failed to backup mints to Nostr:", error);
        // Only show error notification if verbose is true
        // This prevents showing errors for automatic backups that fail silently
        if (verbose) {
          notifyError(
            "Failed to backup mint list to Nostr: " + (error as Error).message
          );
        }
        throw error;
      } finally {
        try {
          for (const relay of ndk?.pool?.relays?.values() ?? []) {
            relay.disconnect();
          }
        } catch {}
        this.backupInProgress = false;
      }
    },

    // Search for mint backups on Nostr
    async searchMintsOnNostr(mnemonic: string): Promise<DiscoveredMint[]> {
      this.searchInProgress = true;
      this.discoveredMints = [];

      let ndk: NDK | null = null;
      try {
        const settingsStore = useSettingsStore();
        const nostrStore = useNostrStore();
        const relayUrls = filterSafeWssRelayUrls(
          nostrStore.relays?.length
            ? nostrStore.relays
            : settingsStore.defaultNostrRelays
        );

        // Derive v2 (HKDF) and legacy v1 keys so older backups remain recoverable
        const v2Keys = await this.initializeBackupKeysFromMnemonic(mnemonic);
        const legacyKeys =
          this.initializeLegacyBackupKeysFromMnemonic(mnemonic);
        const keyMap = new Map<string, string>([
          [v2Keys.publicKeyHex, v2Keys.privateKeyHex],
          [legacyKeys.publicKeyHex, legacyKeys.privateKeyHex],
        ]);

        // Create read-only NDK instance with strict signature verification
        ndk = createVerifiedNdk({
          explicitRelayUrls: relayUrls,
        });

        await ndk.connect();

        // Search for replaceable mint backup events from these pubkeys
        const filter: NDKFilter = {
          kinds: [MINT_BACKUP_KIND],
          authors: Array.from(keyMap.keys()),
          "#d": ["mint-list"],
          limit: 10,
        };

        const events = await ndk.fetchEvents(filter);
        console.log(`Found ${events.size} mint backup events`);

        // Verify signatures and select only the single newest valid replaceable event
        // to prevent relays from replaying old snapshots and resurrecting removed mints.
        let latestBackup: { data: MintBackupData; createdAt: number } | null =
          null;

        for (const event of events) {
          try {
            if (
              event.kind !== MINT_BACKUP_KIND ||
              event.tagValue("d") !== "mint-list" ||
              !verifyNdkEventSignature(event)
            ) {
              continue;
            }
            const privateKeyHex = keyMap.get(event.pubkey);
            if (!privateKeyHex) continue;

            const conversationKey = nip44.v2.utils.getConversationKey(
              hexToBytes(privateKeyHex),
              event.pubkey
            );
            const decryptedContent = nip44.v2.decrypt(
              event.content,
              conversationKey
            );

            const backupData: MintBackupData = JSON.parse(decryptedContent);
            if (
              !backupData ||
              !Array.isArray(backupData.mints) ||
              typeof backupData.timestamp !== "number"
            ) {
              continue;
            }

            const eventCreatedAt = event.created_at ?? backupData.timestamp;
            if (!latestBackup || eventCreatedAt > latestBackup.createdAt) {
              latestBackup = { data: backupData, createdAt: eventCreatedAt };
            }
          } catch (decryptError) {
            console.error("Failed to decrypt backup event:", decryptError);
          }
        }

        const MAX_NOSTR_BACKUP_MINTS = 100;
        const allDiscoveredMints: DiscoveredMint[] = [];
        if (latestBackup) {
          const seenUrls = new Set<string>();
          for (const rawMintUrl of latestBackup.data.mints) {
            if (allDiscoveredMints.length >= MAX_NOSTR_BACKUP_MINTS) break;
            if (typeof rawMintUrl !== "string") continue;
            try {
              const safeUrl = assertSafeHttpsUrl(rawMintUrl, {
                allowLocalHttp: true,
                allowOnionHttp: true,
              })
                .toString()
                .replace(/\/+$/, "");
              if (seenUrls.has(safeUrl)) continue;
              seenUrls.add(safeUrl);
              allDiscoveredMints.push({
                url: safeUrl,
                timestamp: latestBackup.data.timestamp,
                selected: false,
              });
            } catch {
              // Skip invalid or unsafe mint URLs in backup
            }
          }
        }

        // Sort by timestamp (newest first)
        allDiscoveredMints.sort((a, b) => b.timestamp - a.timestamp);

        this.discoveredMints = allDiscoveredMints;

        if (allDiscoveredMints.length > 0) {
          notify(`Found ${allDiscoveredMints.length} mint(s) in Nostr backups`);
        } else {
          notify("No mint backups found on Nostr for this seed phrase");
        }

        return allDiscoveredMints;
      } catch (error) {
        console.error("Failed to search mints on Nostr:", error);
        notifyError(
          "Failed to search for mint backups: " + (error as Error).message
        );
        throw error;
      } finally {
        try {
          for (const relay of ndk?.pool?.relays?.values() ?? []) {
            relay.disconnect();
          }
        } catch {}
        this.searchInProgress = false;
      }
    },

    // Add selected mints to the wallet
    async addSelectedMintsToWallet(
      selectedMints: DiscoveredMint[]
    ): Promise<void> {
      const mintsStore = useMintsStore();

      try {
        let addedCount = 0;

        for (const mint of selectedMints) {
          if (!mint.selected) continue;

          try {
            // Check if mint already exists
            const existing = mintsStore.mints.find((m) => m.url === mint.url);
            if (existing) {
              console.log(`Mint ${mint.url} already exists, skipping`);
              continue;
            }

            // Add the mint
            await mintsStore.addMint({ url: mint.url }, false);
            addedCount++;
          } catch (error) {
            console.error(`Failed to add mint ${mint.url}:`, error);
            notifyError(
              `Failed to add mint ${mint.url}: ${(error as Error).message}`
            );
          }
        }

        if (addedCount > 0) {
          notifySuccess(`Added ${addedCount} mint(s) to your wallet`);
        } else {
          notify("No new mints were added");
        }
      } catch (error) {
        console.error("Failed to add selected mints:", error);
        notifyError(
          "Failed to add selected mints: " + (error as Error).message
        );
        throw error;
      }
    },

    // Toggle selection of a discovered mint
    toggleMintSelection(mintUrl: string): void {
      const mint = this.discoveredMints.find((m) => m.url === mintUrl);
      if (mint) {
        mint.selected = !mint.selected;
      }
    },

    // Select all discovered mints
    selectAllMints(): void {
      this.discoveredMints.forEach((mint) => {
        mint.selected = true;
      });
    },

    // Deselect all discovered mints
    deselectAllMints(): void {
      this.discoveredMints.forEach((mint) => {
        mint.selected = false;
      });
    },

    // Enable the backup feature
    async enableBackup(): Promise<void> {
      const settingsStore = useSettingsStore();
      settingsStore.nostrMintBackupEnabled = true;

      // Initialize backup keys
      await this.initializeBackupKeys();

      // Perform initial backup if needed
      if (this.needsBackup) {
        await this.backupMintsToNostr(true);
      }
    },

    // Disable the backup feature
    disableBackup(): void {
      const settingsStore = useSettingsStore();
      settingsStore.nostrMintBackupEnabled = false;
    },

    // Force backup (regardless of whether it's needed)
    async forceBackup(): Promise<void> {
      const settingsStore = useSettingsStore();
      const wasEnabled = settingsStore.nostrMintBackupEnabled;
      settingsStore.nostrMintBackupEnabled = true;

      try {
        await this.backupMintsToNostr(true);
      } finally {
        settingsStore.nostrMintBackupEnabled = wasEnabled;
      }
    },

    // Clear discovered mints
    clearDiscoveredMints(): void {
      this.discoveredMints = [];
    },
  },
});
