import { date } from "quasar";

function splitAmount(value) {
  if (!Number.isSafeInteger(value) || value <= 0) {
    return [];
  }
  const chunks = [];
  let remaining = BigInt(value);
  for (let i = 0n; remaining > 0n; i++) {
    if ((remaining & 1n) !== 0n) {
      chunks.push(Number(1n << i));
    }
    remaining >>= 1n;
  }
  return chunks;
}

function currentDateStr() {
  return date.formatDate(new Date(), "YYYY-MM-DD HH:mm:ss");
}

export { splitAmount, currentDateStr };
