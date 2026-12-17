import { bech32 } from "bech32";
import { assertValidHttpsOriginHost } from "src/js/url-validation";

export function lightningAddressToLnurl(address: string): string {
  if (typeof address !== "string") {
    return "";
  }
  const separator = address.lastIndexOf("@");
  if (separator <= 0 || separator === address.length - 1) {
    return "";
  }

  const username = address.slice(0, separator).trim();
  const rawHostname = address.slice(separator + 1).trim();
  if (!username || /[/\\?#\s@]/.test(username)) {
    return "";
  }

  let hostname: string;
  try {
    hostname = assertValidHttpsOriginHost(rawHostname);
  } catch {
    return "";
  }

  const endpoint = `https://${hostname}/.well-known/lnurlp/${encodeURIComponent(
    username
  )}`;

  return bech32
    .encode("lnurl", bech32.toWords(new TextEncoder().encode(endpoint)), 2000)
    .toUpperCase();
}
