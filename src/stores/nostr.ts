import { defineStore } from "pinia";
import NDK, {
  NDKEvent,
  NDKSigner,
  NDKNip07Signer,
  NDKNip46Signer,
  NDKFilter,
  NDKPrivateKeySigner,
  NostrEvent,
  NDKKind,
  NDKRelaySet,
  NDKRelay,
  NDKTag,
  ProfilePointer,
} from "@nostr-dev-kit/ndk";
import { nip19, nip44 } from "nostr-tools";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js"; // already an installed dependency
import { useWalletStore } from "./wallet";
import { isVaultLockedState, markVaultEnvelopeDirty } from "./vaultState";
import { generateSecretKey, getPublicKey } from "nostr-tools";
import {
  assertSafeHttpsUrl,
  assertSafeWssRelayUrl,
  filterSafeWssRelayUrls,
} from "src/js/url-validation";
import { createVerifiedNdk, verifyNdkEventSignature } from "src/js/nostr-utils";
import {
  deriveDomainSeparatedSecp256k1Key,
  isValidSecp256k1PrivateKey,
  secureRandomInt,
} from "src/js/crypto-utils";
import { promptSecret } from "src/js/secret-prompt";
import { useLocalStorage } from "@vueuse/core";
import { useSettingsStore } from "./settings";
import { useReceiveTokensStore } from "./receiveTokensStore";
import {
  getEncodedToken,
  normalizeProofAmounts,
  PaymentRequest,
  Token,
} from "@cashu/cashu-ts";
import { useTokensStore } from "./tokens";
import {
  notifyApiError,
  notifyError,
  notifySuccess,
  notifyWarning,
  notify,
} from "../js/notify";
import { i18n } from "src/boot/i18n";
import { useSendTokensStore } from "./sendTokensStore";
import { usePRStore } from "./payment-request";
import token from "../js/token";
import { HistoryToken } from "./tokens";

type NostrEventLog = {
  id: string;
  created_at: number;
};

export enum SignerType {
  NIP07 = "NIP07",
  NIP46 = "NIP46",
  PRIVATEKEY = "PRIVATEKEY",
  SEED = "SEED",
}

const MAX_SEEN_NIP17_EVENTS = 1000;
export const NIP17_REPLAY_WINDOW_SECONDS = 10 * 24 * 60 * 60;
export const NIP17_MAX_FUTURE_SKEW_SECONDS = 2 * 24 * 60 * 60;
const inFlightNip17EventIds = new Set<string>();
let activeNip17Subscription: { stop: () => void } | null = null;
let nip17ParseQueue: Promise<void> = Promise.resolve();

export function isNip17WrapTimestampValid(
  createdAt: unknown,
  nowSec = Math.floor(Date.now() / 1000)
): boolean {
  if (typeof createdAt !== "number" || !Number.isFinite(createdAt)) {
    return false;
  }
  return (
    createdAt > nowSec - NIP17_REPLAY_WINDOW_SECONDS &&
    createdAt <= nowSec + NIP17_MAX_FUTURE_SKEW_SECONDS
  );
}

