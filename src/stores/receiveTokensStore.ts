import { defineStore } from "pinia";
import { StoredMint, useMintsStore } from "./mints";
import { useUiStore } from "./ui";
import { useP2PKStore } from "./p2pk";
import { useWalletStore } from "./wallet";
import token from "src/js/token";
import { useTokensStore } from "./tokens";
import {
  notifyError,
  notifySuccess,
  notify,
  notifyWarning,
} from "../js/notify";
import { getDecodedTokenBinary, getEncodedToken } from "@cashu/cashu-ts";
import { useSwapStore } from "./swap";

export const MAX_NFC_TOKEN_BYTES = 256 * 1024;

export function extractCashuTokenFromNdefMessage(message: {
  records?: Array<{
    recordType?: string;
    mediaType?: string;
    data?: ArrayBufferView | ArrayBuffer;
  }>;
}): string {
  if (
    !message ||
    !Array.isArray(message.records) ||
    message.records.length === 0
  ) {
    throw new Error("Empty NFC message");
  }
  const record = message.records[0];
  if (!record || !record.data) {
    throw new Error("Empty NFC record");
  }
  const byteLength = record.data.byteLength;
  if (
    typeof byteLength !== "number" ||
    byteLength <= 0 ||
    byteLength > MAX_NFC_TOKEN_BYTES
  ) {
    throw new Error("NFC payload size is invalid or exceeds limit");
  }
  const recordType = record.recordType;
  let tokenStr = "";
  switch (recordType) {
    case "text": {
      const text = new TextDecoder().decode(record.data).trim();
      if (!text.startsWith("cashu")) {
        throw new Error("text does not contain a cashu token");
      }
      tokenStr = text;
      break;
    }
    case "url": {
      const url = new TextDecoder().decode(record.data);
      const i = url.indexOf("#token=cashu");
      if (i === -1) {
        throw new Error("URL does not contain a cashu token");
      }
      tokenStr = url
        .substring(i + 7)
        .split(/[&#\s]/)[0]
        .trim();
      if (!tokenStr.startsWith("cashu")) {
        throw new Error("URL does not contain a valid cashu token");
      }
      break;
    }
    case "mime": {
      if (record.mediaType !== "application/octet-stream") {
        throw new Error("binary data expected");
      }
      const data =
        record.data instanceof ArrayBuffer
          ? new Uint8Array(record.data)
          : new Uint8Array(
              record.data.buffer,
              record.data.byteOffset,
              record.data.byteLength
            );
      if (data.length < 4) {
        throw new Error("binary data does not contain a cashu token");
      }
      const prefix = String.fromCharCode(...data.slice(0, 4));
      if (prefix !== "craw") {
        throw new Error("binary data does not contain a cashu token");
      }
      const decoded = getDecodedTokenBinary(data);
      tokenStr = getEncodedToken(decoded);
      break;
    }
    default:
      throw new Error(`unsupported recordType ${recordType}`);
  }
  if (!tokenStr || !token.decodeMeta(tokenStr)) {
    throw new Error("NFC record does not contain a valid cashu token");
  }
  return tokenStr;
}

export const useReceiveTokensStore = defineStore("receiveTokensStore", {
  state: () => ({
    showReceiveTokens: false,
    watchClipboardPaste: false,
    receiveData: {
      tokensBase64: "",
      p2pkPrivateKey: "",
    },
    scanningCard: false,
  }),
  actions: {
    decodeToken: function (encodedToken: string) {
      let decodedToken = undefined;
      try {
        decodedToken = token.decodeMeta(encodedToken);
      } catch (error) {}
      return decodedToken;
    },
    knowThisMintOfTokenJson: function (tokenJson: {
      mint: string;
      proofs: unknown[];
    }) {
      const mintStore = useMintsStore();
      return mintStore.mints
        .map((m) => m.url)
        .includes(token.getMint(tokenJson));
    },
    receiveToken: async function (
      encodedToken: string,
      options?: { requireKnownMint?: boolean }
    ) {
      const mintStore = useMintsStore();
      const walletStore = useWalletStore();
      const receiveStore = useReceiveTokensStore();
      const uiStore = useUiStore();
      const tokenStr = encodedToken || receiveStore.receiveData.tokensBase64;
      const requireKnownMint = Boolean(options?.requireKnownMint);

      if (!tokenStr || tokenStr.length == 0) {
        throw new Error("no tokens provided.");
      }

      if (requireKnownMint) {
        const meta = this.decodeToken(tokenStr);
        if (!meta || !this.knowThisMintOfTokenJson(meta)) {
          throw new Error(
            "Refused automatic receive from untrusted or unknown mint."
          );
        }
      }

      // Resolve P2PK private key(s) locally instead of storing them in shared mutable state
      // across async operations (prevents TOCTOU races and supports multisig P2PK tokens).
      const p2pkPrivateKeys =
        await useP2PKStore().getPrivateKeysForP2PKEncodedToken(tokenStr, {
          allowUntrustedMintFetch: !requireKnownMint,
        });
      const p2pkPrivateKey: string | string[] =
        p2pkPrivateKeys.length > 1 ? p2pkPrivateKeys : p2pkPrivateKeys[0] ?? "";
      receiveStore.receiveData.p2pkPrivateKey = "";

      const tokenJson = await token.decodeFull(tokenStr, {
        allowUntrustedMintFetch: !requireKnownMint,
      });
      if (tokenJson == undefined) {
        throw new Error("no tokens provided.");
      }
      // check if we have all mints
      if (!this.knowThisMintOfTokenJson(tokenJson)) {
        if (requireKnownMint) {
          throw new Error(
            "Refused automatic receive from untrusted or unknown mint."
          );
        }
        // add the mint
        await mintStore.addMint({ url: token.getMint(tokenJson) });
      }
      // redeem the exact token and P2PK key passed in
      await walletStore.redeem(tokenStr, p2pkPrivateKey);
      if (receiveStore.receiveData.tokensBase64 === tokenStr) {
        receiveStore.showReceiveTokens = false;
      }
      uiStore.closeDialogs();
    },
    receiveIfDecodes: async function (
      encodedToken?: string,
      options?: { requireKnownMint?: boolean }
    ) {
      try {
        const targetToken =
          typeof encodedToken === "string"
            ? encodedToken
            : this.receiveData.tokensBase64;
        const decodedToken = this.decodeToken(targetToken);
        if (decodedToken) {
          if (
            options?.requireKnownMint &&
            !this.knowThisMintOfTokenJson(decodedToken)
          ) {
            return false;
          }
          await this.receiveToken(targetToken, options);
          return true;
        }
        return false;
      } catch (error) {
        console.error(error);
        return false;
      }
    },
    meltTokenToMint: async function (encodedToken: string, mint: StoredMint) {
      const receiveStore = useReceiveTokensStore();
      const mintStore = useMintsStore();
      const uiStore = useUiStore();
      const tokenJson = await token.decodeFull(encodedToken, {
        allowUntrustedMintFetch: true,
      });
      if (tokenJson == undefined) {
        throw new Error("no tokens provided.");
      }
      // check if we have all mints
      if (!this.knowThisMintOfTokenJson(tokenJson)) {
        // add the mint
        await mintStore.addMint({ url: token.getMint(tokenJson) });
      }
      const swapped = await useSwapStore().meltProofsToMint(tokenJson, mint);
      if (!swapped) {
        throw new Error("Swap to selected mint failed");
      }
      receiveStore.showReceiveTokens = false;
      uiStore.closeDialogs();
    },
    pasteToParseDialog: async function (verbose = false) {
      const text = await useUiStore().pasteFromClipboard();
      if (this.decodeToken(text)) {
        const tokensStore = useTokensStore();
        const historyToken = tokensStore.tokenAlreadyInHistory(text);

        if (
          historyToken &&
          (historyToken.amount > 0 || historyToken.status === "paid")
        ) {
          if (verbose) notify("Token already in history.");
          return false;
        }
        this.receiveData.tokensBase64 = text;
        return true;
      } else {
        // notifyWarning("Invalid token");
        return false;
      }
    },
    toggleScanner: function () {
      const receiveStore = useReceiveTokensStore();
      const tokenStore = useTokensStore();
      const uiStore = useUiStore();
      if (this.scanningCard === false) {
        try {
          this.ndef = new window.NDEFReader();
          this.controller = new AbortController();
          const signal = this.controller.signal;
          this.ndef
            .scan({ signal })
            .then(() => {
              console.log("> Scan started");

              this.ndef.addEventListener("readingerror", () => {
                console.error("Cannot read data from the NFC tag.");
                notifyError("Cannot read data from the NFC tag.");
                this.controller.abort();
                this.scanningCard = false;
              });

              this.ndef.addEventListener(
                "reading",
                ({ message, serialNumber }) => {
                  try {
                    const tokenStr = extractCashuTokenFromNdefMessage(message);
                    const historyToken =
                      tokenStore.tokenAlreadyInHistory(tokenStr);
                    if (!historyToken || historyToken.status === "pending") {
                      receiveStore.receiveData.tokensBase64 = tokenStr;
                      receiveStore.showReceiveTokens = true;
                      uiStore.closeDialogs();
                    } else {
                      notify("Token already in history.");
                    }
                  } catch (err) {
                    console.error(`Something went wrong! ${err}`);
                    notifyError(`Something went wrong! ${err}`);
                  }
                  this.controller.abort();
                  this.scanningCard = false;
                }
              );
              this.scanningCard = true;
            })
            .catch((error) => {
              console.error(`Scan error: ${error.message}`);
              notifyError(`Scan error: ${error.message}`);
            });
        } catch (error) {
          console.error(`NFC error: ${error.message}`);
          notifyError(`NFC error: ${error.message}`);
        }
      } else {
        this.controller.abort();
        this.scanningCard = false;
      }
    },
  },
});
