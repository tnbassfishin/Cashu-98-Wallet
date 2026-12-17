import { defineStore } from "pinia";
import { useLocalStorage } from "@vueuse/core";
import { generateSecretKey, getPublicKey, nip19 } from "nostr-tools";
import { bytesToHex } from "@noble/hashes/utils.js"; // already an installed dependency
import { WalletProof } from "stores/mints";
import token from "src/js/token";
import {
  isValidCompressedSecp256k1Pubkey,
  isValidSecp256k1PrivateKey,
} from "src/js/crypto-utils";
import { promptSecret } from "src/js/secret-prompt";
import { isVaultLockedState, markVaultEnvelopeDirty } from "./vaultState";
import {
  Amount,
  verifyP2PKSpendingConditions,
  type Proof,
} from "@cashu/cashu-ts";

type P2PKKey = {
  publicKey: string;
  privateKey: string;
  used: boolean;
  usedCount: number;
};

// Keys are stored as "02" + x-only nostr keys and NUT-11 signatures are x-only, so match on x.
const xOnly = (key: unknown) =>
  typeof key === "string" && /^0[23][0-9a-f]{64}$/i.test(key)
    ? key.slice(2).toLowerCase()
    : "";
const sameXOnlyKey = (a: unknown, b: unknown) =>
  xOnly(a) !== "" && xOnly(a) === xOnly(b);

// Whether a proof's own witness already meets its P2PK lock.
const witnessSatisfiesLock = (secret: string, witness: Proof["witness"]) => {
  if (!witness) return false;
  try {
    return verifyP2PKSpendingConditions({
      id: "",
      amount: Amount.zero(),
      C: "",
      secret,
      witness,
    }).success;
  } catch {
    return false;
  }
};