export const useNostrStore = defineStore("nostr", {
  state: () => {
    // Purge legacy persisted seed-derived private key from localStorage;
    // it is deterministically derived in memory from the wallet seed.
    if (typeof localStorage !== "undefined") {
      localStorage.removeItem("cashu.ndk.seedSignerPrivateKey");
    }
    return {
      connected: false,
      pubkey: useLocalStorage<string>("cashu.ndk.pubkey", ""),
      relays: useLocalStorage<string[]>(
        "cashu.nostr.relays",
        useSettingsStore().defaultNostrRelays
      ),
      ndk: {} as NDK,
      signerType: useLocalStorage<SignerType>(
        "cashu.ndk.signerType",
        SignerType.SEED
      ),
      nip07signer: {} as NDKNip07Signer,
      nip46Token: useLocalStorage<string>("cashu.ndk.nip46Token", "", {
        listenToStorageChanges: false,
        writeDefaults: false,
      }),
      nip46signer: {} as NDKNip46Signer,
      privateKeySignerPrivateKey: useLocalStorage<string>(
        "cashu.ndk.privateKeySignerPrivateKey",
        "",
        {
          listenToStorageChanges: false,
          writeDefaults: false,
        }
      ),
      // Ephemeral in-memory only; derived on demand from wallet seed.
      seedSignerPrivateKey: "",
      seedSignerPublicKey: useLocalStorage<string>(
        "cashu.ndk.seedSignerPublicKey",
        ""
      ),
      seedSigner: {} as NDKPrivateKeySigner,
      privateKeySigner: {} as NDKPrivateKeySigner,
      signer: {} as NDKSigner,
      initialized: false,
      lastEventTimestamp: useLocalStorage<number>(
        "cashu.ndk.lastEventTimestamp",
        0
      ),
      nip17EventIdsWeHaveSeen: useLocalStorage<NostrEventLog[]>(
        "cashu.ndk.nip17EventIdsWeHaveSeen",
        []
      ),
    };
  },
  getters: {
    seedSignerPrivateKeyNsec: (state) => {
      if (!state.seedSignerPrivateKey) return "";
      const sk = hexToBytes(state.seedSignerPrivateKey);
      return nip19.nsecEncode(sk);
    },
    nprofile: (state) => {
      const profile: ProfilePointer = {
        pubkey: state.pubkey,
        relays: state.relays,
      };
      return nip19.nprofileEncode(profile);
    },
    seedSignerNprofile: (state) => {
      const profile: ProfilePointer = {
        pubkey: state.seedSignerPublicKey,
        relays: state.relays,
      };
      return nip19.nprofileEncode(profile);
    },
  },
  actions: {
    initNdkReadOnly: function () {
      this.ndk = createVerifiedNdk({
        explicitRelayUrls: filterSafeWssRelayUrls(this.relays),
      });
      this.ndk.connect();
      this.connected = true;
    },
    initSignerIfNotSet: async function () {
      if (!this.initialized) {
        await this.initSigner();
      }
    },
    initSigner: async function () {
      if (this.signerType === SignerType.NIP07) {
        await this.initNip07Signer();
      } else if (this.signerType === SignerType.NIP46) {
        await this.initNip46Signer();
      } else if (this.signerType === SignerType.PRIVATEKEY) {
        await this.initPrivateKeySigner();
      } else {
        await this.initWalletSeedPrivateKeySigner();
      }
      this.initialized = true;
    },
    setSigner: function (signer: NDKSigner) {
      this.signer = signer;
      this.ndk = createVerifiedNdk({
        signer: signer,
        explicitRelayUrls: filterSafeWssRelayUrls(this.relays),
      });
    },
    signDummyEvent: async function (): Promise<NDKEvent> {
      const ndkEvent = new NDKEvent();
      ndkEvent.kind = 1;
      ndkEvent.content = "Hello, world!";
      const sig = await ndkEvent.sign(this.signer);
      console.log(`nostr signature: ${sig})`);
      const eventString = JSON.stringify(ndkEvent.rawEvent());
      console.log(`nostr event: ${eventString}`);
      return ndkEvent;
    },
    setPubkey: function (pubkey: string) {
      console.log("Setting pubkey to", pubkey);
      this.pubkey = pubkey;
    },
    checkNip07Signer: async function (): Promise<boolean> {
      const signer = new NDKNip07Signer();
      try {
        await signer.user();
        return true;
      } catch (e) {
        return false;
      }
    },
    initNip07Signer: async function () {
      const signer = new NDKNip07Signer();
      const user = await signer.blockUntilReady();
      if (isVaultLockedState()) {
        return;
      }
      this.signerType = SignerType.NIP07;
      this.setSigner(signer);
      this.setPubkey(user.pubkey);
    },
    initNip46Signer: async function (nip46Token?: string) {
      const MAX_NIP46_RELAYS = 5;
      const ndk = createVerifiedNdk({
        explicitRelayUrls: filterSafeWssRelayUrls(this.relays),
      });
      let candidateToken = (nip46Token || this.nip46Token || "").trim();
      if (!candidateToken.length) {
        const enteredToken = await promptSecret({
          title: "NIP-46 Signer",
          message: "Enter your NIP-46 bunker connection string.",
          label: "NIP-46 Connection String",
          minLength: 1,
        });
        if (!enteredToken || isVaultLockedState()) {
          return;
        }
        candidateToken = enteredToken.trim();
      }
      if (!candidateToken.toLowerCase().startsWith("bunker://")) {
        notifyError("NIP-46 connection string must be a valid bunker:// URI.");
        throw new Error(
          "NIP-46 connection string must be a valid bunker:// URI"
        );
      }
      // Canonicalize scheme to lowercase so NDK's case-sensitive startsWith("bunker://")
      // cannot silently fall back to unvalidated NIP-05 resolution.
      const normalizedBunkerToken =
        "bunker://" + candidateToken.slice("bunker://".length);
      let parsedBunker: URL;
      try {
        parsedBunker = new URL(normalizedBunkerToken);
      } catch {
        notifyError("Invalid NIP-46 bunker connection string.");
        throw new Error("Invalid NIP-46 bunker connection string");
      }
      if (!/^[0-9a-f]{64}$/i.test(parsedBunker.hostname)) {
        notifyError("Invalid NIP-46 remote signer public key.");
        throw new Error("Invalid NIP-46 remote signer public key");
      }
      const bunkerRelays = parsedBunker.searchParams.getAll("relay");
      if (bunkerRelays.length === 0) {
        notifyError("NIP-46 bunker connection string must include a relay.");
        throw new Error("NIP-46 bunker connection string must include a relay");
      }
      if (bunkerRelays.length > MAX_NIP46_RELAYS) {
        notifyError("Too many relays in NIP-46 bunker connection string.");
        throw new Error("Too many relays in NIP-46 bunker connection string");
      }
      for (const relay of bunkerRelays) {
        try {
          assertSafeWssRelayUrl(relay);
        } catch (e) {
          notifyError("Refused unsafe relay in NIP-46 bunker string.");
          throw e;
        }
      }
      const signer = new NDKNip46Signer(ndk, normalizedBunkerToken);
      if ((signer as any).rpc) {
        (signer as any).rpc.encryptionType = "nip44";
      }
      // If the backend sends an auth_url event, validate HTTPS before opening a popup
      signer.on("authUrl", (url) => {
        try {
          const safeAuthUrl = assertSafeHttpsUrl(url, {
            disallowPrivateHosts: true,
          });
          window.open(
            safeAuthUrl.toString(),
            "auth",
            "width=600,height=600,noopener,noreferrer"
          );
        } catch (e) {
          console.error("Blocked unsafe NIP-46 authUrl", e);
          notifyError("Refused to open unsafe NIP-46 authorization URL");
        }
      });
      // wait until the signer is ready before persisting token or switching signerType
      const loggedinUser = await signer.blockUntilReady();
      if (isVaultLockedState()) {
        try {
          for (const relay of (ndk as any)?.pool?.relays?.values?.() ?? []) {
            relay.disconnect?.();
          }
        } catch {}
        return;
      }
      if (this.nip46Token !== normalizedBunkerToken) {
        markVaultEnvelopeDirty();
        this.nip46Token = normalizedBunkerToken;
      }
      this.signerType = SignerType.NIP46;
      this.setSigner(signer);
      alert("You are now logged in as " + loggedinUser.npub);
      this.setPubkey(loggedinUser.pubkey);
    },
    resetNip46Signer: async function () {
      if (this.nip46Token) {
        markVaultEnvelopeDirty();
        this.nip46Token = "";
      }
      await this.initWalletSeedPrivateKeySigner();
    },
    initPrivateKeySigner: async function (nsec?: string) {
      let privateKeyBytes: Uint8Array;
      const decodeNsec = (raw: string): Uint8Array | null => {
        try {
          const decoded = nip19.decode(raw.trim());
          if (
            decoded.type !== "nsec" ||
            !(decoded.data instanceof Uint8Array) ||
            !isValidSecp256k1PrivateKey(decoded.data)
          ) {
            return null;
          }
          return decoded.data;
        } catch {
          return null;
        }
      };
      if (!nsec && !this.privateKeySignerPrivateKey.length) {
        const entered = await promptSecret({
          title: "Import Nostr Private Key",
          message: "Enter your Nostr nsec private key.",
          label: "nsec1...",
          minLength: 1,
        });
        if (!entered || isVaultLockedState()) {
          return;
        }
        const decoded = decodeNsec(entered);
        if (!decoded) {
          notifyError("Invalid nsec private key");
          return;
        }
        privateKeyBytes = decoded;
      } else {
        if (nsec) {
          const decoded = decodeNsec(nsec);
          if (!decoded) {
            notifyError("Invalid nsec private key");
            return;
          }
          privateKeyBytes = decoded;
        } else {
          try {
            privateKeyBytes = hexToBytes(this.privateKeySignerPrivateKey);
          } catch {
            notifyError("Invalid stored private key");
            return;
          }
          if (!isValidSecp256k1PrivateKey(privateKeyBytes)) {
            notifyError("Invalid stored private key");
            return;
          }
        }
      }
      if (isVaultLockedState()) {
        return;
      }
      const normalizedKey = bytesToHex(privateKeyBytes);
      if (this.privateKeySignerPrivateKey !== normalizedKey) {
        markVaultEnvelopeDirty();
        this.privateKeySignerPrivateKey = normalizedKey;
      }
      this.privateKeySigner = new NDKPrivateKeySigner(
        this.privateKeySignerPrivateKey
      );
      this.signerType = SignerType.PRIVATEKEY;
      this.setSigner(this.privateKeySigner);
      const publicKeyHex = getPublicKey(privateKeyBytes);
      this.setPubkey(publicKeyHex);
    },
    resetPrivateKeySigner: async function () {
      if (this.privateKeySignerPrivateKey) {
        markVaultEnvelopeDirty();
        this.privateKeySignerPrivateKey = "";
      }
      await this.initWalletSeedPrivateKeySigner();
    },
    walletSeedGenerateKeyPair: async function () {
      if (isVaultLockedState()) {
        throw new Error(
          "Wallet is locked; unlock vault before deriving Nostr keys"
        );
      }
      const walletStore = useWalletStore();
      if (!walletStore.mnemonic || !walletStore.mnemonic.trim()) {
        throw new Error("Wallet mnemonic not initialized");
      }
      // Derive a domain-separated secp256k1 key via HKDF-SHA256 instead of raw seed truncation
      const sk = deriveDomainSeparatedSecp256k1Key(
        walletStore.seed,
        "cashu-nostr-seed-signer-v2"
      );
      const walletPublicKeyHex = getPublicKey(sk); // `pk` is a hex string
      const walletPrivateKeyHex = bytesToHex(sk);
      this.seedSignerPrivateKey = walletPrivateKeyHex;
      this.seedSignerPublicKey = walletPublicKeyHex;
      this.seedSigner = new NDKPrivateKeySigner(this.seedSignerPrivateKey);
    },
    initWalletSeedPrivateKeySigner: async function () {
      await this.walletSeedGenerateKeyPair();
      // TODO: remove duplicate privateKeysigner
      this.privateKeySigner = this.seedSigner;
      this.signerType = SignerType.SEED;
      this.setSigner(this.privateKeySigner);
      this.setPubkey(this.seedSignerPublicKey);
    },
    fetchEventsFromUser: async function () {
      const filter: NDKFilter = { kinds: [1], authors: [this.pubkey] };
      return await this.ndk.fetchEvents(filter);
    },

    sendNip04DirectMessage: async function (
      _recipient: string,
      _message: string
    ) {
      throw new Error(
        "NIP-04 direct messages are disabled due to unauthenticated AES-CBC encryption; use NIP-17 instead."
      );
    },
    subscribeToNip04DirectMessages: async function () {
      console.warn(
        "NIP-04 direct message subscriptions are disabled; use NIP-17 instead."
      );
    },
    sendNip17DirectMessageToNprofile: async function (
      nprofile: string,
      message: string
    ) {
      const MAX_NPROFILE_RELAYS = 5;
      const result = nip19.decode(nprofile.trim());
      if (result.type === "nprofile") {
        const pointer = result.data as ProfilePointer;
        if (
          typeof pointer?.pubkey !== "string" ||
          !/^[0-9a-f]{64}$/i.test(pointer.pubkey)
        ) {
          throw new Error("Invalid nprofile target");
        }
        const safeRelays = filterSafeWssRelayUrls(pointer.relays).slice(
          0,
          MAX_NPROFILE_RELAYS
        );
        await this.sendNip17DirectMessage(
          pointer.pubkey,
          message,
          safeRelays.length > 0 ? safeRelays : undefined
        );
        return;
      }
      if (result.type === "npub") {
        const pubkey = result.data as string;
        if (typeof pubkey !== "string" || !/^[0-9a-f]{64}$/i.test(pubkey)) {
          throw new Error("Invalid npub target");
        }
        await this.sendNip17DirectMessage(pubkey, message, undefined);
        return;
      }
      throw new Error("Invalid nprofile target");
    },
    randomTimeUpTo2DaysInThePast: function () {
      return Math.floor(Date.now() / 1000) - secureRandomInt(172800);
    },
    sendNip17DirectMessage: async function (
      recipient: string,
      message: string,
      relays?: string[]
    ) {
      await this.walletSeedGenerateKeyPair();
      const randomPrivateKey = generateSecretKey();
      const randomPublicKey = getPublicKey(randomPrivateKey);

      const dmEvent = new NDKEvent();
      dmEvent.kind = 14;
      dmEvent.content = message;
      dmEvent.tags = [["p", recipient]];
      dmEvent.created_at = Math.floor(Date.now() / 1000);
      dmEvent.pubkey = this.seedSignerPublicKey;
      dmEvent.id = dmEvent.getEventHash();
      const dmEventString = JSON.stringify(await dmEvent.toNostrEvent());

      const safeOwnRelays = filterSafeWssRelayUrls(this.relays);
      const seedNdk = createVerifiedNdk({
        signer: this.seedSigner,
        explicitRelayUrls: safeOwnRelays,
      });
      const sealEvent = new NDKEvent(seedNdk);
      sealEvent.kind = 13;
      sealEvent.content = nip44.v2.encrypt(
        dmEventString,
        nip44.v2.utils.getConversationKey(
          hexToBytes(this.seedSignerPrivateKey),
          recipient
        )
      );
      sealEvent.created_at = this.randomTimeUpTo2DaysInThePast();
      sealEvent.pubkey = this.seedSignerPublicKey;
      sealEvent.id = sealEvent.getEventHash();
      sealEvent.sig = await sealEvent.sign();
      const sealEventString = JSON.stringify(await sealEvent.toNostrEvent());

      const safeRelays = filterSafeWssRelayUrls(relays);
      const randomNdk = createVerifiedNdk({
        explicitRelayUrls: safeRelays.length > 0 ? safeRelays : safeOwnRelays,
        signer: new NDKPrivateKeySigner(bytesToHex(randomPrivateKey)),
      });
      const wrapEvent = new NDKEvent(randomNdk);
      wrapEvent.kind = 1059;
      wrapEvent.tags = [["p", recipient]];
      wrapEvent.content = nip44.v2.encrypt(
        sealEventString,
        nip44.v2.utils.getConversationKey(randomPrivateKey, recipient)
      );
      wrapEvent.created_at = this.randomTimeUpTo2DaysInThePast();
      wrapEvent.pubkey = randomPublicKey;
      wrapEvent.id = wrapEvent.getEventHash();
      wrapEvent.sig = await wrapEvent.sign();

      try {
        await Promise.race([
          Promise.resolve(randomNdk.connect()),
          new Promise((resolve) => setTimeout(resolve, 2000)),
        ]);
        const publishedRelays = await wrapEvent.publish();
        if (publishedRelays && publishedRelays.size === 0) {
          throw new Error("No relays accepted the NIP-17 event");
        }
      } catch (e) {
        console.error(e);
        notifyError("Could not publish NIP-17 event");
        throw e;
      } finally {
        try {
          for (const relay of randomNdk.pool?.relays?.values?.() ?? []) {
            relay.disconnect?.();
          }
        } catch {}
      }
    },
    stopNip17Subscription: function () {
      if (activeNip17Subscription) {
        try {
          activeNip17Subscription.stop();
        } catch {}
        activeNip17Subscription = null;
      }
    },
    subscribeToNip17DirectMessages: async function () {
      await this.walletSeedGenerateKeyPair();
      await this.initNdkReadOnly();
      this.stopNip17Subscription();

      if (!this.lastEventTimestamp) {
        this.lastEventTimestamp = Math.floor(Date.now() / 1000);
      }
      const since = this.lastEventTimestamp - 172800; // last 2 days
      console.log(
        `### Subscribing to NIP-17 direct messages to ${this.seedSignerPublicKey} since ${since}`
      );
      this.ndk.connect();
      const sub = this.ndk.subscribe(
        {
          kinds: [1059 as NDKKind],
          "#p": [this.seedSignerPublicKey],
          since: since,
        } as NDKFilter,
        { closeOnEose: false, groupable: false }
      );
      activeNip17Subscription = sub;

      sub.on("event", (wrapEvent: NDKEvent) => {
        const nowSec = Math.floor(Date.now() / 1000);
        if (
          !wrapEvent.id ||
          wrapEvent.kind !== 1059 ||
          wrapEvent.tagValue("p") !== this.seedSignerPublicKey ||
          !isNip17WrapTimestampValid(wrapEvent.created_at, nowSec) ||
          !verifyNdkEventSignature(wrapEvent)
        ) {
          console.warn(
            "Rejected NIP-17 wrap event with invalid signature, timestamp, or target"
          );
          return;
        }
        if (
          inFlightNip17EventIds.has(wrapEvent.id) ||
          this.nip17EventIdsWeHaveSeen.find((e) => e.id === wrapEvent.id)
        ) {
          return;
        }
        inFlightNip17EventIds.add(wrapEvent.id);
        let dmEvent: NDKEvent;
        let content: string;
        try {
          const wappedContent = nip44.v2.decrypt(
            wrapEvent.content,
            nip44.v2.utils.getConversationKey(
              hexToBytes(this.seedSignerPrivateKey),
              wrapEvent.pubkey
            )
          );
          const sealEvent = JSON.parse(wappedContent) as NostrEvent;
          // NIP-59 / NIP-17 verification: verify kind-13 seal signature with clean field reconstruction
          if (
            !sealEvent ||
            sealEvent.kind !== 13 ||
            typeof sealEvent.pubkey !== "string" ||
            typeof sealEvent.sig !== "string" ||
            !verifyNdkEventSignature(sealEvent)
          ) {
            console.warn("Rejected NIP-17 message with invalid seal event");
            return;
          }
          const dmEventString = nip44.v2.decrypt(
            sealEvent.content,
            nip44.v2.utils.getConversationKey(
              hexToBytes(this.seedSignerPrivateKey),
              sealEvent.pubkey
            )
          );
          dmEvent = JSON.parse(dmEventString) as NDKEvent;
          const hasOurRecipientTag =
            Array.isArray(dmEvent?.tags) &&
            dmEvent.tags.some(
              (tag) =>
                Array.isArray(tag) &&
                tag[0] === "p" &&
                tag[1] === this.seedSignerPublicKey
            );
          // NIP-17 verification: rumor must be kind 14, match authenticated seal pubkey, and address us
          if (
            !dmEvent ||
            dmEvent.kind !== 14 ||
            dmEvent.pubkey !== sealEvent.pubkey ||
            typeof dmEvent.content !== "string" ||
            !hasOurRecipientTag
          ) {
            console.warn(
              "Rejected NIP-17 message with mismatched rumor author, target, or kind"
            );
            return;
          }
          content = dmEvent.content;
          console.log("### NIP-17 DM from", dmEvent.pubkey);
        } catch (e) {
          console.error(e);
          return;
        } finally {
          inFlightNip17EventIds.delete(wrapEvent.id);
        }

        // Persist seen event ID only after full cryptographic verification and cap size
        const eventLog = {
          id: wrapEvent.id,
          created_at: wrapEvent.created_at ?? nowSec,
        } as NostrEventLog;
        const tenDaysAgo = nowSec - NIP17_REPLAY_WINDOW_SECONDS;
        const filtered = this.nip17EventIdsWeHaveSeen.filter(
          (e) => e.created_at > tenDaysAgo
        );
        filtered.push(eventLog);
        this.nip17EventIdsWeHaveSeen =
          filtered.length > MAX_SEEN_NIP17_EVENTS
            ? filtered.slice(filtered.length - MAX_SEEN_NIP17_EVENTS)
            : filtered;

        this.lastEventTimestamp = nowSec;
        // Serialize DM processing to prevent concurrent DMs from racing over shared receive dialog state
        nip17ParseQueue = nip17ParseQueue
          .then(() => this.parseMessageForEcash(content))
          .catch((error) => {
            console.error("Failed to parse NIP-17 message for ecash:", error);
          });
      });
    },
    parseMessageForEcash: async function (message: string) {
      if (isVaultLockedState()) {
        return;
      }
      const MAX_DM_MESSAGE_LENGTH = 512 * 1024;
      const MAX_DM_TOKEN_LENGTH = 256 * 1024;
      const MAX_DM_TOKENS = 10;
      if (typeof message !== "string" || !message.length) {
        return;
      }
      if (message.length > MAX_DM_MESSAGE_LENGTH) {
        console.warn("Ignored oversized NIP-17 message");
        return;
      }
      // first check if the message is a NUT-18 payment payload
      try {
        const payload = PaymentRequest.decodePayload(message);
        if (payload) {
          assertSafeHttpsUrl(payload.mint, {
            allowLocalHttp: true,
            allowOnionHttp: true,
          });
          if (!Array.isArray(payload.proofs) || payload.proofs.length === 0) {
            return;
          }
          const receiveStore = useReceiveTokensStore();
          const prStore = usePRStore();
          const sendTokensStore = useSendTokensStore();
          const tokensStore = useTokensStore();
          const proofs = payload.proofs;
          const mint = payload.mint;
          const unit = payload.unit;
          const token = {
            proofs: normalizeProofAmounts(proofs),
            mint: mint,
            unit: unit,
          } as Token;

          const tokenStr = getEncodedToken(token);
          if (tokenStr.length > MAX_DM_TOKEN_LENGTH) {
            return;
          }

          const tokenInHistory = tokensStore.tokenAlreadyInHistory(tokenStr);
          if (tokenInHistory && tokenInHistory.amount > 0) {
            console.log("### incoming token already in history");
            return;
          }
          const knowThisMint = receiveStore.knowThisMintOfTokenJson(token);
          // Only auto-receive payments that match one of our stored payment requests
          // to prevent unsolicited zero-click mint redemption/probing.
          const ours = prStore.ourPaymentRequests.some(
            (r) => r.id === payload.id
          );
          const satisfied =
            knowThisMint &&
            ours &&
            (await prStore.paymentSatisfiesRequest(payload));
          if (isVaultLockedState()) {
            return;
          }
          if (ours && knowThisMint && !satisfied) {
            notifyWarning("Payment does not match the request");
          }
          const registerOnRequest = ours && satisfied;
          if (prStore.receivePaymentRequestsAutomatically && satisfied) {
            const historyId = await this.addPendingTokenToHistory(
              tokenStr,
              false,
              payload.id
            );
            if (isVaultLockedState()) {
              return;
            }
            // Pass tokenStr directly with requireKnownMint so a concurrent DM
            // mutating receiveData.tokensBase64 cannot hijack auto-receive.
            const success = await receiveStore.receiveIfDecodes(tokenStr, {
              requireKnownMint: true,
            });
            if (isVaultLockedState()) {
              return;
            }
            if (success) {
              try {
                if (historyId && registerOnRequest) {
                  prStore.registerIncomingPaymentForRequest(
                    payload.id ?? "",
                    historyId
                  );
                }
              } catch (e) {
                console.error("Failed to register incoming payment to PR:", e);
              }
              sendTokensStore.showSendTokens = false;
              prStore.showPRDialog = false;
            } else {
              receiveStore.receiveData.tokensBase64 = tokenStr;
              notifyWarning("Could not receive incoming payment");
            }
          } else {
            const historyId = await this.addPendingTokenToHistory(
              tokenStr,
              false,
              registerOnRequest ? payload.id : undefined
            );
            if (isVaultLockedState()) {
              return;
            }
            try {
              if (historyId && registerOnRequest) {
                prStore.registerIncomingPaymentForRequest(
                  payload.id ?? "",
                  historyId
                );
              }
            } catch (e) {
              console.error("Failed to register incoming payment to PR:", e);
            }
            if (ours) {
              sendTokensStore.showSendTokens = false;
              prStore.showPRDialog = false;
            }
            receiveStore.receiveData.tokensBase64 = tokenStr;
            receiveStore.showReceiveTokens = true;
          }
          return;
        }
      } catch {
        // Not a NUT-18 payment payload; fall through to scan for plain cashu tokens
      }

      const receiveStore = useReceiveTokensStore();
      const words = message.split(/\s+/);
      const tokens = words
        .filter((word) => {
          return (
            (word.startsWith("cashuA") || word.startsWith("cashuB")) &&
            word.length <= MAX_DM_TOKEN_LENGTH
          );
        })
        .slice(0, MAX_DM_TOKENS);
      const tokensStore = useTokensStore();
      let unsavedToken: string | undefined;
      for (const tokenStr of tokens) {
        if (isVaultLockedState()) {
          return;
        }
        let decodedMeta;
        try {
          decodedMeta = token.decodeMeta(tokenStr);
          if (!decodedMeta) continue;
          const tokenMint = token.getMint(decodedMeta);
          assertSafeHttpsUrl(tokenMint, {
            allowLocalHttp: true,
            allowOnionHttp: true,
          });
        } catch {
          continue;
        }
        receiveStore.receiveData.tokensBase64 = tokenStr;
        receiveStore.showReceiveTokens = true;
        try {
          await this.addPendingTokenToHistory(tokenStr);
        } catch {
          continue;
        }
        if (isVaultLockedState()) {
          return;
        }
        // A token whose save failed is not in history (it was rolled back).
        if (!unsavedToken && !tokensStore.tokenAlreadyInHistory(tokenStr)) {
          unsavedToken = tokenStr;
        }
      }
      // A later token in the message may have replaced the view of one that
      // could not be saved; show that one again so it stays reachable.
      if (unsavedToken && !isVaultLockedState()) {
        receiveStore.receiveData.tokensBase64 = unsavedToken;
        receiveStore.showReceiveTokens = true;
      }
    },
    addPendingTokenToHistory: async function (
      tokenStr: string,
      verbose = true,
      paymentRequestId?: string
    ): Promise<string | undefined> {
      const receiveStore = useReceiveTokensStore();
      const tokensStore = useTokensStore();
      if (tokensStore.tokenAlreadyInHistory(tokenStr)) {
        notifySuccess("Ecash already in history");
        receiveStore.showReceiveTokens = false;
        return undefined;
      }
      const decodedToken = token.decodeMeta(tokenStr);
      if (decodedToken == undefined) {
        throw Error("could not decode token");
      }
      const mintUrl = token.getMint(decodedToken);
      assertSafeHttpsUrl(mintUrl, {
        allowLocalHttp: true,
        allowOnionHttp: true,
      });
      let id: string;
      try {
        id = await tokensStore.addPendingToken({
          amount: decodedToken.amount,
          token: tokenStr,
          mint: mintUrl,
          unit: token.getUnit(decodedToken),
          paymentRequestId,
        });
      } catch (error: any) {
        // Keep the incoming token reachable (receive dialog / auto-receive)
        // even though it could not be saved to history.
        notifyApiError(
          error,
          i18n.global.t("wallet.notifications.history_save_failed")
        );
        return undefined;
      }
      // Overlapping messages share the receive dialog: close it only if it
      // still shows this token, not one a later message opened meanwhile.
      if (receiveStore.receiveData.tokensBase64 === tokenStr) {
        receiveStore.showReceiveTokens = false;
      }
      // show success notification
      if (verbose) {
        notifySuccess("Ecash added to history.");
      }
      return id;
    },
  },
});
