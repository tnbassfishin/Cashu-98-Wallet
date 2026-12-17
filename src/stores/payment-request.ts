import { defineStore } from "pinia";
import {
  Amount,
  type AmountLike,
  decodePaymentRequest,
  normalizeProofAmounts,
  PaymentRequest,
  type NUT10Option,
  type PaymentRequestPayload,
  PaymentRequestTransport,
  PaymentRequestTransportType,
} from "@cashu/cashu-ts";
import { MintClass, useMintsStore } from "./mints";
import { useSendTokensStore } from "./sendTokensStore";
import { useNostrStore } from "./nostr";
import { useTokensStore } from "./tokens";
import { useWalletStore } from "./wallet";
import { useP2PKStore } from "./p2pk";
import type { HistoryToken } from "./tokens";
import token from "src/js/token";
import { notifySuccess, notifyWarning } from "src/js/notify";
import { useLocalStorage } from "@vueuse/core";
import { v4 as uuidv4 } from "uuid";
import { nip19 } from "nostr-tools";
import { assertSafeHttpsUrl } from "src/js/url-validation";

// Returns the hex pubkey of a nostr nprofile/npub transport target, if any.
function nostrTargetPubkey(target: string): string | undefined {
  try {
    const decoded = nip19.decode(target);
    if (decoded.type === "nprofile") return decoded.data.pubkey;
    if (decoded.type === "npub") return decoded.data;
  } catch (e) {
    // not a nostr identifier
  }
  return undefined;
}

// A request belongs to this wallet only if it delivers to our own nostr key.
export function isOwnPaymentRequest(
  request: Pick<PaymentRequest, "transport">,
  ownPubkey: string
): boolean {
  if (!ownPubkey) return false;
  return (
    !!request.transport?.length &&
    request.transport.every(
      (t) =>
        t.type === PaymentRequestTransportType.NOSTR &&
        nostrTargetPubkey(t.target) === ownPubkey
    )
  );
}

// Request fields used by the UI and delivery; history stores these as plain data.
export type PaymentRequestData = Pick<
  PaymentRequest,
  | "transport"
  | "id"
  | "unit"
  | "mints"
  | "description"
  | "singleUse"
  | "nut10"
  | "mintsPreferred"
> & {
  amount?: AmountLike;
  supportedMethods?: Array<{ method: string; fee?: AmountLike }>;
};

export function toPaymentRequest(data: PaymentRequestData): PaymentRequest {
  return new PaymentRequest(
    data.transport,
    data.id,
    data.amount,
    data.unit,
    data.mints,
    data.description,
    data.singleUse,
    data.nut10,
    data.mintsPreferred,
    data.supportedMethods
  );
}

export type OurPaymentRequest = {
  id: string; // UUID from PaymentRequest
  encoded: string;
  unit?: string;
  mints?: string[];
  memo?: string;
  createdAt: string;
  receivedPaymentIds: string[]; // HistoryToken ids mapped to this PR
};

