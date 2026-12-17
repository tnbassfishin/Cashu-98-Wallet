import { decodeOffer } from "bolt12-utils";

export type DecodedBolt12Offer = {
  amount?: string;
  description?: string;
  currency?: string;
  issuer?: string;
  issuer_id?: string;
  absolute_expiry?: number;
};

export function decodeBolt12Offer(offer: string): DecodedBolt12Offer {
  const decoded = decodeOffer(offer);

  const result: DecodedBolt12Offer = {
    amount: decoded.amount?.toString(),
    description: decoded.description || "",
    currency: decoded.currency,
    issuer: decoded.issuer,
    issuer_id: decoded.issuer_id,
  };
  if (decoded.absolute_expiry !== undefined) {
    result.absolute_expiry = Number(decoded.absolute_expiry);
  }
  return result;
}
