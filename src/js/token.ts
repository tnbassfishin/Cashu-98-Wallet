import {
  Amount,
  type Token,
  getDecodedToken,
  getTokenMetadata,
  Mint,
  setGlobalRequestOptions,
  TokenMetadata,
} from "@cashu/cashu-ts";
import {
  MAX_KEYSETS_PER_MINT,
  useMintsStore,
  WalletProof,
} from "src/stores/mints";
import { useProofsStore } from "src/stores/proofs";
import { assertSafeHttpsUrl } from "src/js/url-validation";

setGlobalRequestOptions({ redirect: "error" });
export default {
  decode: decodeMeta,
  decodeMeta,
  decodeFull,
  getProofs,
  getMint,
  getUnit,
  getMemo,
};

// Metadata decoding has no keysets, so it yields per-proof amounts only.
type MetadataProof = { amount: number };

type DecodedTokenMetadata = Pick<TokenMetadata, "unit" | "memo" | "mint"> & {
  amount: number;
  proofs: MetadataProof[];
};

/**
 * Decodes an encoded cashu token metadata
 */
function decodeMeta(encoded_token: string): DecodedTokenMetadata | undefined {
  if (!encoded_token || encoded_token === "") return;
  const { unit, memo, mint, amount, proofAmounts } =
    getTokenMetadata(encoded_token);
  return {
    unit,
    memo,
    mint,
    amount: Amount.from(amount).toNumber(),
    proofs: proofAmounts.map((a) => ({ amount: a.toNumber() })),
  };
}

/**
 * Decodes an encoded cashu token with full proofs.
 * By default, refuses to make network calls to untrusted mints to prevent
 * zero-click IP deanonymization / SSRF beacons during token previews.
 */
async function decodeFull(
  encoded_token: string,
  options: { allowUntrustedMintFetch?: boolean } = {}
): Promise<Token | undefined> {
  if (!encoded_token || encoded_token === "") return;
  const mintStore = useMintsStore();
  try {
    return getDecodedToken(
      encoded_token,
      mintStore.allMintKeysets.map((k) => k.id)
    );
  } catch (error) {
    const tokenMint = getTokenMetadata(encoded_token).mint;
    const knownMint = mintStore.mints.find((m) => m.url === tokenMint);
    if (!knownMint && !options.allowUntrustedMintFetch) {
      throw new Error(
        `Token is from an untrusted mint; skipping automatic keyset fetch: ${tokenMint}`
      );
    }
    assertSafeHttpsUrl(tokenMint, {
      allowLocalHttp: true,
      allowOnionHttp: true,
    });
    const fetchKeysets = await new Mint(tokenMint).getKeySets();
    const rawKeysets = Array.isArray(fetchKeysets?.keysets)
      ? fetchKeysets.keysets.slice(0, MAX_KEYSETS_PER_MINT)
      : [];
    return getDecodedToken(
      encoded_token,
      rawKeysets
        .map((k: { id: string }) => k?.id)
        .filter(
          (id: unknown): id is string => typeof id === "string" && id.length > 0
        )
    );
  }
}

/**
 * Returns a list of proofs from a decoded token
 */
function getProofs(decoded_token: Token): WalletProof[] {
  if (!(decoded_token.proofs.length > 0)) {
    throw new Error("Token format wrong");
  }
  const proofs = decoded_token.proofs.flat();
  return useProofsStore().proofsToWalletProofs(proofs);
}

function getMint(decoded_token: { mint: string; proofs: unknown[] }) {
  if (decoded_token.proofs.length > 0) {
    return decoded_token.mint;
  } else {
    return "";
  }
}

function getUnit(decoded_token: {
  mint: string;
  proofs: unknown[];
  unit?: string;
}) {
  if (decoded_token.unit != null) {
    return decoded_token.unit;
  } else {
    // search for unit matching the proofs' actual keyset IDs first
    const mintStore = useMintsStore();
    const mint = getMint(decoded_token);
    const keysets = mintStore.mints
      .filter((m) => m.url === mint)
      .flatMap((m) => m.keysets);
    const proofKeysetIds = new Set(
      (decoded_token.proofs || [])
        .map((p: any) => (p && typeof p.id === "string" ? p.id : ""))
        .filter(Boolean)
    );
    if (proofKeysetIds.size > 0) {
      const matchedUnits = new Set(
        keysets
          .filter((k) => proofKeysetIds.has(k.id))
          .map((k) => k.unit)
          .filter(Boolean)
      );
      if (matchedUnits.size === 1) {
        return Array.from(matchedUnits)[0];
      }
      if (matchedUnits.size > 1) {
        return "";
      }
    }
    if (keysets.length > 0) {
      return keysets[0].unit;
    }
    return "";
  }
}

function getMemo(decoded_token: { mint: string; memo?: string }) {
  if (decoded_token.memo != null) {
    return decoded_token.memo;
  } else {
    return "";
  }
}