export const usePRStore = defineStore("payment-request", {
  state: () => ({
    showPRDialog: false,
    showPRKData: "" as string,
    enablePaymentRequest: useLocalStorage<boolean>("cashu.pr.enable", true),
    receivePaymentRequestsAutomatically: useLocalStorage<boolean>(
      "cashu.pr.receive",
      false
    ),
    ourPaymentRequests: useLocalStorage<OurPaymentRequest[]>(
      "cashu.pr.ours",
      []
    ),
    selectedPRIndex: useLocalStorage<number>("cashu.pr.selected_index", 0),
  }),
  getters: {
    currentPaymentRequest(state): OurPaymentRequest | undefined {
      if (!state.ourPaymentRequests.length) return undefined;
      const idx = Math.min(
        Math.max(0, state.selectedPRIndex ?? 0),
        state.ourPaymentRequests.length - 1
      );
      return state.ourPaymentRequests[idx];
    },
  },
  actions: {
    newPaymentRequest(
      amount?: number,
      memo?: string,
      mintUrl?: string,
      forceNew: boolean = false,
      lock: boolean = false,
      unit?: string
    ) {
      this.pruneForeignRequests();
      // If not forcing a new request and we already have at least one,
      // do not auto-create a new one; just show the currently selected.
      if (!forceNew && this.ourPaymentRequests.length > 0) {
        const current =
          this.currentPaymentRequest || this.ourPaymentRequests[0];
        this.showPRKData = current.encoded;
        return;
      }
      this.showPRKData = this.createPaymentRequest(
        amount,
        memo,
        mintUrl,
        lock,
        unit
      );
    },
    // Updates the shown request in place unless it has been paid, then a new one is added.
    updatePaymentRequest(
      amount?: number,
      memo?: string,
      mintUrl?: string,
      lock: boolean = false,
      unit?: string
    ) {
      const current = this.currentPaymentRequest;
      // An unpaid request keeps its id, so a payment of its old terms is still checked.
      const id =
        current?.receivedPaymentIds.length === 0 ? current.id : undefined;
      this.showPRKData = this.createPaymentRequest(
        amount,
        memo,
        mintUrl,
        lock,
        unit,
        id
      );
    },
    // Payments to a deleted request stay in history and are still received.
    deletePaymentRequest(id: string) {
      const shownId = this.currentPaymentRequest?.id;
      this.ourPaymentRequests = this.ourPaymentRequests.filter(
        (r) => r.id !== id
      );
      if (!this.ourPaymentRequests.length) {
        this.createPaymentRequest();
        return;
      }
      const shownIdx = this.ourPaymentRequests.findIndex(
        (r) => r.id === shownId
      );
      this.selectedPRIndex =
        shownIdx >= 0
          ? shownIdx
          : Math.min(this.selectedPRIndex, this.ourPaymentRequests.length - 1);
      this.showPRKData = this.currentPaymentRequest?.encoded ?? "";
    },
    // The unit defaults to the wallet's active unit.
    createPaymentRequest: function (
      amount?: number,
      memo?: string,
      mintUrl?: string,
      lock: boolean = false,
      unit?: string,
      id?: string
    ) {
      const nostrStore = useNostrStore();
      const mintStore = useMintsStore();
      const tags = [["n", "17"]];
      const transport = [
        {
          type: PaymentRequestTransportType.NOSTR,
          target: nostrStore.seedSignerNprofile,
          tags: tags,
        },
      ] as PaymentRequestTransport[];
      const uuid = id ?? uuidv4().split("-")[0];
      // Lock payments to this wallet's newest P2PK key (NUT-11)
      let nut10: NUT10Option | undefined;
      if (lock) {
        const p2pkStore = useP2PKStore();
        if (!p2pkStore.p2pkKeys.length) p2pkStore.generateKeypair();
        const key = p2pkStore.p2pkKeys[p2pkStore.p2pkKeys.length - 1];
        nut10 = { kind: "P2PK", data: key.publicKey, tags: [] };
      }
      const paymentRequest = new PaymentRequest(
        transport,
        uuid,
        amount,
        unit ?? mintStore.activeUnit,
        mintUrl?.length ? [mintUrl] : undefined,
        memo || undefined,
        false,
        nut10
      );
      const encoded = paymentRequest.toEncodedRequest();
      this.ensureStoredRequest(paymentRequest, encoded, memo);
      this.showPRKData = encoded;
      return encoded;
    },
    ensureStoredRequest(
      request: PaymentRequest,
      encoded: string,
      memo?: string
    ) {
      // PaymentRequest.id is optional in v4; we key OurPaymentRequest by id,
      // so a request without one can't be tracked.
      if (!request.id) return;
      // Only ever store requests that pay to this wallet.
      if (!isOwnPaymentRequest(request, useNostrStore().seedSignerPublicKey)) {
        return;
      }
      const existIdx = this.ourPaymentRequests.findIndex(
        (r) => r.id === request.id
      );
      const entry: OurPaymentRequest = {
        id: request.id,
        encoded,
        unit: request.unit,
        mints: request.mints,
        memo,
        createdAt: new Date().toISOString(),
        receivedPaymentIds: [],
      };
      if (existIdx >= 0) {
        // Update encoded/memo/unit/mints in case changed
        this.ourPaymentRequests[existIdx] = {
          ...this.ourPaymentRequests[existIdx],
          ...entry,
        };
        this.selectedPRIndex = existIdx;
      } else {
        this.ourPaymentRequests.push(entry);
        this.selectedPRIndex = this.ourPaymentRequests.length - 1;
      }
    },
    // Drop stored entries that do not pay to this wallet.
    pruneForeignRequests() {
      const ownPubkey = useNostrStore().seedSignerPublicKey;
      // Without our key we cannot tell; leave the list untouched.
      if (!ownPubkey) return;
      const current = this.currentPaymentRequest;
      const kept = this.ourPaymentRequests.filter((r) => {
        try {
          return isOwnPaymentRequest(
            decodePaymentRequest(r.encoded),
            ownPubkey
          );
        } catch (e) {
          return false;
        }
      });
      if (kept.length === this.ourPaymentRequests.length) return;
      this.ourPaymentRequests = kept;
      const idx = current ? kept.findIndex((r) => r.id === current.id) : -1;
      this.selectedPRIndex = idx >= 0 ? idx : Math.max(0, kept.length - 1);
    },
    selectPrevRequest() {
      if (!this.ourPaymentRequests.length) return;
      this.selectedPRIndex =
        (this.selectedPRIndex - 1 + this.ourPaymentRequests.length) %
        this.ourPaymentRequests.length;
      this.showPRKData = this.ourPaymentRequests[this.selectedPRIndex].encoded;
    },
    selectNextRequest() {
      if (!this.ourPaymentRequests.length) return;
      this.selectedPRIndex =
        (this.selectedPRIndex + 1) % this.ourPaymentRequests.length;
      this.showPRKData = this.ourPaymentRequests[this.selectedPRIndex].encoded;
    },
    selectRequestByIndex(index: number) {
      if (!this.ourPaymentRequests.length) return;
      const idx = Math.min(
        Math.max(0, index),
        this.ourPaymentRequests.length - 1
      );
      this.selectedPRIndex = idx;
      this.showPRKData = this.ourPaymentRequests[idx].encoded;
    },
    registerIncomingPaymentForRequest(
      requestId: string,
      historyTokenId: string
    ) {
      const pr = this.ourPaymentRequests.find((r) => r.id === requestId);
      if (!pr) return;
      if (!pr.receivedPaymentIds.includes(historyTokenId)) {
        pr.receivedPaymentIds.push(historyTokenId);
      }
    },
    // Whether a payment pays one of our requests in full (NUT-18); false if we can't tell.
    async paymentSatisfiesRequest(
      payload: PaymentRequestPayload
    ): Promise<boolean> {
      const ours = this.ourPaymentRequests.find((r) => r.id === payload.id);
      if (!ours) return false;
      try {
        const decodedReq = decodePaymentRequest(ours.encoded);
        // Reject replay against single-use requests that already have a confirmed paid token
        // (ignoring still-pending unredeemed entries so forged proofs cannot lock out a request).
        if (
          decodedReq.singleUse &&
          Array.isArray(ours.receivedPaymentIds) &&
          ours.receivedPaymentIds.length > 0
        ) {
          const tokensStore = useTokensStore();
          const hasConfirmedPayment = ours.receivedPaymentIds.some((id) => {
            const entry = tokensStore.historyTokens.find((t) => t.id === id);
            return !entry || entry.status === "paid";
          });
          if (hasConfirmedPayment) {
            return false;
          }
        }
        assertSafeHttpsUrl(payload.mint, {
          allowLocalHttp: true,
          allowOnionHttp: true,
        });
        // Reject unit or strict mint mismatches BEFORE contacting any mint endpoint.
        if (
          decodedReq.unit &&
          (!payload.unit || decodedReq.unit !== payload.unit)
        ) {
          return false;
        }
        if (
          decodedReq.mints?.length &&
          decodedReq.isMintListStrict &&
          !decodedReq.includesMint(payload.mint)
        ) {
          return false;
        }
        // Only contact mints already trusted by the wallet.
        const mintsStore = useMintsStore();
        if (!mintsStore.mints.some((m) => m.url === payload.mint)) {
          return false;
        }
        const wallet = await useWalletStore().mintWallet(
          payload.mint,
          payload.unit,
          true
        );
        const privkeys = useP2PKStore().p2pkKeys.map((k) => k.privateKey);
        // 0 is the floor for an amountless request; ignored when it sets one
        return wallet.isPaymentRequestSatisfied(decodedReq, payload.proofs, 0, {
          privkeys,
        });
      } catch (e) {
        console.warn("Could not check payment against request:", e);
        return false;
      }
    },
    getPaymentsForRequest(requestId: string) {
      const tokensStore = useTokensStore();
      const pr = this.ourPaymentRequests.find((r) => r.id === requestId);
      if (!pr) return [];
      return pr.receivedPaymentIds
        .map((id) => tokensStore.historyTokens.find((t) => t.id === id))
        .filter((t): t is HistoryToken => !!t);
    },
    async decodePaymentRequest(pr: string) {
      const request: PaymentRequest = decodePaymentRequest(pr);
      this.getPaymentRequestTransport(request);
      let validatedAmount: number | undefined;
      if (request.amount != null) {
        validatedAmount = Amount.from(request.amount).toNumber();
        if (!Number.isSafeInteger(validatedAmount) || validatedAmount <= 0) {
          throw new Error("Invalid amount in payment request");
        }
      }
      const mintsStore = useMintsStore();
      // switch to a listed mint unless the active one is listed already
      if (
        request.mints?.length &&
        !request.includesMint(mintsStore.activeMintUrl)
      ) {
        const listed = mintsStore.mints.find((m) =>
          request.includesMint(m.url)
        );
        if (listed) {
          mintsStore.activeMintUrl = listed.url;
        } else if (request.isMintListStrict) {
          throw new Error(
            `This payment requires using the mint: ${request.mints}`
          );
        }
      }

      // activate the unit in the payment request; fail closed on unsupported unit
      // to avoid populating an amount in the wrong currency.
      if (request.unit) {
        const activeMintUnits = mintsStore.activeMint()?.units ?? [];
        if (activeMintUnits.includes(request.unit)) {
          mintsStore.activeUnit = request.unit;
        } else {
          const eligibleMint = mintsStore.mints.find((m) => {
            if (
              request.mints?.length &&
              request.isMintListStrict &&
              !request.includesMint(m.url)
            ) {
              return false;
            }
            return new MintClass(m).units.includes(request.unit as string);
          });
          if (eligibleMint) {
            mintsStore.activeMintUrl = eligibleMint.url;
            mintsStore.activeUnit = request.unit;
          } else {
            const msg = `The mint does not support the unit in the payment request: ${request.unit}`;
            notifyWarning(msg);
            throw new Error(msg);
          }
        }
      }

      const sendTokenStore = useSendTokensStore();
      // Always clear any existing send data so a new payment request starts fresh
      sendTokenStore.clearSendData();
      // if the payment request has an amount, set it
      if (validatedAmount != null) {
        sendTokenStore.sendData.amount =
          validatedAmount / mintsStore.activeUnitCurrencyMultiplyer;
      }
      sendTokenStore.sendData.paymentRequest = request;
      if (!sendTokenStore.showSendTokens) {
        // show the send dialog
        sendTokenStore.showSendTokens = true;
      }
    },
    getPaymentRequestTransport(
      request: PaymentRequestData
    ): PaymentRequestTransport {
      const transports = request.transport ?? [];
      let sawSupported = false;
      for (const transport of transports) {
        if (transport.type === PaymentRequestTransportType.NOSTR) {
          sawSupported = true;
          const targetPubkey = nostrTargetPubkey(transport.target);
          if (targetPubkey && /^[0-9a-f]{64}$/i.test(targetPubkey)) {
            return transport;
          }
          continue;
        }
        if (transport.type === PaymentRequestTransportType.POST) {
          sawSupported = true;
          try {
            assertSafeHttpsUrl(transport.target, {
              allowOnionHttp: true,
              disallowPrivateHosts: true,
            });
            return transport;
          } catch {
            continue;
          }
        }
      }
      if (sawSupported) {
        throw new Error("Unsafe or invalid payment request transport target.");
      }
      throw new Error("Unsupported payment request transport.");
    },
    async parseAndPayPaymentRequest(
      request: PaymentRequestData,
      tokenStr: string
    ): Promise<boolean> {
      const transport = this.getPaymentRequestTransport(request);
      if (transport.type == PaymentRequestTransportType.NOSTR) {
        return await this.payNostrPaymentRequest(request, transport, tokenStr);
      }
      if (transport.type == PaymentRequestTransportType.POST) {
        return await this.payPostPaymentRequest(request, transport, tokenStr);
      }
      throw new Error("Unsupported payment request transport.");
    },
    async payNostrPaymentRequest(
      request: PaymentRequestData,
      transport: PaymentRequestTransport,
      tokenStr: string
    ): Promise<boolean> {
      const nostrStore = useNostrStore();
      const decodedToken = await token.decodeFull(tokenStr);
      if (!decodedToken) {
        console.error("could not decode token");
        throw new Error("Could not decode ecash token.");
      }
      const paymentPayloadString = toPaymentRequest(request).encodePayload(
        token.getMint(decodedToken),
        normalizeProofAmounts(token.getProofs(decodedToken)),
        { unit: token.getUnit(decodedToken) }
      );
      try {
        await nostrStore.sendNip17DirectMessageToNprofile(
          transport.target,
          paymentPayloadString
        );
      } catch (error) {
        console.error("Error paying payment request:", error);
        throw error;
      }
      notifySuccess("Payment sent");
      return true;
    },
    async payPostPaymentRequest(
      request: PaymentRequestData,
      transport: PaymentRequestTransport,
      tokenStr: string
    ): Promise<boolean> {
      // Enforce public HTTPS (or .onion) before transmitting bearer ecash proofs
      const safeTarget = assertSafeHttpsUrl(transport.target, {
        allowOnionHttp: true,
        disallowPrivateHosts: true,
      });
      const decodedToken = await token.decodeFull(tokenStr);
      if (!decodedToken) {
        console.error("could not decode token");
        throw new Error("Could not decode ecash token.");
      }
      const paymentPayloadString = toPaymentRequest(request).encodePayload(
        token.getMint(decodedToken),
        normalizeProofAmounts(token.getProofs(decodedToken)),
        { unit: token.getUnit(decodedToken) }
      );
      try {
        // Disallow HTTP redirects so a 307/308 cannot downgrade bearer proofs
        // to plaintext HTTP or redirect to a private/local host.
        const response = await fetch(safeTarget.toString(), {
          headers: {
            "Content-Type": "application/json",
          },
          method: "POST",
          body: paymentPayloadString,
          redirect: "error",
        });
        if (!response.ok) {
          console.error("Error paying payment request:", response.statusText);
          throw new Error(response.statusText);
        }
        notifySuccess("Payment sent");
      } catch (error) {
        console.error("Error paying payment request:", error);
        throw error;
      }
      return true;
    },
  },
});
