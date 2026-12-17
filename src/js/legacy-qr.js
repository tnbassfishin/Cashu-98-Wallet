// Converts South African retail EMV QR codes to Lightning Address format via cryptoqr.net

const MAX_LEGACY_QR_LENGTH = 4096;

const MERCHANT_MARKERS = ["za.co.electrum.picknpay", "za.co.ecentric"];

export function isLegacyRetailQR(code) {
  return (
    typeof code === "string" &&
    code.length <= MAX_LEGACY_QR_LENGTH &&
    code.trim().startsWith("000201")
  );
}

export function translateLegacyQRToLightningAddress(qrCode) {
  if (!isLegacyRetailQR(qrCode)) return null;

  const trimmed = qrCode.trim();
  const lower = trimmed.toLowerCase();
  for (const marker of MERCHANT_MARKERS) {
    if (lower.includes(marker)) {
      return `${encodeURIComponent(trimmed)}@cryptoqr.net`;
    }
  }
  return null;
}