export const useP2PKStore = defineStore("p2pk", {
  state: () => ({
    p2pkKeys: useLocalStorage<P2PKKey[]>("cashu.P2PKKeys", [], {
      listenToStorageChanges: false,
      writeDefaults: false,
    }),
    showP2PkButtonInDrawer: useLocalStorage<boolean>(
      "cashu.p2pk.showP2PkButtonInDrawer",
      false
    ),
    showP2PKDialog: false,
    showP2PKData: {} as P2PKKey,
  }),
  getters: {},
  actions: {
    findKey: function (pubkey: string) {
      return this.p2pkKeys.find((m) => sameXOnlyKey(m.publicKey, pubkey));
    },
    haveThisKey: function (key: string) {
      return !!this.findKey(key);
    },
    maybeConvertNpub: function (key: string) {
      // Check and convert npub to P2PK
      if (key && key.startsWith("npub1")) {
        const { type, data } = nip19.decode(key);
        if (type === "npub" && data.length === 64) {
          key = "02" + data;
        }
      }
      return key;
    },
    isValidPubkey: function (key: string) {
      try {
        key = this.maybeConvertNpub(key);
      } catch {
        return false;
      }
      return isValidCompressedSecp256k1Pubkey(key);
    },
    setPrivateKeyUsed: function (key: string | string[]) {
      const keysToMark = Array.isArray(key) ? key : [key];
      for (const candidate of keysToMark) {
        if (!candidate) continue;
        const thisKeys = this.p2pkKeys.filter((k) => k.privateKey == candidate);
        if (thisKeys.length) {
          markVaultEnvelopeDirty();
          thisKeys[0].used = true;
          thisKeys[0].usedCount += 1;
        }
      }
    },
    showKeyDetails: function (key: string) {
      const thisKeys = this.p2pkKeys.filter((k) => k.publicKey == key);
      if (thisKeys.length) {
        // Never expose privateKey in dialog UI state (P2PKDialog only renders publicKey/used)
        this.showP2PKData = {
          publicKey: thisKeys[0].publicKey,
          privateKey: "",
          used: thisKeys[0].used,
          usedCount: thisKeys[0].usedCount,
        };
        this.showP2PKDialog = true;
      }
    },
    showLastKey: function () {
      if (this.p2pkKeys.length) {
        const last = this.p2pkKeys[this.p2pkKeys.length - 1];
        this.showP2PKData = {
          publicKey: last.publicKey,
          privateKey: "",
          used: last.used,
          usedCount: last.usedCount,
        };
        this.showP2PKDialog = true;
      }
    },
    importNsec: async function (providedNsec?: string) {
      const nsec =
        typeof providedNsec === "string"
          ? providedNsec
          : await promptSecret({
              title: "Import P2PK Key",
              message: "Enter your nsec private key.",
              label: "nsec1...",
              minLength: 1,
            });
      if (!nsec || isVaultLockedState() || !nsec.trim().startsWith("nsec1")) {
        console.log("input was not an nsec");
        return;
      }
      let decoded;
      try {
        decoded = nip19.decode(nsec.trim());
      } catch {
        console.log("invalid nsec encoding");
        return;
      }
      if (
        decoded.type !== "nsec" ||
        !(decoded.data instanceof Uint8Array) ||
        !isValidSecp256k1PrivateKey(decoded.data)
      ) {
        console.log("input was not an nsec");
        return;
      }
      const sk = decoded.data; // `sk` is a Uint8Array
      const pk = "02" + getPublicKey(sk); // `pk` is a hex string
      const skHex = bytesToHex(sk);
      if (this.haveThisKey(pk)) {
        console.log("nsec already exists in p2pk keystore");
        return;
      }
      const keyPair: P2PKKey = {
        publicKey: pk,
        privateKey: skHex,
        used: false,
        usedCount: 0,
      };
      markVaultEnvelopeDirty();
      this.p2pkKeys = this.p2pkKeys.concat(keyPair);
    },
    generateKeypair: function () {
      const sk = generateSecretKey(); // `sk` is a Uint8Array
      const pk = "02" + getPublicKey(sk); // `pk` is a hex string
      const skHex = bytesToHex(sk);
      const keyPair: P2PKKey = {
        publicKey: pk,
        privateKey: skHex,
        used: false,
        usedCount: 0,
      };
      markVaultEnvelopeDirty();
      this.p2pkKeys = this.p2pkKeys.concat(keyPair);
    },
    getSecretP2PKPubkey: function (
      secret: string,
      witness?: Proof["witness"]
    ): string {
      try {
        const secretObject = JSON.parse(secret);
        if (
          !Array.isArray(secretObject) ||
          secretObject[0] != "P2PK" ||
          !secretObject[1] ||
          typeof secretObject[1] !== "object" ||
          secretObject[1]["data"] == undefined ||
          secretObject[1]["data"] === ""
        ) {
          console.log("not p2pk locked");
          return ""; // not p2pk locked
        }
        // Fail closed: a malformed non-string P2PK data field stays locked and not ours
        if (typeof secretObject[1]["data"] !== "string") {
          return String(secretObject[1]["data"]);
        }
        // Get all the p2pk secret data
        const now = Math.floor(Date.now() / 1000); // unix TS
        const { data, tags } = secretObject[1];
        const safeTags = Array.isArray(tags)
          ? tags.filter((tag: unknown) => Array.isArray(tag))
          : [];
        const locktimeTags = safeTags.filter((tag) => tag[0] === "locktime");
        // Fail closed on duplicate locktime tags to avoid parser ambiguity with mints
        if (locktimeTags.length > 1) {
          return data;
        }
        const locktimeTag = locktimeTags[0];
        let locktime = Infinity; // Permanent lock if not set
        if (locktimeTag) {
          const rawLocktime = String(locktimeTag[1] ?? "").trim();
          // Fail closed: malformed non-integer locktime must NOT be treated as expired
          if (/^\d+$/.test(rawLocktime)) {
            locktime = Number(rawLocktime);
          } else {
            return data;
          }
        }
        const refundTag = safeTags.find((tag) => tag[0] === "refund");
        const refundKeys =
          refundTag && refundTag.length > 1 ? refundTag.slice(1) : [];
        const pubkeysTag = safeTags.find((tag) => tag[0] === "pubkeys");
        const pubkeys =
          pubkeysTag && pubkeysTag.length > 1 ? pubkeysTag.slice(1) : [];
        const nSigsTags = safeTags.filter((tag) => tag[0] === "n_sigs");
        if (nSigsTags.length > 1) {
          return data;
        }
        const n_sigsTag = nSigsTags[0];
        if (n_sigsTag) {
          const rawNSigs = String(n_sigsTag[1] ?? "").trim();
          if (!/^\d+$/.test(rawNSigs) || parseInt(rawNSigs, 10) < 1) {
            return data;
          }
        }
        const parsedNSigs =
          n_sigsTag && /^\d+$/.test(String(n_sigsTag[1] ?? "").trim())
            ? parseInt(String(n_sigsTag[1]).trim(), 10)
            : undefined;
        const n_sigs =
          parsedNSigs !== undefined && Number.isSafeInteger(parsedNSigs)
            ? parsedNSigs
            : undefined;
        // First owned additional 'pubkeys' match if multisig ('n_sigs'),
        // otherwise the main key ('data')
        const mainKey = () => {
          if (n_sigs && n_sigs >= 1) {
            for (const pk of pubkeys) {
              if (this.haveThisKey(pk)) return pk;
            }
          }
          return data; // Main lock key (shows locked state)
        };
        if (locktime > now) {
          console.log("p2pk token - locktime is active");
          return mainKey();
        }
        // If locktime expired, return first owned 'refund' key match, then an
        // owned main key (still valid per NUT-11), or just the first refund
        // key to show token is locked
        if (refundKeys.length > 0) {
          console.log("p2pk token - locked to refund keys");
          for (const pk of refundKeys) {
            if (this.haveThisKey(pk)) return pk;
          }
          const main = mainKey();
          return this.haveThisKey(main) &&
            !witnessSatisfiesLock(secret, witness)
            ? main
            : refundKeys[0];
        }
        console.log("p2pk token - lock has expired");
      } catch {}
      return ""; // Token is not locked / secret is not P2PK
    },
    isLocked: function (proofs: WalletProof[]) {
      const secrets = proofs.map((p) => p.secret);
      for (const secret of secrets) {
        try {
          if (this.getSecretP2PKPubkey(secret)) {
            return true;
          }
          const parsed = JSON.parse(secret);
          if (
            Array.isArray(parsed) &&
            parsed[0] === "HTLC" &&
            parsed[1] &&
            typeof parsed[1] === "object" &&
            typeof parsed[1].data === "string" &&
            parsed[1].data.length > 0
          ) {
            return true;
          }
        } catch {}
      }
      return false;
    },
    isLockedToUs: function (proofs: WalletProof[]) {
      let sawLockedProof = false;
      for (const proof of proofs) {
        try {
          const parsed = JSON.parse(proof.secret);
          if (Array.isArray(parsed) && parsed[0] === "HTLC") {
            return false;
          }
        } catch {}
        const pubkey = this.getSecretP2PKPubkey(proof.secret, proof.witness);
        if (pubkey) {
          sawLockedProof = true;
          if (!this.haveThisKey(pubkey)) {
            return false;
          }
          // Enforce multisig threshold (n_sigs > 1) on the primary spend path:
          // skip when locktime has expired and we are spending via an owned refund key.
          try {
            const secretObject = JSON.parse(proof.secret);
            if (
              Array.isArray(secretObject) &&
              secretObject[0] === "P2PK" &&
              secretObject[1]
            ) {
              const { data, tags } = secretObject[1];
              const safeTags = Array.isArray(tags)
                ? tags.filter((t: unknown) => Array.isArray(t))
                : [];
              const now = Math.floor(Date.now() / 1000);
              const locktimeTags = safeTags.filter(
                (t: any) => t[0] === "locktime"
              );
              if (locktimeTags.length > 1) {
                return false;
              }
              const locktimeTag = locktimeTags[0];
              const rawLocktime = locktimeTag
                ? String(locktimeTag[1] ?? "").trim()
                : "";
              const locktime = /^\d+$/.test(rawLocktime)
                ? Number(rawLocktime)
                : Infinity;
              const refundTag = safeTags.find((t: any) => t[0] === "refund");
              const refundKeys =
                refundTag && refundTag.length > 1 ? refundTag.slice(1) : [];
              const spendingViaExpiredRefund =
                locktime <= now &&
                refundKeys.some((rk: unknown) => sameXOnlyKey(rk, pubkey));

              if (spendingViaExpiredRefund) {
                const nSigsRefundTags = safeTags.filter(
                  (t: any) => t[0] === "n_sigs_refund"
                );
                if (nSigsRefundTags.length > 1) {
                  return false;
                }
                const nSigsRefundTag = nSigsRefundTags[0];
                let nSigsRefund = 1;
                if (nSigsRefundTag) {
                  const rawRefundNSigs = String(nSigsRefundTag[1] ?? "").trim();
                  if (!/^\d+$/.test(rawRefundNSigs)) {
                    return false;
                  }
                  nSigsRefund = parseInt(rawRefundNSigs, 10);
                  if (!Number.isSafeInteger(nSigsRefund) || nSigsRefund < 1) {
                    return false;
                  }
                }
                if (nSigsRefund > 1) {
                  const ownedRefundX = new Set<string>();
                  for (const rk of refundKeys) {
                    if (this.haveThisKey(rk)) {
                      ownedRefundX.add(xOnly(rk));
                    }
                  }
                  if (ownedRefundX.size < nSigsRefund) {
                    return false;
                  }
                }
              } else {
                const nSigsTags = safeTags.filter(
                  (t: any) => t[0] === "n_sigs"
                );
                if (nSigsTags.length > 1) {
                  return false;
                }
                const nSigsTag = nSigsTags[0];
                let nSigs = 1;
                if (nSigsTag) {
                  const rawNSigs = String(nSigsTag[1] ?? "").trim();
                  if (!/^\d+$/.test(rawNSigs)) {
                    return false;
                  }
                  nSigs = parseInt(rawNSigs, 10);
                  if (!Number.isSafeInteger(nSigs) || nSigs < 1) {
                    return false;
                  }
                }
                if (nSigs > 1) {
                  const pubkeysTag = safeTags.find(
                    (t: any) => t[0] === "pubkeys"
                  );
                  const candidates = [
                    data,
                    ...(pubkeysTag && pubkeysTag.length > 1
                      ? pubkeysTag.slice(1)
                      : []),
                  ];
                  const ownedDistinctX = new Set<string>();
                  for (const candidate of candidates) {
                    if (this.haveThisKey(candidate)) {
                      ownedDistinctX.add(xOnly(candidate));
                    }
                  }
                  if (ownedDistinctX.size < nSigs) {
                    return false;
                  }
                }
              }
            }
          } catch {
            return false;
          }
        }
      }
      return sawLockedProof;
    },
    getPrivateKeysForP2PKEncodedToken: async function (
      encodedToken: string,
      options: { allowUntrustedMintFetch?: boolean } = {}
    ): Promise<string[]> {
      const decodedToken = await token.decodeFull(encodedToken, options);
      if (!decodedToken) {
        return [];
      }
      const proofs = token.getProofs(decodedToken);
      if (!this.isLocked(proofs) || !this.isLockedToUs(proofs)) {
        return [];
      }

      const privkeys = new Set<string>();
      for (const proof of proofs) {
        const pubkey = this.getSecretP2PKPubkey(proof.secret, proof.witness);
        const primaryKey = pubkey ? this.findKey(pubkey) : undefined;
        if (primaryKey) privkeys.add(primaryKey.privateKey);

        try {
          const secretObject = JSON.parse(proof.secret);
          if (
            Array.isArray(secretObject) &&
            secretObject[0] === "P2PK" &&
            secretObject[1]
          ) {
            const { data, tags } = secretObject[1];
            const candidates: unknown[] = [data];
            if (Array.isArray(tags)) {
              for (const tag of tags) {
                if (
                  Array.isArray(tag) &&
                  (tag[0] === "pubkeys" || tag[0] === "refund") &&
                  tag.length > 1
                ) {
                  candidates.push(...tag.slice(1));
                }
              }
            }
            for (const candidate of candidates) {
              if (typeof candidate === "string") {
                const owned = this.findKey(candidate);
                if (owned) privkeys.add(owned.privateKey);
              }
            }
          }
        } catch {}
      }
      return Array.from(privkeys);
    },
    getPrivateKeyForP2PKEncodedToken: async function (
      encodedToken: string,
      options: { allowUntrustedMintFetch?: boolean } = {}
    ): Promise<string> {
      const keys = await this.getPrivateKeysForP2PKEncodedToken(
        encodedToken,
        options
      );
      return keys[0] ?? "";
    },
  },
});
